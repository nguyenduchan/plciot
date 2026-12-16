/**
 * GÓI THEO MỖI GATEWAY, MUA MỘT LẦN DÙNG VĨNH VIỄN theo vòng đời gateway (plans.json → tagPlans, docs/BILLING.md).
 *   1 tag = 1 giá trị đo hoặc 1 điểm điều khiển (field của thiết bị con). Tag đếm theo thứ tự chủ gateway thêm thiết bị;
 *   tag ngoài gói: bị khoá trên app (không hiện, không điều khiển) và không lưu lên máy chủ.
 *   trial   Miễn phí: CHỈ ĐIỀU KHIỂN (điểm điều khiển + trạng thái của nó), không lưu lịch sử
 *   basic   Cơ bản: giám sát + điều khiển đến 100 điểm, không lưu lịch sử
 *   s10, s20, station, s50, factory   Lưu trữ 10 / 20 / 30 / 50 / 100 điểm: thêm lưu lịch sử vĩnh viễn (thưa dần, historyTiers.js)
 *   plus    gói cũ (Mở rộng), không bán nữa, giữ cho gateway đã được cấp
 * Số điểm cố định theo gói. Gói có lưu được chỉnh NHỊP LƯU tuỳ ý cho TỪNG khoảng tuổi dữ liệu (30 ngày gần nhất và mỗi tầng
 * thưa dần) trong giới hạn tagPlans.store.limits; chỉ trả thêm khi chi phí đĩa vượt giá gói (planQuote.js).
 * Mất quyền lưu lịch sử (hết hạn gói cũ trả theo kỳ, hạ gói): dữ liệu đã lưu còn GIỮ keepHistoryAfterExpiryDays ngày rồi mới xoá.
 * id lưu trong DB (gateway_plans.plan) — không đổi id đang dùng.
 */
import { tagPlansConfigRaw } from './entitlements.js';
import { deviceToUiNode } from './uiContract.js';
import { deviceOf } from './gatewayConfig.js';
import { historyTiers } from './historyTiers.js';
import { isLan } from './deployMode.js';

const DAY = 86_400_000;
/** expires_at của gói mua vĩnh viễn (31/12/9999). */
export const LIFETIME = 253_402_214_400_000;
const DEFAULTS = {
  trial: { label: 'Miễn phí', price: 0, tags: 8, history: false, controlOnly: true, members: 1 },
  basic: { label: 'Cơ bản', price: 120_000, tags: 100, history: false, members: 5 },
  s10: { label: 'Lưu trữ 10', price: 600_000, tags: 10, history: true, members: 5 },
  s20: { label: 'Lưu trữ 20', price: 900_000, tags: 20, history: true, members: 5 },
  station: { label: 'Lưu trữ 30', price: 1_100_000, tags: 30, history: true, members: 5 },
  s50: { label: 'Lưu trữ 50', price: 1_800_000, tags: 50, history: true, members: 5 },
  factory: { label: 'Lưu trữ 100', price: 3_800_000, tags: 100, history: true, members: null },
  plus: { label: 'Mở rộng', price: 0, tags: 150, history: true, members: 15, hidden: true },
};
/**
 * Nhịp lưu chọn được cho gói có lưu (includedSec đã nằm trong giá gói) và số liệu tính chi phí đĩa trong `years` năm:
 * giá VPS mỗi tháng, đĩa dùng được cho dữ liệu, số bản dữ liệu (bản đang chạy + sao lưu), byte một dòng lịch sử theo số điểm
 * (kể cả chỉ mục, đo ngày 08/12/2026 bằng dữ liệu giả lập).
 */
const STORE = {
  includedSec: 60, roundTo: 10_000, years: 50, vpsVndMonth: 260_000, usableDiskGb: 22, copies: 2,
  rowBytes: { 10: 404, 20: 616, 30: 856, 50: 1472, 100: 3170 },
  // [dày nhất, thưa nhất] (giây) chỉnh được: dữ liệu mới, rồi từng tầng thưa dần
  limits: [[10, 900], [60, 3600], [600, 21600], [3600, 86400]],
};

