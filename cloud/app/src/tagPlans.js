/**
 * GÓI THEO SỐ TAG, MỖI GATEWAY, TRẢ THEO THÁNG (plans.json → tagPlans, docs/BILLING.md).
 *   1 tag = 1 giá trị đo hoặc 1 điểm điều khiển (field của thiết bị con). Tag đếm theo thứ tự chủ gateway thêm thiết bị;
 *   tag vượt hạn mức: bị khoá trên app (không hiện, không điều khiển) và không lưu lên máy chủ.
 *   Gói trả phí lưu lịch sử vĩnh viễn (thưa dần); gói Dùng thử lưu 7 ngày. Hết hạn gói trả phí: lịch sử còn GIỮ thêm
 *   keepHistoryAfterExpiryDays ngày rồi mới cắt về mức Dùng thử.
 */
import { tagPlansConfigRaw } from './entitlements.js';
import { deviceToUiNode } from './uiContract.js';
import { deviceOf } from './gatewayConfig.js';

const DAY = 86_400_000;
const DEFAULTS = {
  trial: { label: 'Dùng thử', vndMonth: 0, tags: 8, historyDays: 7, members: 1 },
  basic: { label: 'Cơ bản', vndMonth: 49000, tags: 50, historyDays: 0, members: 5 },
  plus: { label: 'Mở rộng', vndMonth: 99000, tags: 150, historyDays: 0, members: 15 },
  factory: { label: 'Nhà máy', vndMonth: 299000, tags: 300, historyDays: 0, members: null, extraTagVnd: 800 },
};

export function tagPlanConfig() {
  const c = tagPlansConfigRaw() || {};
  const num = (v, d) => (typeof v === 'number' && v >= 0 ? v : d);
  const plans = {};
  for (const [id, d] of Object.entries(DEFAULTS)) {
    const p = c.plans?.[id] || {};
    plans[id] = {
      id, label: typeof p.label === 'string' ? p.label : d.label, vndMonth: num(p.vndMonth, d.vndMonth), tags: num(p.tags, d.tags),
      historyDays: num(p.historyDays, d.historyDays), members: p.members === null ? null : num(p.members, d.members), extraTagVnd: num(p.extraTagVnd, d.extraTagVnd || 0),
    };
  }
  return { enabled: c.enabled !== false, plans, yearMonths: num(c.yearMonths, 10), launchGraceDays: num(c.launchGraceDays, 30), keepHistoryAfterExpiryDays: num(c.keepHistoryAfterExpiryDays, 90) };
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
  if (!fresh) return;
  // Lần đầu áp dụng gói: gateway đang có chủ không bị khoá đột ngột — dùng gói Nhà máy trong thời gian chuyển tiếp
  const cfg = tagPlanConfig();
  if (!(cfg.launchGraceDays > 0)) return;
  const now = Date.now();
  try {
    db.prepare(`INSERT OR IGNORE INTO gateway_plans (site, device, plan, extra_tags, expires_at, granted_by, note, updated_at)
      SELECT site, device, 'factory', 100000, ?, 'launch', 'chuyển tiếp khi áp dụng gói', ? FROM hardware_devices WHERE claimed_by IS NOT NULL`).run(now + cfg.launchGraceDays * DAY, now);
  } catch { /* chưa có bảng hardware_devices */ }
}

const rowOf = (db, site, device) => { try { return db.prepare('SELECT * FROM gateway_plans WHERE site = ? AND device = ?').get(site, device) || null; } catch { return null; } };

/** Gói đang hiệu lực của gateway. tags/members null = không giới hạn; historyDays 0 = vĩnh viễn. */
export function gatewayPlan(db, site, device, now = Date.now()) {
  const cfg = tagPlanConfig();
  const row = rowOf(db, site, device);
  const active = Boolean(row && cfg.plans[row.plan] && row.expires_at > now);
  const p = active ? cfg.plans[row.plan] : cfg.plans.trial;
  // vừa hết hạn gói trả phí: chưa cắt lịch sử ngay
  const keeping = !active && Boolean(row) && row.plan !== 'trial' && now - row.expires_at < cfg.keepHistoryAfterExpiryDays * DAY;
  return {
    id: p.id, label: p.label, tags: p.tags + (active ? row.extra_tags : 0), members: p.members, historyDays: keeping ? 0 : p.historyDays,
    expiresAt: row?.expires_at ?? null, active, keepingHistory: keeping, launch: active && row.granted_by === 'launch',
  };
}

