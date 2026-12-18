/**
 * Gateway khai báo cấu trúc thiết bị (Dynamic Discovery).
 *
 * Gateway (Node-RED / GatewayApp) publish RETAIN lên `<base>/config` mỗi khi thêm/bớt thiết bị con
 * (và khi khởi động lại):
 *   { "gw": "GW01", "devices": [
 *       { "id": "bien_ap_01", "name": "Biến áp", "fields": [
 *           { "key": "temp", "lbl": "Nhiệt độ", "unit": "°C", "widget": "gauge" },
 *           { "key": "run",  "lbl": "Chạy", "widget": "switch", "writable": true } ] } ] }
 * Telemetry vẫn là `<base>/telemetry`: { "schema":2, "ts":…, "d" | "data": { id: { key: value } } }.
 *
 * Server: kiểm tra + chuẩn hoá → upsert bảng gateway_configs → đồng bộ user_devices (thêm/bớt thiết bị
 * con kiểu 'dynamic') → webapp nhận config qua MQTT (retain) hoặc tải lại /api/v1/ui/dashboard là tự vẽ lại.
 * Widget chỉ là GỢI Ý hiển thị; quyền ghi lệnh vẫn do server quyết (limits/critical của tem, step-up).
 */
import { cleanSolution, gatewaySolution, setGatewaySolution } from './gatewaySolution.js';
import crypto from 'node:crypto';

const ID = /^[a-zA-Z0-9_-]{1,48}$/;
const KEY = /^[A-Za-z0-9_]{1,32}$/;
export const MAX_CONFIG_BYTES = Number(process.env.POLICY_MAX_CONFIG_BYTES || 16384);
// Trần phải ≥ sức chứa của board (kFieldsMax = 1024 field, có thể dồn vào MỘT thiết bị con): thấp hơn là webapp âm thầm thiếu dữ liệu.
const MAX_DEVICES = 256;
const MAX_FIELDS = 1024;

// Cấu hình lớn hơn một bản tin MQTT: board gửi nhiều phần {cfg, i, n, z: base64}, cfg = 16 hex đầu của SHA-256 bản đầy đủ.
const PART_MAX = 64;
const ASSEMBLED_MAX = 512 * 1024;
const PART_TTL_MS = 5 * 60_000;
const pending = new Map(); // khoá gateway -> { id, n, parts, at }

export const isConfigPart = (p) => !!p && typeof p === 'object' && typeof p.cfg === 'string';

/** Nhận một phần. @returns {{ wait: true } | { ok: true, payload: object } | { error: string }} */
export function takeConfigPart(key, p, now = Date.now()) {
  const n = Number(p.n); const i = Number(p.i);
  if (!/^[0-9a-f]{16}$/.test(p.cfg) || !Number.isInteger(n) || n < 1 || n > PART_MAX || !Number.isInteger(i) || i < 0 || i >= n || typeof p.z !== 'string') {
    return { error: 'config_part_shape' };
  }
  for (const [k, v] of pending) if (now - v.at > PART_TTL_MS) pending.delete(k);
  let s = pending.get(key);
  if (!s || s.id !== p.cfg || s.n !== n) { s = { id: p.cfg, n, parts: new Map(), at: now }; pending.set(key, s); }
  s.at = now;
  s.parts.set(i, Buffer.from(p.z, 'base64'));
  let size = 0;
  for (const b of s.parts.values()) size += b.length;
  if (size > ASSEMBLED_MAX) { pending.delete(key); return { error: 'config_too_large' }; }
  if (s.parts.size < n) return { wait: true };
  pending.delete(key);
  const full = Buffer.concat(Array.from({ length: n }, (_, k) => s.parts.get(k)));
  if (crypto.createHash('sha256').update(full).digest('hex').slice(0, 16) !== s.id) return { error: 'config_part_hash' };
  try { return { ok: true, payload: JSON.parse(full.toString('utf8')) }; } catch { return { error: 'config_part_json' }; }
}

/** Tên widget phía gateway → kind của UI contract. Lạ → kpi. */
export const GW_WIDGET_TO_KIND = Object.freeze({
  gauge: 'gauge',
  tank: 'tank',
  chart: 'line',
  line: 'line',
  bar: 'bar',
  sparkline: 'sparkline',
  ring: 'ring',
  kpi: 'kpi',
  value: 'kpi',
  text: 'text',
  chip: 'chip',
  led_status: 'status',
  led: 'status',
  status: 'status',
  switch: 'toggle',
  toggle: 'toggle',
  slider: 'slider',
});

/** Màu nhấn + biểu tượng thẻ: danh sách trắng, lạ → bỏ (webapp dùng mặc định). */
export const DEVICE_COLORS = Object.freeze(['blue', 'green', 'yellow', 'red', 'purple', 'orange']);
const ICON = /^[a-z0-9_]{1,16}$/;

const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const num = (v) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : undefined);

