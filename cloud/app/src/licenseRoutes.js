/**
 * API giấy phép theo gateway (gatewayLicense.js).
 *   Người dùng:  GET  /api/gateway-licenses                         gateway của mình + quyền + giá tham khảo
 *   Admin:       GET  /api/admin/gateway-licenses?q=                mọi gateway (lọc theo site/gateway/tên chủ)
 *                PUT  /api/admin/gateway-licenses/:site/:device      cấp / gia hạn / thu hồi {devices, term, periods, note, kind}
 *                POST /api/admin/gateway-licenses/transfer          {from:{site,device}, to:{site,device}} (gateway hỏng)
 * Không thanh toán online: khách chat, admin xác nhận rồi cấp ở đây (ghi audit).
 */
import { audit, clientIp } from '@plciot/security';
import { requireAdminNetwork } from './adminGate.js';
import { gatewayEntitlement, grantLicense, transferLicense, userGatewayLicenses, licensePrices, licenseRow, TERMS } from './gatewayLicense.js';

const okKey = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s);

export function mountLicenseRoutes(app, { db, requireAuth, requireAdmin, reauth, adminWrite }) {
  const gate = [requireAuth, requireAdmin];
  const writeGate = [...gate, requireAdminNetwork, adminWrite, reauth];

  app.get('/api/gateway-licenses', requireAuth, (req, res) => {
    res.json({ gateways: userGatewayLicenses(db, req.user), prices: licensePrices(), terms: TERMS });
  });

  app.get('/api/admin/gateway-licenses', ...gate, (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const rows0 = db.prepare(`
      SELECT h.site, h.device, h.claimed_by AS ownerId, u.username AS owner, n.name AS name, c.version AS version, c.last_seen AS lastSeen
      FROM hardware_devices h
      LEFT JOIN users u ON u.id = h.claimed_by
      LEFT JOIN gateway_names n ON n.site = h.site AND n.device = h.device
      LEFT JOIN gateway_clients c ON c.site = h.site AND c.device = h.device
      ORDER BY h.site, h.device`).all();
    const rows = rows0
      .filter((r) => !q || [r.site, r.device, r.owner, r.name].some((v) => String(v || '').toLowerCase().includes(q)));
    // số lượng rất lớn: không liệt kê khi chưa tìm; có tìm thì tối đa `limit` (mặc định 30)
    const total = rows.length;
    const lim = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const shown = (q ? rows.slice(0, lim) : [])
      .map((r) => {
        const row = licenseRow(db, r.site, r.device);
        return { ...r, ...gatewayEntitlement(db, r.site, r.device), note: row?.note || '', grantedBy: row?.granted_by || '', lastActiveAt: row?.last_active_at ?? null, transferredFrom: row?.transferred_from || null };
      });
    res.json({ gateways: shown, total, prices: licensePrices(), terms: TERMS });
  });

  app.put('/api/admin/gateway-licenses/:site/:device', ...writeGate, (req, res) => {
    const { site, device } = req.params;
    if (!okKey(site) || !okKey(device)) return res.status(400).json({ error: 'bad_gateway' });
    if (!db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    const b = req.body || {};
    const r = grantLicense(db, site, device, { devices: b.devices, term: b.term, periods: b.periods ?? 1, note: b.note, kind: b.kind ?? null, retentionDays: b.retentionDays ?? null, by: req.user.username });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'admin_gateway_license', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} devices=${b.devices} term=${b.term || '-'} periods=${b.periods ?? 1}${b.retentionDays ? ` keep=${b.retentionDays}d` : ''}${b.kind ? ` kind=${b.kind}` : ''}` });
    res.json(r);
  });

  app.post('/api/admin/gateway-licenses/transfer', ...writeGate, (req, res) => {
    const f = req.body?.from || {}; const t = req.body?.to || {};
    if (![f.site, f.device, t.site, t.device].every(okKey)) return res.status(400).json({ error: 'bad_gateway' });
    if (!db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(t.site, t.device)) return res.status(404).json({ error: 'gateway_not_found' });
    const r = transferLicense(db, { site: f.site, device: f.device }, { site: t.site, device: t.device }, { by: req.user.username });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'admin_gateway_license_transfer', { userId: req.user.id, ip: clientIp(req), detail: `${f.site}/${f.device} → ${t.site}/${t.device}` });
    res.json(r);
  });
}
