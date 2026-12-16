/**
 * Cảnh báo → Web Push. Server KHÔNG tính toán cảnh báo dữ liệu: gateway tự so ngưỡng low/high và gửi sự kiện
 * `gw/<mqttId>/alert`; server chỉ lưu sự kiện vào DB (mqttIngest) và chuyển tiếp đúng các tài khoản của gateway đó.
 * Riêng trạng thái gateway (offline / plc_fault / fault) vẫn do server báo vì gateway mất kết nối thì không tự gửi được.
 */
import { pushToGatewayUsers, appLink } from './webPush.js';
import { pushTitle } from './alertFormat.js';

const COOLDOWN_MS = Number(process.env.PUSH_COOLDOWN_SEC || 300) * 1000;
const lastSent = new Map();    // key → ts

function cooled(key, now) {
  if (now - (lastSent.get(key) || 0) < COOLDOWN_MS) return false;
  lastSent.set(key, now);
  if (lastSent.size > 20000) lastSent.clear();
  return true;
}

/** Payload sự kiện từ gateway: {"schema":1,"k":"tank1.level","lv":"low|high","v":12.3,"txt":"…"}. Trả về văn bản hoặc null nếu sai dạng. */
export function parseGatewayAlert(text) {
  let a;
  try { a = JSON.parse(text); } catch { return null; }
  if (!a || typeof a !== 'object') return null;
  const txt = typeof a.txt === 'string' ? a.txt.trim().slice(0, 300) : '';
  if (!txt) return null;
  return { key: String(a.k || '').slice(0, 80), level: a.lv === 'low' ? 'low' : 'high', value: Number(a.v), text: txt };
}

/** Chuyển tiếp cảnh báo của gateway tới các tài khoản đang xem gateway đó (không tính toán gì thêm). */
export function forwardGatewayAlert(db, { site, device, alert, grade = 'normal', eventId = 0 }) {
  // k = "sec.*": cảnh báo BẢO MẬT của gateway (ghép PC lạ, nạp firmware chưa duyệt/sai chữ ký, tự quay về bản cũ, chế độ an toàn…)
  const sec = String(alert.key || '').startsWith('sec.');
  pushToGatewayUsers(db, site, device, { t: pushTitle(grade, sec ? 'Bảo mật gateway' : 'Thiết bị'), b: sec ? `${site}/${device}: ${alert.text}` : alert.text, tag: `${site}/${device}/${alert.key || 'alert'}`, url: eventId ? appLink('msg', eventId) : appLink('alm', site, device) })
    .catch((e) => console.error('push alert', e.message));
}

const STATUS_TEXT = {
  offline: 'Gateway mất kết nối',
  plc_fault: 'Lỗi kết nối PLC',
  fault: 'Gateway báo lỗi',
};

/**
 * "offline" CHỜ OFFLINE_DELAY_MS rồi mới đẩy, có lại trước đó thì thôi (docs/KEEPALIVE.md): 30 ngày đo được 258 lần rớt, nửa số dưới 8 s,
 * 95% dưới ~65 s — board nối lại sau 0–30 s chờ ngẫu nhiên + mở đường 4G + bắt tay TLS (~50 s xấu nhất, thêm một lần thử hỏng ~75 s).
 * 90 s bỏ ~95% báo giả mà mất kết nối thật chỉ báo trễ 90 s (Telegram / app vẫn theo ngưỡng 5 phút chủ trạm đặt — alertCalls.js).
 */
const OFFLINE_DELAY_MS = Number(process.env.PUSH_OFFLINE_DELAY_SEC ?? 90) * 1000;
const offlineWait = new Map();   // site/device → timer đang chờ báo offline
const offlineTold = new Map();   // site/device → lúc bắt đầu mất, chỉ của gateway ĐÃ báo mất kết nối (có lại thì báo)

/** Tin mất / có kết nối trong lịch sử cảnh báo (nếu chủ có bật) → mở đúng tin đó; không thì mục Thông báo của gateway. */
function statusLink(db, site, device) {
  let row;
  try { row = db.prepare("SELECT id FROM alert_events WHERE site = ? AND device = ? AND source = 'status' AND state != 'cancelled' AND created_at > ? ORDER BY id DESC LIMIT 1").get(site, device, Date.now() - 3_600_000); } catch { /* chưa có bảng cảnh báo */ }
  return row ? appLink('msg', row.id) : appLink('alm', site, device);
}