/**
 * Nhãn các mã của một trường MÃ TRẠNG THÁI: [{ v: số nguyên, t: nhãn ≤ 24, c?: '#rrggbb' }] — tối đa 12 mã, bỏ mã lẻ / trùng / thiếu nhãn,
 * cần ≥ 2 mã mới là trường trạng thái. null = không phải trường trạng thái.
 */
export function cleanStates(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [], seen = new Set();
  for (const x of raw.slice(0, 12)) {
    const v = num(x?.v); const tx = clip(x?.t, 24).replace(/[<>]/g, '');
    if (v === undefined || !Number.isInteger(v) || !tx || seen.has(v)) continue;
    seen.add(v);
    out.push(/^#[0-9a-f]{6}$/i.test(String(x.c || '')) ? { v, t: tx, c: String(x.c).toLowerCase() } : { v, t: tx });
  }
  return out.length >= 2 ? out : null;
}

/** @returns {{ ok: true, devices: Array } | { error: string }} */
export function sanitizeConfig(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'config_not_object' };
  if (!Array.isArray(payload.devices)) return { error: 'config_devices_missing' };
  if (payload.devices.length > MAX_DEVICES) return { error: 'config_too_many_devices' };

  const seen = new Set();
  const devices = [];
  for (const d of payload.devices) {
    const id = clip(d?.id, 48);
    if (!ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const fields = [];
    const keys = new Set();
    for (const f of (Array.isArray(d.fields) ? d.fields : []).slice(0, MAX_FIELDS)) {
      const key = clip(f?.key, 32);
      if (!KEY.test(key) || keys.has(key)) continue;
      keys.add(key);
      const widget = clip(f.widget, 24).toLowerCase();
      const out = {
        key,
        lbl: clip(f.lbl ?? f.label ?? key, 60) || key,
        widget: GW_WIDGET_TO_KIND[widget] ? widget : 'kpi',
      };
      if (f.unit) out.unit = clip(f.unit, 16);
      if (f.writable === true) out.writable = true;
      // fb = khoá field ĐẦU VÀO của cùng thiết bị (DI nối cảm biến/tiếp điểm relay) phản ánh trạng thái thật của tải đang điều khiển.
      if (out.writable && f.fb) { const fb = clip(f.fb, 32); if (KEY.test(fb) && fb !== key) out.fb = fb; }
      // toggleMs = đầu ra số: ms tối thiểu giữa hai lần đổi trạng thái (bảo vệ tiếp điểm relay); server chặn lệnh, webapp đếm ngược.
      const tms = num(f.toggleMs);
      if (out.writable && tms !== undefined && tms > 0) out.toggleMs = Math.min(3_600_000, Math.round(tms));
      // states = trường MÃ TRẠNG THÁI nhiều giá trị (0 Dừng, 1 Chạy, 2 Lỗi…): biểu đồ vẽ dòng thời gian nhiều màu thay vì trung bình (xem cleanStates).
      const sts = cleanStates(f.states); if (sts) out.states = sts;
      if (f.on) out.on = clip(f.on, 24);
      if (f.off) out.off = clip(f.off, 24);
      const low = num(f.low); const high = num(f.high);
      if (low !== undefined) out.low = low;
      if (high !== undefined) out.high = high;
      const min = num(f.min); const max = num(f.max); const step = num(f.step);
      if (min !== undefined) out.min = min;
      if (max !== undefined) out.max = max;
      if (step !== undefined && step > 0) out.step = step;
      fields.push(out);
    }
    const dev = { id, name: clip(d.name, 120) || id, fields };
    const icon = clip(d.icon, 16).toLowerCase();
    if (ICON.test(icon)) dev.icon = icon;
    const color = clip(d.color, 12).toLowerCase();
    if (DEVICE_COLORS.includes(color)) dev.color = color;
    devices.push(dev);
  }
  return { ok: true, devices };
}

export function migrateGatewayConfigs(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_configs (
      tenant_id TEXT NOT NULL,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      rev INTEGER NOT NULL DEFAULT 1,
      hash TEXT NOT NULL,
      devices TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, site, device)
    );
  `);
}

export function getGatewayConfig(db, { tenantId = 'default', site, device }) {
  migrateGatewayConfigs(db);
  const row = db.prepare('SELECT * FROM gateway_configs WHERE tenant_id = ? AND site = ? AND device = ?')
    .get(tenantId, site, device);
  if (!row) return null;
  return { site, device, rev: row.rev, updatedAt: row.updated_at, devices: JSON.parse(row.devices) };
}

/** Thiết bị con đã khai báo (nhà máy + gateway): fields, icon, color — dùng dựng widget + kiểu thẻ động. */
export function deviceOf(db, { site, gateway, childId }) {
  migrateGatewayConfigs(db);
  const rows = db.prepare('SELECT devices FROM gateway_configs WHERE site = ? AND device = ?').all(site, gateway);
  for (const r of rows) {
    const d = JSON.parse(r.devices).find((x) => x.id === childId);
    if (d) return d;
  }
  return null;
}

/** Các field đã khai báo của một thiết bị con. */
export function fieldsOf(db, args) {
  return deviceOf(db, args)?.fields || [];
}

/**
 * Upsert cấu trúc mới nhất + đồng bộ danh sách thiết bị con của người dùng thuộc gateway này.
 * Cấu hình không đổi (hash trùng) → không làm gì (gateway gửi lại khi reconnect cũng được).
 */
export function applyGatewayConfig(db, { tenantId = 'default', site, device, payload }) {
  const clean = sanitizeConfig(payload);
  if (clean.error) return clean;
  migrateGatewayConfigs(db);

  // Kiểu UI (giải pháp) do QUẢN TRỊ VIÊN gán và khoá (admin: tab Gateway). `solution` gateway báo kèm cấu hình bị BỎ QUA: giải pháp gắn chặt
  // với bộ thiết bị/field cần có, gateway tự đổi sẽ làm lệch sơ đồ và field bắt buộc.
  const solChanged = false;

  const json = JSON.stringify(clean.devices);
  const hash = crypto.createHash('sha256').update(json).digest('hex');
  const now = Date.now();
  const prev = db.prepare('SELECT rev, hash FROM gateway_configs WHERE tenant_id = ? AND site = ? AND device = ?')
    .get(tenantId, site, device);
  if (prev && prev.hash === hash) return { ok: true, changed: solChanged, rev: prev.rev, devices: clean.devices.length };

  const rev = (prev?.rev || 0) + 1;
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO gateway_configs (tenant_id, site, device, rev, hash, devices, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, site, device) DO UPDATE
        SET rev = excluded.rev, hash = excluded.hash, devices = excluded.devices, updated_at = excluded.updated_at
    `).run(tenantId, site, device, rev, hash, json, now);
    return syncUserDevices(db, { site, device, devices: clean.devices });
  });
  const sync = tx();
  return { ok: true, changed: true, rev, devices: clean.devices.length, ...sync };
}

