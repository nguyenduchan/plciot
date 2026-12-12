/**
 * Yêu cầu phiên bản firmware tối thiểu của board — docs/OTA-APPROVAL.md, mục "Chọn phiên bản".
 * Thêm tính năng cần firmware mới (script, logic, giao diện) → khai mức tối thiểu ở FW_MIN, đừng rải số phiên bản trong mã.
 * Script tự khai thêm được bằng một dòng chú thích:  # min-fw: mcu-0.6.5
 */
export const FW_MIN = {
  fieldOutput: 'mcu-0.4.0',      // đầu ra là thiết bị RS485 / Modbus TCP, hẹn giờ 1 lần
  ownerAuto: 'mcu-0.6.0',        // chủ trạm đặt tự động theo ngưỡng / chu kỳ / tự tắt sau
  script: 'mcu-0.6.2',           // script Berry
  script2: 'mcu-0.6.4',          // sườn DI, xung DO, tuổi / chất lượng số liệu…
  selectVersion: 'mcu-0.6.10',   // board cài đúng phiên bản chủ trạm chọn (không chỉ bản mới nhất)
  remoteSetup: 'mcu-0.7.0',      // chủ trạm mở cài đặt tại chỗ từ webapp
};

/** Hàm script chỉ có từ năng lực script2. */
export const CAP2_CALL = /(?<![\w.])(di_rises|di_falls|di_rose|di_fell|di_ms|do_why|do_wait_ms|do_ms|do_pulse|do_ok|age|quality|now_ms)\s*\(/;

const parts = (v) => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };

/** So hai phiên bản theo số (đuôi -dev không tính). Không đọc được → 0. */
export function fwCompare(a, b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** Phiên bản không đọc được (bản giả lập, chưa báo) → coi là đủ: lớp kiểm năng lực (caps) vẫn chặn. */
export const fwAtLeast = (version, min) => !min || fwCompare(version, min) >= 0;

const higher = (list) => list.reduce((best, x) => (!best || fwCompare(x.min, best.min) > 0 ? x : best), null);

/** Mức tối thiểu của một script → { min, why } | null (script trống). */
export function scriptMinFw(src) {
  const text = String(src || '');
  if (!text.trim()) return null;
  const list = [{ min: FW_MIN.script, why: 'chạy script' }];
  if (CAP2_CALL.test(text.replace(/#.*$/gm, ''))) list.push({ min: FW_MIN.script2, why: 'hàm sườn DI / xung DO / chất lượng số liệu' });
  const own = /^\s*#\s*min-fw\s*:\s*(mcu-\d+\.\d+\.\d+)/im.exec(text);
  if (own) list.push({ min: own[1], why: 'script tự khai' });
  return higher(list);
}

/** Mức tối thiểu của một bảng logic đang chạy → { min, why } | null. */
export function logicMinFw(program) {
  const rows = program?.Do || [];
  const list = [];
  if (rows.some((o) => o.Out)) list.push({ min: FW_MIN.fieldOutput, why: 'điều khiển thiết bị RS485 / Modbus TCP' });
  if (rows.some((o) => o.User || o.Allow)) list.push({ min: FW_MIN.ownerAuto, why: 'cài đặt tự động của chủ trạm' });
  return higher(list);
}

export const highestReq = (list) => higher(list.filter(Boolean));
