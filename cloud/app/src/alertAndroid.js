/**
 * APP ANDROID riêng (android/) — tin cảnh báo + chuông báo thức kiểu cuộc gọi, docs/ALERTS.md §App Android.
 *
 *  - Đẩy qua Firebase Cloud Messaging (HTTP v1). Khoá tài khoản dịch vụ nằm TRÊN VPS (data/fcm-sa.json), không vào repo. Không có tệp = kênh tắt.
 *  - Liên kết: người dùng đã đăng nhập webapp lấy mã dùng một lần (10 phút) → mở app bằng plciot://link → app đổi mã lấy khoá thiết bị.
 *  - Server chỉ giữ token đẩy ở dạng mã hoá và hash của khoá thiết bị.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const CODE_TTL_MS = 600_000;
const PUSH_RE = /^[A-Za-z0-9_:.-]{20,4096}$/;

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** null = chưa có khoá Firebase (hoặc ALERT_ANDROID=off). Lỗi trả về không chứa token / khoá. */
export function loadAndroid(env = process.env, fetchImpl = fetch, account = null) {
  if (String(env.ALERT_ANDROID || '').toLowerCase() === 'off') return null;
  let sa = account;
  if (!sa) {
    try { sa = JSON.parse(fs.readFileSync(env.ALERT_FCM_FILE || '/app/data/fcm-sa.json', 'utf8')); } catch { return null; }
  }
  if (!sa?.project_id || !sa.client_email || !sa.private_key) return null;
  let access = null;   // { value, until }
  async function accessToken(now) {
    if (access && access.until > now) return access.value;
    const iat = Math.floor(now / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
    const jwt = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key).toString('base64url')}`;
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) throw new Error(`auth_${res.status}`);
    access = { value: data.access_token, until: now + (Number(data.expires_in) || 3600) * 1000 - 60_000 };
    return access.value;
  }
  return {
    name: 'android',
    /** data: chỉ chuỗi. Tin chỉ-dữ-liệu ưu tiên cao để app tự dựng chuông kể cả khi đang tắt màn hình. */
    async send(push, data, now = Date.now()) {
      try {
        const res = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken(now)}` },
          body: JSON.stringify({ message: { token: push, data, android: { priority: 'HIGH', ttl: '600s' } } }),
        });
        if (res.ok) return { state: 'accepted' };
        if (res.status === 401) access = null;
        const detail = await res.json().catch(() => null);
        const gone = res.status === 404 || Boolean(detail?.error?.details?.some((d) => d.errorCode === 'UNREGISTERED'));
        return { state: res.status >= 400 && res.status < 500 && res.status !== 401 ? 'rejected' : 'unknown', status: res.status, gone, error: `http_${res.status}` };
      } catch (e) { return { state: 'unknown', error: /^auth_\d+$/.test(e?.message) ? e.message : e?.name || 'error' }; }
    },
  };
}