export function tagPlanConfig() {
  const c = tagPlansConfigRaw() || {};
  const num = (v, d) => (typeof v === 'number' && v >= 0 ? v : d);
  const plans = {};
  for (const [id, d] of Object.entries(DEFAULTS)) {
    const p = c.plans?.[id] || {};
    plans[id] = {
      id, label: typeof p.label === 'string' ? p.label : d.label, price: num(p.price, d.price), tags: num(p.tags, d.tags),
      history: typeof p.history === 'boolean' ? p.history : d.history, controlOnly: typeof p.controlOnly === 'boolean' ? p.controlOnly : Boolean(d.controlOnly),
      members: p.members === null ? null : num(p.members, d.members), hidden: Boolean(d.hidden),
    };
  }
  const cs = c.store || {};
  const store = {};
  for (const [k, d] of Object.entries(STORE)) if (typeof d === 'number') store[k] = num(cs[k], d) || d;
  const sizes = Object.entries(cs.rowBytes || {}).filter(([k, v]) => Number(k) > 0 && v > 0);
  store.rowBytes = sizes.length >= 2 ? Object.fromEntries(sizes) : STORE.rowBytes;
  store.limits = Array.isArray(cs.limits) ? cs.limits : STORE.limits;
  return { enabled: c.enabled !== false, plans, store, launchGraceDays: num(c.launchGraceDays, 30), keepHistoryAfterExpiryDays: num(c.keepHistoryAfterExpiryDays, 90) };
}

const spanLabel = (days) => (days < 60 ? `${days} ngày` : days < 365 * 2 ? `${Math.round(days / 30)} tháng` : `${Math.round(days / 365)} năm`);

/**
 * Các khoảng tuổi dữ liệu chỉnh được nhịp lưu: [{ key, label, includedSec, min, max }] (giây).
 * Khoảng đầu (key storeSec) là dữ liệu mới; t1Sec, t2Sec… là các tầng thưa dần của historyTiers().
 */
export function storeRanges() {
  const { store } = tagPlanConfig();
  const tiers = historyTiers();
  const range = (key, label, includedSec, i) => {
    const [lo, hi] = store.limits[i] || [];
    return { key, label, includedSec, min: lo > 0 && lo <= includedSec ? lo : includedSec, max: hi >= includedSec ? hi : includedSec };
  };
  return [
    range('storeSec', tiers[0] ? `${spanLabel(tiers[0].olderThanDays)} gần nhất` : 'Toàn bộ', store.includedSec, 0),
    ...tiers.map((t, i) => range(`t${i + 1}Sec`,
      tiers[i + 1] ? `${spanLabel(t.olderThanDays)} – ${spanLabel(tiers[i + 1].olderThanDays)}` : `Trên ${spanLabel(t.olderThanDays)}`, t.bucketMs / 1000, i + 1)),
  ];
}

/** Nhịp gộp của từng tầng ghi trong dòng gateway_plans ("300,3600,86400"); thiếu / lạ thì theo mức đã gồm. */
function tierSecsOf(row) {
  const saved = String(row?.tier_secs || '').split(',').map(Number);
  return historyTiers().map((t, i) => (Number.isInteger(saved[i]) && saved[i] >= 60 && saved[i] <= 86400 ? saved[i] : t.bucketMs / 1000));
}

