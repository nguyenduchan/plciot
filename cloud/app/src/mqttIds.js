import { newMqttId, isValidMqttId, DEFAULT_TENANT } from './contract.js';

/**
 * Id MQTT ngẫu nhiên của gateway (devices.mqtt_id): server cấp, lưu DB, ánh xạ tới tenant/site/device (và cấu hình
 * gateway qua site/device). Gateway ghép id này vào topic `gw/<mqttId>/<kind>`; ingest tra ngược id → thiết bị.
 */

/** Thêm cột + chỉ mục duy nhất; thiết bị cũ chưa có id được cấp id ngẫu nhiên. */
export function ensureMqttIdColumn(db) {
  const cols = db.prepare("PRAGMA table_info('devices')").all().map((c) => c.name);
  if (!cols.length) return;   // chưa có bảng devices (DB tối giản trong test)
  if (!cols.includes('mqtt_id')) db.exec('ALTER TABLE devices ADD COLUMN mqtt_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_mqtt_id ON devices(mqtt_id)');
  const missing = db.prepare("SELECT id FROM devices WHERE mqtt_id IS NULL OR mqtt_id = ''").all();
  const set = db.prepare('UPDATE devices SET mqtt_id = ? WHERE id = ?');
  for (const r of missing) set.run(uniqueMqttId(db), r.id);
}

/** Sinh id chưa dùng (va chạm 64 bit gần như không xảy ra, nhưng vẫn kiểm tra). */
export function uniqueMqttId(db) {
  for (let i = 0; i < 8; i++) {
    const id = newMqttId();
    if (!db.prepare('SELECT 1 FROM devices WHERE mqtt_id = ?').get(id)) return id;
  }
  throw new Error('mqtt_id_exhausted');
}

const cache = new Map();   // mqttId → { at, row }
const TTL_MS = 30_000;

export function clearMqttIdCache() { cache.clear(); }

/** Tra thiết bị theo id MQTT (chỉ thiết bị active). Có cache ngắn vì ingest gọi cho mỗi gói tin. */
export function deviceByMqttId(db, mqttId) {
  if (!isValidMqttId(mqttId)) return null;
  const hit = cache.get(mqttId);
  const now = Date.now();
  if (hit && now - hit.at < TTL_MS) return hit.row;
  const row = db.prepare(
    "SELECT id, tenant_id, site, device, mqtt_user, mqtt_id, profile, status FROM devices WHERE mqtt_id = ? AND status = 'active'",
  ).get(mqttId) || null;
  cache.set(mqttId, { at: now, row });
  return row;
}

/** Id MQTT của gateway theo tenant/site/device (null nếu chưa cấp). */
export function mqttIdFor(db, tenant, site, device) {
  try {
    return mqttIdForUnsafe(db, tenant, site, device);
  } catch {
    return null;   // DB chưa có cột/bảng (bản cũ chưa migrate) → coi như chưa cấp id
  }
}

function mqttIdForUnsafe(db, tenant, site, device) {
  const row = db.prepare(
    "SELECT mqtt_id FROM devices WHERE tenant_id = ? AND site = ? AND device = ? AND status = 'active'",
  ).get(tenant || DEFAULT_TENANT, site, device);
  if (row?.mqtt_id) return row.mqtt_id;
  const any = db.prepare(
    "SELECT mqtt_id FROM devices WHERE site = ? AND device = ? AND status = 'active' ORDER BY id LIMIT 1",
  ).get(site, device);
  return any?.mqtt_id || null;
}

/**
 * Mọi gateway user đang dùng: gateway chính (users.notify_site/device) + mọi gateway có thiết bị trong user_devices.
 * Webapp thêm được NHIỀU gateway: ACL MQTT, topic webapp subscribe và điều khiển đều dựa trên danh sách này.
 * @returns {{site:string, device:string, mqttId:string|null}[]}  (gateway chính luôn đứng đầu nếu có)
 */
export function gatewaysOfUser(db, user) {
  const tenant = user?.tenant_id || DEFAULT_TENANT;
  const seen = new Map();
  const add = (site, device) => {
    if (!site || !device) return;
    const k = `${site}/${device}`;
    if (seen.has(k)) return;
    let name = '';   // tên hiển thị do chủ đặt (gatewayNames.js); ID site/device không đổi
    try { name = db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || ''; } catch { /* chưa có bảng */ }
    let shared = false;   // có nhờ chủ chia sẻ (gatewayShares.js)
    let control = false;  // chủ có cho điều khiển không (alert_members.can_control; cùng điều kiện mayControlShare)
    try { shared = Boolean(db.prepare('SELECT 1 FROM gateway_shares WHERE user_id = ? AND site = ? AND device = ?').get(user.id, site, device)); } catch { /* chưa có bảng */ }
    if (shared) {
      try {
        control = Boolean(db.prepare(`SELECT 1 FROM alert_members m JOIN hardware_devices h ON h.site = m.site AND h.device = m.device AND h.claimed_by = m.owner_id
          WHERE m.user_id = ? AND m.site = ? AND m.device = ? AND m.state = 'accepted' AND m.can_control = 1`).get(user.id, site, device));
      } catch { /* chưa có bảng */ }
    }
    let info = null;   // chức năng, địa chỉ nơi lắp (nhập tay)
    try { info = db.prepare('SELECT purpose, address FROM gateway_info WHERE site = ? AND device = ?').get(site, device) || null; } catch { /* chưa có bảng */ }
    seen.set(k, { site, device, name, ...(info?.purpose ? { purpose: info.purpose } : {}), ...(info?.address ? { address: info.address } : {}), mqttId: mqttIdFor(db, tenant, site, device), ...(shared ? { shared, control } : {}) });
  };
  // Vùng riêng mặc định <site tự sinh>/plc01 (d_u<id> khi chưa/không còn gateway — sites.js; d_<tên> do quản trị tạo; s_<hex> của đăng nhập dễ) KHÔNG phải gateway: rỗng thì không liệt kê
  // (trước đây hiện thành tab "plc01 · d_u<id>" trống, không gỡ được). Có thiết bị / phần cứng thật ở đó thì vẫn liệt kê.
  const placeholder = user?.id && user?.notify_device === 'plc01' && /^[ds]_/.test(user?.notify_site || '') && (() => {
    try {
      if (db.prepare('SELECT 1 FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? LIMIT 1').get(user.id, user.notify_site, user.notify_device)) return false;
      if (db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(user.notify_site, user.notify_device)) return false;
    } catch { /* bảng chưa có: coi như rỗng */ }
    return true;
  })();
  if (!placeholder) add(user?.notify_site, user?.notify_device);
  try {
    for (const r of db.prepare('SELECT DISTINCT site, gateway_device FROM user_devices WHERE user_id = ? ORDER BY created_at').all(user.id)) add(r.site, r.gateway_device);
  } catch { /* chưa có bảng user_devices */ }
  return [...seen.values()];
}
