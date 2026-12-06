/**
 * ĐĂNG NHẬP DỄ cho người lớn tuổi: mã qua Telegram, mã SMS, tài khoản Google, tài khoản Facebook (docs/EASY-LOGIN.md).
 *
 *  - Server KHÔNG lưu số điện thoại: chỉ HMAC của số (+ 3 số cuối để hiển thị). Google/Facebook: chỉ mã định danh, không email/tên.
 *    Telegram: chỉ HMAC của mã chat; không xin số điện thoại.
 *  - Telegram: trình duyệt xin đường t.me/<bot>?start=login_<mã một lần>, người dùng bấm START, bot gửi mã 6 số, nhập lại trên
 *    ĐÚNG trình duyệt đã xin (giữ mã bí mật, server giữ băm). Bot nhận tin bằng long polling của alertTelegram.js.
 *  - Không bao giờ tự gộp tài khoản theo email/số: muốn dùng cách đăng nhập mới cho tài khoản cũ thì đăng nhập rồi "Liên kết".
 *  - Tài khoản quản trị KHÔNG được đăng nhập bằng các cách này.
 *  - Đăng nhập xong là xem được; điều khiển theo CONTROL_STEPUP (mặc định tắt: không cần xác nhận thêm).
 *  - OAuth chạy phía server (authorization code + PKCE): không nạp script bên thứ ba vào trang. Vé trả về chỉ dùng được bởi
 *    trình duyệt đã bắt đầu (giữ mã bí mật, server giữ băm) → không bị ép đăng nhập vào tài khoản người khác.
 */
import crypto from 'node:crypto';
import {
  audit, clientIp, rateLimit, getConfig, noteLogin, markDeviceTrusted, requirePrivacyConsent, recordPrivacyConsent, keepSession, rawSecret,
} from '@plciot/security';
import { loadProviders, zaloOtpSender } from './alertProviders.js';
import { normalizePhone } from './alertCalls.js';
import { loadTelegram } from './alertTelegram.js';
import { isDashboardAdmin } from './roles.js';

const CODE_TTL = 5 * 60_000;
const CODE_TRIES = 5;
const STATE_TTL = 10 * 60_000;
const TG_TTL = 10 * 60_000;
const TG_SENDS = 5;
export const TG_START_PREFIX = 'login_';
const OAUTH = ['google', 'facebook'];
const num = (v, d) => (Number(v) >= 0 && String(v ?? '') !== '' ? Number(v) : d);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');

export function easyLoginConfig(env = process.env) {
  return {
    smsEnabled: String(env.LOGIN_SMS_ENABLED || '').toLowerCase() === 'true',
    smsTemplate: env.LOGIN_SMS_TEMPLATE || 'Ma xac nhan cua ban la {code}',
    perPhoneHour: num(env.LOGIN_SMS_PER_PHONE_HOUR, 3),
    perPhoneDay: num(env.LOGIN_SMS_PER_PHONE_DAY, 6),
    perIpDay: num(env.LOGIN_SMS_PER_IP_DAY, 40),   // mạng di động VN: nhiều thuê bao chung một IP
    perDay: num(env.LOGIN_SMS_PER_DAY, 200),           // trần chi phí toàn hệ thống
    google: env.LOGIN_GOOGLE_CLIENT_ID && env.LOGIN_GOOGLE_CLIENT_SECRET ? { id: env.LOGIN_GOOGLE_CLIENT_ID, secret: env.LOGIN_GOOGLE_CLIENT_SECRET } : null,
    facebook: env.LOGIN_FACEBOOK_APP_ID && env.LOGIN_FACEBOOK_APP_SECRET ? { id: env.LOGIN_FACEBOOK_APP_ID, secret: env.LOGIN_FACEBOOK_APP_SECRET, version: env.LOGIN_FACEBOOK_API_VERSION || 'v21.0' } : null,
    // false = ẩn nút trên webapp (vd ứng dụng Meta chưa Publish); khoá và đường dẫn đăng nhập vẫn giữ
    facebookButton: String(env.LOGIN_FACEBOOK_BUTTON || '').toLowerCase() !== 'false',
    telegram: String(env.LOGIN_TELEGRAM || '').toLowerCase() !== 'false',
    publicUrl: String(env.WEBAPP_PUBLIC_URL || 'http://localhost:3080').replace(/\/$/, ''),
    secret: String(env.LOGIN_ID_KEY || env.APP_JWT_SECRET || ''),
  };
}

