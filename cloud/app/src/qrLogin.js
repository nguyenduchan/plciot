/**
 * ĐĂNG NHẬP PC BẰNG MÃ QR + XÁC NHẬN TRÊN ĐIỆN THOẠI (giao diện PC ngang — docs/PC-QR-LOGIN.md).
 *
 * Luồng (giống Zalo/WhatsApp Web, Google "so khớp số"):
 *   1. PC (chưa đăng nhập) sinh `secret` ngẫu nhiên, gửi `challenge = sha256(secret)` → server trả `id` (nằm trong QR) + `pin` 4 số.
 *      `secret` KHÔNG rời PC, không nằm trong QR → người chụp lén QR cũng không nhận được phiên.
 *   2. Điện thoại ĐÃ ĐĂNG NHẬP quét QR → `lookup`: server gắn yêu cầu với tài khoản đó, trả về thông tin máy xin vào (IP, trình duyệt, giờ).
 *   3. Người dùng GÕ ĐÚNG 4 số đang hiện trên màn PC rồi bấm "Cho phép" (`approve`): chống bị lừa quét QR do người khác dựng (3 lần sai là huỷ).
 *      Bước này đi qua `reauth` như mọi thao tác nhạy cảm khác (đã bật vân tay / Authenticator thì phải mở khoá).
 *   4. PC `poll` bằng `secret`: server so băm, đúng và đã duyệt thì cấp phiên MỘT LẦN (đổi trạng thái nguyên tử), kèm vé giữ đăng nhập.
 *
 *  - Mã sống 2 phút, dùng một lần; tối đa QR_LOGIN_MAX_PENDING yêu cầu cùng lúc; giới hạn tần suất theo IP và theo người dùng.
 *  - Tài khoản quản trị KHÔNG được đăng nhập bằng QR (cùng quy tắc đăng nhập dễ).
 *  - Điện thoại xem được danh sách PC đã vào và đăng xuất từng máy (`/api/login/qr/sessions`).
 *  - Server chỉ lưu băm của secret / pin; không lưu gì khác ngoài IP + tên trình duyệt rút gọn để người dùng nhận ra máy.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  audit, clientIp, rateLimit, noteLogin, markDeviceTrusted, keepSession, rawSecret,
} from '@plciot/security';
import { isDashboardAdmin } from './roles.js';

const TTL_MS = 120_000;
const PIN_TRIES = 3;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const num = (v, d) => (Number(v) >= 0 && String(v ?? '') !== '' ? Number(v) : d);
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** "Chrome · Windows" từ User-Agent (chỉ để người dùng nhận ra máy; không dùng để bảo mật). */
export function describeAgent(ua = '') {
  const s = String(ua);
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Trình duyệt';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}

export function qrLoginConfig(env = process.env) {
  return {
    enabled: String(env.QR_LOGIN_ENABLED || 'true').toLowerCase() !== 'false',
    maxPending: num(env.QR_LOGIN_MAX_PENDING, 2000),
    startPerIp: num(env.QR_LOGIN_START_PER_10MIN, 30),
  };
}

export function mountQrLogin(app, { db, security, env = process.env }) {
  const cfg = qrLoginConfig(env);
  const { requireAuth, authStrict, sensitiveStrict, reauth, loginPayload } = security;
  const reply = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const blocked = (u) => (u.disabled ? 'account_disabled' : u.role === 'admin' || isDashboardAdmin(u) || u.recovery_required ? 'qr_login_not_allowed' : null);
  const startLimit = rateLimit({ windowMs: 600_000, max: cfg.startPerIp, keyFn: (req) => `${clientIp(req)}:qr-start` });
  const pollLimit = rateLimit({ windowMs: 60_000, max: 90, keyFn: (req) => `${clientIp(req)}:qr-poll` });
  const phoneLimit = rateLimit({ windowMs: 60_000, max: 20, keyFn: (req) => `${req.user?.id || clientIp(req)}:qr-phone` });
  const off = (_req, res, next) => (cfg.enabled ? next() : res.status(503).json({ error: 'qr_login_disabled' }));
  const row = (id) => db.prepare('SELECT * FROM qr_logins WHERE id = ?').get(String(id || ''));
  const live = (r, now = Date.now()) => r && r.expires_at > now;

  app.get('/api/login/qr/config', (_req, res) => res.json({ enabled: cfg.enabled }));

  /* ---------- PC: xin mã ---------- */
  app.post('/api/login/qr/start', off, authStrict, startLimit, (req, res) => {
    const challenge = String(req.body?.challenge || '');
    if (!CHALLENGE_RE.test(challenge)) return reply(res, { error: 'bad_request', status: 400 });
    const now = Date.now();
    db.prepare("DELETE FROM qr_logins WHERE (status != 'used' AND expires_at < ?) OR (status = 'used' AND created_at < ?)").run(now - 60_000, now - 30 * 86_400_000);
    if (db.prepare("SELECT COUNT(*) AS n FROM qr_logins WHERE status != 'used'").get().n >= cfg.maxPending) return reply(res, { error: 'login_busy', status: 503 });
    const id = crypto.randomBytes(16).toString('base64url');
    const pin = String(crypto.randomInt(0, 10_000)).padStart(4, '0');
    db.prepare(`INSERT INTO qr_logins (id, challenge, pin_hash, status, ip, agent, device_id, created_at, expires_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)`)
      .run(id, challenge, sha(`${id}|${pin}`), clientIp(req), describeAgent(req.headers['user-agent']), String(req.headers['x-device-id'] || '').slice(0, 128), now, now + TTL_MS);
    return reply(res, { ok: true, id, pin, ttlSec: TTL_MS / 1000 });
  });

  /* ---------- Điện thoại: quét QR ---------- */
  app.post('/api/login/qr/lookup', off, requireAuth, phoneLimit, (req, res) => {
    const r = row(req.body?.id);
    if (!ID_RE.test(String(req.body?.id || '')) || !r || !live(r) || !['pending', 'scanned'].includes(r.status)) return reply(res, { error: 'qr_expired', status: 410 });
    const why = blocked(req.user);
    if (why) return reply(res, { error: why, status: 403 });
    if (r.status === 'scanned' && r.user_id !== req.user.id) return reply(res, { error: 'qr_taken', status: 409 });
    db.prepare("UPDATE qr_logins SET status = 'scanned', user_id = ?, scanned_at = ? WHERE id = ? AND status IN ('pending','scanned')").run(req.user.id, Date.now(), r.id);
    return reply(res, { ok: true, id: r.id, ip: r.ip, agent: r.agent, createdAt: r.created_at, expiresAt: r.expires_at, username: req.user.username });
  });

  /* ---------- Điện thoại: cho phép / từ chối ---------- */
  app.post('/api/login/qr/approve', off, requireAuth, sensitiveStrict, phoneLimit, reauth, (req, res) => {
    const r = row(req.body?.id);
    if (!r || !live(r) || r.status !== 'scanned' || r.user_id !== req.user.id) return reply(res, { error: 'qr_expired', status: 410 });
    if (req.body?.approve === false) {
      db.prepare("UPDATE qr_logins SET status = 'denied' WHERE id = ?").run(r.id);
      audit(db, 'qr_login_denied', { userId: req.user.id, ip: clientIp(req), detail: r.ip });
      return reply(res, { ok: true, denied: true });
    }
    if (r.attempts >= PIN_TRIES) return reply(res, { error: 'qr_pin_locked', status: 429 });
    const pin = String(req.body?.pin || '').replace(/\D/g, '');
    if (pin.length !== 4 || !safeEq(sha(`${r.id}|${pin}`), r.pin_hash)) {
      const n = r.attempts + 1;
      db.prepare("UPDATE qr_logins SET attempts = ?, status = CASE WHEN ? >= ? THEN 'denied' ELSE status END WHERE id = ?").run(n, n, PIN_TRIES, r.id);
      audit(db, 'qr_login_pin_fail', { userId: req.user.id, ip: clientIp(req), detail: r.ip });
      return reply(res, { error: 'qr_pin_wrong', status: 401, left: Math.max(0, PIN_TRIES - n) });
    }
    db.prepare("UPDATE qr_logins SET status = 'approved', approved_at = ? WHERE id = ? AND status = 'scanned'").run(Date.now(), r.id);
    audit(db, 'qr_login_approved', { userId: req.user.id, ip: clientIp(req), detail: r.ip });
    return reply(res, { ok: true });
  });

  /* ---------- PC: hỏi kết quả (có secret) ---------- */
  app.post('/api/login/qr/poll', off, pollLimit, (req, res) => {
    const r = row(req.body?.id);
    if (!ID_RE.test(String(req.body?.id || '')) || !r || !safeEq(sha(req.body?.secret || ''), r.challenge)) return reply(res, { error: 'qr_expired', status: 410 });
    if (!live(r) && r.status !== 'approved') return reply(res, { error: 'qr_expired', status: 410 });
    if (r.status === 'used') return reply(res, { error: 'qr_expired', status: 410 });
    if (r.status === 'denied') return reply(res, { status: 'denied' });
    if (r.status !== 'approved') return reply(res, { status: r.status === 'scanned' ? 'scanned' : 'pending' });
    // cấp phiên đúng MỘT lần: ai thắng cuộc đua UPDATE mới được token
    if (db.prepare("UPDATE qr_logins SET status = 'used', used_at = ? WHERE id = ? AND status = 'approved'").run(Date.now(), r.id).changes !== 1) return reply(res, { error: 'qr_expired', status: 410 });
    const user = userById(r.user_id);
    const why = user ? blocked(user) : 'unauthorized';
    if (why) return reply(res, { error: why, status: 403 });
    const payload = loginPayload(user, req);
    if (payload.error) return reply(res, payload);
    const deviceId = String(req.headers['x-device-id'] || '');
    noteLogin(db, user, { deviceId, ip: clientIp(req), method: 'mã QR từ điện thoại' });
    markDeviceTrusted(db, user.id, deviceId);
    audit(db, 'login_ok', { userId: user.id, ip: clientIp(req), detail: 'qr' });
    // PC giám sát không có Face ID để mở khoá lại: dùng phiên giữ đăng nhập (chỉ hết khi không dùng EASY_KEEP_DAYS ngày, thu hồi được từ điện thoại)
    const long = keepSession(db, payload.token, rawSecret());
    const token = long || payload.token;
    let sid = null;
    try { sid = jwt.decode(token)?.sid || null; } catch { /* không có sid */ }
    db.prepare('UPDATE qr_logins SET sid = ?, ip = ?, agent = ? WHERE id = ?').run(sid, clientIp(req), describeAgent(req.headers['user-agent']), r.id);
    return reply(res, { ...payload, token, ...(long ? { keep: true } : {}), status: 'approved', via: 'qr' });
  });

  /* ---------- Điện thoại: danh sách PC đã vào / đăng xuất ---------- */
  app.get('/api/login/qr/sessions', off, requireAuth, (req, res) => {
    const rows = db.prepare(`SELECT q.id, q.ip, q.agent, q.used_at AS at, s.last_seen AS lastSeen FROM qr_logins q
      JOIN app_sessions s ON s.id = q.sid AND s.user_id = q.user_id
      WHERE q.user_id = ? AND q.status = 'used' ORDER BY q.used_at DESC LIMIT 20`).all(req.user.id);
    res.json({ sessions: rows });
  });
  app.post('/api/login/qr/sessions/revoke', off, requireAuth, sensitiveStrict, (req, res) => {
    const r = row(req.body?.id);
    if (!r || r.user_id !== req.user.id || r.status !== 'used' || !r.sid) return reply(res, { error: 'not_found', status: 404 });
    db.prepare('DELETE FROM app_sessions WHERE id = ? AND user_id = ?').run(r.sid, req.user.id);
    db.prepare('UPDATE qr_logins SET sid = NULL WHERE id = ?').run(r.id);
    audit(db, 'qr_login_revoked', { userId: req.user.id, ip: clientIp(req), detail: r.ip });
    return reply(res, { ok: true });
  });
}
