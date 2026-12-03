import { gatewayEntitlement } from './gatewayLicense.js';

/**
 * THỜI HẠN LƯU LỊCH SỬ: theo GIẤY PHÉP TỪNG GATEWAY (gatewayLicense.js) — purge / bù dữ liệu / mốc đọc đều tính theo gateway.
 * Phần dưới đây (users.retention_days) chỉ còn cho tương thích API cũ (retentionInfo), không quyết định xoá nữa.
 * History retention per account (plan).
 *   users.retention_days  NULL → default plan (HISTORY_DEFAULT_DAYS, 1 day)
 *                         0    → unlimited
 *                         N≥4  → N days (paid tiers are not fixed: any N from 4 up)
 * Several accounts may share a site/device; the longest retention wins.
 */
const DAY = 86_400_000;
export const MIN_PAID_DAYS = 4;

export function defaultDays() {
  const n = Number(process.env.HISTORY_DEFAULT_DAYS);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** Days kept for one account; Infinity = unlimited. */
export function effectiveDays(user) {
  const d = user?.retention_days;
  if (d == null) return defaultDays();
  return d === 0 ? Infinity : d;
}

export function retentionInfo(user) {
  const d = effectiveDays(user);
  return { retentionDays: Number.isFinite(d) ? d : null, unlimited: !Number.isFinite(d), plan: user?.retention_days == null ? 'default' : 'custom' };
}

/** Số ngày lưu LỊCH SỬ của một gateway theo giấy phép; Infinity = không giới hạn; 0 = không lưu (chỉ xem trực tiếp). */
export function deviceRetentionDays(db, site, device) {
  const e = gatewayEntitlement(db, site, device);
  if (!e.history) return 0;
  return e.retentionDays > 0 ? e.retentionDays : Infinity;
}

/** Earliest ts (ms) the account may read; 0 when unlimited. */
export function retentionFloor(user, now = Date.now()) {
  const d = effectiveDays(user);
  return Number.isFinite(d) ? now - d * DAY : 0;
}

/** Parse admin input: "default" | "unlimited" | integer ≥ 4. Returns {value} or {error}. */
export function parseRetention(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (s === 'default' || s === 'null') return { value: null };
  if (['unlimited', 'inf', 'infinity', '0', '∞'].includes(s)) return { value: 0 };
  const n = Number(s);
  if (!Number.isInteger(n) || n < MIN_PAID_DAYS) return { error: `retention must be "default", "unlimited" or an integer >= ${MIN_PAID_DAYS}` };
  return { value: n };
}

export function setRetention(db, userId, value) {
  db.prepare('UPDATE users SET retention_days = ? WHERE id = ?').run(value, userId);
}

const CHUNK = () => { const n = Number(process.env.PURGE_CHUNK_ROWS); return Number.isInteger(n) && n >= 1000 ? n : 5000; };

/**
 * Xoá/gộp theo LÔ nhỏ: mỗi lệnh chỉ giữ khoá ghi vài chục ms; bản bất đồng bộ nhường vòng lặp sự kiện giữa các lô
 * để việc nhận tin MQTT không bị đứng khi DB lớn. Hàm đồng bộ (cho test) chạy hết một mạch.
 */
function drain(gen) { let t = 0; for (const n of gen) t += n; return t; }
async function drainAsync(gen) { let t = 0; for (const n of gen) { t += n; await new Promise((r) => setImmediate(r)); } return t; }

function* purgeSteps(db, now) {
  const lim = CHUNK();
  // 1) Dữ liệu mồ côi (gateway không còn trong hardware_devices): giữ mặc định defaultDays
  const delOrphan = db.prepare(`
    DELETE FROM mqtt_events WHERE id IN (
      SELECT id FROM mqtt_events e
      WHERE ts < ? AND NOT EXISTS (SELECT 1 FROM hardware_devices h WHERE h.site = e.site AND h.device = e.device)
      LIMIT ${lim})`);
  const cutoff = now - defaultDays() * DAY;
  for (;;) { const n = delOrphan.run(cutoff).changes; if (!n) break; yield n; if (n < lim) break; }

  // 2) Từng gateway theo giấy phép: có lưu lịch sử → retentionDays (0 = không giới hạn); không lưu → mọi sự kiện cũ hơn defaultDays
  const del = db.prepare(`DELETE FROM mqtt_events WHERE id IN (SELECT id FROM mqtt_events WHERE site = ? AND device = ? AND ts < ? LIMIT ${lim})`);
  for (const g of db.prepare('SELECT site, device FROM hardware_devices').all()) {
    const e = gatewayEntitlement(db, g.site, g.device, now);
    const days = e.history ? (e.retentionDays > 0 ? e.retentionDays : Infinity) : defaultDays();
    if (!Number.isFinite(days)) continue;
    for (;;) { const n = del.run(g.site, g.device, now - days * DAY).changes; if (!n) break; yield n; if (n < lim) break; }
  }
}

/**
 * Delete expired events honouring each site/device's longest plan.
 * Pairs with no explicit plan use the default; pairs with an explicit plan are handled per pair.
 */
export function purgeByPlan(db, now = Date.now()) { return drain(purgeSteps(db, now)); }
export function purgeByPlanAsync(db, now = Date.now()) { return drainAsync(purgeSteps(db, now)); }

/** Remove every stored event of one device namespace (ownership change / user request). */
export function wipeDeviceHistory(db, site, device) {
  return db.prepare('DELETE FROM mqtt_events WHERE site = ? AND device = ?').run(site, device).changes;
}