/** Đường gửi mã đăng nhập: Zalo (hỏng thì SMS) nếu có mẫu ZNS cho mã, không thì SMS nhà mạng. */
function codeProvider(env, fetchImpl) {
  const { sms } = loadProviders(env, fetchImpl);
  return zaloOtpSender(env, sms, fetchImpl) || sms;
}

export function mountEasyLogin(app, {
  db, security, registrationContext = {}, env = process.env, fetchImpl = fetch,
  sms = easyLoginConfig(env).smsEnabled ? codeProvider(env, fetchImpl) : null,
  telegram = loadTelegram(env, fetchImpl),
}) {
  const cfg = easyLoginConfig(env);
  const { requireAuth, authStrict, sensitiveStrict, reauth, loginPayload } = security;
  const reply = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const asyncRoute = (h) => (req, res, next) => Promise.resolve().then(() => h(req, res)).catch(next);
  const hmac = (label, s) => crypto.createHmac('sha256', Buffer.from(crypto.hkdfSync('sha256', cfg.secret, 'plciot-login', label, 32))).update(String(s)).digest('hex');
  const smsOn = () => Boolean(cfg.smsEnabled && sms);
  const telegramOn = () => Boolean(cfg.telegram && telegram?.polling && cfg.secret.length >= 16);
  const verifyLimit = rateLimit({ windowMs: 60_000, max: num(env.LOGIN_VERIFY_PER_MIN, 10), keyFn: (req) => `${clientIp(req)}:easy-verify` });

  const identity = (provider, subject) => db.prepare('SELECT * FROM login_identities WHERE provider = ? AND subject = ?').get(provider, subject);
  const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const blocked = (user) => (user.disabled ? 'account_disabled' : user.role === 'admin' || isDashboardAdmin(user) || user.recovery_required ? 'easy_login_not_allowed' : null);
  /** Tài khoản đã gắn định danh này (bỏ liên kết mồ côi của tài khoản đã xoá). */
  function linkedUser(provider, subject) {
    const row = identity(provider, subject);
    if (!row) return null;
    const u = userById(row.user_id);
    if (!u) db.prepare('DELETE FROM login_identities WHERE provider = ? AND subject = ?').run(provider, subject);
    return u || null;
  }

  async function createUser(provider, subject, hint, req) {
    if (String(env.REGISTRATION_OPEN || 'true').toLowerCase() === 'false') return { error: 'registration_closed', status: 403 };
    const consent = requirePrivacyConsent(req.body);
    if (consent.error) return consent;
    const max = num(env.REGISTER_MAX_PER_DAY, 50);
    if (max > 0 && db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'account_registered' AND ts > ?").get(Date.now() - 86_400_000).n >= max) return { error: 'registration_busy', status: 503 };
    const ident = getConfig().identity;
    let user = await ident.createAccount(db, { ...registrationContext, username: `kh_${crypto.randomBytes(5).toString('hex')}`, site: `s_${crypto.randomBytes(5).toString('hex')}`, device: 'plc01', role: 'operator', owner: true });
    if (!user?.id) return { error: user?.error || 'provision_failed', status: user?.status || 500 };
    // mật khẩu ngẫu nhiên không ai biết → để trống: không đăng nhập / xác nhận bằng mật khẩu được
    db.prepare('UPDATE users SET login_password_hash = NULL WHERE id = ?').run(user.id);
    const ready = await ident.activateAccount?.(db, userById(user.id), registrationContext);
    if (ready?.error) { db.prepare('DELETE FROM users WHERE id = ?').run(user.id); return ready; }
    db.prepare('UPDATE users SET setup_complete = 1 WHERE id = ?').run(user.id);
    db.prepare('INSERT INTO login_identities (provider, subject, user_id, hint, created_at) VALUES (?, ?, ?, ?, ?)').run(provider, subject, user.id, hint, Date.now());
    recordPrivacyConsent(db, user.id, { version: consent.version, ip: clientIp(req) });
    audit(db, 'account_registered', { userId: user.id, ip: clientIp(req), detail: provider });
    user = userById(user.id);
    return { user, created: true };
  }

  function session(user, req, method) {
    const why = blocked(user);
    if (why) return { error: why, status: 403 };
    const payload = loginPayload(user, req);
    if (payload.error) return payload;
    const deviceId = String(req.headers['x-device-id'] || '');
    noteLogin(db, user, { deviceId, ip: clientIp(req), method });
    markDeviceTrusted(db, user.id, deviceId);
    audit(db, 'login_ok', { userId: user.id, ip: clientIp(req), detail: method });
    // giữ đăng nhập: mở lại app không phải xin mã mới
    const long = keepSession(db, payload.token, rawSecret());
    return long ? { ...payload, token: long, keep: true } : payload;
  }

  /**
   * Tài khoản RỖNG sinh ra khi lỡ bấm "Đăng nhập bằng Google" trước khi liên kết: do đăng nhập dễ tạo, không mật khẩu / vân tay /
   * Authenticator, không cách đăng nhập nào khác, không gateway, thiết bị hay điểm. Chỉ loại này mới cho chuyển định danh đi.
   */
  function emptyEasyAccount(u, provider) {
    const none = (sql, ...a) => !db.prepare(sql).get(...a);
    return u.username.startsWith('kh_') && u.role === 'operator' && !u.login_password_hash && !u.totp_enabled
      && none('SELECT 1 FROM passkeys WHERE user_id = ?', u.id)
      && none('SELECT 1 FROM login_identities WHERE user_id = ? AND provider != ?', u.id, provider)
      && none('SELECT 1 FROM user_devices WHERE user_id = ?', u.id)
      && none('SELECT 1 FROM hardware_devices WHERE claimed_by = ?', u.id)
      && none("SELECT 1 FROM devices WHERE site = ? AND status = 'active'", u.notify_site)
      && none('SELECT 1 FROM bill_points WHERE user_id = ?', u.id);
  }

  function link(provider, subject, hint, userId, req) {
    const user = userById(userId);
    if (!user || blocked(user)) return { error: 'easy_login_not_allowed', status: 403 };
    const other = linkedUser(provider, subject);
    const taken = other && other.id !== userId;
    if (taken && !emptyEasyAccount(other, provider)) return { error: 'identity_taken', status: 409 };
    db.transaction(() => {
      db.prepare('DELETE FROM login_identities WHERE provider = ? AND user_id = ?').run(provider, userId);
      db.prepare('INSERT OR REPLACE INTO login_identities (provider, subject, user_id, hint, created_at) VALUES (?, ?, ?, ?, ?)').run(provider, subject, userId, hint, Date.now());
      // tài khoản rỗng không còn cách vào: khoá và thu hồi phiên (không xoá)
      if (taken) db.prepare('UPDATE users SET disabled = 1, token_version = token_version + 1 WHERE id = ?').run(other.id);
    })();
    if (taken) audit(db, 'identity_moved', { userId: other.id, ip: clientIp(req), detail: `${provider} -> user ${userId}` });
    audit(db, 'identity_linked', { userId, ip: clientIp(req), detail: provider });
    return { ok: true, linked: provider, username: user.username, ...(taken ? { replacedEmpty: true } : {}) };
  }

  app.get('/api/login/easy/config', (_req, res) => res.json({ telegram: telegramOn(), sms: smsOn(), zalo: smsOn() && Boolean(sms.name?.startsWith('zalo')), google: Boolean(cfg.google), facebook: Boolean(cfg.facebook) && cfg.facebookButton }));

  /* ---------- mã SMS ---------- */
  async function sendCode(rawPhone, purpose, userId, req) {
    if (!smsOn()) return { error: 'sms_login_disabled', status: 503 };
    const phone = normalizePhone(rawPhone);
    if (!phone) return { error: 'phone_invalid', status: 400 };
    const now = Date.now(); const ph = hmac('phone', phone); const ip = hmac('ip', clientIp(req));
    const count = (sql, ...a) => db.prepare(`SELECT COUNT(*) AS n FROM login_code_sends WHERE ${sql}`).get(...a).n;
    db.prepare('DELETE FROM login_code_sends WHERE ts < ?').run(now - 86_400_000);
    if (count('phone_hmac = ? AND ts > ?', ph, now - 60_000)) return { error: 'code_wait', status: 429 };
    if (count('phone_hmac = ? AND ts > ?', ph, now - 3_600_000) >= cfg.perPhoneHour || count('phone_hmac = ?', ph) >= cfg.perPhoneDay || count('ip = ?', ip) >= cfg.perIpDay) return { error: 'code_limit', status: 429 };
    if (count('1 = 1') >= cfg.perDay) return { error: 'sms_busy', status: 503 };
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    db.prepare('INSERT INTO login_code_sends (phone_hmac, ip, ts) VALUES (?, ?, ?)').run(ph, ip, now);
    db.prepare(`INSERT INTO login_codes (phone_hmac, purpose, user_id, code_hmac, expires_at, attempts) VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT(phone_hmac, purpose) DO UPDATE SET user_id = excluded.user_id, code_hmac = excluded.code_hmac, expires_at = excluded.expires_at, attempts = 0`)
      .run(ph, purpose, userId, hmac('code', `${ph}|${code}`), now + CODE_TTL);
    const r = await sms.send({ phone, code, text: cfg.smsTemplate.replace('{code}', code), requestId: `otp-${now}-${ph.slice(0, 16)}` });
    if (r.state === 'rejected') return { error: 'sms_failed', status: 502 };
    return { ok: true, ttlSec: CODE_TTL / 1000 };
  }

  /** Đúng mã → { ph, phone, row }; mã CHƯA bị tiêu (gọi consume khi xong việc). */
  function checkCode(rawPhone, purpose, code) {
    const phone = normalizePhone(rawPhone);
    if (!phone) return { error: 'phone_invalid', status: 400 };
    const ph = hmac('phone', phone);
    const row = db.prepare('SELECT * FROM login_codes WHERE phone_hmac = ? AND purpose = ?').get(ph, purpose);
    if (!row || row.expires_at < Date.now() || row.attempts >= CODE_TRIES) return { error: 'code_expired', status: 401 };
    const given = Buffer.from(hmac('code', `${ph}|${String(code || '').replace(/\D/g, '')}`));
    if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hmac))) {
      db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE phone_hmac = ? AND purpose = ?').run(ph, purpose);
      return { error: 'code_wrong', status: 401 };
    }
    return { ph, phone, row, consume: () => db.prepare('DELETE FROM login_codes WHERE phone_hmac = ? AND purpose = ?').run(ph, purpose) };
  }

  app.post('/api/login/otp/send', authStrict, asyncRoute(async (req, res) => reply(res, await sendCode(req.body?.phone, 'login', null, req))));
  app.post('/api/login/otp/verify', verifyLimit, asyncRoute(async (req, res) => {
    const c = checkCode(req.body?.phone, 'login', req.body?.code);
    if (c.error) return reply(res, c);
    let user = linkedUser('phone', c.ph);
    let created = false;
    if (!user) {
      const r = await createUser('phone', c.ph, c.phone.slice(-3), req);
      if (r.error) return reply(res, r);          // chưa đồng ý thông báo dữ liệu: mã vẫn dùng được cho lần bấm sau
      ({ user, created } = r);
    }
    c.consume();
    const s = session(user, req, 'mã SMS');
    return reply(res, s.error ? s : { ...s, created });
  }));

  app.post('/api/account/identities/phone/send', requireAuth, sensitiveStrict, reauth, asyncRoute(async (req, res) => reply(res, await sendCode(req.body?.phone, `link:${req.user.id}`, req.user.id, req))));
  app.post('/api/account/identities/phone/verify', requireAuth, sensitiveStrict, asyncRoute(async (req, res) => {
    const c = checkCode(req.body?.phone, `link:${req.user.id}`, req.body?.code);
    if (c.error) return reply(res, c);
    const r = link('phone', c.ph, c.phone.slice(-3), req.user.id, req);
    if (!r.error) c.consume();
    return reply(res, r);
  }));
  app.get('/api/account/identities', requireAuth, (req, res) => res.json({
    identities: db.prepare('SELECT provider, hint, created_at AS at FROM login_identities WHERE user_id = ? ORDER BY provider').all(req.user.id),
  }));
  app.post('/api/account/identities/remove', requireAuth, sensitiveStrict, reauth, (req, res) => {
    const left = db.prepare('SELECT COUNT(*) AS n FROM login_identities WHERE user_id = ? AND provider != ?').get(req.user.id, String(req.body?.provider || '')).n;
    const other = req.user.login_password_hash || db.prepare('SELECT 1 FROM passkeys WHERE user_id = ?').get(req.user.id);
    if (!left && !other) return reply(res, { error: 'last_login_method', status: 409 });
    const n = db.prepare('DELETE FROM login_identities WHERE user_id = ? AND provider = ?').run(req.user.id, String(req.body?.provider || '')).changes;
    if (n) audit(db, 'identity_removed', { userId: req.user.id, ip: clientIp(req), detail: String(req.body.provider) });
    return reply(res, { ok: true, removed: n });
  });

  /* ---------- mã qua Telegram ---------- */
  async function telegramRequest(challenge, linkUserId, req) {
    if (!telegramOn()) return { error: 'telegram_login_disabled', status: 503 };
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(challenge || ''))) return { error: 'bad_request', status: 400 };
    if (!telegram.username) {
      const me = await telegram.call('getMe');
      telegram.username = me.state === 'accepted' ? me.result?.username || '' : '';
      if (!telegram.username) return { error: 'telegram_unreachable', status: 502 };
    }
    const token = rand(18); const now = Date.now();
    db.prepare('DELETE FROM login_telegram WHERE expires_at < ? OR challenge = ?').run(now, challenge);
    if (db.prepare('SELECT COUNT(*) AS n FROM login_telegram').get().n > 5000) return { error: 'login_busy', status: 503 };
    db.prepare('INSERT INTO login_telegram (token_hash, challenge, link_user_id, expires_at) VALUES (?, ?, ?, ?)').run(sha(token), challenge, linkUserId, now + TG_TTL);
    return { ok: true, url: `https://t.me/${telegram.username}?start=${TG_START_PREFIX}${token}`, ttlSec: TG_TTL / 1000 };
  }

  /** Người dùng bấm START trên bot (chat riêng): gắn chat vào yêu cầu và trả về tin nhắn chứa mã. */
  function telegramStart(chatId, payload, now = Date.now()) {
    const expired = { text: 'Đường đăng nhập đã hết hạn. Quay lại trang đăng nhập và bấm "Đăng nhập bằng Telegram" lần nữa.' };
    if (!telegramOn()) return expired;
    const key = sha(String(payload).slice(TG_START_PREFIX.length));
    const row = db.prepare('SELECT * FROM login_telegram WHERE token_hash = ? AND expires_at > ?').get(key, now);
    if (!row) return expired;
    const subject = hmac('telegram', chatId);
    if ((row.subject && row.subject !== subject) || row.sends >= TG_SENDS) return expired;
    const target = row.link_user_id ? userById(row.link_user_id) : null;
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    // gửi lại mã KHÔNG xoá số lần nhập sai
    db.prepare('UPDATE login_telegram SET subject = ?, code_hmac = ?, sends = sends + 1 WHERE token_hash = ?').run(subject, hmac('tgcode', `${key}|${code}`), key);
    const what = target ? `Mã LIÊN KẾT Telegram này với tài khoản "${String(target.username).replace(/[<>&]/g, '')}"` : 'Mã đăng nhập';
    return {
      text: `${what}: <code>${code}</code>\n\nNhập mã vào trang bạn vừa mở (hết hạn sau vài phút).\n⚠ KHÔNG đưa mã này cho ai. Nếu bạn không tự bấm đăng nhập, hãy bỏ qua tin này.`,
      extra: { parse_mode: 'HTML' },
    };
  }

  app.post('/api/login/telegram/start', authStrict, asyncRoute(async (req, res) => reply(res, await telegramRequest(req.body?.challenge, null, req))));
  app.post('/api/account/identities/telegram/start', requireAuth, sensitiveStrict, reauth, asyncRoute(async (req, res) => reply(res, await telegramRequest(req.body?.challenge, req.user.id, req))));
  app.post('/api/login/telegram/verify', verifyLimit, asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM login_telegram WHERE challenge = ? AND expires_at > ?').get(sha(req.body?.secret || ''), Date.now());
    if (!telegramOn() || !row || row.attempts >= CODE_TRIES) return reply(res, { error: 'telegram_expired', status: 401 });
    if (!row.subject) return reply(res, { error: 'telegram_not_started', status: 409 });
    const given = Buffer.from(hmac('tgcode', `${row.token_hash}|${String(req.body?.code || '').replace(/\D/g, '')}`));
    if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hmac))) {
      db.prepare('UPDATE login_telegram SET attempts = attempts + 1 WHERE token_hash = ?').run(row.token_hash);
      return reply(res, { error: 'code_wrong', status: 401 });
    }
    const done = () => db.prepare('DELETE FROM login_telegram WHERE token_hash = ?').run(row.token_hash);
    if (row.link_user_id) { const r = link('telegram', row.subject, '', row.link_user_id, req); done(); return reply(res, r); }
    let user = linkedUser('telegram', row.subject);
    let created = false;
    if (!user) {
      const r = await createUser('telegram', row.subject, '', req);
      if (r.error) return reply(res, r);          // chưa đồng ý thông báo dữ liệu: mã vẫn dùng được cho lần bấm sau
      ({ user, created } = r);
    }
    done();
    const s = session(user, req, 'Telegram');
    return reply(res, s.error ? s : { ...s, created });
  }));

  /* ---------- Google / Facebook ---------- */
  const redirectUri = (p) => `${cfg.publicUrl}/api/login/oauth/${p}/callback`;

  function authorizeUrl(provider, challenge, linkUserId) {
    if (!OAUTH.includes(provider) || !cfg[provider]) return { error: 'provider_disabled', status: 404 };
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(challenge || ''))) return { error: 'bad_request', status: 400 };
    const state = rand(); const verifier = rand(32); const nonce = rand(16); const now = Date.now();
    db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(now);
    if (db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n > 5000) return { error: 'login_busy', status: 503 };
    db.prepare('INSERT INTO oauth_states (state_hash, provider, challenge, verifier, nonce, link_user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha(state), provider, challenge, verifier, nonce, linkUserId, now + STATE_TTL);
    const q = new URLSearchParams({ client_id: cfg[provider].id, redirect_uri: redirectUri(provider), response_type: 'code', state });
    if (provider === 'google') { q.set('scope', 'openid'); q.set('nonce', nonce); q.set('code_challenge', sha(verifier)); q.set('code_challenge_method', 'S256'); q.set('prompt', 'select_account'); }
    return { url: provider === 'google' ? `https://accounts.google.com/o/oauth2/v2/auth?${q}` : `https://www.facebook.com/${cfg.facebook.version}/dialog/oauth?${q}` };
  }

  async function getJson(url, opts = {}) {
    const res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(10_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) throw new Error(`oauth_http_${res.status}`);
    return body;
  }

  /** Đổi code lấy mã định danh người dùng ở nhà cung cấp. */
  async function subjectOf(provider, code, row) {
    const p = cfg[provider];
    if (provider === 'google') {
      const tok = await getJson('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams({ code, client_id: p.id, client_secret: p.secret, redirect_uri: redirectUri(provider), grant_type: 'authorization_code', code_verifier: row.verifier })) });
      // id_token nhận THẲNG từ máy chủ Google qua TLS (không qua trình duyệt) → kiểm iss/aud/exp/nonce là đủ (OpenID Connect §3.1.3.7)
      const c = JSON.parse(Buffer.from(String(tok.id_token || '').split('.')[1] || '', 'base64url').toString() || 'null');
      if (!c?.sub || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || c.aud !== p.id || c.nonce !== row.nonce || !(c.exp * 1000 > Date.now())) throw new Error('id_token_invalid');
      return String(c.sub);
    }
    const base = `https://graph.facebook.com/${p.version}`;
    const tok = await getJson(`${base}/oauth/access_token?${new URLSearchParams({ client_id: p.id, client_secret: p.secret, redirect_uri: redirectUri(provider), code })}`);
    const proof = crypto.createHmac('sha256', p.secret).update(String(tok.access_token)).digest('hex');
    const me = await getJson(`${base}/me?${new URLSearchParams({ fields: 'id', access_token: tok.access_token, appsecret_proof: proof })}`);
    if (!me.id) throw new Error('no_subject');
    return String(me.id);
  }

  app.get('/api/login/oauth/:provider/start', authStrict, (req, res) => {
    const r = authorizeUrl(req.params.provider, req.query.challenge, null);
    if (r.error) return res.redirect(302, `/login.html#oauth_error=${r.error}`);
    return res.redirect(302, r.url);
  });
  app.post('/api/account/identities/oauth/start', requireAuth, sensitiveStrict, reauth, (req, res) => reply(res, authorizeUrl(String(req.body?.provider || ''), req.body?.challenge, req.user.id)));

  app.get('/api/login/oauth/:provider/callback', asyncRoute(async (req, res) => {
    const provider = req.params.provider;
    const key = sha(req.query.state || '');
    const row = db.prepare('SELECT * FROM oauth_states WHERE state_hash = ? AND provider = ? AND expires_at > ? AND ticket_hash IS NULL').get(key, provider, Date.now());
    const page = row?.link_user_id ? '/index.html' : '/login.html';   // liên kết: quay lại app (plan.js hoàn tất)
    const fail = (code) => res.redirect(302, `${page}#oauth_error=${code}`);
    if (!row || !OAUTH.includes(provider) || !cfg[provider]) return fail('oauth_expired');
    if (!req.query.code) { db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(key); return fail('oauth_cancelled'); }
    let subject;
    try { subject = await subjectOf(provider, String(req.query.code), row); } catch (e) {
      console.error('[easy-login]', provider, e.message);
      db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(key);
      return fail('oauth_failed');
    }
    const ticket = rand();
    db.prepare('UPDATE oauth_states SET subject = ?, ticket_hash = ?, expires_at = ? WHERE state_hash = ?').run(subject, sha(ticket), Date.now() + STATE_TTL, key);
    return res.redirect(302, `${page}#oauth=${ticket}`);
  }));

  app.post('/api/login/oauth/finish', verifyLimit, asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM oauth_states WHERE ticket_hash = ? AND expires_at > ?').get(sha(req.body?.ticket || ''), Date.now());
    if (!row || sha(req.body?.secret || '') !== row.challenge) return reply(res, { error: 'oauth_expired', status: 401 });
    const done = () => db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(row.state_hash);
    if (row.link_user_id) { const r = link(row.provider, row.subject, '', row.link_user_id, req); done(); return reply(res, r); }
    let user = linkedUser(row.provider, row.subject);
    let created = false;
    if (!user) {
      const r = await createUser(row.provider, row.subject, '', req);
      if (r.error) return reply(res, r);          // giữ vé để người dùng đồng ý rồi bấm tiếp
      ({ user, created } = r);
    }
    done();
    const s = session(user, req, row.provider === 'google' ? 'Google' : 'Facebook');
    return reply(res, s.error ? s : { ...s, created });
  }));

  return { telegramStart };
}
