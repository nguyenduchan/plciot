/**
 * Cảnh báo → Web Push. Server KHÔNG tính toán cảnh báo dữ liệu: gateway tự so ngưỡng low/high và gửi sự kiện
 * `gw/<mqttId>/alert`; server chỉ lưu sự kiện vào DB (mqttIngest) và chuyển tiếp đúng các tài khoản của gateway đó.
 * Riêng trạng thái gateway (offline / plc_fault / fault) vẫn do server báo vì gateway mất kết nối thì không tự gửi được.
 */
import { pushToGatewayUsers } from './webPush.js';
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
export function forwardGatewayAlert(db, { site, device, alert, grade = 'normal' }) {
  // k = "sec.*": cảnh báo BẢO MẬT của gateway (ghép PC lạ, nạp firmware chưa duyệt/sai chữ ký, tự quay về bản cũ, chế độ an toàn…)
  const sec = String(alert.key || '').startsWith('sec.');
  pushToGatewayUsers(db, site, device, { t: pushTitle(grade, sec ? 'Bảo mật gateway' : 'Thiết bị'), b: sec ? `${site}/${device}: ${alert.text}` : alert.text, tag: `${site}/${device}/${alert.key || 'alert'}`, url: sec ? '/#set' : '/' })
    .catch((e) => console.error('push alert', e.message));
}

const STATUS_TEXT = {
  offline: 'Gateway mất kết nối',
  plc_fault: 'Lỗi kết nối PLC',
  fault: 'Gateway báo lỗi',
};

export function evaluateStatusAlert(db, { site, device, text, now = Date.now() }) {
  const msg = STATUS_TEXT[String(text).trim()];
  if (!msg) return false;
  const k = `${site}/${device}/status/${String(text).trim()}`;
  if (!cooled(k, now)) return false;
  pushToGatewayUsers(db, site, device, { t: pushTitle('normal', 'Hệ thống'), b: `${site}/${device}: ${msg}`, tag: `${site}/${device}/status`, url: '/' })
    .catch((e) => console.error('push status', e.message));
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
    pushToGatewayUsers(db, site, device, { t: pushTitle('normal', 'Hệ thống'), b: `${site}/${device}: Gateway ${spec[1]}`, tag: `${site}/${device}/status`, url: '/' })
      .catch((e) => console.error('push status', e.message));
  }, delayMs ?? spec[0]);
  timer.unref?.();
  return true;
}

export function resetAlertState() { lastSent.clear(); transient.clear(); }
