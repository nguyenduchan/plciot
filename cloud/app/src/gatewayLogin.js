/**
 * Đăng nhập cho app C# (GatewayApp / GatewayAdmin) bằng DUYỆT QUA TRÌNH DUYỆT (kiểu "device code"):
 *
 *  1. App gọi POST /api/v1/gateway/login/start → nhận { deviceCode (bí mật, chỉ app giữ), userCode 8 chữ số, verifyUrl }.
 *  2. Người dùng mở verifyUrl trên webapp (đã đăng nhập đầy đủ: Face ID / TOTP như bình thường), đối chiếu mã rồi bấm Duyệt
 *     → POST /api/v1/gateway/login/approve (cần phiên webapp hợp lệ).
 *  3. App hỏi POST /api/v1/gateway/login/poll { deviceCode } → khi đã duyệt nhận MỘT token đăng ký ngắn hạn (scope riêng
 *     `gateway_register`, không dùng được làm phiên webapp), chỉ đủ để gọi POST /api/v1/gateway/register.
 *  4. App ký bằng khoá riêng của gateway rồi gọi register: server cấp tem + MQTT trong hạn mức của tài khoản.
 *
 * App C# không bao giờ cầm mật khẩu / passkey / TOTP của người dùng. Không có cửa vào ẩn danh nào tạo được tem.
 * Chống lạm dụng: giới hạn tốc độ theo IP + dải mạng; trần số phiên đăng nhập đang mở toàn cục; deviceCode chỉ lưu băm;
 * userCode hết hạn 10 phút, dùng một lần; poll quá nhanh bị 429 (`slow_down`).
 */
import { cfgPushForget } from './cfgPushState.js';
import crypto from 'node:crypto';
import { rateLimit, clientIp, signToken, verifyToken, audit, countAudit, findUserByUsername, checkControlSession, verifyPassword, hashPassword, securityConfig } from '@plciot/security';
import { isDashboardAdmin } from './roles.js';
import { subnetOf } from './gatewayEnroll.js';
import { addDeviceFromQr } from './userDevices.js';
import { requestTransfer, mountGatewayTransfers } from './gatewayTransfer.js';
import { notifyGateway } from './gatewayNotify.js';
import { findForeignPairing, checkTransferRequest, registerForUser, listGatewaysOfUser, rebindForUser } from './gatewayPairing.js';
import { isHwBlocked, hwOfPubkey, BLOCKED } from './hwBlock.js';
import { parsePubkey, verifyProof } from './gatewayKey.js';

const ALPHABET = '0123456789';   // mã ghép / OTP CHỈ gồm chữ số (dễ gõ trên bàn phím số, không nhầm O/0, I/1)
const CODE_RE = /^\d{8}$/;
const TTL_MS = 10 * 60_000;
// Kích hoạt board mua mới (mã lấy trước, hoặc link/QR do board tự tạo khi chưa có mạng): token nhận được chỉ có quyền `gateway_claim` — đăng
// ký board CHƯA THUỘC AI vào tài khoản; không nhận board của người khác, không xem / chuyển gateway. Vì hẹp vậy nên không đòi OTP.
const CLAIM_CODE_TTL_MS = 24 * 3600_000;
const CLAIM_LINK_TTL_MS = 30 * 24 * 3600_000;   // board gửi lại mỗi lần khởi động → link còn hạn chừng nào board chưa có chủ
const CLAIM_APPROVED_TTL_MS = 24 * 3600_000;    // đã duyệt mà board chưa hỏi (mất điện, mất mạng)
const MAX_CLAIMS = Number(process.env.GATEWAY_CLAIMS_MAX || 5000);
const CLAIM_RE = /^[A-Za-z0-9_-]{20,64}$/;
const claimKey = (c) => `c:${sha(c)}`;   // cột user_code: mã 8 số không bao giờ có dạng này
const POLL_MIN_MS = 2_000;
const REG_TOKEN_SEC = 30 * 60;
const MAX_OPEN = Number(process.env.GATEWAY_LOGIN_MAX_OPEN || 300);
const sha = (s) => crypto.createHash('sha256').update(`gwlogin:${s}`).digest('hex');
const fmt = (c) => c;   // hiển thị đúng 8 chữ số, không gạch nối
export const normalizeUserCode = (raw) => {
  const c = String(raw ?? '').replace(/\s/g, '');   // chỉ bỏ khoảng trắng gõ thừa; ký tự khác số → không hợp lệ
  return CODE_RE.test(c) ? c : null;
};

