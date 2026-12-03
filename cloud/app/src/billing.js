/**
 * SMS / CUỘC GỌI TỰ ĐỘNG: CHỈ TRẢ TRƯỚC bằng điểm (plans.json → billing, docs/BILLING.md).
 *   1 tin SMS = 1 cuộc gọi = 1 điểm. Hết điểm thì không gửi. Trừ khi gửi; hoàn khi nhà cung cấp từ chối / cuộc gọi không ai nghe.
 *   Sổ điểm chỉ thêm dòng; số dư = tổng. Thu tiền ngoài hệ thống, admin nạp điểm (ghi audit).
 * Kèm API gói theo tag của gateway (tagPlans.js).
 */
import { audit, clientIp } from '@plciot/security';
import { requireAdminNetwork } from './adminGate.js';
import { billingConfigRaw } from './entitlements.js';
import { gatewayPlan, gatewayTags, setGatewayPlan, tagPlanConfig, planPrice } from './tagPlans.js';

export function billingConfig() {
  const c = billingConfigRaw() || {};
  const packs = (Array.isArray(c.packs) ? c.packs : []).filter((p) => Number.isInteger(p?.points) && p.points > 0 && Number(p.vnd) >= 0).map((p) => ({ points: p.points, vnd: Number(p.vnd) }));
  return { packs, lowPoints: Number(c.lowPoints) >= 0 ? Number(c.lowPoints) : 10 };
}

export function initBillingTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bill_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, ref TEXT, note TEXT, ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bill_points_user ON bill_points (user_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_points_ref ON bill_points (reason, ref) WHERE ref IS NOT NULL;
  `);
}

export const pointsOf = (db, userId) => db.prepare('SELECT COALESCE(SUM(delta), 0) AS n FROM bill_points WHERE user_id = ?').get(userId).n;

/** Quản trị nạp (hoặc trừ, số âm) điểm; số dư không được âm. */
export function grantPoints(db, userId, points, { by = '', note = '' } = {}, now = Date.now()) {
  const n = Number(points);
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 1_000_000) return { error: 'bad_points', status: 400 };
  if (pointsOf(db, userId) + n < 0) return { error: 'balance_negative', status: 409 };
  db.prepare("INSERT INTO bill_points (user_id, delta, reason, note, ts) VALUES (?, ?, 'grant', ?, ?)").run(userId, n, `${by}: ${note}`.slice(0, 200), now);
  return { ok: true, points: pointsOf(db, userId) };
}

export function billingSummary(db, userId) {
  return { points: pointsOf(db, userId), ...billingConfig(), pointHistory: db.prepare('SELECT ts, delta, reason FROM bill_points WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(userId) };
}

/** Trừ 1 điểm cho việc `ref` (mỗi ref nhiều nhất một lần). { ok:true } | { ok:false, reason:'no_points' } */
export function charge(db, userId, ref, now = Date.now()) {
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM bill_points WHERE reason = 'send' AND ref = ?").get(ref)) return { ok: true };
    if (pointsOf(db, userId) < 1) return { ok: false, reason: 'no_points' };
    db.prepare("INSERT INTO bill_points (user_id, delta, reason, ref, ts) VALUES (?, -1, 'send', ?, ?)").run(userId, ref, now);
    return { ok: true };
  })();
}

/** Hoàn điểm đã trừ cho `ref` (một lần duy nhất; chưa trừ thì không làm gì). */
export function refund(db, ref, now = Date.now()) {
  const spent = db.prepare("SELECT user_id FROM bill_points WHERE reason = 'send' AND ref = ?").get(ref);
  if (!spent) return false;
  return db.prepare("INSERT OR IGNORE INTO bill_points (user_id, delta, reason, ref, ts) VALUES (?, 1, 'refund', ?, ?)").run(spent.user_id, ref, now).changes > 0;
}

/** Gateway của một tài khoản: gói, hạn, số tag đang dùng. */
export function userPlans(db, userId, now = Date.now()) {
  const rows = db.prepare('SELECT site, device FROM hardware_devices WHERE claimed_by = ? ORDER BY site, device').all(userId);
  const name = (() => { try { const s = db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?'); return (a, b) => s.get(a, b)?.name || ''; } catch { return () => ''; } })();
  return rows.map(({ site, device }) => ({ site, device, name: name(site, device), plan: gatewayPlan(db, site, device, now), usedTags: gatewayTags(db, site, device).length }));
}

const planList = () => Object.values(tagPlanConfig().plans).map((p) => ({ ...p, price: planPrice(p.id) }));

export function mountBilling(app, { db, requireAuth, requireAdmin, reauth, adminWrite }) {
  const out = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const byName = (name) => db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(String(name || '').trim());
  const gate = [requireAuth, requireAdmin];
  const write = [...gate, requireAdminNetwork, adminWrite, reauth];
  const okKey = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s);

  app.get('/api/billing', requireAuth, (req, res) => res.json(billingSummary(db, req.user.id)));
  app.get('/api/gateway-plans', requireAuth, (req, res) => res.json({ gateways: userPlans(db, req.user.id), plans: planList(), yearMonths: tagPlanConfig().yearMonths }));

  app.get('/api/admin/billing', ...gate, (req, res) => {
    const u = byName(req.query.username);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    return res.json({ username: u.username, ...billingSummary(db, u.id), gateways: userPlans(db, u.id) });
  });
  app.post('/api/admin/billing/points', ...write, (req, res) => {
    const u = byName(req.body?.username);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const r = grantPoints(db, u.id, req.body?.points, { by: req.user.username, note: String(req.body?.note || '') });
    if (!r.error) audit(db, 'admin_billing_points', { userId: req.user.id, ip: clientIp(req), detail: `${u.username} ${req.body.points} → ${r.points}` });
    return out(res, r);
  });
  app.put('/api/admin/gateway-plans/:site/:device', ...write, (req, res) => {
    const { site, device } = req.params;
    if (!okKey(site) || !okKey(device)) return res.status(400).json({ error: 'bad_gateway' });
    if (!db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    const b = req.body || {};
    const r = setGatewayPlan(db, site, device, { plan: b.plan, months: b.months ?? 1, extraTags: b.extraTags ?? 0, note: b.note || '', by: req.user.username });
    if (r.error) return out(res, r);
    app.locals.clearGatewayCache?.();
    audit(db, 'admin_gateway_plan', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${b.plan} ${b.months ?? 1}th +${b.extraTags ?? 0}tag` });
    return out(res, { ...r, plan: gatewayPlan(db, site, device), usedTags: gatewayTags(db, site, device).length });
  });
}