function pushStatus(db, site, device, title, body) {
  pushToGatewayUsers(db, site, device, { t: title, b: body, tag: `${site}/${device}/status`, url: statusLink(db, site, device) })
    .catch((e) => console.error('push status', e.message));
}

export function evaluateStatusAlert(db, { site, device, text, now = Date.now(), offlineDelayMs = OFFLINE_DELAY_MS }) {
  const s = String(text).trim(), g = `${site}/${device}`;
  if (s !== 'offline' && offlineWait.has(g)) { clearTimeout(offlineWait.get(g)); offlineWait.delete(g); }   // có lại / đổi trạng thái: bỏ báo đang chờ
  // có lại sau khi ĐÃ báo mất kết nối: báo "đã kết nối lại" (cùng tag → thay thông báo mất kết nối trên máy)
  let back = false;
  if (s && s !== 'offline' && offlineTold.has(g)) {
    const min = Math.max(1, Math.round((now - offlineTold.get(g)) / 60_000));
    offlineTold.delete(g);
    pushStatus(db, site, device, '✅ Đã kết nối lại · Hệ thống', `${g}: Gateway đã kết nối lại (mất khoảng ${min} phút)`);
    back = true;
  }
  const msg = STATUS_TEXT[s];
  if (!msg) return back;
  const send = (at) => {
    if (!cooled(`${g}/status/${s}`, at)) return false;
    if (s === 'offline' && !offlineTold.has(g)) offlineTold.set(g, now);
    pushStatus(db, site, device, pushTitle('normal', 'Hệ thống'), `${g}: ${msg}`);
    return true;
  };
  if (s !== 'offline' || offlineDelayMs <= 0) return send(now);
  if (offlineWait.has(g)) return false;
  const timer = setTimeout(() => { offlineWait.delete(g); send(now + offlineDelayMs); }, offlineDelayMs);
  timer.unref?.();
  offlineWait.set(g, timer);
  return true;
}

/**
 * Trạng thái TẠM của board: "updating" (đang tải/cài firmware), "rebooting" (sắp khởi động lại — board ngắt MQTT gọn nên KHÔNG có "offline").
 * Webapp hiện đúng trạng thái; không cảnh báo ngay. Board không báo trạng thái khác (online…) trong thời hạn → cảnh báo không trở lại.
 */
const TRANSIENT = {
  rebooting: [5 * 60_000, 'không trở lại sau khi khởi động lại (đã 5 phút) — kiểm tra nguồn / mạng tại chỗ'],
  updating: [15 * 60_000, 'kẹt khi đang cập nhật firmware (đã 15 phút) — board sẽ tự quay về bản cũ; không thấy trở lại thì kiểm tra tại chỗ'],
};
const transient = new Map();   // site/device → dấu của lần báo trạng thái tạm gần nhất
export function watchTransientStatus(db, { site, device, text, now = Date.now(), delayMs }) {
  const k = `${site}/${device}`, t = String(text).trim(), spec = TRANSIENT[t];
  if (!spec) { transient.delete(k); return false; }
  const mark = { t, now };
  transient.set(k, mark);
  const timer = setTimeout(() => {
    if (transient.get(k) !== mark) return;   // đã có trạng thái mới (online…) → thôi
    transient.delete(k);
    offlineTold.set(k, now);
    pushToGatewayUsers(db, site, device, { t: pushTitle('normal', 'Hệ thống'), b: `${site}/${device}: Gateway ${spec[1]}`, tag: `${site}/${device}/status`, url: statusLink(db, site, device) })
      .catch((e) => console.error('push status', e.message));
  }, delayMs ?? spec[0]);
  timer.unref?.();
  return true;
}

export function resetAlertState() { lastSent.clear(); transient.clear(); for (const t of offlineWait.values()) clearTimeout(t); offlineWait.clear(); offlineTold.clear(); }
