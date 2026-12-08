/**
 * GIẤY PHÉP THEO GATEWAY (thay cho gói tháng theo tài khoản — docs/PLANS-PRICING.md).
 *
 *  - Board Waveshare (kind 'mcu'): miễn phí `freeDevices.mcu` thiết bị — xem trực tiếp + điều khiển, KHÔNG lưu gì trên VPS
 *    (app mở: 1 tin/giây; không ai xem: gateway giãn về 1 tin/phút theo storeEveryMs).
 *  - Gateway C# (kind 'pc'): không có suất miễn phí — chưa có giấy phép thì chỉ XEM trực tiếp, không điều khiển, không lưu lịch sử.
 *  - Mua thêm theo THIẾT BỊ với kỳ hạn tháng / năm / trọn đời gateway: số thiết bị được dùng = miễn phí + đã trả,
 *    gateway có giấy phép còn hiệu lực thì lưu lịch sử theo mức "licensed" (mặc định 1 mẫu/phút, giữ 30 ngày).
 *  - Trọn đời = theo vòng đời gateway: mất kết nối liên tục `offlineExpireDays` ngày → giấy phép hết hiệu lực vĩnh viễn (lapsed_at).
 *    Gateway hỏng: admin chuyển giấy phép sang gateway mới tối đa `transfersAllowed` lần.
 *
 * Số liệu nằm trong plans.json → mục "gatewayLicense" (nạp lại tự động, xem entitlements.js). Không thanh toán online:
 * khách chat, admin cấp giấy phép trên trang quản trị.
 *
 * Loại gateway được GHIM lần đầu server thấy phiên bản của nó (recordGatewayKind) và không đổi theo header về sau;
 * admin sửa tay được. (Chưa chống giả mạo tuyệt đối: cần khoá chứng thực nạp từ xưởng cho board — làm sau.)
 */
import { gatewayLicenseConfig } from './entitlements.js';
import { gatewayPlan, tagPlanConfig, lockTags } from './tagPlans.js';

const DAY = 86_400_000;
export const TERMS = Object.freeze(['month', 'year', 'lifetime']);

export function initGatewayLicenseTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_licenses (
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      kind TEXT,
      devices INTEGER NOT NULL DEFAULT 0,
      term TEXT,
      expires_at INTEGER,
      granted_at INTEGER,
      granted_by TEXT,
      note TEXT,
      last_active_at INTEGER,
      lapsed_at INTEGER,
      transfers INTEGER NOT NULL DEFAULT 0,
      transferred_from TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
  // v13: thời gian lưu khách chọn khi mua (30 / 90 / 365 ngày — gatewayLicense.retentionOptions); NULL = mặc định licensed.retentionDays
  const cols = db.prepare('PRAGMA table_info(gateway_licenses)').all().map((c) => c.name);
  if (!cols.includes('retention_days')) db.exec('ALTER TABLE gateway_licenses ADD COLUMN retention_days INTEGER');
  // Ghim loại cho gateway đã từng báo phiên bản (trước khi có bảng này)
  try {
    const now = Date.now();
    db.prepare(`INSERT OR IGNORE INTO gateway_licenses (site, device, kind, last_active_at, created_at, updated_at)
      SELECT site, device, CASE WHEN version LIKE 'mcu%' THEN 'mcu' ELSE 'pc' END, last_seen, ?, ? FROM gateway_clients WHERE version IS NOT NULL`).run(now, now);
  } catch { /* gateway_clients chưa có */ }
}

