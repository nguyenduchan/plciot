#!/usr/bin/env node
/**
 * Gateway được chia sẻ qua lời mời theo số — docs/ALERTS.md §Gateway được chia sẻ.
 * Đồng ý → gateway vào tài khoản (chỉ xem); chủ bỏ / người nhận rời / chủ gỡ gateway → biến mất ngay.
 * Chạy: node scripts/smoke-gateway-share.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
process.env.DATA_DIR = tmp;
process.env.MQTT_CONFIG_DIR = path.join(tmp, 'config');
process.env.APP_JWT_SECRET = 'x'.repeat(32);
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const U = await import('../src/userDevices.js');
const S = await import('../src/gatewayShares.js');
const { gatewaysOfUser } = await import('../src/mqttIds.js');
const { userAclBlock } = await import('../src/mqttProvision.js');
const { revokeDeviceBinding } = await import('../src/sites.js');
const { mountGatewayNames } = await import('../src/gatewayNames.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const db = openDb(tmp);
migrateNocode(db);
ensureKeyColumns(db);
U.migrateUserDevices(db);
const user = (name) => Number(db.prepare("INSERT INTO users (username, password_hash, folder_path, role, notify_site, notify_device) VALUES (?, 'x', ?, 'operator', ?, 'plc01')").run(name, name, `d_${name}`).lastInsertRowid);
const chu = user('chu'); const ban = user('ban'); const quen = user('quen');
for (const id of [chu, ban, quen]) db.prepare('UPDATE users SET notify_site = ? WHERE id = ?').run(`d_u${id}`, id);
const get = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
function addGateway(device) {
  const row = { site: 's', device, claimed_by: chu };
  for (const c of cols) if (!(c.name in row) && ((c.notnull && c.dflt_value == null && !c.pk) || (c.pk && !/INT/i.test(c.type)))) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-${device}`;
  const k = Object.keys(row);
  db.prepare(`INSERT INTO hardware_devices (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]));
}
const card = (userId, device, child) => db.prepare("INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, created_at) VALUES (?, ?, 's', ?, ?, 'dynamic', ?, ?)")
  .run(`ud_${userId}_${device}_${child}`, userId, device, child, child, Date.now());
addGateway('g1'); addGateway('g2');
const { setGatewayPlan } = await import('../src/tagPlans.js');
for (const device of ['g1', 'g2']) setGatewayPlan(db, 's', device, { plan: 'basic' });
db.prepare("UPDATE users SET notify_site = 's', notify_device = 'g1' WHERE id = ?").run(chu);
card(chu, 'g1', 'bon'); card(chu, 'g1', 'bom');

const service = A.createAlertService(db, { env: { APP_JWT_SECRET: 'x'.repeat(32) }, telegram: null, log: { error() {} } });
const app = express();
app.use(express.json());
const requireAuth = (req, res, next) => { const u = get(Number(req.headers['x-user'])); if (!u) return res.status(401).end(); req.user = u; return next(); };
A.mountAlertCalls(app, { db, requireAuth, service, start: false });
U.mountUserDevices(app, { db, requireAuth, sensitiveStrict: (_q, _s, next) => next() });
mountGatewayNames(app, { db, requireAuth });
const { mountPlcControl } = await import('../src/plcControlRoutes.js');
mountPlcControl(app, { db, requireAuth, security: { authorize: () => ({ via: 'off' }), stationAuth: (_q, _s, n) => n(), stationLimit: (_q, _s, n) => n() } });
const server = app.listen(0);
const call = async (as, method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'x-user': String(as), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

const phone = (id, number) => { service.people.setPhone(id, { phone: number, consent: true }); service.people.markVerified(id); };
phone(ban, '0912345678'); phone(quen, '0987654321');
const gw = (id) => gatewaysOfUser(db, get(id)).map((g) => `${g.device}${g.shared ? '*' : ''}`).join(',');
const cards = (id) => db.prepare('SELECT child_id AS c FROM user_devices WHERE user_id = ? ORDER BY child_id').all(id).map((r) => r.c).join(',');
const join = (svc, owner, site, device, userId, rights = {}) => {
  const link = svc.people.createLink(owner, site, device, rights);
  if (link.error) return link;
  const claim = svc.people.claimLink(userId, link.token);
  if (claim.error) return claim;
  return svc.people.answerLink(owner, site, device, svc.people.requests(site, device).at(-1).id, true);
};
const add = (device, userId) => { const r = join(service, chu, 's', device, userId, { ack: false }); S.refreshShares(db); return r; };
const answer = (id, device, action) => call(id, 'POST', `/api/alerts/me/gateways/s/${device}`, { action });

const first = service.people.createLink(chu, 's', 'g1', { ack: false });
service.people.claimLink(ban, first.token);
S.refreshShares(db);
ok(gw(ban) === '' && cards(ban) === '', 'mới xin vào, chủ chưa đồng ý → chưa có gateway');
await call(chu, 'POST', '/api/alerts/s/g1/link/answer', { id: service.people.requests('s', 'g1')[0].id, accept: true });
ok(gw(ban) === 'g1*' && cards(ban) === 'bom,bon', 'đồng ý → gateway và thiết bị vào tài khoản (chỉ xem)');
ok(gw(chu) === 'g1', 'chủ không đổi');
let dash = (await call(ban, 'GET', '/api/v1/ui/dashboard')).data;
ok(dash.gateways.length === 1 && dash.gateways[0].shared === true && dash.devices.length === 2, 'dashboard đánh dấu gateway được chia sẻ');
const acl = fs.readFileSync(path.join(tmp, 'config', 'acl'), 'utf8');
ok(!userAclBlock('u', ['0123456789abcdef'], 'operator', ['telemetry'], true, ['0123456789abcdef']).includes('/cmd') && acl.length > 0, 'ACL: không được ghi lệnh vào gateway được chia sẻ');
ok(get(ban).mqtt_user && get(ban).notify_site === `d_u${ban}`, 'cấp đăng nhập MQTT, không đổi gateway chính');
let r = await call(ban, 'PUT', '/api/gateways/s/g1/name', { name: 'x' });
ok(r.status === 403, 'không đổi được tên gateway');
const s1 = (await call(ban, 'GET', '/api/alerts/settings')).data.gateways[0];
ok(s1.device === 'g1' && !s1.owner && !s1.member && !s1.can.ack, 'quyền cảnh báo theo lời mời, không thành người của gateway');
r = await call(ban, 'DELETE', `/api/devices/ud_x`);
ok(r.status === 404, 'xoá thẻ không tồn tại');
const mineCard = db.prepare('SELECT id FROM user_devices WHERE user_id = ? LIMIT 1').get(ban).id;
r = await call(ban, 'DELETE', `/api/devices/${mineCard}`);
ok(r.status === 403 && r.data.error === 'view_only_share', 'không gỡ lẻ thiết bị được chia sẻ');

/* quyền điều khiển: mặc định không; chủ cho thì gửi lệnh qua được lớp phân quyền; thu lại là chặn ngay */
const cmd = async () => (await call(ban, 'POST', '/api/control/cmd', { gw: 's/g1', child: 'bom', key: 'on', v: 1 })).data.error || 'ok';
ok(await cmd() === 'view_only_share' && gatewaysOfUser(db, get(ban))[0].control === false, 'thành viên mặc định không điều khiển được');
service.people.invite(chu, 's', 'g1', { userId: ban, control: true });
const got = await cmd();
ok(got !== 'view_only_share' && got !== 'forbidden_gateway' && gatewaysOfUser(db, get(ban))[0].control === true, `chủ cho điều khiển → qua lớp phân quyền (${got})`);
ok(U.getDashboardFor(db, get(ban), 'simple').gateways.find((g) => g.shared)?.control === true, 'dashboard gửi quyền điều khiển cho webapp (không thì nút bật/tắt thành chỉ xem)');
// tài khoản có vùng riêng tự sinh (quản trị tạo d_<tên> / đăng nhập dễ s_<hex>) không hiện gateway plc01 giả
for (const site of ['d_ten', 's_0a1b2c']) ok(gatewaysOfUser(db, { ...get(quen), notify_site: site, notify_device: 'plc01' }).every((g) => g.site !== site), `vùng rỗng ${site}/plc01 không phải gateway`);
r = await call(ban, 'PUT', '/api/gateways/s/g1/name', { name: 'x' });
ok(r.status === 403, 'được điều khiển vẫn không đổi được cài đặt gateway');
service.people.invite(chu, 's', 'g1', { userId: ban, control: false });
ok(await cmd() === 'view_only_share', 'chủ thu quyền → chặn ngay');

