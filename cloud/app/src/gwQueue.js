/**
 * CÁC HÀNG ĐỢI GỬI THEO ĐỘ ƯU TIÊN (server → gateway): mỗi gateway có BA hàng đợi độc lập, giới hạn riêng.
 *   0 CONTROL  lệnh điều khiển, cho phép cập nhật, khởi động lại — gửi ngay
 *   1 MONITOR  tín hiệu hệ thống (đang xem, claimed…), trả giờ   — gửi ngay
 *   2 BULK     cài đặt từ xa / logic (rpc), đoạn firmware (fw)   — việc phụ
 * Đường tới board có thể rất hẹp (4G qua RS485 ≈ 11 kB/s, một luồng TCP): gói cập nhật đã phát đi thì lệnh sau phải xếp sau nó.
 * Nên khi gateway đang có lệnh CHỜ PHẢN HỒI thì giữ việc phụ lại, và mỗi lần chỉ phát MỘT gói phụ. Giữ có trần (BULK_HOLD_MAX_MS)
 * để cập nhật không bị đói khi người dùng bấm liên tục hoặc board cũ không trả phản hồi.
 */
export const PRIO = Object.freeze({ CONTROL: 0, MONITOR: 1, BULK: 2 });
export const BULK_HOLD_MAX_MS = 5000;
const CONTROL_PENDING_MS = 3000;   // lệnh chưa có ack quá ngần này coi như không còn trên đường truyền
const QUEUE_MAX = Object.freeze([64, 32, 64]);   // điều khiển, giám sát, cập nhật

const gateways = new Map();   // mqttId → { queues: [control[], monitor[], bulk[]], waiting: Map(id lệnh → hết hạn), busy, timer }
const of = (mqttId) => {
  let g = gateways.get(mqttId);
  if (!g) { g = { queues: [[], [], []], waiting: new Map(), busy: false, timer: null }; gateways.set(mqttId, g); }
  return g;
};
const controlPending = (g, now = Date.now()) => {
  for (const [id, until] of g.waiting) if (until <= now) g.waiting.delete(id);
  return g.waiting.size > 0;
};

function start(job) {
  let p;
  try { p = Promise.resolve(job.send()); } catch (e) { p = Promise.reject(e); }
  p.then(job.resolve, job.reject);
  return p;
}

function drain(mqttId) {
  const g = gateways.get(mqttId);
  if (!g) return;
  const [control, monitor, bulk] = g.queues;
  while (control.length) start(control.shift());
  while (monitor.length) start(monitor.shift());
  clearTimeout(g.timer); g.timer = null;
  if (g.busy) return;
  const job = bulk[0];
  if (!job) { if (!controlPending(g)) gateways.delete(mqttId); return; }
  if (controlPending(g) && Date.now() - job.at < BULK_HOLD_MAX_MS) {
    g.timer = setTimeout(() => drain(mqttId), 100);
    g.timer.unref?.();
    return;
  }
  bulk.shift();
  g.busy = true;   // mỗi lần MỘT gói cập nhật
  const done = () => { g.busy = false; drain(mqttId); };
  start(job).then(done, done);
}

/** Xếp một lần phát vào hàng đợi của mức đó. Trả Promise của lần phát. */
export function sendQueued(mqttId, prio, send, { commandId = '' } = {}) {
  const g = of(mqttId);
  const q = g.queues[prio];
  if (q.length >= QUEUE_MAX[prio]) return Promise.reject(new Error('gateway_queue_full'));
  if (prio === PRIO.CONTROL && commandId) g.waiting.set(String(commandId), Date.now() + CONTROL_PENDING_MS);
  const out = new Promise((resolve, reject) => q.push({ send, resolve, reject, at: Date.now() }));
  drain(mqttId);
  return out;
}

/** Gateway đã trả phản hồi lệnh `id`: nhả việc phụ đang giữ. */
export function commandDone(mqttId, id) {
  const g = gateways.get(mqttId);
  if (!g) return;
  g.waiting.delete(String(id));
  drain(mqttId);
}
