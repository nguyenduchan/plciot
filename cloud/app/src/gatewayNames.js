/**
 * Tên hiển thị, chức năng, địa chỉ nơi lắp của gateway — người dùng (hoặc admin hỗ trợ) nhập tay, CHỈ để hiển thị / phân biệt trạm.
 * KHÔNG lưu toạ độ GPS (vị trí qua định vị là dữ liệu cá nhân nhạy cảm theo NĐ 356/2025).
 * ID gateway (site/device) do hệ thống cấp lúc đăng ký (suy từ mã phần cứng, xem gatewayPairing.js gatewayIdFor) và không đổi:
 * MQTT, logic, OTA, lịch sử đều theo ID; đổi tên không đụng tới chúng.
 */
import { audit, clientIp } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { dropFieldDisplay } from './fieldDisplay.js';

const MAX = 80;
const MAX_INFO = 200;   // chức năng, địa chỉ

export function migrateGatewayNames(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS gateway_names (
    site TEXT NOT NULL,
    device TEXT NOT NULL,
    name TEXT NOT NULL,
    updated_by INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (site, device)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS gateway_info (
    site TEXT NOT NULL,
    device TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    updated_by INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (site, device)
  )`);
}

/** → { purpose, address } ('' khi chưa nhập). */
export function gatewayInfo(db, site, device) {
  try { return db.prepare('SELECT purpose, address FROM gateway_info WHERE site = ? AND device = ?').get(site, device) || { purpose: '', address: '' }; } catch { return { purpose: '', address: '' }; }
}

/** Tên đã đặt, hoặc '' (webapp tự hiện ID). */
export function gatewayName(db, site, device) {
  try { return db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || ''; } catch { return ''; }
}

const clean = (raw, max) => String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Bỏ ký tự điều khiển / khoảng trắng thừa, giới hạn độ dài. '' = xoá tên (quay về hiện ID). */
export function cleanName(raw) {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX);
}

export function setGatewayName(db, { site, device, name, userId = null }) {
  migrateGatewayNames(db);
  const n = cleanName(name);
  if (!n) { db.prepare('DELETE FROM gateway_names WHERE site = ? AND device = ?').run(site, device); return ''; }
  db.prepare(`INSERT INTO gateway_names (site, device, name, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(site, device) DO UPDATE SET name = excluded.name, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(site, device, n, userId, Date.now());
  return n;
}

/** Lưu trường nào được gửi (name / purpose / address); trường vắng giữ nguyên. → { name, purpose, address, changed: [] } */
export function setGatewayDetails(db, { site, device, name, purpose, address, userId = null }) {
  migrateGatewayNames(db);
  const changed = [];
  if (name !== undefined) { setGatewayName(db, { site, device, name, userId }); changed.push('name'); }
  if (purpose !== undefined || address !== undefined) {
    const cur = gatewayInfo(db, site, device);
    const p = purpose === undefined ? cur.purpose : clean(purpose, MAX_INFO);
    const a = address === undefined ? cur.address : clean(address, MAX_INFO);
    if (p || a) {
      db.prepare(`INSERT INTO gateway_info (site, device, purpose, address, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(site, device) DO UPDATE SET purpose = excluded.purpose, address = excluded.address, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(site, device, p, a, userId, Date.now());
    } else {
      db.prepare('DELETE FROM gateway_info WHERE site = ? AND device = ?').run(site, device);
    }
    if (purpose !== undefined) changed.push('purpose');
    if (address !== undefined) changed.push('address');
  }
  return { name: gatewayName(db, site, device), ...gatewayInfo(db, site, device), changed };
}

/** Gateway không còn ai giữ (gỡ, thu hồi, xoá tài khoản): xoá chức năng + địa chỉ — chủ sau không thấy địa chỉ của chủ trước. */
/** Không còn ai giữ gateway (không chủ, không tài khoản nào có nó ngoài phần được chia sẻ). */
export function gatewayIsOrphan(db, site, device) {
  const has = (sql) => { try { return Boolean(db.prepare(sql).get(site, device)); } catch { return false; } };
  if (has('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by IS NOT NULL')) return false;
  if (has('SELECT 1 FROM users WHERE notify_site = ? AND notify_device = ? AND disabled = 0')) return false;
  if (has(`SELECT 1 FROM user_devices d WHERE d.site = ? AND d.gateway_device = ?
    AND NOT EXISTS (SELECT 1 FROM gateway_shares s WHERE s.user_id = d.user_id AND s.site = d.site AND s.device = d.gateway_device)`)) return false;
  return true;
}

export function dropGatewayInfoIfOrphan(db, site, device) {
  if (!gatewayIsOrphan(db, site, device)) return false;
  dropFieldDisplay(db, site, device);   // cách hiển thị trường do chủ trước chọn
  try { return db.prepare('DELETE FROM gateway_info WHERE site = ? AND device = ?').run(site, device).changes > 0; } catch { return false; }
}

/** Tên mặc định lúc đăng ký (chưa đặt): "Gateway N" theo số gateway của tài khoản. */
export function defaultGatewayName(db, site, device, n) {
  if (gatewayName(db, site, device)) return;
  setGatewayName(db, { site, device, name: `Gateway ${n}` });
}

export function mountGatewayNames(app, { db, requireAuth }) {
  migrateGatewayNames(db);
  // Chủ gateway sửa tên đầy đủ / chức năng / địa chỉ nơi lắp. Nhật ký chỉ ghi TÊN TRƯỜNG đã sửa, không chép địa chỉ.
  app.put('/api/gateways/:site/:device/info', requireAuth, (req, res) => {
    const site = String(req.params.site); const device = String(req.params.device);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !gatewaysOfUser(db, u).some((g) => g.site === site && g.device === device && !g.shared)) return res.status(403).json({ error: 'not_owner' });
    const b = req.body || {};
    const { changed, ...info } = setGatewayDetails(db, { site, device, name: b.name, purpose: b.purpose, address: b.address, userId: u.id });
    audit(db, 'gateway_info_updated', { userId: u.id, ip: clientIp(req), detail: `${site}/${device}: ${changed.join(', ') || 'không đổi'}` });
    res.json({ ok: true, site, device, ...info });
  });
  // Chủ gateway đổi tên hiển thị. Chỉ gateway có trong tài khoản này.
  app.put('/api/gateways/:site/:device/name', requireAuth, (req, res) => {
    const site = String(req.params.site); const device = String(req.params.device);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !gatewaysOfUser(db, u).some((g) => g.site === site && g.device === device && !g.shared)) return res.status(403).json({ error: 'not_owner' });
    const name = setGatewayName(db, { site, device, name: req.body?.name, userId: u.id });
    audit(db, 'gateway_renamed', { userId: u.id, ip: clientIp(req), detail: `${site}/${device} → ${name || '(ID)'}` });
    res.json({ ok: true, site, device, name });
  });
}