export function initTagPlanTables(db) {
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_plans'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_plans (
      site TEXT NOT NULL, device TEXT NOT NULL, plan TEXT NOT NULL, extra_tags INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL, granted_by TEXT, note TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
  const cfg = tagPlanConfig();
  const now = Date.now();
  const have = new Set(db.prepare('PRAGMA table_info(gateway_plans)').all().map((c) => c.name));
  const upgrading = !fresh && !have.has('keep_history_until');
  for (const [name, def] of [['store_ms', 'INTEGER'], ['keep_history_until', 'INTEGER NOT NULL DEFAULT 0'], ['tier_secs', 'TEXT']]) {
    if (!have.has(name)) db.exec(`ALTER TABLE gateway_plans ADD COLUMN ${name} ${def}`);
  }
  // Bảng giá cũ cho gói Cơ bản lưu vĩnh viễn: gói đã cấp trước khi đổi bảng giá không bị xoá lịch sử đột ngột
  if (upgrading) db.prepare('UPDATE gateway_plans SET keep_history_until = ?').run(now + cfg.keepHistoryAfterExpiryDays * DAY);
  if (!fresh) return;
  // Lần đầu áp dụng gói: gateway đang có chủ không bị khoá đột ngột — dùng gói Doanh nghiệp trong thời gian chuyển tiếp
  if (!(cfg.launchGraceDays > 0)) return;
  try {
    db.prepare(`INSERT OR IGNORE INTO gateway_plans (site, device, plan, extra_tags, expires_at, granted_by, note, updated_at)
      SELECT site, device, 'factory', 100000, ?, 'launch', 'chuyển tiếp khi áp dụng gói', ? FROM hardware_devices WHERE claimed_by IS NOT NULL`).run(now + cfg.launchGraceDays * DAY, now);
  } catch { /* chưa có bảng hardware_devices */ }
}

const rowOf = (db, site, device) => { try { return db.prepare('SELECT * FROM gateway_plans WHERE site = ? AND device = ?').get(site, device) || null; } catch { return null; } };

/** Thông số của gói ghi trong một dòng gateway_plans (không xét hạn). null = id không còn trong cấu hình. */
function specOf(cfg, row) {
  const p = cfg.plans[row.plan];
  if (!p) return null;
  return { ...p, tags: p.tags + (row.extra_tags || 0), storeSec: p.history && row.store_ms > 0 ? row.store_ms / 1000 : cfg.store.includedSec };
}

/**
 * Gói đang hiệu lực của gateway. tags/members null = không giới hạn. history = đang được lưu thêm dữ liệu;
 * keepingHistory = không còn lưu thêm nhưng dữ liệu cũ chưa bị xoá. expiresAt null = vĩnh viễn (hoặc chưa mua).
 */
export function gatewayPlan(db, site, device, now = Date.now()) {
  const cfg = tagPlanConfig();
  // DEPLOY_MODE=lan: mở hết tính năng (docs/LAN-ONLY.md) — không giới hạn điểm / thành viên, lưu lịch sử đủ, vĩnh viễn
  if (isLan()) {
    return {
      id: 'lan', label: 'LAN (mở hết)', tags: null, members: null, history: true, controlOnly: false,
      liveMs: 1000, storeMs: cfg.store.includedSec * 1000, tierSecs: tierSecsOf(rowOf(db, site, device)), active: true, lifetime: true,
      keepingHistory: false, expiresAt: null, launch: false,
    };
  }
  const row = rowOf(db, site, device);
  const spec = row ? specOf(cfg, row) : null;
  const active = Boolean(spec && row.plan !== 'trial' && row.expires_at > now);
  const p = active ? spec : { ...cfg.plans.trial, storeSec: cfg.store.includedSec };
  const lapsed = Boolean(spec && !active && spec.history && now - row.expires_at < cfg.keepHistoryAfterExpiryDays * DAY);
  const keeping = !p.history && Boolean(row && (lapsed || row.keep_history_until > now));
  const lifetime = active && row.expires_at >= LIFETIME;
  return {
    id: p.id, label: p.label, tags: p.tags, members: p.members, history: p.history, controlOnly: p.controlOnly,
    liveMs: 1000, storeMs: p.storeSec * 1000, tierSecs: tierSecsOf(p.history || keeping ? row : null), active, lifetime, keepingHistory: keeping,
    expiresAt: !row || lifetime ? null : row.expires_at, launch: active && row.granted_by === 'launch',
  };
}

