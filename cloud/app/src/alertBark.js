/**
 * BARK (app iPhone miễn phí, mã nguồn mở) — đánh thức ban đêm, docs/ALERT-CALL-SMS.md §Bark.
 *
 *  - Người dùng tự cài Bark rồi dán khoá (hoặc đường dẫn thử trong app) trên webapp. Server chỉ giữ khoá ở dạng mã hoá.
 *  - Cảnh báo khẩn gửi level=critical (kêu cả khi gạt im lặng / Không làm phiền) + call=1 (chuông lặp 30 giây).
 *  - Chỉ gửi tới MỘT máy chủ Bark đã cấu hình: đường dẫn người dùng dán tới máy khác bị từ chối (server không gọi địa chỉ tự do).
 */
const DEFAULT_SERVER = 'https://api.day.app';
const KEY_RE = /^[A-Za-z0-9_-]{10,64}$/;

/** null = tắt (ALERT_BARK khác "on"). Lỗi trả về không bao giờ chứa khoá. */
export function loadBark(env = process.env, fetchImpl = fetch) {
  if (String(env.ALERT_BARK || '').toLowerCase() !== 'on') return null;
  const server = String(env.ALERT_BARK_SERVER || DEFAULT_SERVER).replace(/\/+$/, '');
  if (!/^https:\/\/[^/?#]+(\/[^?#]*)?$/.test(server)) return null;
  return {
    name: 'bark',
    server,
    async send(key, { title, body, critical = false, group, url } = {}) {
      try {
        const res = await fetchImpl(`${server}/push`, {
          method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ device_key: key, title, body, group, url, ...(critical ? { level: 'critical', call: '1' } : { level: 'active' }) }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.code === 200) return { state: 'accepted' };
        return { state: res.status >= 400 && res.status < 500 ? 'rejected' : 'unknown', status: res.status, error: `http_${res.status}` };
      } catch (e) { return { state: 'unknown', error: e?.name || 'error' }; }
    },
  };
}

/** Khoá trần, hoặc đường dẫn app Bark đưa ra (https://api.day.app/<khoá>/…) của đúng máy chủ đã cấu hình. */
export function parseBarkKey(input, server = DEFAULT_SERVER) {
  const text = String(input ?? '').trim();
  if (KEY_RE.test(text)) return { key: text };
  let url;
  try { url = new URL(text); } catch { return { error: 'bark_key_invalid' }; }
  const base = new URL(server);
  if (url.host !== base.host) return { error: 'bark_other_server' };
  const prefix = base.pathname.replace(/\/+$/, '');
  const key = url.pathname.slice(prefix.length).split('/')[1] || '';
  return KEY_RE.test(key) ? { key } : { error: 'bark_key_invalid' };
}

export function initBarkTables(db) {
  db.exec('CREATE TABLE IF NOT EXISTS alert_bark (user_id INTEGER PRIMARY KEY, key_enc TEXT NOT NULL, linked_at INTEGER NOT NULL, consent_version TEXT NOT NULL)');
}

/** crypt: {seal, unseal}; bark: loadBark() hoặc null. */
export function createAlertBark(db, { bark, crypt, consentVersion, secretOk, openUrl }) {
  function keyOf(userId) {
    if (!bark) return null;
    const row = db.prepare('SELECT key_enc FROM alert_bark WHERE user_id = ?').get(userId);
    return (row && crypt.unseal(row.key_enc)) || null;
  }
  const status = (userId) => (bark ? { linked: Boolean(keyOf(userId)) } : null);
  const failed = (r) => (r.state === 'rejected' ? { error: 'bark_key_invalid', status: 400 } : { error: 'bark_unreachable', status: 502 });

  /** Gửi một tin thường để chắc khoá đúng rồi mới lưu. */
  async function link(userId, { key, consent } = {}, now = Date.now()) {
    if (!bark) return { error: 'bark_disabled', status: 503 };
    if (!secretOk()) return { error: 'alerting_disabled', status: 503 };
    if (consent !== true) return { error: 'consent_required', status: 400 };
    const parsed = parseBarkKey(key, bark.server);
    if (parsed.error) return { error: parsed.error, status: 400 };
    const r = await bark.send(parsed.key, { title: 'Đã liên kết cảnh báo', body: 'Điện thoại này sẽ nhận cảnh báo. Bấm "Thử chuông khẩn" trên app để nghe thử.', group: 'plciot', url: openUrl });
    if (r.state !== 'accepted') return failed(r);
    db.prepare('INSERT OR REPLACE INTO alert_bark (user_id, key_enc, linked_at, consent_version) VALUES (?, ?, ?, ?)').run(userId, crypt.seal(parsed.key), now, consentVersion);
    return { ok: true };
  }
  /** Chuông khẩn tới máy của chính mình. */
  async function test(userId) {
    const key = keyOf(userId);
    if (!key) return { error: 'bark_not_linked', status: 409 };
    const r = await bark.send(key, { title: '🔴 THỬ CHUÔNG KHẨN', body: 'Đây là tin thử, không phải sự cố.', critical: true, group: 'plciot', url: openUrl });
    return r.state === 'accepted' ? { ok: true } : failed(r);
  }
  function unlink(userId) {
    db.prepare('DELETE FROM alert_bark WHERE user_id = ?').run(userId);
    return { ok: true };
  }
  return { keyOf, status, link, test, unlink };
}
