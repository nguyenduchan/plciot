/**
 * BOT TELEGRAM của cảnh báo — docs/ALERT-CALL-SMS.md §Telegram.
 *
 *  - Liên kết bắt đầu từ webapp (đã đăng nhập) bằng đường t.me/<bot>?start=<mã dùng một lần>. Bot nói rõ đang liên kết với tài khoản nào,
 *    rồi xin chia sẻ SĐT. Chỉ nhận danh thiếp CỦA CHÍNH người gửi, trong chat riêng, và số phải TRÙNG số đã lưu trong cài đặt cảnh báo.
 *    Khớp thì số được coi là đã xác nhận (Telegram đã xác minh số) và cảnh báo gửi thêm qua Telegram, miễn phí.
 *  - Không có mã từ webapp thì không gắn gì: tự chia sẻ số cho bot không đủ (người khác có thể đã khai số của bạn).
 *  - Tin cảnh báo khẩn kèm nút "Đã nhận".
 *  - Nhận tin bằng long polling: một token chỉ được MỘT tiến trình gọi getUpdates (bot dùng chung nơi khác → TELEGRAM_BOT_POLLING=false).
 */
import crypto from 'node:crypto';

const LINK_TTL = 10 * 60_000;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Bot API. null = chưa đặt token. Lỗi trả về không bao giờ chứa URL (URL có token). */
export function loadTelegram(env = process.env, fetchImpl = fetch) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return null;
  async function call(method, body = {}, timeoutMs = 15_000) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      if (data?.ok) return { state: 'accepted', result: data.result };
      return { state: res.status >= 400 && res.status < 500 ? 'rejected' : 'unknown', status: res.status, error: String(data?.description || `http_${res.status}`).slice(0, 120) };
    } catch (e) { return { state: 'unknown', error: e?.name || 'error' }; }
  }
  return {
    name: 'telegram',
    username: String(env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, ''),
    polling: String(env.TELEGRAM_BOT_POLLING || '').toLowerCase() !== 'false',
    call,
    async send(chatId, text, extra = {}) {
      const r = await call('sendMessage', { chat_id: chatId, text, ...extra });
      return r.state === 'accepted' ? { state: 'accepted', ref: String(r.result?.message_id || '') } : r;
    },
  };
}