/** Cấu hình đã chuẩn hoá (mặc định an toàn nếu plans.json thiếu mục). */
export function licenseConfig() {
  const c = gatewayLicenseConfig() || {};
  const n = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
  const tier = (t, d) => ({
    retentionDays: n(t?.retentionDays, d.retentionDays),
    storeEveryMs: n(t?.storeEveryMs, d.storeEveryMs),
    control: t?.control == null ? d.control : Boolean(t.control),
    history: t?.history == null ? d.history : Boolean(t.history),
    viewDevices: n(t?.viewDevices, d.viewDevices),
  });
  return {
    // false (mặc định) = KHÔNG giới hạn theo thiết bị: mọi gateway đủ tính năng, lưu lịch sử vĩnh viễn; giới hạn theo tag (tagPlans.js)
    enabled: c.enabled === true,
    freeDevices: { mcu: n(c.freeDevices?.mcu, 2), pc: n(c.freeDevices?.pc, 0) },
    // Gateway ĐÃ mua: dùng thêm tối đa chừng này thiết bị miễn phí ngoài số đã mua (chỉ dữ liệu trực tiếp, không lưu cloud). Mua 3 → dùng 5.
    freeWithLicense: { mcu: n(c.freeWithLicense?.mcu, 2), pc: n(c.freeWithLicense?.pc, 2) },
    unlicensed: {
      mcu: tier(c.unlicensed?.mcu, { retentionDays: 0, storeEveryMs: 60000, control: true, history: false, viewDevices: 2 }),
      pc: tier(c.unlicensed?.pc, { retentionDays: 0, storeEveryMs: 60000, control: false, history: false, viewDevices: 2 }),
    },
    licensed: tier(c.licensed, { retentionDays: 30, storeEveryMs: 60000, control: true, history: true, viewDevices: 0 }),
    prices: { month: n(c.prices?.month, 5000), year: n(c.prices?.year, 50000), lifetime: n(c.prices?.lifetime, 100000) },
    // Lựa chọn thời gian lưu khi mua: mỗi mục {days, month, year, lifetime} (VND / thiết bị). Chu kỳ lưu cố định licensed.storeEveryMs (1 phút).
    retentionOptions: (Array.isArray(c.retentionOptions) && c.retentionOptions.length ? c.retentionOptions : [{ days: 30, month: 5000, year: 50000, lifetime: 100000 }])
      .filter((o) => o && Number.isInteger(o.days) && o.days > 0)
      .map((o) => ({ days: o.days, month: n(o.month, 0), year: n(o.year, 0), lifetime: n(o.lifetime, 0) })),
    offlineExpireDays: n(c.offlineExpireDays, 365),
    transfersAllowed: n(c.transfersAllowed, 1),
  };
}

const kindOfVersion = (v) => (String(v || '').startsWith('mcu') ? 'mcu' : 'pc');

/** Gọi khi gateway báo phiên bản (gatewayUpdate.recordGatewayClient): ghim loại lần đầu, về sau không đổi. */
export function recordGatewayKind(db, site, device, version) {
  if (!site || !device || !version) return;
  const now = Date.now();
  db.prepare(`INSERT INTO gateway_licenses (site, device, kind, last_active_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, device) DO UPDATE SET kind = COALESCE(gateway_licenses.kind, excluded.kind), last_active_at = excluded.last_active_at`)
    .run(String(site), String(device), kindOfVersion(version), now, now, now);
  invalidate(site, device);
}

const activeAt = new Map();   // "site/device" -> ms lần ghi last_active_at gần nhất (ghi tối đa mỗi giờ)
/** Gateway còn gửi dữ liệu (gọi từ ingest): giữ cho giấy phép trọn đời khỏi bị coi là bỏ đi. */
export function touchGatewayActive(db, site, device, now = Date.now()) {
  const k = `${site}/${device}`;
  if (now - (activeAt.get(k) || 0) < 3_600_000) return;
  activeAt.set(k, now);
  if (activeAt.size > 50_000) activeAt.clear();
  try {
    db.prepare(`INSERT INTO gateway_licenses (site, device, last_active_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET last_active_at = excluded.last_active_at`).run(site, device, now, now, now);
  } catch { /* không làm hỏng ingest */ }
}

const cache = new Map();   // "site/device" -> { v, at }
const CACHE_MS = 5000;
function invalidate(site, device) { cache.delete(`${site}/${device}`); paidKidsCache?.delete(`${site}/${device}`); }
export function clearLicenseCache() { cache.clear(); paidKidsCache?.clear(); }

