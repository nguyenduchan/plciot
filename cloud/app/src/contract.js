/**
 * Hợp đồng tích hợp MQTT của nền tảng (platform contract).
 * Mọi adapter/thiết bị/partner chỉ cần tuân thủ file này + docs/PARTNER-INTEGRATION.md.
 *
 * Topic (MỘT dạng duy nhất):  gw/{mqttId}/{kind}
 *   mqttId = id NGẪU NHIÊN do server cấp cho mỗi gateway (16 ký tự hex), lưu trong bảng devices
 *   và ánh xạ tới site/device/cấu hình. Topic không lộ tên site/device.
 *
 * kind ∈ telemetry | status | history | cmd | ack | config (gateway khai báo cấu trúc thiết bị)
 * Telemetry IoT: schema 2 + d.{childId}.{field}
 * Cmd / conveyor legacy: schema 1 (+ r[] khi băng tải)
 */
import crypto from 'crypto';
import { directMqttEnabled } from './directMqtt.js';

/** Schema lệnh / partner legacy (cmd, ack, r[]). */
export const SCHEMA_VERSION = 1;
/** Schema telemetry IoT (monitor + UI bind). */
export const TELEMETRY_SCHEMA = 2;
// rpc / rpcr: cài đặt từ xa (GatewayAdmin, remoteAdmin.js) — server ghi rpc, gateway trả rpcr; người dùng app KHÔNG đọc/ghi được
// fwq / fw: firmware board Waveshare QUA MQTT khi HTTPS hỏng (mcuOta.js) — gateway ghi fwq, server ghi fw; người dùng app không đọc/ghi
// raw: gateway no-code (mua sẵn) gửi payload của hãng; server chuẩn hoá rồi phát lại lên telemetry (nocode.js, docs/NOCODE-GATEWAY.md)
// cmdraw / ackraw: lệnh theo định dạng của hãng (server → gateway no-code) và phản hồi của hãng (→ server đổi thành ack)
// link: kênh board đang dùng để gửi dữ liệu ("4g" | "wifi" | "eth", retain) — bản tin riêng vài byte, chỉ gửi khi nối / đổi kênh
export const KINDS = Object.freeze(['telemetry', 'status', 'history', 'cmd', 'ack', 'config', 'alert', 'rpc', 'rpcr', 'fwq', 'fw', 'raw', 'cmdraw', 'ackraw', 'link']);
/** Tiền tố topic của mọi gateway. */
export const GW_NS = 'gw';
export const DEFAULT_TENANT = 'default';

const MQTT_ID_RE = /^[a-f0-9]{16}$/;

/** Id MQTT ngẫu nhiên (64 bit) cấp cho gateway; không suy ra được từ site/device. */
export function newMqttId() {
  return crypto.randomBytes(8).toString('hex');
}

export function isValidMqttId(s) {
  return typeof s === 'string' && MQTT_ID_RE.test(s);
}

export function sanitizeId(s, max = 48) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, max);
}

export function isValidId(s) {
  return typeof s === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(s);
}

/**
 * @param {{ mqttId: string }} p
 * @returns {string} topic base không có /kind
 */
export function topicBase(p) {
  if (!isValidMqttId(p?.mqttId)) throw new Error('bad_mqtt_id');
  return `${GW_NS}/${p.mqttId}`;
}

/** Danh sách base topic mà client/ACL cần (một phần tử; giữ dạng mảng cho client). */
export function topicBases(p) {
  return [topicBase(p)];
}

export function topicOf(p, kind) {
  if (!KINDS.includes(kind)) throw new Error(`bad_kind:${kind}`);
  return `${topicBase(p)}/${kind}`;
}

/** Phân tích topic → { ns, mqttId, kind } hoặc null. site/device/tenant do nơi gọi tra từ bảng devices. */
export function parseTopic(topic) {
  const parts = String(topic || '').split('/');
  if (parts[0] === GW_NS && parts.length === 3 && isValidMqttId(parts[1]) && KINDS.includes(parts[2])) {
    return { ns: GW_NS, mqttId: parts[1], kind: parts[2] };
  }
  return null;
}

/** Topic filter cho ingest (có thể nhiều). */
export function ingestTopicFilters() {
  const custom = process.env.MQTT_INGEST_TOPIC;
  if (custom) return custom.split(',').map((x) => x.trim()).filter(Boolean);
  return [`${GW_NS}/+/+`];
}

