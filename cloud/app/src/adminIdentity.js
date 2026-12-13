/**
 * Thẻ nhận diện cho trang quản trị: TOÀN BỘ thông tin của một người dùng hoặc một gateway (kèm trạng thái trực tuyến),
 * để admin đối chiếu đúng đối tượng trước khi bấm bất cứ thao tác nào (webapp/admin-who.js). Chỉ đọc.
 * Không trả thông tin đăng nhập (mật khẩu, khoá, mã bí mật, phiên).
 */
import { gatewayName, gatewayInfo } from './gatewayNames.js';
import { userContact } from './userContact.js';
import { gatewaysOfUser } from './mqttIds.js';
import { queryLastEvent } from './historyStore.js';
import { devicesOfHw, normHw, isHwBlocked } from './hwBlock.js';
import { gatewayPlan, gatewayTags } from './tagPlans.js';
import { recentDrops } from './gatewayDrops.js';
import { healthOverview, healthFleet, healthLive, healthDump, healthIncidents, healthIncidentCount } from './gatewayHealth.js';

/** Có số liệu trong 5 phút gần nhất = đang trực tuyến (cùng mốc với trang Logic offline). */
export const ONLINE_MS = 5 * 60_000;

const safe = (fn, fallback) => { try { return fn() ?? fallback; } catch { return fallback; } };

export function gatewayIdentity(db, site, device) {
  const one = (sql, ...a) => safe(() => db.prepare(sql).get(...a), null);
  const all = (sql, ...a) => safe(() => db.prepare(sql).all(...a), []);
  const tem = one('SELECT * FROM hardware_devices WHERE site = ? AND device = ?', site, device);
  const reg = one('SELECT mqtt_id, status FROM devices WHERE site = ? AND device = ? ORDER BY id DESC LIMIT 1', site, device);
  const gc = one('SELECT * FROM gateway_clients WHERE site = ? AND device = ?', site, device) || {};
  const people = all(`SELECT DISTINCT u.id, u.username, u.disabled,
      EXISTS (SELECT 1 FROM gateway_shares s WHERE s.user_id = u.id AND s.site = ? AND s.device = ?) AS shared
    FROM users u WHERE (u.notify_site = ? AND u.notify_device = ?)
      OR EXISTS (SELECT 1 FROM user_devices ud WHERE ud.user_id = u.id AND ud.site = ? AND ud.gateway_device = ?)
    ORDER BY u.id`, site, device, site, device, site, device);
  if (!tem && !reg && !people.length) return null;

  const person = (u) => ({ id: u.id, username: u.username, fullName: userContact(db, u.id).fullName, disabled: Boolean(u.disabled) });
  const tele = safe(() => queryLastEvent(db, { site, device, kind: 'telemetry' }), null);
  const status = safe(() => queryLastEvent(db, { site, device, kind: 'status' }), null);
  const cfg = one('SELECT rev, devices, updated_at FROM gateway_configs WHERE site = ? AND device = ? ORDER BY updated_at DESC LIMIT 1', site, device);
  const children = safe(() => JSON.parse(cfg.devices).map((c) => c.name || c.id), []);
  const cards = [...new Set(all('SELECT title, child_id FROM user_devices WHERE site = ? AND gateway_device = ? ORDER BY created_at', site, device).map((d) => d.title || d.child_id))];
  const hw = tem?.activated_hw || '';
  const version = gc.version || '';
  return {
    found: true,
    site, device,
    name: gatewayName(db, site, device),
    ...gatewayInfo(db, site, device),
    label: tem?.label || '', note: tem?.note || '', profile: tem?.profile || '',
    hw, mqttId: reg?.mqtt_id || '', mqttStatus: reg?.status || '',
    kind: version.startsWith('mcu') ? 'mcu' : version ? 'pc' : '',
    version, apiLevel: gc.api_level ?? null, firstSeen: gc.first_seen || null, lastSeen: gc.last_seen || null, lastBackupAt: gc.last_backup_at || null, lan: gc.lan || '',
    owners: people.filter((u) => !u.shared).map(person),
    sharedWith: people.filter((u) => u.shared).map(person),
    online: Boolean(tele?.ts && Date.now() - tele.ts < ONLINE_MS),
    telemetryAt: tele?.ts || null,
    status: status ? String(status.payload).slice(0, 60) : '', statusAt: status?.ts || null,
    values: safe(() => JSON.parse(tele.payload).d, null),
    devices: children.length ? children : cards,
    remoteSupport: Boolean(one('SELECT enabled FROM remote_admin_consent WHERE site = ? AND device = ?', site, device)?.enabled),
    locked: Boolean(hw && safe(() => isHwBlocked(db, hw), false)),
    createdAt: tem?.created_at || null,
    plan: safe(() => gatewayPlan(db, site, device), null),
    usedTags: safe(() => gatewayTags(db, site, device).length, null),
  };
}