export function initAndroidTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_android (user_id INTEGER PRIMARY KEY, push_enc TEXT NOT NULL, key_hash TEXT NOT NULL, device TEXT NOT NULL,
      linked_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, consent_version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS alert_android_codes (user_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, consent_version TEXT NOT NULL);
  `);
  const have = new Set(db.prepare('PRAGMA table_info(alert_android)').all().map((c) => c.name));
  // beat_at: lần cuối app tự báo còn liên lạc (NULL = app bản cũ, không theo dõi); silent_at: đã báo mất liên lạc
  for (const c of ['beat_at', 'silent_at']) if (!have.has(c)) db.exec(`ALTER TABLE alert_android ADD COLUMN ${c} INTEGER`);
}

/** crypt: {seal, unseal}; android: loadAndroid() hoặc null. Mỗi tài khoản một điện thoại (liên kết máy mới thay máy cũ). */
export function createAlertAndroid(db, { android, crypt, consentVersion, secretOk, publicUrl }) {
  const enabledUser = (userId) => db.prepare('SELECT 1 FROM users WHERE id = ? AND disabled = 0').get(userId);
  function pushOf(userId) {
    if (!android) return null;
    const row = db.prepare('SELECT push_enc FROM alert_android WHERE user_id = ?').get(userId);
    return (row && crypt.unseal(row.push_enc)) || null;
  }
  const byKey = (key) => (typeof key === 'string' && key ? db.prepare('SELECT * FROM alert_android WHERE key_hash = ?').get(sha(key)) : null);
  function status(userId) {
    if (!android) return null;
    const row = db.prepare('SELECT device, linked_at, seen_at FROM alert_android WHERE user_id = ?').get(userId);
    return row && pushOf(userId) ? { linked: true, device: row.device, linkedAt: row.linked_at, seenAt: row.seen_at } : { linked: false };
  }
  function code(userId, { consent } = {}, now = Date.now()) {
    if (!android) return { error: 'android_disabled', status: 503 };
    if (!secretOk()) return { error: 'alerting_disabled', status: 503 };
    if (consent !== true) return { error: 'consent_required', status: 400 };
    const value = crypto.randomBytes(18).toString('base64url');
    db.prepare('INSERT OR REPLACE INTO alert_android_codes (user_id, code_hash, expires_at, consent_version) VALUES (?, ?, ?, ?)').run(userId, sha(value), now + CODE_TTL_MS, consentVersion);
    return { ok: true, link: `plciot://link?code=${value}&server=${encodeURIComponent(publicUrl)}`, ttlSec: CODE_TTL_MS / 1000 };
  }
  /** App đổi mã dùng một lần lấy khoá thiết bị. */
  function register({ code: value, push, device } = {}, now = Date.now()) {
    if (!android) return { error: 'android_disabled', status: 503 };
    if (typeof push !== 'string' || !PUSH_RE.test(push)) return { error: 'push_invalid', status: 400 };
    const row = typeof value === 'string' ? db.prepare('SELECT * FROM alert_android_codes WHERE code_hash = ?').get(sha(value)) : null;
    if (!row || row.expires_at < now || !enabledUser(row.user_id)) return { error: 'code_invalid', status: 400 };
    db.prepare('DELETE FROM alert_android_codes WHERE user_id = ?').run(row.user_id);
    const key = crypto.randomBytes(32).toString('base64url');
    const name = String(device || 'Android').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) || 'Android';
    db.prepare('INSERT OR REPLACE INTO alert_android (user_id, push_enc, key_hash, device, linked_at, seen_at, consent_version) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.user_id, crypt.seal(push), sha(key), name, now, now, row.consent_version);
    return { ok: true, key, userId: row.user_id, account: db.prepare('SELECT username FROM users WHERE id = ?').get(row.user_id).username };
  }
  /** Firebase đổi token, hoặc app báo còn sống. */
  function refresh({ key, push, beat } = {}, now = Date.now()) {
    const row = byKey(key);
    if (!row) return { error: 'not_linked', status: 401 };
    if (push !== undefined && (typeof push !== 'string' || !PUSH_RE.test(push))) return { error: 'push_invalid', status: 400 };
    db.prepare('UPDATE alert_android SET push_enc = ?, seen_at = ? WHERE user_id = ?').run(push === undefined ? row.push_enc : crypt.seal(push), now, row.user_id);
    if (beat === true) db.prepare('UPDATE alert_android SET beat_at = ?, silent_at = NULL WHERE user_id = ?').run(now, row.user_id);
    return { ok: true };
  }
  /** Máy vừa im quá lâu; mỗi đợt im chỉ trả một lần. */
  function takeSilent(now, quietMs) {
    const rows = db.prepare(`SELECT a.user_id AS userId, a.device AS phone, u.username FROM alert_android a JOIN users u ON u.id = a.user_id AND u.disabled = 0
      WHERE a.beat_at IS NOT NULL AND a.silent_at IS NULL AND a.beat_at < ?`).all(now - quietMs);
    for (const r of rows) db.prepare('UPDATE alert_android SET silent_at = ? WHERE user_id = ?').run(now, r.userId);
    return rows;
  }
  async function test(userId) {
    const push = pushOf(userId);
    if (!push) return { error: 'android_not_linked', status: 409 };
    const r = await android.send(push, { type: 'alert', title: '🔴 THỬ CHUÔNG KHẨN', body: 'Đây là tin thử, không phải sự cố.', urgent: '1', canAck: '0', ref: '', url: `${publicUrl}/#set` });
    if (r.gone) unlink(userId);
    return r.state === 'accepted' ? { ok: true } : { error: r.gone ? 'android_not_linked' : 'android_unreachable', status: r.gone ? 409 : 502 };
  }
  /** Nút "thử chuông gửi từ máy chủ" trong app: chỉ gửi được tới chính máy giữ khoá, cách nhau tối thiểu 10 giây. */
  const tried = new Map();
  async function testByKey(key, now = Date.now()) {
    const row = byKey(key);
    if (!row) return { error: 'not_linked', status: 401 };
    if (now - (tried.get(row.user_id) || 0) < 10_000) return { error: 'too_soon', status: 429 };
    tried.set(row.user_id, now);
    return test(row.user_id);
  }
  function unlink(userId) {
    db.prepare('DELETE FROM alert_android WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM alert_android_codes WHERE user_id = ?').run(userId);
    return { ok: true };
  }
  const unlinkByKey = (key) => { const row = byKey(key); return row ? unlink(row.user_id) : { error: 'not_linked', status: 401 }; };
  return { pushOf, status, code, register, refresh, test, testByKey, unlink, unlinkByKey, byKey, takeSilent };
}