export function licenseRow(db, site, device) {
  return db.prepare('SELECT * FROM gateway_licenses WHERE site = ? AND device = ?').get(site, device) || null;
}

/** Giấy phép còn hiệu lực lúc `now`? (đã trả, chưa hết hạn, chưa bị thu hồi vì bỏ đi) */
export function licenseActive(row, now = Date.now()) {
  if (!row || !(Number(row.devices) > 0) || row.lapsed_at) return false;
  return row.expires_at == null || Number(row.expires_at) > now;
}

/**
 * Quyền của MỘT gateway: { kind, licensed, freeDevices, paidDevices, deviceLimit, retentionDays, storeEveryMs, control, history, license }.
 * deviceLimit: số thiết bị con dùng được (thiết bị sau đó bị khoá trên app). Không có gì → gateway lạ coi như PC chưa có giấy phép.
 */
export function gatewayEntitlement(db, site, device, now = Date.now()) {
  const k = `${site}/${device}`;
  const hit = cache.get(k);
  if (hit && now - hit.at < CACHE_MS) return hit.v;
  const cfg = licenseConfig();
  const row = (() => { try { return licenseRow(db, site, device); } catch { return null; } })();
  const kind = row?.kind === 'mcu' ? 'mcu' : 'pc';
  if (!cfg.enabled) {
    // gói theo tag (tagPlans.js): lưu lịch sử và nhịp lưu theo gói (record = ghi thêm, history = còn giữ để đọc); tag ngoài gói bị khoá ở annotateDashboard / lockTags
    const plan = tagPlanConfig().enabled ? gatewayPlan(db, site, device, now) : null;
    const open = { site, device, kind, licensed: false, unrestricted: true, freeDevices: 0, paidDevices: 0, deviceLimit: null, retentionDays: 0, storeEveryMs: plan?.storeMs || cfg.licensed.storeEveryMs, control: true, history: plan ? plan.history || plan.keepingHistory : true, record: plan ? plan.history : true, license: null, plan };
    if (cache.size > 20_000) cache.clear();
    cache.set(k, { v: open, at: now });
    return open;
  }
  const licensed = licenseActive(row, now);
  const free = licensed ? cfg.freeWithLicense[kind] : cfg.freeDevices[kind];
  const paid = licensed ? Number(row.devices) : 0;
  const tier = licensed ? cfg.licensed : cfg.unlicensed[kind];
  const v = {
    site, device, kind, licensed,
    freeDevices: free,
    paidDevices: paid,
    deviceLimit: licensed ? free + paid : Math.max(free, tier.viewDevices),
    retentionDays: licensed && Number(row.retention_days) > 0 ? Number(row.retention_days) : tier.retentionDays,
    storeEveryMs: tier.storeEveryMs,
    control: tier.control,
    history: tier.history,
    record: tier.history,
    license: row && Number(row.devices) > 0 ? {
      devices: Number(row.devices), term: row.term, retentionDays: Number(row.retention_days) > 0 ? Number(row.retention_days) : cfg.licensed.retentionDays,
      expiresAt: row.expires_at ?? null, grantedAt: row.granted_at ?? null,
      lapsedAt: row.lapsed_at ?? null, transfers: Number(row.transfers) || 0, active: licensed,
    } : null,
  };
  if (cache.size > 20_000) cache.clear();
  cache.set(k, { v, at: now });
  return v;
}

/** Hàm giới hạn thiết bị cho applyWidgetLimit: (node) → số thiết bị dùng được trên gateway của node (null = không giới hạn). */
export function deviceLimitFn(db, now = Date.now()) {
  return (node) => (node?.gw ? gatewayEntitlement(db, node.gw.site, node.gw.device, now).deviceLimit : null);
}

