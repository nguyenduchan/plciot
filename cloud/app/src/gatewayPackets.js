// NHẬT KÝ GÓI TIN (minh bạch với chủ trạm, chốt 2026-12-13): chủ gateway xem được mọi gói tin giữa board và server của gateway MÌNH,
// chỉ đọc. Gói quan trọng (điều khiển, phản hồi, cấu hình, cập nhật, sức khoẻ, cảnh báo, hành động của admin) ghi từng dòng; gói đều
// đặn (telemetry, history, status) chỉ gộp đếm theo phút để không phình DB. Nội dung luôn qua redact(): khoá, token, chữ ký, mật khẩu,
// mã ghép, số điện thoại bị che trước khi lưu. Log chẩn đoán sức khoẻ (console, backtrace) chỉ ghi "đã gửi X KB" — nội dung chỉ admin xem.
// Giữ tối đa KEEP_PER_GW dòng mỗi gateway và KEEP_DAYS ngày; chỉ THÊM bảng (schema 55).
import { gatewaysOfUser } from './mqttIds.js';

export const PACKET_KEEP_PER_GW = 500;
export const PACKET_KEEP_DAYS = 7;
const BODY_MAX = 600;

export function initGatewayPacketTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_packets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL,
      at INTEGER NOT NULL,
      dir TEXT NOT NULL,          -- up (board → server) | down (server → board) | admin (hành động của quản trị)
      kind TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      n INTEGER NOT NULL DEFAULT 1,   -- số gói gộp (telemetry gộp theo phút)
      summary TEXT,
      body TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_packets_gw ON gateway_packets(site, device, id);
  `);
}

// ---- Che bí mật ------------------------------------------------------------------------------------------------------------
const SECRET_KEYS = /(pass(word)?|pwd|secret|token|bearer|authorization|signature|sig|appr|nonce|key|otp|code|phone|sdt|cmdkey|gatewaykey|mqttpassword|cloudpassword)/i;
export function redactValue(v, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(v)) return v.slice(0, 40).map((x) => redactValue(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEYS.test(k) && x != null && x !== '' ? '***' : redactValue(x, depth + 1);
    return o;
  }
  if (typeof v === 'string') return redactText(v);
  return v;
}
/** Che chuỗi tự do (console, thông điệp): chuỗi hex dài (khoá / token / mqttId), số điện thoại, Bearer. */
export function redactText(t) {
  return String(t)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b[0-9a-f]{24,}\b/gi, (m) => `${m.slice(0, 4)}…(đã che)`)
    .replace(/\b(\+?84|0)\d{9,10}\b/g, '***')
    .replace(/\b(token|key|code|pass(?:word)?|pwd|secret|sig|otp)=[^&\s]+/gi, '$1=***');
}

// ---- Tóm tắt bằng lời cho từng loại gói ------------------------------------------------------------------------------------
const KIND_LABEL = {
  telemetry: 'Số liệu giám sát', history: 'Lịch sử số liệu', status: 'Trạng thái kết nối', ack: 'Phản hồi lệnh điều khiển', cmd: 'Lệnh điều khiển',
  config: 'Cấu hình', alert: 'Cảnh báo', fwq: 'Yêu cầu của board', rpc: 'Lệnh cài đặt từ xa', rpcr: 'Trả lời cài đặt từ xa', raw: 'Dữ liệu thô',
};
export const packetLabel = (kind) => KIND_LABEL[kind] || kind;

function parseJson(buf) { try { return JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)); } catch { return null; } }

/** Chọn dòng tóm tắt + nội dung đã che cho gói (kind) vừa nhận / gửi. Trả { summary, body } hoặc null nếu không cần ghi từng dòng. */
export function describePacket(kind, buf, dir) {
  const j = parseJson(buf);
  const size = Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(String(buf));
  if (kind === 'fwq' && j) {
    const q = j.q;
    if (q === 'hl') {
      const k = j.k;
      if (k === 'dump') return { summary: `Log chẩn đoán sức khoẻ (${(size / 1024).toFixed(1)} KB) — nội dung chỉ kỹ sư xem`, body: null };
      if (k === 'live') return { summary: 'Mẫu sức khoẻ dày (kỹ sư đang chẩn đoán)', body: null };
      if (k === 'day') return { summary: 'Tổng hợp sức khoẻ trong ngày (trung bình / nhỏ nhất / lớn nhất)', body: null };
      if (k === 'snap') return { summary: 'Ảnh chụp sức khoẻ khi board khởi động', body: null };
      return { summary: `Sức khoẻ: ${j.k || '?'} → ${j.lv || '?'}${j.v != null ? ` (giá trị ${j.v})` : ''}${j.t ? ` — ${redactText(j.t)}` : ''}`, body: JSON.stringify(redactValue({ k: j.k, lv: j.lv, v: j.v, th: j.th, t: j.t })) };
    }
    if (q === 'dc') return { summary: `Board báo lý do rớt kết nối: ${redactText(j.why || j.r || '?')}`, body: JSON.stringify(redactValue(j)).slice(0, BODY_MAX) };
    if (q === 'fw' || q === 'ota') return { summary: 'Board hỏi / tải firmware', body: null };
    return { summary: `Yêu cầu của board (${q || '?'})`, body: JSON.stringify(redactValue(j)).slice(0, BODY_MAX) };
  }
  if (kind === 'ack' && j) return { summary: `Phản hồi lệnh: ${j.ok === false ? 'KHÔNG thành công' : 'thành công'}${j.reason ? ` (${redactText(j.reason)})` : ''}`, body: JSON.stringify(redactValue(j)).slice(0, BODY_MAX) };
  if (kind === 'cmd' && j) return { summary: `Lệnh điều khiển${j.field ? `: ${redactText(j.field)}` : ''}${j.value != null ? ` = ${redactText(String(j.value))}` : ''}`, body: JSON.stringify(redactValue(j)).slice(0, BODY_MAX) };
  if (kind === 'config') return { summary: `Cấu hình gửi xuống board (${(size / 1024).toFixed(1)} KB)`, body: null };
  if (kind === 'alert' && j) return { summary: `Board gửi sự kiện cảnh báo${j.msg ? `: ${redactText(String(j.msg)).slice(0, 80)}` : ''}`, body: null };
  if (kind === 'rpc' || kind === 'rpcr') return { summary: dir === 'down' ? 'Lệnh cài đặt từ xa gửi xuống board (nội dung đã che)' : 'Board trả lời lệnh cài đặt từ xa', body: null };
  return null;
}

// ---- Ghi ---------------------------------------------------------------------------------------------------------------------
const AGG_KINDS = new Set(['telemetry', 'history', 'status']);
const agg = new Map();   // `${site}/${device}/${dir}/${kind}` → { minute, n, bytes }

function insert(db, row) {
  db.prepare('INSERT INTO gateway_packets (site, device, at, dir, kind, size, n, summary, body) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(row.site, row.device, row.at, row.dir, row.kind, row.size || 0, row.n || 1, row.summary || null, row.body || null);
}

function flushAgg(db, key, a, site, device, dir, kind) {
  if (!a || a.n === 0) return;
  insert(db, { site, device, at: a.minute * 60_000, dir, kind, size: a.bytes, n: a.n, summary: `${a.n} gói ${packetLabel(kind).toLowerCase()} trong phút này (${(a.bytes / 1024).toFixed(1)} KB)` });
  agg.delete(key);
}

/** Gọi mỗi gói đi qua server (gateway → server hoặc server → gateway). Không bao giờ ném lỗi ra ngoài. */
export function notePacket(db, { site, device, kind, buf, dir = 'up', now = Date.now() }) {
  try {
    if (!site || !device || !kind) return;
    const size = Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(String(buf ?? ''));
    if (AGG_KINDS.has(kind)) {
      const key = `${site}/${device}/${dir}/${kind}`;
      const minute = Math.floor(now / 60_000);
      let a = agg.get(key);
      if (a && a.minute !== minute) { flushAgg(db, key, a, site, device, dir, kind); a = null; }
      if (!a) { a = { minute, n: 0, bytes: 0 }; agg.set(key, a); }
      a.n += 1; a.bytes += size;
      return;
    }
    const d = describePacket(kind, buf, dir);
    if (!d) return;
    insert(db, { site, device, at: now, dir, kind, size, summary: d.summary, body: d.body });
  } catch { /* nhật ký không được làm hỏng đường xử lý gói */ }
}

/** Hành động của quản trị trên gateway này (debug, cài đặt, ghi hộ…): chủ trạm thấy ai làm gì lúc nào. */
export function noteAdminAction(db, { site, device, who, text, now = Date.now() }) {
  try { insert(db, { site, device, at: now, dir: 'admin', kind: 'admin', summary: `${who ? `${redactText(String(who)).slice(0, 40)}: ` : ''}${redactText(String(text)).slice(0, 200)}` }); } catch { /* bỏ qua */ }
}

/** Đẩy các bộ gộp đã qua phút hiện tại xuống DB, rồi xoá dòng cũ. Gọi mỗi phút. */
export function flushPackets(db, now = Date.now()) {
  try {
    const cur = Math.floor(now / 60_000);
    for (const [key, a] of [...agg.entries()]) {
      if (a.minute < cur) { const [site, device, dir, kind] = key.split('/'); flushAgg(db, key, a, site, device, dir, kind); }
    }
    db.prepare('DELETE FROM gateway_packets WHERE at < ?').run(now - PACKET_KEEP_DAYS * 86_400_000);
    // mỗi gateway giữ tối đa PACKET_KEEP_PER_GW dòng mới nhất
    const over = db.prepare('SELECT site, device FROM gateway_packets GROUP BY site, device HAVING COUNT(*) > ?').all(PACKET_KEEP_PER_GW + 100);
    for (const g of over) {
      db.prepare(`DELETE FROM gateway_packets WHERE site = ? AND device = ? AND id NOT IN (SELECT id FROM gateway_packets WHERE site = ? AND device = ? ORDER BY id DESC LIMIT ?)`)
        .run(g.site, g.device, g.site, g.device, PACKET_KEEP_PER_GW);
    }
  } catch { /* bỏ qua */ }
}

export function listPackets(db, site, device, { limit = 200, beforeId = 0, kind = '', dir = '' } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 200, 1), PACKET_KEEP_PER_GW);
  const where = ['site = ?', 'device = ?']; const args = [site, device];
  if (beforeId) { where.push('id < ?'); args.push(Number(beforeId)); }
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  if (dir) { where.push('dir = ?'); args.push(String(dir)); }
  const rows = db.prepare(`SELECT id, at, dir, kind, size, n, summary, body FROM gateway_packets WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, lim);
  return rows.map((r) => ({ ...r, label: r.kind === 'admin' ? 'Thao tác của quản trị' : packetLabel(r.kind) }));
}

/** Route cho chủ trạm: GET /api/gateways/:site/:device/packets — chỉ gateway của MÌNH (kể cả được chia sẻ xem: chỉ chủ). */
export function mountGatewayPackets(app, { db, requireAuth }) {
  initGatewayPacketTables(db);
  const timer = setInterval(() => flushPackets(db), 60_000); timer.unref?.();
  app.get('/api/gateways/:site/:device/packets', requireAuth, (req, res) => {
    const site = String(req.params.site); const device = String(req.params.device);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !gatewaysOfUser(db, u).some((g) => g.site === site && g.device === device && !g.shared)) return res.status(403).json({ error: 'not_owner' });
    flushPackets(db);   // đã gộp xong phút trước thì hiện ngay
    res.json({ site, device, keepDays: PACKET_KEEP_DAYS, packets: listPackets(db, site, device, { limit: req.query.limit, beforeId: req.query.before, kind: req.query.kind, dir: req.query.dir }) });
  });
}