/* chủ thêm / bớt thiết bị → người được chia sẻ theo */
card(chu, 'g1', 'den'); db.prepare("DELETE FROM user_devices WHERE user_id = ? AND child_id = 'bom'").run(chu);
S.refreshShares(db);
ok(cards(ban) === 'bon,den', 'danh sách thiết bị theo chủ');

await call(chu, 'POST', '/api/alerts/s/g1/members/remove', { userId: ban });
ok(gw(ban) === '' && cards(ban) === '', 'chủ bỏ → biến mất ngay, không cần xác nhận');

/* gateway chưa có thiết bị + người nhận tự gỡ gateway */
add('g2', ban);
ok(gw(ban) === 'g2*' && cards(ban) === 'g2', 'gateway chưa khai thiết bị vẫn hiện (thẻ giữ chỗ)');
r = await call(ban, 'DELETE', '/api/gateways/s/g2');
ok(r.status === 200 && gw(ban) === '' && db.prepare("SELECT claimed_by AS c FROM hardware_devices WHERE device = 'g2'").get().c === chu, 'người nhận tự gỡ: chủ vẫn giữ gateway');
ok(!service.people.list('s', 'g2').some((m) => m.userId === ban && m.state === 'accepted'), 'tự gỡ = thôi nhận cảnh báo');

/* rời */
add('g1', quen);
ok(gw(quen) === 'g1*', 'người thứ hai đồng ý');
await answer(quen, 'g1', 'leave');
ok(gw(quen) === '', 'tự rời → biến mất');

/* người vốn đã tự có gateway: giữ nguyên quyền */
card(quen, 'g1', 'bon');
add('g1', quen);
service.people.remove(chu, 's', 'g1', quen);
S.refreshShares(db);
ok(gw(quen) === 'g1' && cards(quen) === 'bon', 'quyền có sẵn không bị chia sẻ đổi hay gỡ');

/* chủ gỡ gateway / admin thu hồi */
add('g1', ban);
await call(chu, 'DELETE', '/api/gateways/s/g1');
ok(gw(ban) === '' && cards(ban) === '', 'chủ gỡ gateway → người được chia sẻ mất theo');
db.prepare("UPDATE hardware_devices SET claimed_by = ? WHERE device = 'g2'").run(chu);
db.prepare('DELETE FROM alert_members').run();
add('g2', ban);
revokeDeviceBinding(db, 's', 'g2', {});
ok(gw(ban) === '' && !db.prepare('SELECT 1 FROM gateway_shares').get(), 'thu hồi tem → hết chia sẻ');

server.close();
console.log(fails ? `\n${fails} LỖI` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