/** Mọi tag của gateway theo thứ tự chủ thêm thiết bị → [{ tag: "child.bind", control, fb }]. */
function tagList(db, site, device) {
  let rows = [];
  try {
    const owner = db.prepare('SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)?.claimed_by;
    if (owner) rows = db.prepare('SELECT id, site, gateway_device AS gatewayDevice, child_id AS childId, type, title FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? ORDER BY created_at, id').all(owner, site, device);
  } catch { return []; }
  const tags = new Map();
  for (const r of rows) {
    const fields = r.type === 'dynamic' ? deviceOf(db, { site: r.site, gateway: r.gatewayDevice, childId: r.childId })?.fields || [] : undefined;
    for (const w of deviceToUiNode({ ...r, fields }).widgets) {
      const tag = `${r.childId}.${w.bind || w.id}`;
      const t = tags.get(tag) || { tag, control: false, fb: null };
      if (w.cmd) t.control = true;
      if (w.fb) t.fb = `${r.childId}.${w.fb}`;
      tags.set(tag, t);
    }
  }
  return [...tags.values()];
}
export const gatewayTags = (db, site, device) => tagList(db, site, device).map((t) => t.tag);

const cache = new Map();   // "site/device" -> { v, at }
export function clearTagCache() { cache.clear(); }
/** Tag được dùng. null = không giới hạn (gói tắt, hoặc số tag chưa vượt hạn mức). */
export function allowedTags(db, site, device, now = Date.now()) {
  if (!tagPlanConfig().enabled || isLan()) return null;
  const k = `${site}/${device}`;
  const hit = cache.get(k);
  if (hit && Math.abs(now - hit.at) < 5000) return hit.v;
  const plan = gatewayPlan(db, site, device, now);
  const all = tagList(db, site, device);
  let v = null;
  if (plan.controlOnly) {
    // chỉ điểm điều khiển (hạn mức tính trên chúng), kèm tag phản hồi trạng thái của từng điểm
    const picked = all.filter((t) => t.control).slice(0, plan.tags ?? undefined);
    v = new Set(picked.flatMap((t) => (t.fb ? [t.tag, t.fb] : [t.tag])));
  } else if (plan.tags != null && all.length > plan.tags) {
    v = new Set(all.slice(0, plan.tags).map((t) => t.tag));
  }
  if (cache.size > 20_000) cache.clear();
  cache.set(k, { v, at: now });
  return v;
}

/** Khoá widget của tag ngoài gói (dashboard và kiểm lệnh dùng chung). */
export function lockTags(db, nodes, now = Date.now()) {
  return nodes.map((d) => {
    if (!d.gw) return d;
    const ok = allowedTags(db, d.gw.site, d.gw.device, now);
    if (!ok) return d;
    return { ...d, widgets: d.widgets.map((w) => (ok.has(`${d.childId}.${w.bind || w.id}`) ? w : { ...w, locked: true })) };
  });
}

/** Bỏ khỏi gói telemetry {child:{field}} các tag không được lưu. null = không còn gì. */
export function filterTags(db, site, device, d, now = Date.now()) {
  const ok = allowedTags(db, site, device, now);
  if (!ok) return d;
  const out = {};
  for (const [child, fields] of Object.entries(d)) {
    const kept = Object.entries(fields || {}).filter(([f]) => ok.has(`${child}.${f}`));
    if (kept.length) out[child] = Object.fromEntries(kept);
  }
  return Object.keys(out).length ? out : null;
}

/** Số người dùng mời thêm được ngoài chủ (null = không giới hạn / gói tắt → theo hạn mức tài khoản cũ). */
export function inviteLimit(db, site, device, fallback) {
  if (isLan()) return null;
  if (!tagPlanConfig().enabled) return fallback;
  const m = gatewayPlan(db, site, device).members;
  return m == null ? null : Math.max(0, m - 1);
}

/**
 * Bảo hành: gateway hỏng được thay máy — chuyển nguyên gói sang gateway mới CỦA CÙNG CHỦ, không thu tiền.
 * Máy cũ về Miễn phí (lịch sử của nó giữ thêm một thời gian, không chuyển sang máy mới). from/to: { site, device }.
 */
export function transferPlan(db, from, to, { by = '', note = '' } = {}, now = Date.now()) {
  if (from.site === to.site && from.device === to.device) return { error: 'same_gateway', status: 400 };
  const owner = (g) => db.prepare('SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ?').get(g.site, g.device)?.claimed_by ?? null;
  const a = owner(from);
  if (a == null || owner(to) !== a) return { error: 'owner_mismatch', status: 409 };
  const src = gatewayPlan(db, from.site, from.device, now);
  if (!src.active || src.launch) return { error: 'no_paid_plan', status: 409 };
  const dst = gatewayPlan(db, to.site, to.device, now);
  if (dst.active && !dst.launch) return { error: 'target_has_plan', status: 409 };
  const row = rowOf(db, from.site, from.device);
  const why = String(note || `bảo hành: thay ${from.device}`).slice(0, 200);
  db.transaction(() => {
    db.prepare(`INSERT OR REPLACE INTO gateway_plans (site, device, plan, extra_tags, expires_at, granted_by, note, updated_at, store_ms, tier_secs, keep_history_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(to.site, to.device, row.plan, row.extra_tags, row.expires_at, String(by).slice(0, 80), why, now, row.store_ms, row.tier_secs);
    setGatewayPlan(db, from.site, from.device, { plan: 'trial', by, note: `bảo hành: chuyển sang ${to.device}` }, now);
  })();
  clearTagCache();
  return { ok: true };
}

/** Kiểm lựa chọn mua: { plan, storeSec?, t1Sec?… } → { value } hoặc { error }. Bỏ trống = mức đã gồm trong giá. */
export function parseChoice(choice = {}) {
  const p = tagPlanConfig().plans[choice.plan];
  if (!p || p.hidden) return { error: 'bad_plan', status: 400 };
  const value = { plan: choice.plan };
  for (const r of storeRanges()) {
    const raw = choice[r.key];
    const sec = raw == null || raw === '' ? r.includedSec : Number(raw);
    if (!Number.isInteger(sec) || (p.history ? sec < r.min || sec > r.max : sec !== r.includedSec)) return { error: 'bad_store', status: 400 };
    value[r.key] = sec;
  }
  return { value };
}

/** Quản trị cấp / đổi gói (vĩnh viễn). plan 'trial' = kết thúc gói đang có. */
export function setGatewayPlan(db, site, device, { by = '', note = '', ...choice } = {}, now = Date.now()) {
  const cfg = tagPlanConfig();
  const r = parseChoice(choice);
  if (r.error) return r;
  const v = r.value;
  const cur = rowOf(db, site, device);
  const before = gatewayPlan(db, site, device, now);
  const { history } = cfg.plans[v.plan];
  // đang có lịch sử mà gói mới không lưu: giữ dữ liệu cũ thêm một thời gian
  const keepUntil = history ? 0 : before.history ? now + cfg.keepHistoryAfterExpiryDays * DAY : cur?.keep_history_until || 0;
  const who = String(by).slice(0, 80); const why = String(note).slice(0, 200);
  // gói mới không lưu: giữ nguyên nhịp gộp cũ để dữ liệu đang giữ tạm không bị gộp thưa thêm
  const tiers = history ? historyTiers().map((_, i) => v[`t${i + 1}Sec`]).join(',') : cur?.tier_secs ?? null;
  if (v.plan === 'trial') {
    if (cur) db.prepare('UPDATE gateway_plans SET expires_at = MIN(expires_at, ?), keep_history_until = ?, granted_by = ?, note = ?, updated_at = ? WHERE site = ? AND device = ?').run(now, keepUntil, who, why, now, site, device);
  } else {
    db.prepare(`INSERT INTO gateway_plans (site, device, plan, extra_tags, expires_at, granted_by, note, updated_at, store_ms, tier_secs, keep_history_until) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET plan = excluded.plan, extra_tags = 0, expires_at = excluded.expires_at, granted_by = excluded.granted_by, note = excluded.note, updated_at = excluded.updated_at,
        store_ms = excluded.store_ms, tier_secs = excluded.tier_secs, keep_history_until = excluded.keep_history_until`)
      .run(site, device, v.plan, LIFETIME, who, why, now, history ? v.storeSec * 1000 : null, tiers, keepUntil);
  }
  clearTagCache();
  return { ok: true };
}
