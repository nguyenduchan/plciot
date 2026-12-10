/**
 * Tab "DB" của trang admin: xem các bảng dạng BẢNG, CHỈ ĐỌC, có giới hạn.
 *   GET /api/admin/db/views                                  danh sách bảng + cột + loại cột
 *   GET /api/admin/db/view?view=&field=&q=&sort=&dir=&limit=&offset=
 * An toàn: chỉ bảng/cột trong WHITELIST dưới đây (KHÔNG có hash mật khẩu, khoá TOTP, mật khẩu MQTT, claim_hash,
 * người nhận cảnh báo đã mã hoá…). Tên bảng/cột không bao giờ ghép từ đầu vào — chỉ tra từ whitelist; giá trị tìm luôn là tham số.
 * Số hàng mỗi trang chọn trong ROW_CHOICES (tối đa 200); đếm tổng dừng ở COUNT_CAP để bảng rất lớn không treo.
 */
export const ROW_CHOICES = [10, 25, 50, 100, 200];
const COUNT_CAP = 100000;

/** t: 'time' (ms epoch), 'text', 'num', 'bool'. expr: biểu thức SQL cố định cho cột tính (vd cắt chuỗi dài). */
const V = (title, table, cols, order) => ({ title, table, cols, order });
const c = (name, t = 'text', expr) => ({ name, t, expr });
export const VIEWS = {
  users: V('Người dùng', 'users', [c('id', 'num'), c('username'), c('role'), c('tenant_id'), c('notify_site'), c('notify_device'), c('solution'), c('sub_plan'), c('sub_expires_at', 'time'), c('remote_control', 'bool'), c('disabled', 'bool'), c('totp_enabled', 'bool'), c('setup_complete', 'bool'), c('admin_note'), c('created_at', 'time')], 'id'),
  devices: V('Gateway (MQTT)', 'devices', [c('id', 'num'), c('tenant_id'), c('site'), c('device'), c('mqtt_id'), c('profile'), c('status'), c('created_at', 'time'), c('updated_at', 'time')], 'id'),
  hardware: V('Gateway đã đăng ký (phần cứng)', 'hardware_devices', [c('site'), c('device'), c('label'), c('note'), c('profile'), c('claimed_by', 'num'), c('claimed_at', 'time'), c('activated_at', 'time'), c('activations', 'num'), c('created_at', 'time')], 'created_at'),
  clients: V('Bản gateway đang chạy', 'gateway_clients', [c('site'), c('device'), c('version'), c('api_level', 'num'), c('first_seen', 'time'), c('last_seen', 'time'), c('last_backup_at', 'num'), c('lan')], 'last_seen'),
  names: V('Tên hiển thị gateway', 'gateway_names', [c('site'), c('device'), c('name'), c('updated_by', 'num'), c('updated_at', 'time')], 'updated_at'),
  licenses: V('Giấy phép gateway', 'gateway_licenses', [c('site'), c('device'), c('kind'), c('devices', 'num'), c('term'), c('expires_at', 'time'), c('granted_by'), c('note'), c('retention_days', 'num'), c('transfers', 'num'), c('transferred_from'), c('last_active_at', 'time'), c('updated_at', 'time')], 'updated_at'),
  userdev: V('Thẻ thiết bị của người dùng', 'user_devices', [c('id', 'num'), c('user_id', 'num'), c('site'), c('gateway_device'), c('child_id'), c('type'), c('title'), c('created_at', 'time')], 'id'),
  logic: V('Logic offline đang chạy', 'gateway_logic', [c('site'), c('device'), c('rev', 'num'), c('sha'), c('updated_at', 'time')], 'updated_at'),
  scripts: V('Đề xuất script', 'gateway_script_proposals', [c('id', 'num'), c('site'), c('device'), c('name'), c('ver', 'num'), c('status'), c('proposed_by'), c('decided_by'), c('note'), c('result'), c('created_at', 'time'), c('decided_at', 'time')], 'id'),
  proposals: V('Đề xuất logic', 'gateway_logic_proposals', [c('id', 'num'), c('site'), c('device'), c('status'), c('proposed_by'), c('decided_by'), c('note'), c('result'), c('created_at', 'time'), c('decided_at', 'time')], 'id'),
  consent: V('Hỗ trợ từ xa (chủ cho phép)', 'remote_admin_consent', [c('site'), c('device'), c('enabled', 'bool'), c('updated_by', 'num'), c('updated_at', 'time')], 'updated_at'),
  shares: V('Chia sẻ gateway', 'gateway_shares', [c('site'), c('device'), c('user_id', 'num'), c('owner_id', 'num'), c('created_at', 'time')], 'created_at'),
  blocked: V('Khoá thiết bị mất trộm', 'blocked_hw', [c('hw'), c('reason'), c('blocked_by'), c('blocked_at', 'time')], 'blocked_at'),
  alerts: V('Cảnh báo', 'alert_events', [c('id', 'num'), c('site'), c('device'), c('source'), c('key'), c('level'), c('text'), c('station'), c('state'), c('reason'), c('urgent', 'bool'), c('created_at', 'time'), c('closed_at', 'time')], 'id'),
  drops: V('Rớt kết nối (board báo)', 'gateway_drops', [c('id', 'num'), c('site'), c('device'), c('cause'), c('detail'), c('off_ms', 'num'), c('up_s', 'num'), c('rx_idle_s', 'num'), c('tx_idle_s', 'num'), c('tries', 'num'), c('last_err'), c('via'), c('fw'), c('down_at', 'time'), c('at', 'time')], 'id'),
  templates: V('Thư viện thiết bị mẫu', 'device_templates', [c('id'), c('kind'), c('rev', 'num'), c('deleted', 'bool'), c('updated_by'), c('updated_at', 'time')], 'updated_at'),
  audit: V('Nhật ký (audit)', 'audit_log', [c('id', 'num'), c('ts', 'time'), c('user_id', 'num'), c('event'), c('ip'), c('detail')], 'id'),
  events: V('Sự kiện MQTT (đã lưu)', 'mqtt_events', [c('id', 'num'), c('ts', 'time'), c('site'), c('device'), c('kind'), c('src'), c('payload', 'text', 'substr(payload, 1, 160)')], 'id'),
};