/**
 * Gateway đăng ký lúc chưa có thiết bị nào được server gắn một thẻ "hub" giữ chỗ (child_id = tên gateway, type iot-hub, widget `online` đọc d.online).
 * Gateway không bao giờ gửi d.<tên gateway>.online nên thẻ đó báo offline mãi. Khi gateway đã khai báo thiết bị thật thì xoá thẻ giữ chỗ
 * (gateway còn sống hay không đã có trạng thái gateway/telemetry của các thiết bị con).
 */
export function dropHubPlaceholders(db, { site = null, device = null } = {}) {
  const where = site ? 'AND site = ? AND gateway_device = ?' : '';
  const args = site ? [site, device] : [];
  return db.prepare(`DELETE FROM user_devices
    WHERE type = 'iot-hub' AND child_id = gateway_device ${where}
      AND EXISTS (SELECT 1 FROM user_devices d WHERE d.user_id = user_devices.user_id AND d.site = user_devices.site
                  AND d.gateway_device = user_devices.gateway_device AND d.type = 'dynamic')`).run(...args).changes;
}

/**
 * Chủ gateway (users.notify_site/notify_device) nhận thiết bị con khai báo: thêm mới / đổi tên,
 * và gỡ các thiết bị 'dynamic' không còn trong config. Thiết bị gắn bằng QR (type khác) giữ nguyên.
 */
function syncUserDevices(db, { site, device, devices }) {
  // Chủ gateway: user có gateway này làm gateway chính HOẶC đã thêm nó (nhiều gateway) và đang giữ tem
  const users = db.prepare(`SELECT id FROM users WHERE (notify_site = ? AND notify_device = ?)
    OR id IN (SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by IS NOT NULL)
    OR id IN (SELECT user_id FROM user_devices WHERE site = ? AND gateway_device = ?)`).all(site, device, site, device, site, device);
  let added = 0; let removed = 0;
  const ids = devices.map((d) => d.id);
  for (const u of users) {
    for (const d of devices) {
      // khoá theo gateway: gateway khác cùng site trùng id thiết bị con là thẻ KHÁC, không kéo thẻ của nó về đây
      const ex = db.prepare('SELECT id, type FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? AND child_id = ?')
        .get(u.id, site, device, d.id);
      if (ex) {
        if (ex.type === 'dynamic') {
          db.prepare('UPDATE user_devices SET title = ? WHERE id = ?').run(d.name, ex.id);
        }
        continue;
      }
      db.prepare(`
        INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, binds, created_at)
        VALUES (?, ?, ?, ?, ?, 'dynamic', ?, NULL, ?)
      `).run(`ud_${crypto.randomBytes(6).toString('hex')}`, u.id, site, device, d.id, d.name, Date.now());
      added += 1;
    }
    const stale = db.prepare(`SELECT id, child_id FROM user_devices
      WHERE user_id = ? AND site = ? AND gateway_device = ? AND type = 'dynamic'`).all(u.id, site, device)
      .filter((r) => !ids.includes(r.child_id));
    for (const r of stale) {
      db.prepare('DELETE FROM user_devices WHERE id = ?').run(r.id);
      removed += 1;
    }
  }
  if (devices.length) removed += dropHubPlaceholders(db, { site, device });
  return { users: users.length, added, removed };
}