/** Gắn schema vào payload lệnh/telemetry (không đè nếu đã có). */
export function withSchema(obj) {
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  if (obj.schema != null) return obj;
  return { schema: SCHEMA_VERSION, ...obj };
}

/**
 * Dấu vân tay chứng chỉ broker tự ký được ghim: MQTT_PUBLIC_PIN_SHA256 = "<đang phục vụ>,<dự phòng>" (SHA-256 hex, bỏ ":"/khoảng trắng).
 * Cái ĐẦU TIÊN phải là chứng chỉ HAProxy đang phục vụ (gateway cũ chỉ đọc pinSha256 = cái đầu). Đổi chứng chỉ: docs/MQTT-CERT-ROTATION.md.
 */
export function mqttPins() {
  return [...new Set((process.env.MQTT_PUBLIC_PIN_SHA256 || '').split(/[,;]/).map((p) => p.replace(/[:\s]/g, '').toLowerCase()).filter(Boolean))];
}

/** Endpoint công khai trả cho partner/firmware khi provision. */
export function mqttPublicEndpoints(shard = 0) {
  const host = process.env.MQTT_PUBLIC_HOST || process.env.MQTT_DOMAIN || '';
  // Nhiều nhóm broker: nhóm k nghe cổng công khai gốc + k, và WebSocket ở đường dẫn /mqtt-k (nhóm 0 giữ như cũ)
  const mqttsPort = Number(process.env.MQTT_PUBLIC_MQTTS_PORT || process.env.PUB_PORT_MQTTS || 8883) + (shard | 0);
  const wssSuffix = shard > 0 ? `-${shard | 0}` : '';
  const wssUrl = process.env.MQTT_PUBLIC_WSS
    || (host ? `wss://${host}` : (process.env.WEBAPP_PUBLIC_URL || '').replace(/^https/i, 'wss').replace(/\/$/, '') + '-mqtt');
  return {
    host: host || null,
    /** SHA-256 (hex, không dấu :) của chứng chỉ TLS broker ĐANG phục vụ khi tự ký (gateway cũ ghim đúng cái này). Rỗng = chứng chỉ CA thật. */
    pinSha256: mqttPins()[0] || null,
    /** Mọi chứng chỉ được ghim (đang phục vụ + dự phòng): gateway mới ghim cả danh sách và cập nhật mỗi lần đồng bộ cấu hình (HTTPS). */
    pins: mqttPins().length ? mqttPins() : null,
    /** false = admin tắt đường thẳng (đang bị tấn công): board chỉ đi WSS qua Cloudflare. Gateway cũ không đọc trường này. */
    direct: directMqttEnabled(),
    mqtts: host ? `mqtts://${host}:${mqttsPort}` : (process.env.MQTT_PUBLIC_MQTTS || null),
    // MQTT_PUBLIC_WSS = địa chỉ nhóm 0 (vd wss://plc-mqtt.example.com/mqtt); nhóm k thêm "-k" (HAProxy định tuyến /mqtt-k)
    // Không tự ghép wss:// từ IP trần: không có chứng chỉ CA cho IP → board (kiểm CA + tên miền) không bao giờ nối được
    wss: process.env.MQTT_PUBLIC_WSS ? `${process.env.MQTT_PUBLIC_WSS.replace(/\/$/, '')}${wssSuffix}`
      : (host && !/^[\d.]+$|:/.test(host) ? `wss://${host}/mqtt${wssSuffix}` : null),
    /** Listener nội bộ Docker — không đưa cho thiết bị ngoài. */
    internalPlain: process.env.MQTT_URL || 'mqtt://mqtt:1883',
    internalControl: process.env.MQTT_CONTROL_URL || 'mqtt://mqtt:1884',
  };
}

export function contractInfo() {
  return {
    schema: SCHEMA_VERSION,
    telemetrySchema: TELEMETRY_SCHEMA,
    kinds: [...KINDS],
    topicPattern: `${GW_NS}/{mqttId}/{kind}`,
    defaultTenant: DEFAULT_TENANT,
    endpoints: mqttPublicEndpoints(),
    telemetry: { shape: 'd', example: { schema: TELEMETRY_SCHEMA, d: { childId: { field: 0 } } } },
    control: { shape: 'cmd', example: { schema: SCHEMA_VERSION, id: '…', a: 6, v: 1 } },
  };
}

export function hashApiKey(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

export function randomApiKey() {
  return `pk_${crypto.randomBytes(24).toString('base64url')}`;
}
