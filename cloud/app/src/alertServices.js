/**
 * BẬT / TẮT DỊCH VỤ CẢNH BÁO — docs/ALERT-CALL-SMS.md §Dịch vụ, docs/BILLING.md.
 *  - Miễn phí, mặc định bật: thông báo app (web push, luôn bật) + Telegram + Bark (iPhone) + app Android riêng.
 *  - Gói VIP, mặc định tắt: Zalo, gọi tự động, SMS. Quản trị cấp VIP cho tài khoản CHỦ gateway; mỗi lượt trừ điểm của tài khoản viễn thông (billing.js).
 *  - Hai tầng công tắc: quản trị (toàn hệ thống) và chủ gateway (từng gateway). Một kênh chỉ chạy khi cả hai cùng bật.
 */
import { audit, clientIp } from '@plciot/security';
import { requireAdminNetwork } from './adminGate.js';

export const SERVICES = ['telegram', 'bark', 'android', 'zalo', 'voice', 'sms'];
export const VIP_SERVICES = ['zalo', 'voice', 'sms'];
const DEFAULTS = { telegram: true, bark: true, android: true, zalo: false, voice: false, sms: false };
const MONTH = 30 * 86_400_000;

export function initServiceTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_switches (service TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS alert_vip (user_id INTEGER PRIMARY KEY, expires_at INTEGER NOT NULL, granted_by TEXT NOT NULL, note TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS alert_services (
      site TEXT NOT NULL, device TEXT NOT NULL, owner_id INTEGER NOT NULL, telegram INTEGER NOT NULL, zalo INTEGER NOT NULL, voice INTEGER NOT NULL, sms INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
  const have = new Set(db.prepare('PRAGMA table_info(alert_services)').all().map((c) => c.name));
  for (const c of ['bark', 'android']) if (!have.has(c)) db.exec(`ALTER TABLE alert_services ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 1`);
}

export function createAlertServices(db) {
  const ownerOf = (site, device) => db.prepare('SELECT h.claimed_by AS id FROM hardware_devices h JOIN users u ON u.id = h.claimed_by AND u.disabled = 0 WHERE h.site = ? AND h.device = ?').get(site, device)?.id ?? null;

  /** Công tắc toàn hệ thống; chưa đặt = bật. */
  function switches() {
    const off = new Set(db.prepare('SELECT service FROM alert_switches WHERE enabled = 0').all().map((r) => r.service));
    return Object.fromEntries(SERVICES.map((s) => [s, !off.has(s)]));
  }
  function setSwitch(service, enabled, now = Date.now()) {
    if (!SERVICES.includes(service) || typeof enabled !== 'boolean') return { error: 'bad_request', status: 400 };
    db.prepare('INSERT OR REPLACE INTO alert_switches (service, enabled, updated_at) VALUES (?, ?, ?)').run(service, enabled ? 1 : 0, now);
    return { ok: true, switches: switches() };
  }

  function vip(userId, now = Date.now()) {
    const until = db.prepare('SELECT expires_at AS t FROM alert_vip WHERE user_id = ?').get(userId)?.t || 0;
    return { active: until > now, until };
  }
  /** months 1..36 = cấp / cộng nối tiếp (30 ngày mỗi tháng); 0 = thu hồi. */
  function setVip(userId, months, { by = '', note = '' } = {}, now = Date.now()) {
    const m = Number(months);
    if (!Number.isInteger(m) || m < 0 || m > 36) return { error: 'bad_months', status: 400 };
    if (!m) db.prepare('DELETE FROM alert_vip WHERE user_id = ?').run(userId);
    else db.prepare('INSERT OR REPLACE INTO alert_vip (user_id, expires_at, granted_by, note, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, Math.max(now, vip(userId, now).until) + m * MONTH, by, String(note).slice(0, 200), now);
    return { ok: true, vip: vip(userId, now) };
  }

  /** Lựa chọn của chủ hiện tại trên gateway (gateway đổi chủ → về mặc định). */
  function prefs(site, device) {
    const row = db.prepare('SELECT * FROM alert_services WHERE site = ? AND device = ?').get(site, device);
    if (!row || row.owner_id !== ownerOf(site, device)) return { ...DEFAULTS };
    return Object.fromEntries(SERVICES.map((s) => [s, Boolean(row[s])]));
  }
  function setPrefs(ownerId, site, device, input = {}, now = Date.now()) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const next = prefs(site, device);
    for (const s of SERVICES) {
      if (typeof input[s] !== 'boolean') continue;
      if (input[s] && !next[s] && VIP_SERVICES.includes(s) && !vip(ownerId, now).active) return { error: 'vip_required', status: 403 };
      next[s] = input[s];
    }
    db.prepare(`INSERT OR REPLACE INTO alert_services (site, device, owner_id, ${SERVICES.join(', ')}, updated_at) VALUES (?, ?, ?, ${SERVICES.map(() => '?').join(', ')}, ?)`)
      .run(site, device, ownerId, ...SERVICES.map((s) => (next[s] ? 1 : 0)), now);
    return { ok: true, prefs: next };
  }

  /** Dịch vụ được phép chạy trên gateway lúc này (chưa xét nhà cung cấp đã cấu hình hay chưa). */
  function active(site, device, now = Date.now()) {
    const owner = ownerOf(site, device);
    const sys = switches();
    const mine = prefs(site, device);
    const paid = owner !== null && vip(owner, now).active;
    return Object.fromEntries(SERVICES.map((s) => [s, sys[s] && mine[s] && (paid || !VIP_SERVICES.includes(s))]));
  }

  return { switches, setSwitch, vip, setVip, prefs, setPrefs, active };
}

export function mountAlertAdmin(app, { db, requireAuth, requireAdmin, reauth, adminWrite }) {
  const services = createAlertServices(db);
  const gate = [requireAuth, requireAdmin];
  const write = [...gate, requireAdminNetwork, adminWrite, reauth];
  const out = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const byName = (name) => db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(String(name || '').trim());

  app.get('/api/admin/alert-services', ...gate, (_req, res) => res.json({ switches: services.switches() }));
  app.put('/api/admin/alert-services', ...write, (req, res) => {
    const r = services.setSwitch(req.body?.service, req.body?.enabled);
    if (!r.error) audit(db, 'admin_alert_service', { userId: req.user.id, ip: clientIp(req), detail: `${req.body.service} ${req.body.enabled ? 'bật' : 'tắt'}` });
    return out(res, r);
  });
  app.get('/api/admin/alert-vip', ...gate, (req, res) => {
    const u = byName(req.query.username);
    return u ? res.json({ username: u.username, vip: services.vip(u.id) }) : res.status(404).json({ error: 'user_not_found' });
  });
  app.post('/api/admin/alert-vip', ...write, (req, res) => {
    const u = byName(req.body?.username);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const r = services.setVip(u.id, req.body?.months, { by: req.user.username, note: req.body?.note || '' });
    if (!r.error) audit(db, 'admin_alert_vip', { userId: req.user.id, ip: clientIp(req), detail: `${u.username} ${req.body.months} tháng` });
    return out(res, r);
  });
}
