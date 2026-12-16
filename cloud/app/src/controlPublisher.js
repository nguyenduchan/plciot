import mqtt from 'mqtt';
import { traceResent, tracePublished } from './cmdTrace.js';
import { topicOf, withSchema } from './contract.js';
import { shardOf, allShards, shardUrls } from './shards.js';
import { signCmd } from './cmdSign.js';
import { PRIO, sendQueued, commandDone } from './gwQueue.js';

/**
 * Kênh duy nhất được phép ghi …/cmd (user MQTT `ctl`, xem mqttProvision.js).
 * Điện thoại không còn quyền ghi cmd: lệnh phải đi qua /api/control/cmd để bị kiểm tra step-up.
 */
const clients = new Map();   // nhóm broker → kết nối điều khiển
let override = null;
const CONNECT_WAIT_MS = 2500;

/** Dùng trong test: thay đường publish thật. */
export function setPublisher(fn) { override = fn; }
let sentMeter = null;
/** (mqttId, số byte) mỗi gói server → gateway: ingest không được đọc cmd / rpc / fw nên đếm tại chỗ phát (gatewayLive.js). */
export function setSentMeter(fn) { sentMeter = fn || null; }

let cmdInterceptor = null;
/** (mqttId, payload) → kết quả nếu đã tự xử lý lệnh (gateway no-code), null nếu không phải việc của nó. */
export function setCmdInterceptor(fn) { cmdInterceptor = fn || null; }

function ensure(shard = 0) {
  if (clients.has(shard)) return clients.get(shard);
  const urls = shardUrls('MQTT_CONTROL_URLS', 'MQTT_CONTROL_URL', 1884);
  const client = mqtt.connect(urls[shard] || urls[0] /* listener nội bộ có quyền cmd */, {
    username: process.env.MQTT_CONTROL_USER || 'ctl',
    password: process.env.MQTT_CONTROL_PASS || '',
    clientId: `plciot-ctl-${Math.random().toString(16).slice(2, 8)}`,
    // Kết nối giữ nóng: rớt thì nối lại sau 0,5 s (không để lệnh chờ 3 s), keepalive ngắn để phát hiện rớt sớm
    reconnectPeriod: 500,
    connectTimeout: 3000,
    keepalive: 15,
  });
  client.on('error', (e) => console.error('control mqtt', e.message));
  clients.set(shard, client);
  return client;
}

/** Kết nối sẵn lúc server khởi động để lệnh đầu tiên không rơi vào lúc chưa kết nối. */
export function startControlPublisher() {
  if (!override) for (const k of allShards()) ensure(k);
}

/** Nếu đang kết nối dở (vừa khởi động / đang tự nối lại) thì chờ một chút thay vì từ chối ngay. */
function whenConnected(c) {
  if (c.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { c.off('connect', ok); reject(new Error('mqtt_unavailable')); }, CONNECT_WAIT_MS);
    const ok = () => { clearTimeout(t); resolve(); };
    c.once('connect', ok);
  });
}

/** Publish chuỗi đã ký sẵn lên gw/<mqttId>/<kind> (kind do server ghi: cmd | rpc). */
export async function publishSigned(mqttId, kind, raw) {
  // rpc (cài đặt từ xa, logic) và đoạn firmware là việc phụ; gói giờ (fw có "sys":"time") thuộc mức giám sát
  const prio = kind === 'cmd' ? PRIO.CONTROL : kind === 'fw' && String(raw).includes('"sys":"time"') ? PRIO.MONITOR : PRIO.BULK;
  if (override) return sendQueued(mqttId, prio, () => override(null, null, raw, { mqttId, kind }));
  const c = ensure(shardOf(mqttId));
  await whenConnected(c);
  const topic = topicOf({ mqttId }, kind);
  return sendQueued(mqttId, prio, () => new Promise((resolve, reject) => {
    sentMeter?.(mqttId, Buffer.byteLength(raw));
    c.publish(topic, raw, { qos: 1 }, (err) => (err ? reject(err) : resolve({ topic })));
  }));
}

/**
 * Server phát thay gateway no-code (nocode.js): telemetry đã chuẩn hoá, status, config — KHÔNG ký (không phải lệnh).
 * Chỉ dùng cho kind telemetry | status | config | ack | cmdraw (ACL `ctl` chỉ cho các kind này ngoài cmd/rpc/fw).
 */