/** Mọi tag của gateway theo thứ tự chủ thêm thiết bị → ["child.bind", …]. */
export function gatewayTags(db, site, device) {
  let rows = [];
  try {
    const owner = db.prepare('SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)?.claimed_by;
    if (owner) rows = db.prepare('SELECT id, site, gateway_device AS gatewayDevice, child_id AS childId, type, title FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? ORDER BY created_at, id').all(owner, site, device);
  } catch { return []; }
  const tags = new Set();
  for (const r of rows) {
    const fields = r.type === 'dynamic' ? deviceOf(db, { site: r.site, gateway: r.gatewayDevice, childId: r.childId })?.fields || [] : undefined;
    for (const w of deviceToUiNode({ ...r, fields }).widgets) tags.add(`${r.childId}.${w.bind || w.id}`);
  }
  return [...tags];
}

const cache = new Map();   // "site/device" -> { v, at }
export function clearTagCache() { cache.clear(); }
/** Tag được dùng. null = không giới hạn (gói tắt, hoặc số tag chưa vượt hạn mức). */
export function allowedTags(db, site, device, now = Date.now()) {
  if (!tagPlanConfig().enabled) return null;
  const k = `${site}/${device}`;
  const hit = cache.get(k);
  if (hit && Math.abs(now - hit.at) < 5000) return hit.v;
  const limit = gatewayPlan(db, site, device, now).tags;
  const all = gatewayTags(db, site, device);
  const v = limit == null || all.length <= limit ? null : new Set(all.slice(0, limit));
  if (cache.size > 20_000) cache.clear();
  cache.set(k, { v, at: now });
  return v;
}

/** Khoá widget của tag vượt hạn mức (dashboard và kiểm lệnh dùng chung). */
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
  if (!tagPlanConfig().enabled) return fallback;
  const m = gatewayPlan(db, site, device).members;
  return m == null ? null : Math.max(0, m - 1);
}

/** Quản trị cấp / gia hạn / hạ gói. months: số tháng; plan 'trial' = kết thúc gói đang có. */
export function setGatewayPlan(db, site, device, { plan, months = 1, extraTags = 0, by = '', note = '' } = {}, now = Date.now()) {
  const cfg = tagPlanConfig();
  if (!cfg.plans[plan]) return { error: 'bad_plan', status: 400 };
  const cur = rowOf(db, site, device);
  if (plan === 'trial') {
    if (cur && cur.plan !== 'trial' && cur.expires_at > now) db.prepare('UPDATE gateway_plans SET expires_at = ?, granted_by = ?, note = ?, updated_at = ? WHERE site = ? AND device = ?').run(now, by, String(note).slice(0, 200), now, site, device);
  } else {
    const m = Number(months); const extra = Number(extraTags);
    if (!Number.isInteger(m) || m < 1 || m > 36) return { error: 'bad_months', status: 400 };
    if (!Number.isInteger(extra) || extra < 0 || extra > 100_000 || (extra && plan !== 'factory')) return { error: 'bad_extra_tags', status: 400 };
    const base = cur && cur.plan === plan && cur.expires_at > now && cur.granted_by !== 'launch' ? cur.expires_at : now;
    const end = new Date(base); end.setUTCMonth(end.getUTCMonth() + m);
    db.prepare(`INSERT INTO gateway_plans (site, device, plan, extra_tags, expires_at, granted_by, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET plan = excluded.plan, extra_tags = excluded.extra_tags, expires_at = excluded.expires_at, granted_by = excluded.granted_by, note = excluded.note, updated_at = excluded.updated_at`)
      .run(site, device, plan, extra, end.getTime(), String(by).slice(0, 80), String(note).slice(0, 200), now);
  }
  clearTagCache();
  return { ok: true };
}

/** Giá tham khảo một kỳ: tháng, hoặc năm (tính yearMonths tháng). */
export function planPrice(planId, extraTags = 0) {
  const p = tagPlanConfig().plans[planId];
  if (!p) return null;
  const month = p.vndMonth + extraTags * p.extraTagVnd;
  return { month, year: month * tagPlanConfig().yearMonths };
}