/** Tra theo mã phần cứng (khoá mất trộm): mã chưa gắn gateway nào vẫn trả kết quả, ghi rõ là chưa gắn. */
export function hwIdentity(db, raw) {
  const hw = normHw(raw);
  const gateways = safe(() => devicesOfHw(db, hw), []).map((d) => gatewayIdentity(db, d.site, d.device)).filter(Boolean);
  return { hw, blocked: safe(() => isHwBlocked(db, hw), false), gateways };
}

export function mountAdminIdentity(app, { db, adminOnly, profileOf }) {
  app.get('/api/admin/identity/gateway', ...adminOnly, (req, res) => {
    if (req.query.hw) return res.json(hwIdentity(db, req.query.hw));
    const g = gatewayIdentity(db, String(req.query.site || ''), String(req.query.device || ''));
    return g ? res.json(g) : res.status(404).json({ error: 'gateway_not_found' });
  });

  app.get('/api/admin/identity/user', ...adminOnly, (req, res) => {
    const u = req.query.id
      ? db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.query.id))
      : db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(String(req.query.username || '').trim());
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const gateways = safe(() => gatewaysOfUser(db, u), []).map((g) => ({
      ...(gatewayIdentity(db, g.site, g.device) || { site: g.site, device: g.device, name: g.name || '', purpose: g.purpose || '', address: g.address || '' }),
      shared: Boolean(g.shared), values: undefined,
    }));
    return res.json({ profile: profileOf(u), gateways });
  });

  // Tab "Kết nối" của thẻ gateway: lý do rớt do board báo (gateway_drops) + các lần server thấy mất kết nối (alert_events, kể cả board cũ chưa báo lý do)
  app.get('/api/admin/gateway-drops', ...adminOnly, (req, res) => {
    const site = String(req.query.site || ''), device = String(req.query.device || '');
    if (!gatewayIdentity(db, site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    const offline = safe(() => db.prepare(`SELECT created_at AS at, closed_at AS closedAt, state, reason FROM alert_events
        WHERE site = ? AND device = ? AND source = 'status' AND key = 'offline' ORDER BY id DESC LIMIT 30`).all(site, device), []);
    return res.json({ drops: safe(() => recentDrops(db, site, device, 50), []), offline });
  });

  // Sức khoẻ board (RAM / flash / stack / watchdog / nhiệt độ / sập) do board báo khi vượt ngưỡng + hướng xử lý (gatewayHealth.js)
  app.get('/api/admin/gateway-health', ...adminOnly, (req, res) => {
    const site = String(req.query.site || ''), device = String(req.query.device || '');
    if (!gatewayIdentity(db, site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    return res.json(healthOverview(db, site, device, 60));
  });
  // Mẫu sức khoẻ dày khi admin đang debug (board gửi {k:"live"}); since = mốc ms của lần lấy trước
  app.get('/api/admin/gateway-health-live', ...adminOnly, (req, res) => {
    const site = String(req.query.site || ''), device = String(req.query.device || '');
    if (!gatewayIdentity(db, site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    return res.json(healthLive(site, device, Number(req.query.since) || 0));
  });
  // Log chi tiết board gửi kèm khi vượt ngưỡng (task, heap theo nhóm, sự kiện, lỗi, console) + nhận định tự động
  app.get('/api/admin/gateway-health-dump', ...adminOnly, (req, res) => {
    const site = String(req.query.site || ''), device = String(req.query.device || '');
    if (!gatewayIdentity(db, site, device)) return res.status(404).json({ error: 'gateway_not_found' });
    const r = healthDump(db, site, device, String(req.query.ref || ''));
    return r ? res.json(r) : res.status(404).json({ error: 'dump_not_found' });
  });
  // Cả đội: gateway nào đang vượt ngưỡng, nhóm theo loại để lập kế hoạch sửa
  app.get('/api/admin/health-fleet', ...adminOnly, (_req, res) => res.json(healthFleet(db)));
  // Trang admin "Sự cố": mọi sự cố đang mở / lịch sử của MỌI gateway, không cần chọn gateway trước
  const ownersOf = (site, device) => safe(() => db.prepare(`SELECT DISTINCT u.username FROM users u WHERE (u.notify_site = ? AND u.notify_device = ?)
      OR EXISTS (SELECT 1 FROM user_devices ud WHERE ud.user_id = u.id AND ud.site = ? AND ud.gateway_device = ?) ORDER BY u.id LIMIT 5`)
    .all(site, device, site, device).map((r) => r.username), []);
  app.get('/api/admin/health-incidents', ...adminOnly, (req, res) => {
    const status = String(req.query.status || 'open') === 'history' ? 'history' : 'open';
    return res.json(healthIncidents(db, { status, days: Number(req.query.days) || 7 }, { nameOf: (s, d) => gatewayName(db, s, d), ownersOf }));
  });
  app.get('/api/admin/health-incidents/count', ...adminOnly, (_req, res) => res.json(healthIncidentCount(db)));
}
