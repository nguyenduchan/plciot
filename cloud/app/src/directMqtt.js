// Công tắc ĐƯỜNG THẲNG tới VPS (MQTTS ghim chứng chỉ, không qua Cloudflare). Mặc định BẬT. Admin tắt khi cổng thẳng bị tấn công:
// kit `mqtt.direct = false` → board (Wi-Fi / dây / 4G) tự chuyển sang WSS qua Cloudflare (gói cấu hình đẩy tới board đang nối, cfgPush.js, trong ≤ 1 phút).
// Lưu ở data/direct-mqtt.json (sống qua lần khởi động lại). Việc chặn thật ở HAProxy / tường lửa là của admin VPS — đây chỉ là bảo board đi đường khác.
import fs from 'node:fs';
import path from 'node:path';

let file = null;
let state = { enabled: true, by: '', at: 0 };

export function initDirectMqtt(dataDir) {
  file = path.join(dataDir, 'direct-mqtt.json');
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (typeof j.enabled === 'boolean') state = { enabled: j.enabled, by: String(j.by || ''), at: Number(j.at) || 0 }; } catch { /* chưa có: mặc định bật */ }
}

// CLI (scripts/web-path.js) ghi tệp từ tiến trình khác: đọc lại khi tệp đổi (kiểm tối đa mỗi 2 giây).
let checkedAt = 0; let mtime = 0;
function refresh() {
  const now = Date.now();
  if (!file || now - checkedAt < 2000) return;
  checkedAt = now;
  try {
    const m = fs.statSync(file).mtimeMs;
    if (m === mtime) return;
    mtime = m;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof j.enabled === "boolean") state = { enabled: j.enabled, by: String(j.by || ""), at: Number(j.at) || 0 };
  } catch { /* chưa có tệp */ }
}
export const directMqttEnabled = () => { refresh(); return state.enabled; };
export const directMqttState = () => { refresh(); return { ...state }; };

export function setDirectMqtt(enabled, by = '') {
  state = { enabled: !!enabled, by: String(by).slice(0, 80), at: Date.now() };
  if (file) { try { fs.writeFileSync(file, JSON.stringify(state)); mtime = fs.statSync(file).mtimeMs; } catch (e) { console.error('[directMqtt] không lưu được', e.message); } }
  return directMqttState();
}