export function initTelegramTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_telegram (
      user_id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, phone_hmac TEXT NOT NULL, linked_at INTEGER NOT NULL, consent_version TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_telegram_chat ON alert_telegram (chat_id);
    CREATE TABLE IF NOT EXISTS alert_telegram_links (
      user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL, chat_id TEXT, expires_at INTEGER NOT NULL
    );
  `);
}

/** people: createAlertPeople(); ack(userId, eventId) → {ok}|{error}; bot: loadTelegram() hoặc null. */
export function createAlertTelegram(db, { bot, people, ack, consentVersion, log = console }) {
  const mine = (userId) => db.prepare('SELECT * FROM alert_telegram WHERE user_id = ?').get(userId);
  /** Chat đang nhận của tài khoản; đổi / xoá số thì liên kết cũ hết hiệu lực. */
  function chatOf(userId) {
    const row = mine(userId);
    return row && people.phoneKey(userId) === row.phone_hmac ? row.chat_id : null;
  }
  let login = null;   // đăng nhập bằng mã qua Telegram (easyLogin.js) dùng chung bot
  const setLoginHandler = (prefix, handle) => { login = { prefix, handle }; };
  const status = (userId) => (bot ? { linked: Boolean(chatOf(userId)), bot: bot.username } : null);

  function unlink(userId) {
    db.prepare('DELETE FROM alert_telegram_links WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM alert_telegram WHERE user_id = ?').run(userId);
    return { ok: true };
  }

  async function identify() {
    if (bot && !bot.username) {
      const r = await bot.call('getMe');
      if (r.state === 'accepted') bot.username = r.result?.username || '';
    }
    return bot?.username || '';
  }

  /** Webapp xin đường liên kết cho tài khoản đang đăng nhập. */
  async function startLink(userId, { consent } = {}, now = Date.now()) {
    if (!bot) return { error: 'telegram_disabled', status: 503 };
    if (!people.phoneKey(userId)) return { error: 'phone_missing', status: 409 };
    if (consent !== true) return { error: 'consent_required', status: 400 };
    const name = await identify();
    if (!name) return { error: 'telegram_unreachable', status: 502 };
    const token = crypto.randomBytes(18).toString('base64url');
    db.prepare('INSERT OR REPLACE INTO alert_telegram_links (user_id, token_hash, chat_id, expires_at) VALUES (?, ?, NULL, ?)').run(userId, sha256(token), now + LINK_TTL);
    return { ok: true, url: `https://t.me/${name}?start=${token}`, ttlSec: LINK_TTL / 1000 };
  }

  const say = (chatId, text, extra) => bot.send(chatId, text, extra);
  const done = { reply_markup: { remove_keyboard: true } };

  async function onStart(chatId, token, now) {
    if (login && token.startsWith(login.prefix)) { const m = login.handle(chatId, token, now); return say(chatId, m.text, m.extra); }
    const link = token && db.prepare('SELECT l.user_id, u.username FROM alert_telegram_links l JOIN users u ON u.id = l.user_id AND u.disabled = 0 WHERE l.token_hash = ? AND l.expires_at > ?').get(sha256(token), now);
    if (!link) return say(chatId, 'Để nhận cảnh báo ở đây: mở app giám sát → Cài đặt → Cảnh báo → lưu số của bạn → "Liên kết Telegram", rồi mở đường liên kết đó (hiệu lực 10 phút).');
    db.prepare('UPDATE alert_telegram_links SET chat_id = NULL WHERE chat_id = ?').run(chatId);
    db.prepare('UPDATE alert_telegram_links SET chat_id = ? WHERE user_id = ?').run(chatId, link.user_id);
    return say(chatId, `Liên kết Telegram này với tài khoản "${link.username}".\nChỉ tiếp tục nếu đó là tài khoản CỦA BẠN. Bấm nút dưới để chia sẻ số điện thoại; số phải trùng số đã lưu trong cài đặt cảnh báo.`,
      { reply_markup: { keyboard: [[{ text: '📱 Chia sẻ số điện thoại của tôi', request_contact: true }]], one_time_keyboard: true, resize_keyboard: true } });
  }

  async function onContact(chatId, message, now) {
    if (message.contact.user_id !== message.from?.id) return say(chatId, 'Hãy bấm nút để chia sẻ số của chính bạn.');
    const link = db.prepare('SELECT user_id FROM alert_telegram_links WHERE chat_id = ? AND expires_at > ?').get(chatId, now);
    if (!link) return say(chatId, 'Đường liên kết đã hết hạn. Mở app giám sát → Cài đặt → Cảnh báo → "Liên kết Telegram".', done);
    // Telegram gửi dạng 84…, có hoặc không có "+": normalizePhone nhận cả hai
    if (!people.isMyPhone(link.user_id, message.contact.phone_number)) return say(chatId, 'Số Telegram này KHÔNG trùng số đã lưu trong cài đặt cảnh báo. Sửa số trên app rồi liên kết lại.', done);
    people.markVerified(link.user_id, now);
    const hmac = people.phoneKey(link.user_id);
    db.transaction(() => {
      db.prepare('DELETE FROM alert_telegram WHERE chat_id = ? OR phone_hmac = ?').run(chatId, hmac);
      db.prepare('INSERT OR REPLACE INTO alert_telegram (user_id, chat_id, phone_hmac, linked_at, consent_version) VALUES (?, ?, ?, ?, ?)').run(link.user_id, chatId, hmac, now, consentVersion);
      db.prepare('DELETE FROM alert_telegram_links WHERE user_id = ?').run(link.user_id);
    })();
    return say(chatId, '✅ Đã liên kết và xác nhận số. Cảnh báo sẽ gửi tới đây. Gõ /stop để thôi nhận qua Telegram.', done);
  }

  async function onButton(q, now) {
    const chatId = String(q.message?.chat?.id || '');
    const m = /^ack:(\d{1,15})$/.exec(String(q.data || ''));
    const users = m ? db.prepare('SELECT user_id FROM alert_telegram WHERE chat_id = ?').all(chatId).filter((r) => chatOf(r.user_id) === chatId) : [];
    const r = users.length ? ack(users[0].user_id, Number(m[1]), now) : { error: 'forbidden' };
    const text = r.ok ? 'Đã ghi nhận. Xin cảm ơn.' : r.error === 'not_open' ? 'Cảnh báo này đã đóng.' : 'Bạn không có quyền xác nhận cảnh báo này.';
    await bot.call('answerCallbackQuery', { callback_query_id: q.id, text });
  }

  async function handleUpdate(update, now = Date.now()) {
    if (!bot) return;
    if (update.callback_query) { await onButton(update.callback_query, now); return; }
    const message = update.message;
    if (message?.chat?.type !== 'private') return;
    const chatId = String(message.chat.id);
    if (message.contact) { await onContact(chatId, message, now); return; }
    const [command, arg = ''] = String(message.text || '').trim().split(/\s+/);
    if (command === '/start') await onStart(chatId, arg, now);
    else if (command === '/stop') {
      const n = db.prepare('DELETE FROM alert_telegram WHERE chat_id = ?').run(chatId).changes;
      await say(chatId, n ? 'Đã thôi gửi cảnh báo qua Telegram.' : 'Telegram này chưa liên kết.', done);
    }
  }

  /** Long polling cho tới khi gọi hàm trả về. */
  function startPolling() {
    if (!bot?.polling) return () => {};
    let stopped = false;
    const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
    (async () => {
      await identify();
      let offset = 0;
      while (!stopped) {
        const r = await bot.call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 60_000);
        if (r.state !== 'accepted') {
          log.error(`[telegram] getUpdates: ${r.status || ''} ${r.error || ''}${r.status === 409 ? ' (một nơi khác đang dùng cùng token)' : ''}`);
          await pause(r.status === 409 || r.status === 401 ? 60_000 : 5_000);
          continue;
        }
        for (const u of r.result || []) {
          offset = u.update_id + 1;
          try { await handleUpdate(u); } catch (e) { log.error(`[telegram] update: ${e?.message || e}`); }
        }
      }
    })();
    return () => { stopped = true; };
  }

  return { bot, chatOf, status, startLink, unlink, handleUpdate, startPolling, setLoginHandler };
}