const like = (s) => `%${String(s).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const lhs = (col) => col.expr || `"${col.name}"`;
const sel = (col) => `${lhs(col)} AS "${col.name}"`;

export function mountDbBrowser(app, { db, requireAuth, requireAdmin }) {
  const gate = [requireAuth, requireAdmin];

  app.get('/api/admin/db/views', ...gate, (_req, res) => {
    res.json({ rowChoices: ROW_CHOICES, views: Object.entries(VIEWS).map(([id, v]) => ({ id, title: v.title, columns: v.cols.map((x) => ({ name: x.name, type: x.t })) })) });
  });

  app.get('/api/admin/db/view', ...gate, (req, res) => {
    const v = VIEWS[String(req.query.view || '')];
    if (!v) return res.status(404).json({ error: 'view_not_found' });
    const q = String(req.query.q || '').trim().slice(0, 100);
    const fieldName = String(req.query.field || '');
    const field = v.cols.find((x) => x.name === fieldName);   // '' / '*' = mọi cột
    const sortCol = v.cols.find((x) => x.name === String(req.query.sort || '')) || v.cols.find((x) => x.name === v.order) || v.cols[0];
    const dir = String(req.query.dir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const limit = ROW_CHOICES.includes(Number(req.query.limit)) ? Number(req.query.limit) : ROW_CHOICES[1];
    const offset = Math.max(0, Math.min(Number(req.query.offset) || 0, COUNT_CAP));
    const params = []; let where = '';
    if (q) {
      const targets = field ? [field] : v.cols.filter((x) => x.t !== 'time');
      where = ` WHERE ${targets.map((x) => `CAST(${lhs(x)} AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ')}`;
      for (let i = 0; i < targets.length; i++) params.push(like(q));
    }
    let counted; let rows;
    try {
      counted = db.prepare(`SELECT COUNT(*) n FROM (SELECT 1 FROM ${v.table}${where} LIMIT ${COUNT_CAP + 1})`).get(...params).n;
      rows = db.prepare(`SELECT ${v.cols.map(sel).join(', ')} FROM ${v.table}${where} ORDER BY ${lhs(sortCol)} ${dir} LIMIT ? OFFSET ?`).all(...params, limit, offset);
    } catch (e) {
      if (/no such table/.test(String(e.message))) { counted = 0; rows = []; } else throw e;   // bảng tạo lười (chưa có dữ liệu)
    }
    res.json({ view: req.query.view, columns: v.cols.map((x) => ({ name: x.name, type: x.t })), rows, total: Math.min(counted, COUNT_CAP), capped: counted > COUNT_CAP, limit, offset, sort: sortCol.name, dir: dir.toLowerCase() });
  });
}
