/**
 * API gói mua vĩnh viễn theo mỗi gateway (tagPlans.js, planQuote.js, docs/BILLING.md). Thu tiền ngoài hệ thống, admin cấp gói (ghi audit).
 */
import { audit, clientIp } from '@plciot/security';
import { requireAdminNetwork } from './adminGate.js';
import { gatewayPlan, gatewayTags, setGatewayPlan, storeRanges, transferPlan } from './tagPlans.js';
import { priceList, quote } from './planQuote.js';

export function initBillingTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bill_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, ref TEXT, note TEXT, ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bill_points_user ON bill_points (user_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_points_ref ON bill_points (reason, ref) WHERE ref IS NOT NULL;
  `);
}

/** Gateway của một tài khoản: gói, hạn, số tag đang dùng. */
export function userPlans(db, userId, now = Date.now()) {
  const rows = db.prepare('SELECT site, device FROM hardware_devices WHERE claimed_by = ? ORDER BY site, device').all(userId);
  const name = (() => { try { const s = db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?'); return (a, b) => s.get(a, b)?.name || ''; } catch { return () => ''; } })();
  return rows.map(({ site, device }) => ({ site, device, name: name(site, device), plan: gatewayPlan(db, site, device, now), usedTags: gatewayTags(db, site, device).length }));
}

export function mountBilling(app, { db, requireAuth, requireAdmin, reauth, adminWrite }) {
  const out = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const byName = (name) => db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(String(name || '').trim());
  const gate = [requireAuth, requireAdmin];
  const write = [...gate, requireAdminNetwork, adminWrite, reauth];
  const okKey = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s);

  app.get('/api/gateway-plans', requireAuth, (req, res) => res.json({ gateways: userPlans(db, req.user.id), ...priceList() }));
  app.get('/api/gateway-plans/quote', requireAuth, (req, res) => out(res, quote(req.query)));

  app.get('/api/admin/billing', ...gate, (req, res) => {
    const u = byName(req.query.username);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    return res.json({ username: u.username, gateways: userPlans(db, u.id) });
  });
  // Bảo hành: gateway thay thế cùng chủ + chuyển gói sang (không thu tiền)
  app.get('/api/admin/gateway-plans/:site/:device/replacements', ...gate, (req, res) => {
    const { site, device } = req.params;
    const owner = okKey(site) && okKey(device) ? db.prepare('SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)?.claimed_by : null;
    return res.json({ gateways: owner ? userPlans(db, owner).filter((g) => g.site !== site || g.device !== device) : [] });
  });
  app.post('/api/admin/gateway-plans/:site/:device/transfer', ...write, (req, res) => {
    const { site, device } = req.params;
    const b = req.body || {};
    if (![site, device, b.toSite, b.toDevice].every(okKey)) return res.status(400).json({ error: 'bad_gateway' });
    const r = transferPlan(db, { site, device }, { site: b.toSite, device: b.toDevice }, { by: req.user.username, note: b.note || '' });
    if (r.error) return out(res, r);
    app.locals.clearGatewayCache?.();
    audit(db, 'admin_gateway_plan_transfer', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} -> ${b.toSite}/${b.toDevice}` });
    return out(res, { ...r, plan: gatewayPlan(db, b.toSite, b.toDevice) });
  });
  app.put('/api/admin/gateway-plans/:site/:device', ...write, (req, res) => {
    const { site, device } = req.params;
    if (!okKey(site) || !okKey(device)) return res.status(400).json({ error: 'bad_gateway' });
    if (!db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    const b = req.body || {};
    const picked = Object.fromEntries(storeRanges().filter((x) => b[x.key] != null).map((x) => [x.key, Number(b[x.key])]));
    const r = setGatewayPlan(db, site, device, { plan: b.plan, ...picked, note: b.note || '', by: req.user.username });
    if (r.error) return out(res, r);
    app.locals.clearGatewayCache?.();
    audit(db, 'admin_gateway_plan', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${b.plan}${Object.keys(picked).length ? ` store ${Object.values(picked).join('/')}s` : ''}` });
    return out(res, { ...r, plan: gatewayPlan(db, site, device), usedTags: gatewayTags(db, site, device).length });
  });
}