export async function publishAsServer(mqttId, kind, payload, { retain = false, qos = 1 } = {}) {
  if (!['telemetry', 'status', 'config', 'ack', 'cmdraw'].includes(kind)) throw new Error(`bad_server_kind:${kind}`);
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (override) return override(null, null, raw, { mqttId, kind, retain });
  const c = ensure(shardOf(mqttId));
  await whenConnected(c);
  const topic = topicOf({ mqttId }, kind);
  return new Promise((resolve, reject) => {
    c.publish(topic, raw, { qos, retain }, (err) => (err ? reject(err) : resolve({ topic })));
  });
}

// CHỐNG MẤT GÓI server → board (4G chập chờn: board đang nối lại thì gói QoS 1 tới broker vẫn mất vì phiên sạch): lệnh có id mà chưa
// thấy ack thì phát lại ĐÚNG gói đã ký. Board nhớ id đã làm → chỉ trả lại ack cũ, không làm hai lần. Quá hạn tuổi lệnh (10 s) thì board từ chối.
const RETRY_AT_MS = [2500, 3000, 3000];   // phát lại ở giây 2,5 · 5,5 · 8,5 (4G nối lại mất ~5 s)
const unacked = new Map();          // `${mqttId}|${id}` → hẹn giờ
let retryFilter = null;
/** (mqttId) → true nếu gateway này chịu được lệnh phát lại (board Waveshare). */
export function setCmdRetryFilter(fn) { retryFilter = fn || null; }
/** Gọi từ mqttIngest khi có gw/<mqttId>/ack: ngừng phát lại. */
export function onGatewayAck(mqttId, buf) {
  let id; try { id = JSON.parse(Buffer.from(buf).toString('utf8'))?.id; } catch { return; }
  commandDone(mqttId, id);   // hàng đợi: nhả gói cập nhật đang giữ
  const key = `${mqttId}|${id}`;
  clearTimeout(unacked.get(key)); unacked.delete(key);
}
function retryUntilAck(mqttId, id, resend, delays = RETRY_AT_MS) {
  const key = `${mqttId}|${id}`;
  clearTimeout(unacked.get(key));
  const next = (i) => {
    if (i >= delays.length) { unacked.delete(key); return; }
    const t = setTimeout(() => { traceResent(id); Promise.resolve(resend()).catch((e) => console.error('cmd retry', e.message)); next(i + 1); }, delays[i]);
    t.unref?.();
    unacked.set(key, t);
  };
  next(0);
}

/**
 * @param {string} site
 * @param {string} device
 * @param {object} cmd
 * @param {{ mqttId: string }} opts  id MQTT ngẫu nhiên của gateway (devices.mqtt_id) — topic gw/<mqttId>/cmd
 */
export async function publishCmd(site, device, cmd, opts = {}) {
  // ts = lúc server phát lệnh (ms epoch): gateway dùng để đo thời gian server → gateway
  const payload = withSchema({ ...cmd, ts: Date.now() });
  // Gateway no-code (nocode.js): lệnh được dịch sang định dạng của hãng và đi gw/<id>/cmdraw thay cho cmd
  if (cmdInterceptor && opts.mqttId) {
    const handled = await cmdInterceptor(opts.mqttId, payload);
    if (handled) return handled;
  }
  let send;
  if (override) send = () => override(site, device, payload, opts);
  else {
    const c = ensure(shardOf(opts.mqttId));   // lệnh tới đúng nhóm broker chứa gateway
    await whenConnected(c);
    const topic = topicOf({ mqttId: opts.mqttId }, 'cmd');
    const raw = signCmd(opts.mqttId, payload);
    send = () => new Promise((resolve, reject) => { sentMeter?.(opts.mqttId, Buffer.byteLength(raw)); c.publish(topic, raw, { qos: 1 }, (err) => (err ? reject(err) : resolve({ topic }))); });
  }
  // 'reboot' không phát lại: board vừa khởi động xong không còn nhớ id → có thể khởi động lại lần nữa
  if (payload.id && payload.sys !== 'reboot' && opts.mqttId && retryFilter?.(opts.mqttId)) retryUntilAck(opts.mqttId, payload.id, send);
  // lệnh người dùng (và tín hiệu có id cần board trả lời) = mức điều khiển; tín hiệu còn lại = mức giám sát
  const prio = !payload.sys || payload.id ? PRIO.CONTROL : PRIO.MONITOR;
  const sent = await sendQueued(opts.mqttId, prio, send, { commandId: payload.id });
  tracePublished(payload.id);
  return sent;
}