/**
 * Gắn trạng thái giấy phép vào TỪNG thiết bị của dashboard (webapp hiện nhãn / thẻ "chưa đăng ký"):
 *   lic.state 'free'         trong suất miễn phí của gateway chưa có giấy phép (board: 2 thiết bị) — không lưu dữ liệu cloud
 *             'licensed'     gateway có giấy phép, thiết bị trong hạn mức — lưu lịch sử lic.retentionDays ngày
 *             'unregistered' vượt hạn mức (thiết bị thứ 3 trở đi khi chưa mua) — bị khoá, có nút mua / kích hoạt
 *   lic.history / lic.control / lic.kind / lic.slot (thứ tự trên gateway, từ 1) / lic.limit (số thiết bị dùng được)
 */
export function annotateDashboard(db, dash, now = Date.now()) {
  if (!dash?.devices) return dash;
  const seen = new Map();
  dash.devices = dash.devices.map((d) => {
    if (!d.gw) return d;
    const k = `${d.gw.site}/${d.gw.device}`;
    const slot = (seen.get(k) || 0) + 1; seen.set(k, slot);
    const e = gatewayEntitlement(db, d.gw.site, d.gw.device, now);
    if (e.unrestricted) return lockTags(db, [d], now)[0];
    const locked = d.widgets.length > 0 && d.widgets.every((w) => w.locked);
    // Đã mua: thiết bị 1..paid lưu cloud ('licensed'), tiếp theo tối đa freeWithLicense thiết bị miễn phí ('free', không lưu)
    const state = locked || slot > e.deviceLimit ? 'unregistered' : e.licensed && slot <= e.paidDevices ? 'licensed' : 'free';
    return { ...d, lic: { state, history: state === 'licensed' && e.history, control: state !== 'unregistered' && e.control, kind: e.kind, slot, limit: e.deviceLimit, freeDevices: e.freeDevices, retentionDays: e.history ? e.retentionDays : 0 } };
  });
  return dash;
}

const paidKidsCache = new Map();   // "site/device" -> { v: Set<childId>|null, at }
/**
 * Thiết bị con ĐƯỢC LƯU cloud của gateway: `paidDevices` thiết bị đầu tiên theo thứ tự chủ gateway đã thêm (user_devices.created_at).
 * null = không lọc (gateway không có chủ / chưa có danh sách). Set rỗng = không lưu gì.
 */