export function migrateGatewayLogins(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_logins (
      id TEXT PRIMARY KEY,
      device_hash TEXT NOT NULL UNIQUE,
      user_code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      user_id INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_poll INTEGER NOT NULL DEFAULT 0,
      ip TEXT,
      kind TEXT NOT NULL DEFAULT 'device'
    );
  `);
  // DB cũ chưa có cột kind: 'device' = gateway xin → người dùng duyệt; 'code' = người dùng/admin tạo mã trên webapp → gateway nhập
  if (!db.prepare("SELECT 1 FROM pragma_table_info('gateway_logins') WHERE name = 'kind'").get()) db.exec("ALTER TABLE gateway_logins ADD COLUMN kind TEXT NOT NULL DEFAULT 'device'");
}

const truthyEnv = (k, d) => !['false', '0', 'no'].includes(String(process.env[k] ?? d).toLowerCase());

/**
 * Cổng OTP: ghép gateway (tạo mã / duyệt đăng nhập) cần yếu tố thứ hai (Authenticator TOTP hoặc Face ID/vân tay) — KHÔNG đủ
 * nếu chỉ đăng nhập bằng tên + mật khẩu. Phiên điều khiển (control session) phải mở bằng `totp` hoặc `passkey`.
 * Trang admin riêng: đã bắt TOTP lúc đăng nhập (ADMIN_REQUIRE_TOTP) nên chấp nhận phiên admin-site khi cờ này bật.
 * PHASE TEST: REAUTH_DISABLED=true bỏ qua (giống reauth của security). PRODUCTION: false.
 */
export function makeRequireOtp(db) {
  return (req, res, next) => {
    if (String(process.env.REAUTH_DISABLED || 'false').toLowerCase() === 'true') return next();
    if (!securityConfig().stepUp) return next();   // CONTROL_STEPUP=false: màn duyệt đã là bước hỏi Có/Không
    const sid = req.tokenPayload?.sid;
    const dev = sid ? db.prepare('SELECT device_id FROM app_sessions WHERE id = ?').get(sid)?.device_id : '';
    if (dev === 'admin-site') return truthyEnv('ADMIN_REQUIRE_TOTP', 'true') ? next() : res.status(401).json({ error: 'otp_required' });
    const proof = checkControlSession(db, req.user.id, String(req.headers['x-control-token'] || ''), clientIp(req));
    if (!proof.ok || !['totp', 'passkey'].includes(proof.method)) return res.status(401).json({ error: 'otp_required' });
    next();
  };
}

const PW_FAIL = 'gateway_pw_fail';
const PW_LOCK_FAILS = 5;
const PW_LOCK_MS = 15 * 60_000;
const PW_DUMMY = hashPassword('dummy-password-for-timing');

export function mountGatewayLogin(app, { db, requireAuth, jwtSecret, publicUrl }) {
  migrateGatewayLogins(db);
  const requireOtp = makeRequireOtp(db);
  mountGatewayTransfers(app, { db, requireAuth, requireOtp });
  const sweep = () => db.prepare('DELETE FROM gateway_logins WHERE expires_at < ?').run(Date.now() - 3600_000);

  const ipLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_LOGIN || 10), keyFn: (req) => `${clientIp(req)}:gw-login` });
  const netLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_LOGIN_NET || 40), keyFn: (req) => `${subnetOf(clientIp(req))}:gw-login-net` });
  const pollLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_LOGIN_POLL || 60), keyFn: (req) => `${clientIp(req)}:gw-login-poll` });
  const approveLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_LOGIN_APPROVE || 10), keyFn: (req) => `${clientIp(req)}:gw-login-approve` });
  const regLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_REGISTER_USER || 6), keyFn: (req) => `${clientIp(req)}:gw-register` });

  app.post('/api/v1/gateway/login/start', ipLimit, netLimit, (req, res) => {
    sweep();
    const now = Date.now();
    const open = db.prepare("SELECT COUNT(*) AS n FROM gateway_logins WHERE status = 'pending' AND kind = 'device' AND expires_at > ?").get(now).n;
    if (open >= MAX_OPEN) { res.setHeader('Retry-After', '60'); return res.status(429).json({ error: 'rate_limited' }); }
    const deviceCode = crypto.randomBytes(32).toString('base64url');
    for (let i = 0; i < 5; i++) {
      let code = '';
      for (let k = 0; k < 8; k++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
      try {
        db.prepare("INSERT INTO gateway_logins (id, device_hash, user_code, status, created_at, expires_at, ip) VALUES (?, ?, ?, 'pending', ?, ?, ?)")
          .run(`gl_${crypto.randomBytes(6).toString('hex')}`, sha(deviceCode), code, now, now + TTL_MS, clientIp(req));
        const base = String(publicUrl || '').replace(/\/$/, '');
        return res.json({
          deviceCode, userCode: fmt(code), expiresIn: TTL_MS / 1000, interval: 3,
          verifyUrl: `${base}/gateway-login.html?code=${fmt(code)}`,
        });
      } catch { /* trùng mã (hiếm) → sinh lại */ }
    }
    res.status(500).json({ error: 'login_failed' });
  });

  app.post('/api/v1/gateway/login/poll', pollLimit, (req, res) => {
    const dc = String(req.body?.deviceCode ?? '');
    if (dc.length < 20 || dc.length > 100) return res.status(400).json({ error: 'invalid_request' });
    const row = db.prepare('SELECT * FROM gateway_logins WHERE device_hash = ?').get(sha(dc));
    if (!row) return res.status(404).json({ error: 'invalid_login' });
    const now = Date.now();
    if (row.expires_at < now || row.status === 'used' || row.status === 'denied') return res.status(410).json({ error: row.status === 'denied' ? 'denied' : 'expired' });
    if (now - row.last_poll < POLL_MIN_MS) return res.status(429).json({ error: 'slow_down' });
    db.prepare('UPDATE gateway_logins SET last_poll = ? WHERE id = ?').run(now, row.id);
    if (row.status !== 'approved') return res.json({ status: 'pending' });
    // Đổi trạng thái nguyên tử: token chỉ trao MỘT lần
    const used = db.prepare("UPDATE gateway_logins SET status = 'used' WHERE id = ? AND status = 'approved'").run(row.id).changes;
    if (!used) return res.status(410).json({ error: 'expired' });
    const user = db.prepare('SELECT id, username, token_version, disabled FROM users WHERE id = ?').get(row.user_id);
    if (!user || user.disabled) return res.status(403).json({ error: 'account_disabled' });
    const scope = row.kind === 'claim' ? 'gateway_claim' : 'gateway_register';
    const token = signToken({ uid: user.id, tv: user.token_version | 0, scope }, jwtSecret, REG_TOKEN_SEC);
    audit(db, 'gateway_login_token', { userId: user.id, ip: clientIp(req), detail: row.id });
    res.json({ status: 'approved', token, expiresIn: REG_TOKEN_SEC, user: user.username, uid: user.id });
  });

  // Trang webapp gọi (cần phiên đăng nhập đầy đủ). GET xem trước mã, POST duyệt/từ chối.
  app.get('/api/v1/gateway/login/info', requireAuth, approveLimit, (req, res) => {
    const code = normalizeUserCode(req.query?.code);
    const row = code && db.prepare("SELECT created_at, expires_at, ip, status FROM gateway_logins WHERE user_code = ?").get(code);
    if (!row || row.status !== 'pending' || row.expires_at < Date.now()) return res.status(404).json({ error: 'invalid_login' });
    res.json({ ok: true, createdAt: row.created_at, expiresAt: row.expires_at, ip: row.ip });
  });

  app.post('/api/v1/gateway/login/approve', requireAuth, requireOtp, approveLimit, (req, res) => {
    const code = normalizeUserCode(req.body?.code);
    if (!code) return res.status(404).json({ error: 'invalid_login' });
    const approve = req.body?.approve !== false;
    const r = db.prepare("UPDATE gateway_logins SET status = ?, user_id = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?")
      .run(approve ? 'approved' : 'denied', req.user.id, code, Date.now());
    if (!r.changes) return res.status(404).json({ error: 'invalid_login' });
    audit(db, approve ? 'gateway_login_approve' : 'gateway_login_deny', { userId: req.user.id, ip: clientIp(req) });
    res.json({ ok: true, approved: approve });
  });

  // ---- KÍCH HOẠT BẰNG LINK / QR: board tạo sẵn (khi chưa có mạng) deviceCode (chỉ board giữ) + claim (nằm trong link). Lên mạng thì gửi lên đây;
  // người cầm link đăng nhập webapp bấm Duyệt; board hỏi /login/poll như cách 1. Link không chứa gì đủ để lấy token.
  app.post('/api/v1/gateway/login/claim', ipLimit, netLimit, (req, res) => {
    sweep();
    const dc = String(req.body?.deviceCode ?? ''), claim = String(req.body?.claim ?? '');
    const pk = parsePubkey(req.body?.pubkey);
    if (!CLAIM_RE.test(dc) || !CLAIM_RE.test(claim) || !pk) return res.status(400).json({ error: 'invalid_request' });
    if (!verifyProof(req.body.pubkey, `claim|${claim}|${req.body.ts}`, req.body.sig, req.body.ts)) return res.status(401).json({ error: 'invalid_proof' });
    if (isHwBlocked(db, pk.hw)) return res.status(BLOCKED.status).json({ error: BLOCKED.error });
    const now = Date.now();
    const id = `gc_${pk.hw}`;   // mỗi board một yêu cầu: xoá cấu hình rồi tạo link mới thì link cũ chết
    const old = db.prepare('SELECT device_hash, user_code, status FROM gateway_logins WHERE id = ?').get(id);
    if (!old && db.prepare("SELECT COUNT(*) AS n FROM gateway_logins WHERE kind = 'claim' AND expires_at > ?").get(now).n >= MAX_CLAIMS) return res.status(429).json({ error: 'rate_limited' });
    if (old && old.device_hash === sha(dc) && old.user_code === claimKey(claim) && (old.status === 'pending' || old.status === 'approved')) {
      db.prepare("UPDATE gateway_logins SET expires_at = ?, ip = ? WHERE id = ? AND status = 'pending'").run(now + CLAIM_LINK_TTL_MS, clientIp(req), id);
    } else {
      db.prepare("INSERT OR REPLACE INTO gateway_logins (id, device_hash, user_code, status, created_at, expires_at, ip, kind) VALUES (?, ?, ?, 'pending', ?, ?, ?, 'claim')")
        .run(id, sha(dc), claimKey(claim), now, now + CLAIM_LINK_TTL_MS, clientIp(req));
    }
    res.json({ ok: true });
  });
  const claimRow = (req) => {
    const claim = String(req.body?.claim ?? '');
    return CLAIM_RE.test(claim) ? db.prepare("SELECT * FROM gateway_logins WHERE user_code = ? AND kind = 'claim' AND status = 'pending' AND expires_at > ?").get(claimKey(claim), Date.now()) : null;
  };
  app.post('/api/v1/gateway/login/claim/info', requireAuth, approveLimit, (req, res) => {
    const row = claimRow(req);
    if (!row) return res.status(404).json({ error: 'claim_not_ready' });
    res.json({ ok: true, hw: row.id.slice(3), createdAt: row.created_at, ip: row.ip });
  });
  app.post('/api/v1/gateway/login/claim/approve', requireAuth, approveLimit, (req, res) => {
    if (isDashboardAdmin(req.user)) return res.status(403).json({ error: 'admin_cannot_claim' });
    const row = claimRow(req);
    if (!row) return res.status(404).json({ error: 'claim_not_ready' });
    const r = db.prepare("UPDATE gateway_logins SET status = 'approved', user_id = ?, expires_at = ? WHERE id = ? AND status = 'pending'").run(req.user.id, Date.now() + CLAIM_APPROVED_TTL_MS, row.id);
    if (!r.changes) return res.status(404).json({ error: 'claim_not_ready' });
    audit(db, 'gateway_claim_approve', { userId: req.user.id, ip: clientIp(req), detail: row.id });
    res.json({ ok: true });
  });

  // ---- Cách 2: MÃ KẾT NỐI tạo trên webapp (người dùng cho chính mình; admin cho một người dùng khác) → gateway nhập mã ----
  const MAX_CODES_OPEN_PER_USER = Number(process.env.GATEWAY_CODES_MAX_OPEN || 5);
  const codeLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_CODE || 10), keyFn: (req) => `${clientIp(req)}:gw-code` });

  // Người dùng đã đăng nhập webapp (đủ Face ID/TOTP) tạo mã. Admin có thể chỉ định `username` để tạo mã cho người đó.
  // claimOnly = mã KÍCH HOẠT board mới: sống 24 giờ, không đòi OTP (quyền hẹp, xem trên), chỉ cho chính mình.
  const otpUnlessClaim = (req, res, next) => (req.body?.claimOnly === true ? next() : requireOtp(req, res, next));
  app.post('/api/v1/gateway/connect-code', requireAuth, otpUnlessClaim, codeLimit, (req, res) => {
    sweep();
    const claimOnly = req.body?.claimOnly === true;
    const kind = claimOnly ? 'claimcode' : 'code';
    const ttl = claimOnly ? CLAIM_CODE_TTL_MS : TTL_MS;
    if (claimOnly && isDashboardAdmin(req.user)) return res.status(403).json({ error: 'admin_cannot_claim' });
    const now = Date.now();
    let target = req.user;
    const forUser = String(req.body?.username ?? '').trim();
    if (!claimOnly && forUser && forUser !== req.user.username) {
      if (!isDashboardAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
      target = findUserByUsername(db, forUser);
      if (!target || target.disabled) return res.status(404).json({ error: 'user_not_found' });
    }
    // webapp tự hiện mã khi mở mục (reuse): còn mã của chính mình dùng được thì hiện lại, không sinh thêm
    if (req.body?.reuse === true && target.id === req.user.id) {
      const old = db.prepare("SELECT user_code, expires_at FROM gateway_logins WHERE kind = ? AND user_id = ? AND status = 'approved' AND expires_at > ? ORDER BY expires_at DESC LIMIT 1").get(kind, target.id, now + 60_000);
      if (old) return res.json({ ok: true, code: fmt(old.user_code), expiresIn: Math.round((old.expires_at - now) / 1000), forUser: target.username });
    }
    const open = db.prepare("SELECT COUNT(*) AS n FROM gateway_logins WHERE kind = ? AND user_id = ? AND status = 'approved' AND expires_at > ?").get(kind, target.id, now).n;
    if (open >= MAX_CODES_OPEN_PER_USER) return res.status(429).json({ error: 'too_many_codes' });
    for (let i = 0; i < 5; i++) {
      let code = '';
      for (let k = 0; k < 8; k++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
      try {
        db.prepare("INSERT INTO gateway_logins (id, device_hash, user_code, status, user_id, created_at, expires_at, ip, kind) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?, ?)")
          .run(`gl_${crypto.randomBytes(6).toString('hex')}`, sha(crypto.randomBytes(16).toString('hex')), code, target.id, now, now + ttl, clientIp(req), kind);
        audit(db, 'gateway_code_create', { userId: req.user.id, ip: clientIp(req), detail: target.id === req.user.id ? 'self' : `for:${target.username}` });
        return res.json({ ok: true, code: fmt(code), expiresIn: ttl / 1000, forUser: target.username });
      } catch { /* trùng mã (hiếm) → sinh lại */ }
    }
    res.status(500).json({ error: 'code_failed' });
  });

  // Đăng nhập gateway: tên + mật khẩu + MÃ GHÉP (tạo trên webapp bằng điện thoại, của đúng tài khoản này, dùng một lần). Thiếu một trong ba → không cấp token.
  const pwLimit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_PASSWORD || 8), keyFn: (req) => `${clientIp(req)}:gw-pw` });
  const pwNet = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GATEWAY_PASSWORD_NET || 30), keyFn: (req) => `${subnetOf(clientIp(req))}:gw-pw-net` });
  app.post('/api/v1/gateway/login/password', pwLimit, pwNet, (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const code = normalizeUserCode(req.body?.code);
    const user = username ? findUserByUsername(db, username) : null;
    const usable = Boolean(user && !user.disabled && user.login_password_hash && user.setup_complete !== 0);
    if (usable && countAudit(db, user.id, PW_FAIL, Date.now() - PW_LOCK_MS) >= PW_LOCK_FAILS) return res.status(429).json({ error: 'locked' });
    const match = verifyPassword(password, usable ? user.login_password_hash : PW_DUMMY);
    if (!usable || !match) {
      if (user) audit(db, PW_FAIL, { userId: user.id, ip: clientIp(req), detail: 'password' });
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    if (!String(req.body?.code ?? '').trim()) return res.status(401).json({ error: 'code_required' });
    const used = code ? db.prepare("UPDATE gateway_logins SET status = 'used' WHERE user_code = ? AND kind = 'code' AND status = 'approved' AND user_id = ? AND expires_at > ?").run(code, user.id, Date.now()).changes : 0;
    if (!used) {
      audit(db, PW_FAIL, { userId: user.id, ip: clientIp(req), detail: 'code' });
      return res.status(401).json({ error: 'invalid_code' });
    }
    const token = signToken({ uid: user.id, tv: user.token_version | 0, scope: 'gateway_register' }, jwtSecret, REG_TOKEN_SEC);
    audit(db, 'gateway_password_login', { userId: user.id, ip: clientIp(req) });
    res.json({ status: 'approved', token, expiresIn: REG_TOKEN_SEC, user: user.username, uid: user.id });
  });

  // Board Waveshare (trang cài đặt khi nhấn BOOT, gateway-mcu/src/mobile.cpp): Wi-Fi cài đặt của board là Wi-Fi MỞ nên KHÔNG gõ mật khẩu ở đó.
  // Chủ tài khoản tạo MÃ GHÉP dùng một lần trên webapp (connect-code: đã qua cổng OTP / Face ID, hết hạn nhanh), gõ vào trang của board;
  // board đổi mã lấy token đăng ký ngắn hạn. Mã dùng một lần, chống dò (cùng giới hạn như login/password), tài khoản quản trị không dùng được.
  app.post('/api/v1/gateway/login/code', pwLimit, pwNet, (req, res) => {
    const code = normalizeUserCode(req.body?.code);
    if (!code) return res.status(400).json({ error: 'code_required' });
    const row = db.prepare("SELECT id, user_id, kind FROM gateway_logins WHERE user_code = ? AND kind IN ('code', 'claimcode') AND status = 'approved' AND expires_at > ?").get(code, Date.now());
    const user = row ? db.prepare('SELECT id, username, token_version, disabled FROM users WHERE id = ?').get(row.user_id) : null;
    if (!user || user.disabled || isDashboardAdmin(user)) return res.status(401).json({ error: 'invalid_code' });
    // đổi trạng thái nguyên tử: mã chỉ dùng được MỘT lần
    if (!db.prepare("UPDATE gateway_logins SET status = 'used' WHERE id = ? AND status = 'approved'").run(row.id).changes) return res.status(401).json({ error: 'invalid_code' });
    const scope = row.kind === 'claimcode' ? 'gateway_claim' : 'gateway_register';
    const token = signToken({ uid: user.id, tv: user.token_version | 0, scope }, jwtSecret, REG_TOKEN_SEC);
    audit(db, 'gateway_board_code', { userId: user.id, ip: clientIp(req) });
    res.json({ status: 'approved', token, expiresIn: REG_TOKEN_SEC, user: user.username, uid: user.id });
  });

  // Đăng ký gateway: token `gateway_register` (từ duyệt trình duyệt) + chữ ký khoá riêng của gateway
  app.post('/api/v1/gateway/register', regLimit, async (req, res) => {
    try { await registerHandler(req, res); } catch (e) { console.error('gateway register', e.message); if (!res.headersSent) res.status(500).json({ error: 'register_failed' }); }
  });
  async function registerHandler(req, res) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    let payload = null;
    try { payload = m ? verifyToken(m[1], jwtSecret) : null; } catch { payload = null; }
    if (!payload || !['gateway_register', 'gateway_claim'].includes(payload.scope) || !payload.uid) return res.status(401).json({ error: 'unauthorized' });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
    if (!user || user.disabled) return res.status(user?.disabled ? 403 : 401).json({ error: user?.disabled ? 'account_disabled' : 'unauthorized' });
    if ((payload.tv | 0) !== (user.token_version | 0)) return res.status(401).json({ error: 'session_revoked' });
    // Thiết bị báo mất trộm (admin khoá theo mã phần cứng): không đăng ký / không chuyển chủ được
    if (isHwBlocked(db, hwOfPubkey(req.body?.pubkey))) return res.status(BLOCKED.status).json({ error: BLOCKED.error });
    // Gateway này đang thuộc tài khoản KHÁC → không chuyển ngay: tạo YÊU CẦU ĐỔI CHỦ chờ chủ cũ duyệt (Face ID/TOTP) hoặc hết hạn chờ (gatewayTransfer.js).
    const prev = findForeignPairing(db, user, req.body || {});
    // quyền kích hoạt chỉ nhận board chưa thuộc ai; đổi chủ phải dùng mã ghép đã xác thực (và nhấn BOOT)
    if (prev && payload.scope === 'gateway_claim') return res.status(409).json({ error: 'already_owned' });
    if (prev) {
      const chk = checkTransferRequest(db, user, req.body || {});
      if (chk.error) return res.status(chk.status || 400).json(chk);
      const t = await requestTransfer(db, user, prev, { ip: clientIp(req) });
      if (t.error) return res.status(t.status || 400).json(t);
      return res.status(202).json(t);
    }
    const r = registerForUser(db, user, req.body || {});
    if (r.ok) { audit(db, 'gateway_register_user', { userId: user.id, ip: clientIp(req), detail: `${r.site}/${r.device}` }); cfgPushForget(r.site, r.device); }
    // Tự gắn gateway vào CHÍNH tài khoản vừa đăng nhập (như quét QR) — không cần quét mã. Admin chỉ xem thử nên không được gắn.
    if (r.ok && r.approved && r.qr) {
      try {
        const c = await addDeviceFromQr(db, user, { qr: r.qr, ip: clientIp(req) });
        if (c?.ok) { r.claimed = true; if (r.kit) r.kit.claimed = true; notifyGateway(db, r.site, r.device, 'claimed'); }
        else console.error('auto-claim', c?.error);
      } catch (e) { console.error('auto-claim', e.message); }
    }
    if (r.error) return res.status(r.status || 400).json(r);
    res.json(r);
  }
  // Chuyển gateway sang PC mới: cùng cổng token `gateway_register` như register (chủ tài khoản vừa qua TOTP / OTP điện thoại)
  const regUser = (req, res) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    let payload = null;
    try { payload = m ? verifyToken(m[1], jwtSecret) : null; } catch { payload = null; }
    if (!payload || payload.scope !== 'gateway_register' || !payload.uid) { res.status(401).json({ error: 'unauthorized' }); return null; }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
    if (!user || user.disabled) { res.status(user?.disabled ? 403 : 401).json({ error: user?.disabled ? 'account_disabled' : 'unauthorized' }); return null; }
    if ((payload.tv | 0) !== (user.token_version | 0)) { res.status(401).json({ error: 'session_revoked' }); return null; }
    return user;
  };
  app.get('/api/v1/gateway/mine', regLimit, (req, res) => {
    const user = regUser(req, res); if (!user) return;
    res.json(listGatewaysOfUser(db, user));
  });
  app.post('/api/v1/gateway/rebind', regLimit, (req, res) => {
    const user = regUser(req, res); if (!user) return;
    if (isHwBlocked(db, hwOfPubkey(req.body?.pubkey))) return res.status(BLOCKED.status).json({ error: BLOCKED.error });
    const r = rebindForUser(db, user, req.body || {});
    if (r.error) return res.status(r.status || 400).json(r);
    res.json(r);
  });
}
