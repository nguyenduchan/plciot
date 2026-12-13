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

export const directMqttEnabled = () => state.enabled;
export const directMqttState = () => ({ ...state });

export function setDirectMqtt(enabled, by = '') {
  state = { enabled: !!enabled, by: String(by).slice(0, 80), at: Date.now() };
  if (file) { try { fs.writeFileSync(file, JSON.stringify(state)); } catch (e) { console.error('[directMqtt] không lưu được', e.message); } }
  return directMqttState();
}