export function storedChildren(db, site, device, now = Date.now()) {
  const k = `${site}/${device}`;
  const hit = paidKidsCache.get(k);
  if (hit && now - hit.at < CACHE_MS) return hit.v;
  const e = gatewayEntitlement(db, site, device, now);
  let v = e.unrestricted ? null : new Set();
  if (e.history && e.paidDevices > 0) {
    try {
      const owner = db.prepare('SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)?.claimed_by;
      const kids = owner ? db.prepare('SELECT child_id FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? ORDER BY created_at, id').all(owner, site, device).map((r) => r.child_id) : [];
      v = kids.length ? new Set(kids.slice(0, e.paidDevices)) : null;
    } catch { v = null; }
  }
  if (paidKidsCache.size > 20_000) paidKidsCache.clear();
  paidKidsCache.set(k, { v, at: now });
  return v;
}

/** Mốc thời gian sớm nhất được đọc lịch sử của gateway này (0 nếu không giới hạn). */
export function gatewayRetentionFloor(db, site, device, now = Date.now()) {
  const e = gatewayEntitlement(db, site, device, now);
  if (!e.history) return now;   // không có lịch sử
  return e.retentionDays > 0 ? now - e.retentionDays * DAY : 0;
}

/** {retentionDays, unlimited, history} của gateway — trả kèm API lịch sử (webapp đặt cửa sổ bộ nhớ đệm theo đây). */
export function gatewayRetentionInfo(db, site, device, now = Date.now()) {
  const e = gatewayEntitlement(db, site, device, now);
  return { history: e.history, retentionDays: e.history && e.retentionDays > 0 ? e.retentionDays : (e.history ? null : 0), unlimited: e.history && !(e.retentionDays > 0), licensed: e.licensed };
}

function addMonths(ms, months) { const d = new Date(ms); d.setUTCMonth(d.getUTCMonth() + months); return d.getTime(); }

/**
 * Admin cấp / gia hạn giấy phép: `devices` = tổng số thiết bị ĐÃ TRẢ của gateway (không gồm suất miễn phí), `term` month|year|lifetime,
 * `periods` số kỳ (tháng/năm) cộng thêm. Cùng kỳ hạn + còn hiệu lực → cộng nối tiếp từ hạn cũ; đổi sang trọn đời → bỏ hạn.
 * devices = 0 → thu hồi giấy phép.
 */
export function grantLicense(db, site, device, { devices, term, periods = 1, by = '', note = '', kind = null, retentionDays = null } = {}, now = Date.now()) {
  if (!site || !device) return { error: 'bad_gateway', status: 400 };
  const n = Number(devices);
  if (!Number.isInteger(n) || n < 0 || n > 1000) return { error: 'bad_devices', status: 400 };
  if (kind != null && !['mcu', 'pc'].includes(kind)) return { error: 'bad_kind', status: 400 };
  const opts = licenseConfig().retentionOptions;
  let keep = null;
  if (retentionDays != null && retentionDays !== '') {
    keep = Number(retentionDays);
    if (!opts.some((o) => o.days === keep)) return { error: 'bad_retention', status: 400, allowed: opts.map((o) => o.days) };
  }
  const cur = licenseRow(db, site, device);
  if (keep == null) keep = cur?.retention_days ?? null;   // không chọn → giữ lựa chọn cũ
  let t = null; let exp = null;
  if (n > 0) {
    if (!TERMS.includes(term)) return { error: 'bad_term', status: 400 };
    const p = Number(periods);
    if (term !== 'lifetime' && (!Number.isInteger(p) || p < 1 || p > 120)) return { error: 'bad_periods', status: 400 };
    t = term;
    if (term !== 'lifetime') {
      const base = cur && cur.term === term && licenseActive(cur, now) && cur.expires_at != null ? Number(cur.expires_at) : now;
      exp = addMonths(base, term === 'year' ? 12 * p : p);
    }
  }
  db.prepare(`INSERT INTO gateway_licenses (site, device, kind, devices, term, expires_at, retention_days, granted_at, granted_by, note, lapsed_at, created_at, updated_at)
    VALUES (@site, @device, @kind, @n, @t, @exp, @keep, @now, @by, @note, NULL, @now, @now)
    ON CONFLICT(site, device) DO UPDATE SET kind = COALESCE(@kind, gateway_licenses.kind), devices = @n, term = @t, expires_at = @exp, retention_days = @keep,
      granted_at = @now, granted_by = @by, note = @note, lapsed_at = NULL, updated_at = @now`)
    .run({ site, device, kind, n, t, exp, keep, now, by: String(by || '').slice(0, 80), note: String(note || '').slice(0, 200) });
  invalidate(site, device);
  return { ok: true, entitlement: gatewayEntitlement(db, site, device, now) };
}

/** Chuyển giấy phép sang gateway mới (gateway cũ hỏng). Giới hạn `transfersAllowed` lần; gateway đích giữ loại của chính nó. */
export function transferLicense(db, from, to, { by = '' } = {}, now = Date.now()) {
  const cfg = licenseConfig();
  const src = licenseRow(db, from.site, from.device);
  if (!src || !(Number(src.devices) > 0)) return { error: 'no_license', status: 404 };
  if ((Number(src.transfers) || 0) >= cfg.transfersAllowed) return { error: 'transfer_limit', status: 409 };
  if (from.site === to.site && from.device === to.device) return { error: 'same_gateway', status: 400 };
  const dst = licenseRow(db, to.site, to.device);
  if (dst && licenseActive(dst, now)) return { error: 'target_licensed', status: 409 };
  db.transaction(() => {
    db.prepare(`INSERT INTO gateway_licenses (site, device, devices, term, expires_at, retention_days, granted_at, granted_by, note, transfers, transferred_from, last_active_at, created_at, updated_at)
      VALUES (@site, @device, @n, @t, @exp, @keep, @now, @by, @note, @tr, @fromKey, @now, @now, @now)
      ON CONFLICT(site, device) DO UPDATE SET devices = @n, term = @t, expires_at = @exp, retention_days = @keep, granted_at = @now, granted_by = @by, note = @note,
        transfers = @tr, transferred_from = @fromKey, lapsed_at = NULL, last_active_at = @now, updated_at = @now`)
      .run({ site: to.site, device: to.device, n: src.devices, t: src.term, exp: src.expires_at, keep: src.retention_days ?? null, now, by: String(by || '').slice(0, 80), note: src.note || '', tr: (Number(src.transfers) || 0) + 1, fromKey: `${from.site}/${from.device}` });
    db.prepare('UPDATE gateway_licenses SET devices = 0, term = NULL, expires_at = NULL, note = ?, updated_at = ? WHERE site = ? AND device = ?')
      .run(`đã chuyển sang ${to.site}/${to.device}`, now, from.site, from.device);
  })();
  invalidate(from.site, from.device); invalidate(to.site, to.device);
  return { ok: true, entitlement: gatewayEntitlement(db, to.site, to.device, now) };
}

/** Giấy phép trọn đời của gateway mất kết nối quá offlineExpireDays → thu hồi vĩnh viễn (chạy định kỳ cùng việc dọn lịch sử). */
export function lapseAbandonedLicenses(db, now = Date.now()) {
  if (!licenseConfig().enabled) return 0;
  const days = licenseConfig().offlineExpireDays;
  if (!(days > 0)) return 0;
  const r = db.prepare(`UPDATE gateway_licenses SET lapsed_at = ?, updated_at = ?
    WHERE devices > 0 AND lapsed_at IS NULL AND last_active_at IS NOT NULL AND last_active_at < ?`).run(now, now, now - days * DAY);
  if (r.changes) clearLicenseCache();
  return r.changes;
}

/** Gateway của một tài khoản (đã gắn hoặc có thiết bị con) kèm quyền + số thiết bị đang dùng — cho trang Gói dịch vụ. */
export function userGatewayLicenses(db, user, now = Date.now()) {
  const keys = new Map();
  const add = (site, device) => { if (site && device) keys.set(`${site}/${device}`, { site, device }); };
  for (const r of db.prepare('SELECT site, device FROM hardware_devices WHERE claimed_by = ?').all(user.id)) add(r.site, r.device);
  let used = { get: () => ({ n: 0 }) };
  try {
    for (const r of db.prepare('SELECT DISTINCT site, gateway_device AS device FROM user_devices WHERE user_id = ?').all(user.id)) add(r.site, r.device);
    used = db.prepare('SELECT COUNT(*) AS n FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ?');
  } catch { /* bảng user_devices chưa có (DB thử) */ }
  const nameOf = (() => { try { const s = db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?'); return (a, b) => s.get(a, b)?.name || ''; } catch { return () => ''; } })();
  return [...keys.values()].map(({ site, device }) => {
    const e = gatewayEntitlement(db, site, device, now);
    return { ...e, name: nameOf(site, device), usedDevices: used.get(user.id, site, device).n };
  });
}

/** Giá công khai (VND / thiết bị) cho trang Gói dịch vụ. */
export function licensePrices() {
  const c = licenseConfig();
  return { enabled: c.enabled, ...c.prices, retentionOptions: c.retentionOptions, storeEveryMs: c.licensed.storeEveryMs, freeDevices: c.freeDevices, freeWithLicense: c.freeWithLicense, licensed: { retentionDays: c.licensed.retentionDays, storeEveryMs: c.licensed.storeEveryMs },
    unlicensed: c.unlicensed, offlineExpireDays: c.offlineExpireDays, transfersAllowed: c.transfersAllowed };
}
