/**
 * CÀI CẢNH BÁO TRÊN ĐIỆN THOẠI — cho mọi gateway (board Waveshare, GatewayApp, gateway mua sẵn). Logic ở alertCalls.js.
 * Mỗi tài khoản chỉ khai số của CHÍNH MÌNH (xác nhận qua Telegram). Chỉ CHỦ gateway chọn cảnh báo và mời tài khoản; người được mời tự đồng ý /
 * từ chối / chặn (alertPeople.js). Người của gateway và người đã đồng ý nhận xem được lịch sử và bấm "Đã nhận".
 * Sửa cài đặt không đòi bước xác thực lại (tài khoản đăng nhập dễ không có mật khẩu) — thay vào đó ghi audit và báo đẩy cho chủ.
 */
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { gatewayTags } from './tagPlans.js';
import { deviceOf } from './gatewayConfig.js';
import { pushToUser, appLink } from './webPush.js';
import { ALERT_CONSENT_VERSION } from './alertPeople.js';
import { messages } from './alertCalls.js';

export function mountAlertWeb(app, { db, requireAuth, service }) {
  const limit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:alert-web:${req.user?.id || 'na'}` });
  const out = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const isOwner = (u, site, device) => Boolean(db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by = ?').get(site, device, u.id));
  const mine = (u) => {
    const keys = new Map();
    for (const g of db.prepare('SELECT site, device FROM hardware_devices WHERE claimed_by = ?').all(u.id)) keys.set(`${g.site}/${g.device}`, g);
    try { for (const g of gatewaysOfUser(db, u).filter((x) => !x.shared)) keys.set(`${g.site}/${g.device}`, { site: g.site, device: g.device }); } catch { /* chưa có bảng */ }
    return [...keys.values()].filter((g) => db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(g.site, g.device));   // bỏ gateway giữ chỗ của tài khoản mới
  };
  const member = (u, site, device) => mine(u).some((g) => g.site === site && g.device === device);
  const people = service.people;
  /** Gateway của mình + gateway mình đã đồng ý nhận cảnh báo. */
  const visible = (u) => {
    const keys = new Map(mine(u).map((g) => [`${g.site}/${g.device}`, { ...g, member: true }]));
    for (const g of people.joined(u.id)) if (!keys.has(`${g.site}/${g.device}`)) keys.set(`${g.site}/${g.device}`, { ...g, member: false });
    return [...keys.values()];
  };

  /** Điểm đo có đặt ngưỡng (chỉ những điểm này gateway mới phát cảnh báo). */
  function points(site, device) {
    const list = [];
    const own = service.userLimits(site, device);
    for (const tag of gatewayTags(db, site, device)) {
      const i = tag.indexOf('.');
      const dev = deviceOf(db, { site, gateway: device, childId: tag.slice(0, i) });
      const f = dev?.fields?.find((x) => x.key === tag.slice(i + 1));
      const u = own.get(tag);
      if (f && (u || f.low !== undefined || f.high !== undefined)) list.push({ key: tag, label: `${dev.name || dev.title || tag.slice(0, i)} · ${f.lbl || f.key}`, low: u?.low ?? f.low ?? null, high: u?.high ?? f.high ?? null, unit: f.unit || '' });
    }
    return list;
  }
  const nameOf = (site, device) => { try { return db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || ''; } catch { return ''; } };

  app.get('/api/alerts/settings', requireAuth, limit, (req, res) => {
    const gateways = visible(req.user).map(({ site, device, member: inside }) => {
      const owner = isOwner(req.user, site, device);
      const info = service.info(site, device);
      const w = service.webSettings(site, device);
      const settings = owner && w.data ? { ...w.data, recipients: undefined } : null;
      return {
        site, device, name: nameOf(site, device), owner, member: inside, enabled: info.enabled, telegram: info.telegram, bark: info.bark, android: info.android, snoozeUntil: w.snoozeUntil,
        settings, points: owner ? points(site, device) : [], people: owner ? people.list(site, device) : [], memberLimit: owner ? people.memberLimit(site, device) : 0, requests: owner ? people.requests(site, device) : [], link: owner ? people.openLink(site, device) : null,
        can: { ack: inside || Boolean(people.rights(req.user.id, site, device)?.ack), snooze: inside || Boolean(people.rights(req.user.id, site, device)?.snooze) },
        events: info.events.map(({ id, key, text, at, state, reason, round }) => ({ id, key, text, at, state, reason, round })),
      };
    });
    res.json({ gateways, me: { username: req.user.username, services: service.userServiceView(req.user.id), phone: people.myPhone(req.user.id), telegram: service.telegram.status(req.user.id), bark: service.bark.status(req.user.id), android: service.android.status(req.user.id), invites: people.invitations(req.user.id).map((i) => ({ ...i, name: nameOf(i.site, i.device) || i.device })), waiting: people.waiting(req.user.id).map((i) => ({ ...i, name: nameOf(i.site, i.device) || i.device })) } });
  });

  /* ---------- mục Thông báo trên đỉnh app: cảnh báo cũ của mọi gateway mình xem được ---------- */
  const historyLimit = rateLimit({ windowMs: 60_000, max: 60, keyFn: (req) => `${clientIp(req)}:alert-history:${req.user?.id || 'na'}` });
  app.get('/api/alerts/history', requireAuth, historyLimit, (req, res) => {
    const list = [];
    for (const { site, device, member: inside } of visible(req.user)) {
      const canAck = inside || Boolean(people.rights(req.user.id, site, device)?.ack);   // quyền "Đã nhận" cũng là quyền tắt cảnh báo
      const name = nameOf(site, device) || device;
      for (const e of db.prepare("SELECT * FROM alert_events WHERE site = ? AND device = ? AND state != 'cancelled' ORDER BY id DESC LIMIT 100").all(site, device)) {
        list.push({ id: e.id, site, device, name, station: e.station || '', type: messages(e).type, text: e.key === 'test' || e.source === 'status' ? '' : e.text, at: e.created_at, urgent: e.urgent !== 0, state: e.state, reason: e.reason, canAck: canAck && e.state === 'open', key: e.key, level: e.level, source: e.source, cleared: Boolean(e.cleared_at), canClear: canAck && !e.cleared_at });
      }
    }
    res.json({ items: list.sort((a, b) => b.id - a.id).slice(0, 100) });
  });

  /* ---------- số của chính mình ---------- */
  const asyncOut = (h) => (req, res, next) => Promise.resolve().then(() => h(req)).then((r) => out(res, r)).catch(next);
  const mePost = (path, event, handle) => app.post(`/api/alerts/me/${path}`, requireAuth, limit, asyncOut(async (req) => {
    const r = await handle(req);
    if (!r.error) audit(db, event, { userId: req.user.id, ip: clientIp(req), detail: r.detail || '' });
    const { detail: _detail, ownerId: _owner, ...body } = r;
    return body;
  }));
  mePost('phone', 'alert_phone', (req) => {
    const r = people.setPhone(req.user.id, req.body || {});
    return r.error ? r : { ...r, detail: r.phone ? `số đuôi ${r.phone.masked.slice(-3)}, lời xác nhận ${ALERT_CONSENT_VERSION}` : 'xoá số' };
  });

  mePost('telegram/link', 'alert_telegram_link', (req) => service.telegram.startLink(req.user.id, { consent: req.body?.consent === true }));
  mePost('telegram/unlink', 'alert_telegram_unlink', (req) => service.telegram.unlink(req.user.id));

  mePost('bark/link', 'alert_bark_link', (req) => service.bark.link(req.user.id, { key: req.body?.key, consent: req.body?.consent === true }));
  mePost('bark/unlink', 'alert_bark_unlink', (req) => service.bark.unlink(req.user.id));
  mePost('bark/test', 'alert_bark_test', (req) => service.bark.test(req.user.id));
  mePost('android/code', 'alert_android_code', (req) => service.android.code(req.user.id, { consent: req.body?.consent === true }));
  mePost('android/unlink', 'alert_android_unlink', (req) => service.android.unlink(req.user.id));
  mePost('android/test', 'alert_android_test', (req) => service.android.test(req.user.id));

  /* ---------- ngưỡng cảnh báo của từng thiết bị (webapp: mục Thiết bị) — chỉ chủ gateway ---------- */
  const ownerOnly = (req, res, next) => (isOwner(req.user, req.params.site, req.params.device) ? next() : res.status(403).json({ error: 'not_owner' }));
  app.get('/api/alerts/limits/:site/:device', requireAuth, limit, ownerOnly, (req, res) => res.json({ fields: service.limitFields(req.params.site, req.params.device, String(req.query.child || '')) }));
  app.put('/api/alerts/limits/:site/:device', requireAuth, limit, ownerOnly, (req, res) => {
    const { site, device } = req.params;
    const r = service.setLimit(site, device, req.body || {});
    if (!r.error) audit(db, 'alert_limit', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${String(req.body?.key).slice(0, 80)}` });
    out(res, r);
  });

  /* ---------- kênh gửi: một lựa chọn cho mọi gateway của tài khoản ---------- */
  app.post('/api/alerts/me/services', requireAuth, limit, (req, res) => {
    const r = service.services.setUserPrefs(req.user.id, req.body || {});
    audit(db, 'alert_services', { userId: req.user.id, ip: clientIp(req), detail: Object.entries(r.prefs).filter(([, on]) => on).map(([k]) => k).join(',') || 'tắt hết' });
    return out(res, r);
  });

  /* ---------- mã mời: người được mời xem rồi xin vào (mã nằm trong thân yêu cầu, không nằm trên địa chỉ) ---------- */
  const tokenOf = (req) => String(req.body?.token || '').slice(0, 64);
  app.post('/api/alerts/me/link/preview', requireAuth, limit, (req, res) => {
    const r = people.previewLink(req.user.id, tokenOf(req));
    return out(res, r.ok ? { ...r, name: nameOf(r.site, r.device) || r.device } : r);
  });
  app.post('/api/alerts/me/link/claim', requireAuth, limit, (req, res) => {
    const r = people.claimLink(req.user.id, tokenOf(req));
    if (r.error) return out(res, r);
    audit(db, 'alert_link_claim', { userId: req.user.id, ip: clientIp(req), detail: `${r.site}/${r.device}` });
    pushToUser(db, r.ownerId, { t: 'Có người xin vào gateway', b: `${req.user.username} xin vào ${nameOf(r.site, r.device) || r.device}. Mở app để đồng ý hoặc từ chối.`, tag: 'alert-invite', url: appLink('gwset', r.site, r.device, 'members') }).catch(() => {});
    return out(res, { ok: true });
  });

  /* ---------- thành viên tự rời ---------- */
  app.post('/api/alerts/me/gateways/:site/:device', requireAuth, limit, (req, res) => {
    const { site, device } = req.params; const action = String(req.body?.action || '');
    const r = people.respond(req.user.id, site, device, action);
    if (r.error) return out(res, r);
    service.refreshShares();   // gateway biến mất khỏi tài khoản
    audit(db, 'alert_invite_answer', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${action}` });
    pushToUser(db, r.ownerId, { t: 'Thành viên gateway', b: `${req.user.username} đã rời gateway ${nameOf(site, device) || device}.`, tag: 'alert-invite', url: appLink('gwset', site, device, 'members') }).catch(() => {});
    return out(res, { ok: true });
  });

  const route = (path, ownerOnly, handle, allow = member) => app.post(`/api/alerts/:site/:device/${path}`, requireAuth, limit, (req, res) => {
    const { site, device } = req.params;
    if (!(ownerOnly ? isOwner(req.user, site, device) : allow(req.user, site, device))) return out(res, { error: 'forbidden', status: 403 });
    return out(res, handle(req, site, device));
  });
  route('settings', true, (req, site, device) => {
    const r = service.saveWeb(site, device, req.body || {});
    if (!r.error) {
      audit(db, 'alert_settings', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device}` });
      pushToUser(db, req.user.id, { t: 'Đã đổi cài đặt cảnh báo', b: `${nameOf(site, device) || device}. Không phải bạn? Vào Cài đặt → Đăng xuất mọi máy.`, tag: 'alert-settings', url: appLink('set', 'acct', 'security') }).catch(() => {});
    }
    return r;
  });
  route('members', true, (req, site, device) => {   // đổi quyền một thành viên (hoặc chủ tự thêm mình)
    const b = req.body || {};
    const r = people.invite(req.user.id, site, device, { self: b.self === true, userId: b.userId, ack: b.ack, snooze: b.snooze, control: b.control, alert: b.alert });
    if (r.error) return r;
    audit(db, 'alert_invite', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${r.state}${b.control === true ? ' +control' : ''}${Number.isInteger(b.userId) ? ` user=${b.userId}` : ''}` });
    return r;
  });
  route('link', true, (req, site, device) => {
    const b = req.body || {};
    const r = people.createLink(req.user.id, site, device, { ack: b.ack, snooze: b.snooze, control: b.control, alert: b.alert });
    if (!r.error) audit(db, 'alert_link_create', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device}${b.control === true ? ' +control' : ''}` });
    return r;
  });
  route('link/cancel', true, (req, site, device) => people.cancelLink(req.user.id, site, device));
  route('link/answer', true, (req, site, device) => {
    const r = people.answerLink(req.user.id, site, device, Number(req.body?.id), req.body?.accept === true);
    if (r.error) return r;
    audit(db, 'alert_link_answer', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} user=${r.userId} ${r.accepted ? 'accept' : 'decline'}` });
    if (r.accepted) {
      service.refreshShares();
      pushToUser(db, r.userId, { t: 'Đã vào gateway', b: `${req.user.username} đồng ý cho bạn vào ${nameOf(site, device) || device}.`, tag: 'alert-invite', url: appLink('dash', site, device) }).catch(() => {});
    }
    return { ok: true };
  });
  route('members/remove', true, (req, site, device) => {
    const r = people.remove(req.user.id, site, device, Number(req.body?.userId));
    if (!r.error) service.refreshShares();
    if (!r.error) audit(db, 'alert_member_remove', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${Number(req.body.userId)}` });
    return r;
  });
  // tạm tắt: người của gateway, hoặc người nhận được chủ cho quyền
  const may = (right) => (u, site, device) => member(u, site, device) || Boolean(people.rights(u.id, site, device)?.[right]);
  route('snooze', false, (req, site, device) => {
    const r = service.snooze(site, device, req.body?.minutes);
    if (!r.error) audit(db, 'alert_snooze', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} ${req.body.minutes} phút` });
    return r;
  }, may('snooze'));
  route('ack', false, (req, site, device) => {
    const r = service.ack(site, device, Number(req.body?.id));
    if (!r.error) audit(db, 'alert_ack', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} #${req.body.id}` });
    return r;
  }, may('ack'));
  route('clear', false, (req, site, device) => {
    const r = service.clear(site, device, Number(req.body?.id));
    if (!r.error) audit(db, 'alert_clear', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device} #${req.body.id}` });
    return r;
  }, may('ack'));
  route('test', true, (_req, site, device) => {
    const { data } = service.webSettings(site, device);
    if (!service.audience(site, device).length) return { error: 'no_recipient', status: 409 };
    const r = service.createEvent({ site, device, eventId: `t-${Date.now()}`, key: 'test', text: 'gửi thử', station: data?.station || nameOf(site, device) });
    service.tick().catch((e) => console.error('[alert] tick', e.message));
    return r;
  });
}
