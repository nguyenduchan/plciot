/**
 * CÀI CẢNH BÁO GỌI / SMS TRÊN ĐIỆN THOẠI — cho mọi gateway (board Waveshare, GatewayApp, gateway mua sẵn). Logic ở alertCalls.js.
 * Chỉ CHỦ gateway xem / sửa người nhận (số chỉ trả về dạng che); mọi người của gateway xem được lịch sử và bấm "Đã nhận".
 * Sửa cài đặt không đòi bước xác thực lại (tài khoản SMS không có mật khẩu) — thay vào đó ghi audit và báo đẩy cho chủ.
 */
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { gatewayTags } from './tagPlans.js';
import { deviceOf } from './gatewayConfig.js';
import { pushToUser } from './webPush.js';
import { ALERT_CONSENT_VERSION } from './alertCalls.js';

const mask = (p) => `${p.slice(0, 3)}xxxx${p.slice(-3)}`;

export function mountAlertWeb(app, { db, requireAuth, service }) {
  const limit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:alert-web:${req.user?.id || 'na'}` });
  const out = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const isOwner = (u, site, device) => Boolean(db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by = ?').get(site, device, u.id));
  const mine = (u) => {
    const keys = new Map();
    for (const g of db.prepare('SELECT site, device FROM hardware_devices WHERE claimed_by = ?').all(u.id)) keys.set(`${g.site}/${g.device}`, g);
    try { for (const g of gatewaysOfUser(db, u)) keys.set(`${g.site}/${g.device}`, { site: g.site, device: g.device }); } catch { /* chưa có bảng */ }
    return [...keys.values()].filter((g) => db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(g.site, g.device));   // bỏ gateway giữ chỗ của tài khoản mới
  };
  const member = (u, site, device) => mine(u).some((g) => g.site === site && g.device === device);

  /** Điểm đo có đặt ngưỡng (chỉ những điểm này gateway mới phát cảnh báo). */
  function points(site, device) {
    const list = [];
    for (const tag of gatewayTags(db, site, device)) {
      const i = tag.indexOf('.');
      const dev = deviceOf(db, { site, gateway: device, childId: tag.slice(0, i) });
      const f = dev?.fields?.find((x) => x.key === tag.slice(i + 1));
      if (f && (f.low !== undefined || f.high !== undefined)) list.push({ key: tag, label: `${dev.name || dev.title || tag.slice(0, i)} · ${f.lbl || f.key}`, low: f.low ?? null, high: f.high ?? null, unit: f.unit || '' });
    }
    return list;
  }
  const nameOf = (site, device) => { try { return db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || ''; } catch { return ''; } };

  app.get('/api/alerts/settings', requireAuth, limit, (req, res) => {
    const gateways = mine(req.user).map(({ site, device }) => {
      const owner = isOwner(req.user, site, device);
      const info = service.info(site, device);
      const w = service.webSettings(site, device);
      const settings = owner && w.data ? { ...w.data, consented: w.data.recipients.every((r) => r.consentAt), recipients: w.data.recipients.map((r) => ({ name: r.name, masked: mask(r.phone), voice: r.voice, sms: r.voice || r.sms })) } : null;
      return { site, device, name: nameOf(site, device), owner, enabled: info.enabled, voice: info.voice, sms: info.sms, balance: info.points, snoozeUntil: w.snoozeUntil, settings, points: owner ? points(site, device) : [], events: info.events.map(({ id, key, text, at, state, reason, round }) => ({ id, key, text, at, state, reason, round })) };
    });
    res.json({ gateways });
  });

  const route = (path, ownerOnly, handle) => app.post(`/api/alerts/:site/:device/${path}`, requireAuth, limit, (req, res) => {
    const { site, device } = req.params;
    if (!(ownerOnly ? isOwner(req.user, site, device) : member(req.user, site, device))) return out(res, { error: 'forbidden', status: 403 });
    return out(res, handle(req, site, device));
  });
  route('settings', true, (req, site, device) => {
    const r = service.saveWeb(site, device, req.body || {});
    if (!r.error) {
      audit(db, 'alert_settings', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device}: ${r.stored} người nhận${r.consented ? `, xác nhận đồng ý cho ${r.consented} số (lời xác nhận ${ALERT_CONSENT_VERSION})` : ''}` });
      pushToUser(db, req.user.id, { t: 'Đã đổi cài đặt cảnh báo', b: `${site}/${device}: ${r.stored} người nhận. Không phải bạn? Vào Cài đặt → Đăng xuất mọi máy.`, tag: 'alert-settings', url: '/#set' }).catch(() => {});
    }
    return r;
  });
  // tạm tắt: người đang trực cũng làm được
  route('snooze', false, (req, site, device) => {
    const r = service.snooze(site, device, req.body?.minutes);
    if (!r.error) audit(db, 'alert_snooze', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${req.body.minutes} phút` });
    return r;
  });
  route('ack', false, (req, site, device) => {
    const r = service.ack(site, device, Number(req.body?.id));
    if (!r.error) audit(db, 'alert_ack', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} #${req.body.id}` });
    return r;
  });
  route('test', true, (_req, site, device) => {
    const { data } = service.webSettings(site, device);
    if (!data) return { error: 'bad_recipients', status: 400 };
    const r = service.createEvent({ site, device, eventId: `t-${Date.now()}`, key: 'test', text: 'gửi thử', station: data.station, recipients: data.recipients });
    service.tick().catch((e) => console.error('[alert] tick', e.message));
    return r;
  });
}
