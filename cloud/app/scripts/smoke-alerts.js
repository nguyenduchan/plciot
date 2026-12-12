#!/usr/bin/env node
/**
 * Cảnh báo — docs/ALERTS.md. Chỉ kênh miễn phí; bot Telegram giả, không gửi gì ra ngoài.
 *  1) hàng đợi: gộp trùng, nhắc dồn, "Đã nhận", khởi động lại, gửi song song.
 *  2) mất kết nối, đổi chủ, sự cố diện rộng, chống báo giả, tạm tắt, ba mức.
 *  3) route gateway: chữ ký gắn với nội dung; số điện thoại không nằm trần trong DB.
 *  4) webapp: số của chính mình (xác nhận qua Telegram), mời, đồng ý / từ chối / chặn, lịch sử.
 * Chạy: node scripts/smoke-alerts.js
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const { ensureKeyColumns, parsePubkey, requestMessage } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

/* ---------- chuẩn hoá ---------- */
ok(A.normalizePhone('+84 912.345.678') === '0912345678' && A.normalizePhone('1900 1234') === null && A.normalizePhone('+12025550100') === null, 'chỉ số di động VN');
ok(!/http|0912345678/.test(A.cleanText('Bơm http://x.y gọi 0912345678 <ngay>', 100)), 'lọc link và số trong nội dung');

const db = openDb(tmp);
migrateNocode(db);
ensureKeyColumns(db);
A.initAlertTables(db);
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
db.prepare("INSERT INTO users (id, username, password_hash, folder_path, role) VALUES (11,'chu','x','f','operator'), (12,'khac','x','f','operator'), (21,'an','x','f','operator'), (22,'binh','x','f','operator'), (31,'moi','x','f','operator')").run();
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
const { setGatewayPlan, clearTagCache } = await import('../src/tagPlans.js');
const addHw = (device) => {
  const row = { site: 's1', device, claimed_by: 11, gw_pubkey: spki, activated_hw: parsePubkey(spki).hw };
  for (const c of cols) if (c.notnull && c.dflt_value == null && !c.pk && !(c.name in row)) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-${device}`;
  for (const c of cols) if (c.pk && !(c.name in row) && !/INT/i.test(c.type)) row[c.name] = `${c.name}-${device}`;
  const k = Object.keys(row);
  db.prepare(`INSERT INTO hardware_devices (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]));
  setGatewayPlan(db, 's1', device, { plan: 'basic' });   // mời thành viên cần gói có hơn 1 người dùng
};
for (let i = 1; i <= 13; i++) addHw(`g${i}`);

const sent = [];
const bot = {
  name: 'telegram', username: 'test_bot', polling: true,
  call: async () => ({ state: 'accepted', result: {} }),
  send: async (chat, text, extra) => { sent.push({ chat: String(chat), text, extra }); return { state: 'accepted' }; },
};
const baseEnv = { ALERT_ANDROID: 'off', APP_JWT_SECRET: 'test-secret-0123456789', ALERT_CONFIRM_SEC: '0', ALERT_TELEGRAM_TIMES: '3' };
const told = [];
const mk = (extra = {}, telegram = bot) => A.createAlertService(db, { env: { ...baseEnv, ...extra }, telegram, bark: null, android: null, log: { error() {} }, notify: (...a) => told.push(a) });
const s = mk();

const chu = { id: 11, chat: 1011, phone: '0933444555' };
const An = { id: 21, chat: 1021, phone: '0912345678' };
const Binh = { id: 22, chat: 1022, phone: '0987654321' };
const msg = (chat, extra) => ({ message: { chat: { id: chat, type: 'private' }, from: { id: chat }, ...extra } });
/** Xác nhận số qua Telegram đúng như người dùng làm. */
const link = async (who, service = s) => {
  const r = await service.telegram.startLink(who.id, { consent: true });
  await service.telegram.handleUpdate(msg(who.chat, { text: `/start ${new URL(r.url).searchParams.get('start')}` }));
  await service.telegram.handleUpdate(msg(who.chat, { contact: { phone_number: who.phone, user_id: who.chat } }));
};
for (const who of [An, Binh]) { s.people.setPhone(who.id, { phone: who.phone, consent: true }); await link(who); }
ok(s.people.myPhone(21).verified && s.people.myPhone(22).verified, 'chia sẻ số cho bot → số được xác nhận');

const join = (svc, owner, site, device, userId, rights = {}) => {
  const link = svc.people.createLink(owner, site, device, rights);
  if (link.error) return link;
  const claim = svc.people.claimLink(userId, link.token);
  if (claim.error) return claim;
  return svc.people.answerLink(owner, site, device, svc.people.requests(site, device).at(-1).id, true);
};
/** Đặt danh sách người nhận của một gateway: xin vào bằng mã mời rồi chủ đồng ý. */
const crew = (device, list, owner = 11) => {
  db.prepare('DELETE FROM alert_members WHERE device = ?').run(device);
  for (const [who, rights = {}] of list) {
    const r = who.id === owner ? s.people.invite(owner, 's1', device, { self: true }) : join(s, owner, 's1', device, who.id, rights);
    if (r.error) throw new Error(`join ${device}: ${r.error}`);
  }
};
const state = (id) => db.prepare('SELECT state, reason, recipients_enc FROM alert_events WHERE id = ?').get(id);
const alerts = (from = 0) => sent.slice(from).filter((m) => m.text.includes('Trạm:'));
const chats = (from) => alerts(from).map((m) => m.chat).sort().join();
const reset = () => {
  db.prepare("UPDATE alert_jobs SET state = 'cancelled' WHERE state IN ('queued','sending','waiting')").run();
  db.prepare("UPDATE alert_events SET state = 'done' WHERE state = 'open'").run();
};
let t = Date.now();

/* ---------- 1. hàng đợi ---------- */
crew('g1', [[An], [Binh]]);
const ev = (device, k, id, extra = {}, service = s) => service.createEvent({ site: 's1', device, eventId: id, key: k, level: 'high', text: 'Bồn: Mức vượt ngưỡng cao (95 %)', station: 'Trạm bơm', ts: t, ...extra }, t);
const run = async (ms = 0, service = s) => { t += ms; await service.tick(t); };

let n = sent.length;
const e1 = ev('g1', 'tank.level', 'a1');
ok(e1.state === 'open' && ev('g1', 'tank.level', 'a1').duplicate && ev('g1', 'tank.level', 'a2').duplicate, 'gộp trùng theo eventId và cooldown');
ok(!fs.readFileSync(path.join(tmp, 'app.db-wal')).includes('0912345678'), 'số điện thoại không nằm trần trong DB');
await run();
ok(chats(n) === '1021,1022' && alerts(n).every((m) => m.extra?.reply_markup && m.text.includes('KHẨN CẤP') && m.text.includes('Trạm: bơm')), 'khẩn: tin tới mọi người nhận, có nút Đã nhận');
n = sent.length;
await run(30_000);
ok(alerts(n).length === 0, 'chưa tới nhịp thì chưa nhắc');
await run(31_000);
ok(chats(n) === '1021,1022', 'chưa ai nhận → nhắc lại');
await run(61_000); await run(61_000); await run(61_000);
ok(alerts(n).length === 4 && state(e1.id).reason === 'unconfirmed' && state(e1.id).recipients_enc === null && told.at(-1)[2].includes('Không ai xác nhận'), 'hết lượt → đóng, báo mọi người kiểm tra tại chỗ, xoá người nhận');

const old = ev('g2', 'tank.level', 'b1', { ts: t - 3_600_000 });
ok(old.state === 'suppressed' && old.reason === 'stale', 'sự kiện cũ không gửi');
crew('g2', [[An]]);
n = sent.length;
const injected = ev('g2', 'k', 'b2', { recipients: [{ phone: '0999999999', voice: true }] });
await run();
ok(injected.state === 'open' && chats(n) === '1021', 'số gateway gửi kèm bị bỏ qua, chỉ tài khoản đã đồng ý');
ok(s.ack('s1', 'g2', injected.id, t).ok && state(injected.id).state === 'acked', 'bấm "Đã nhận" trên app');
n = sent.length;
await run(120_000);
ok(alerts(n).length === 0, 'đã nhận → ngừng nhắc');

// khởi động lại giữa lúc đang gửi
crew('g3', [[Binh]]);
const e3 = ev('g3', 'z', 'c1');
db.prepare("UPDATE alert_jobs SET state = 'sending' WHERE event_id = ?").run(e3.id);
n = sent.length;
const s2 = mk(); s2.recover(t); await s2.tick(t);
ok(alerts(n).length === 0, 'khởi động lại không gửi đôi');
await s2.tick(t + 61_000);
ok(alerts(n).length === 1, 'chuỗi nhắc vẫn tiếp sau khi khởi động lại');
reset();

// việc của kênh không còn hỗ trợ: huỷ khi khởi động, không treo sự kiện
const e3b = ev('g3', 'old', 'c2');
db.prepare("UPDATE alert_jobs SET channel = 'old', state = 'waiting', deadline_at = 0 WHERE event_id = ?").run(e3b.id);
const s3 = mk(); s3.recover(t); n = sent.length; await s3.tick(t);
ok(state(e3b.id).state === 'done' && db.prepare('SELECT state FROM alert_jobs WHERE event_id = ?').get(e3b.id).state === 'cancelled' && alerts(n).length === 0, 'việc của kênh không còn hỗ trợ được huỷ');

/* ---------- 2. mất kết nối ---------- */
reset();
s.onStatus('s1', 'g6', 'offline', t);
ok(!db.prepare("SELECT 1 FROM alert_events WHERE device = 'g6'").get(), 'chưa bật dự phòng: không báo');
crew('g6', [[An]]);
ok(s.setFallback('s1', 'g6', { on: true, station: 'Kho', offlineDelaySec: 300 }, t).stored === 1, 'bật dự phòng');
n = sent.length;
s.onStatus('s1', 'g6', 'offline', t); await run(60_000);
s.onStatus('s1', 'g6', 'online', t); await run(300_000);
ok(alerts(n).length === 0, 'có lại trước hạn → không báo');
s.onStatus('s1', 'g6', 'offline', t); await run(301_000);
ok(chats(n) === '1021', 'quá hạn → báo');
db.prepare("UPDATE hardware_devices SET claimed_by = 12 WHERE device = 'g6'").run();
s.purge(t);
ok(!db.prepare("SELECT 1 FROM alert_fallback WHERE device = 'g6'").get() && !db.prepare("SELECT 1 FROM alert_members WHERE device = 'g6'").get(), 'đổi chủ → tắt dự phòng, bỏ danh sách người nhận');

// sự cố diện rộng: phải nhiều cả số lượng lẫn tỷ lệ → một tin, không nhắc dồn
reset();
const m = mk({ ALERT_MASS_OFFLINE: '3' });
t += 3_600_000;
for (const d of ['g1', 'g2', 'g3']) { crew(d, [[An]]); m.setFallback('s1', d, { on: true }, t); m.onStatus('s1', d, 'offline', t); }
n = sent.length; t += 301_000; await m.tick(t); await run(61_000, m);
ok(alerts(n).length === 3, 'rớt diện rộng: mỗi trạm một tin, không nhắc dồn');
db.prepare('DELETE FROM alert_fallback').run();

/* ---------- chống báo giả, tạm tắt ---------- */
reset();
const G = await import('../src/gatewayConfig.js');
const { migrateUserDevices } = await import('../src/userDevices.js');
migrateUserDevices(db);
G.applyGatewayConfig(db, { site: 's1', device: 'g7', payload: { gw: 'g7', devices: [{ id: 'bon', name: 'Bồn', fields: [{ key: 'muc', lbl: 'Mức', widget: 'gauge', low: 10, high: 90 }] }] } });
db.prepare("INSERT OR IGNORE INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, created_at) VALUES ('dv7', 11, 's1', 'g7', 'bon', 'dynamic', 'Bồn', 1)").run();
setGatewayPlan(db, 's1', 'g7', { plan: 'basic', months: 1 }); clearTagCache();
const w = mk({ ALERT_CONFIRM_SEC: '60' });
const alert = { key: 'bon.muc', level: 'high', text: 'Bồn: Mức vượt ngưỡng cao (95)' };
t += 3_600_000;
ok(w.gatewayAlert('s1', 'g7', alert, t - 5000, t).reason === 'push_only', 'chưa ai liên kết kênh: chỉ ghi lịch sử');
ok(w.saveWeb('s1', 'g7', { station: 'Trại', keys: ['bon.muc'], recipients: [{ phone: '0999999999', voice: true }] }, t).stored === 0, 'số nhập tay trong cài đặt gateway không được lưu');
ok(w.webSettings('s1', 'g7').data.recipients === undefined, 'cài đặt gateway không chứa số điện thoại');
crew('g7', [[Binh]]);
n = sent.length;
let a1 = w.gatewayAlert('s1', 'g7', alert, t + 1, t);
await w.tick(t);
ok(a1.state === 'open' && alerts(n).length === 0, 'cảnh báo ngưỡng chờ 60 giây');
w.observe('s1', 'g7', { bon: { muc: 50 } }, t + 20_000); t += 61_000; await w.tick(t);
ok(alerts(n).length === 0 && state(a1.id).reason === 'recovered', 'về bình thường trong lúc chờ → huỷ');
t += 1000; a1 = w.gatewayAlert('s1', 'g7', alert, t, t);
w.observe('s1', 'g7', { bon: { muc: 95 } }, t + 1000); t += 61_000; await w.tick(t);
ok(chats(n) === '1022', 'vẫn vượt → gửi');
w.observe('s1', 'g7', { bon: { muc: 40 } }, t + 1000); t += 61_000; await w.tick(t);
ok(alerts(n).length === 1 && state(a1.id).reason === 'recovered', 'về bình thường → thôi nhắc');
t += 3_600_000; const a2 = w.gatewayAlert('s1', 'g7', alert, t, t);
ok(w.ack('s1', 'g7', a2.id, t).ok && state(a2.id).state === 'acked', 'bấm "Đã nhận" trước khi gửi');
ok(w.snooze('s1', 'g7', 60, t).ok && w.gatewayAlert('s1', 'g7', { ...alert, level: 'low' }, t, t).reason === 'snoozed', 'tạm tắt khi bảo trì');
w.snooze('s1', 'g7', 0, t);

/* ---------- ba mức ---------- */
reset();
for (const d of ['g9', 'g10', 'g11']) crew(d, [[An]]);
t += 3_600_000;
n = sent.length;
const normal = ev('g10', 'tank.level', 'z2', { grade: 'normal' });
await run(); await run(700_000);
ok(alerts(n).length === 1 && alerts(n)[0].text.includes('CẢNH BÁO') && !alerts(n)[0].extra?.reply_markup && state(normal.id).state === 'done', 'thường: một tin, không đòi xác nhận');
n = sent.length;
const light = ev('g11', 'tank.level', 'z3', { grade: 'light' });
await run();
ok(light.state === 'suppressed' && light.reason === 'push_only' && alerts(n).length === 0, 'nhẹ: chỉ web push');
const saved = s.saveWeb('s1', 'g12', { station: 'Kho', keys: ['a.x', 'a.y'], levels: { 'a.x': 'normal', 'a.y': 'light' }, offlineLevel: 'urgent', securityLevel: 'normal' }, t);
ok(saved.ok && s.gradeOf('s1', 'g12', 'a.x') === 'normal' && s.gradeOf('s1', 'g12', 'a.y') === 'light' && s.gradeOf('s1', 'g12', 'offline', 'status') === 'urgent' && s.gradeOf('s1', 'g12', 'sec.pair') === 'normal' && s.gradeOf('s1', 'g12', 'b.z') === 'urgent', 'mức theo cài đặt; điểm chưa phân loại = khẩn');
s.saveWeb('s1', 'g12', { station: 'Kho', keys: ['a.x'] }, t);
ok(s.gradeOf('s1', 'g12', 'a.x') === 'normal', 'app cũ lưu lại không mất phân loại');

/* ---------- 3. route gateway ---------- */
reset();
const app = express();
app.use(express.json());
const svc = mk();
A.mountAlertCalls(app, { db, service: svc, start: false });
const server = await new Promise((res) => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
const base = `http://127.0.0.1:${server.address().port}`;
const signed = (op, payload, tamper) => {
  const ts = Date.now();
  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const sig = crypto.sign('sha256', Buffer.from(requestMessage(`alert-${op}-${hash}`, 's1', 'g8', ts)), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return fetch(`${base}/api/v1/gateway/alert/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ site: 's1', device: 'g8', pubkey: spki, ts, sig, payload: tamper || payload }) });
};
crew('g8', [[An]]);
const payload = JSON.stringify({ eventId: 'h1', k: 'test', lv: 'high', txt: 'thử', station: 'Nhà', ts: Date.now() });
let res = await signed('send', payload, payload.replace('Nhà', 'Kho'));
ok(res.status === 403, 'sửa nội dung sau khi ký → từ chối');
res = await signed('send', payload);
ok(res.status === 200 && (await res.json()).state === 'open', 'gửi qua route có chữ ký');
await new Promise((x) => setTimeout(x, 50));
const inf = await (await signed('info', '{}')).json();
ok(inf.events[0].results[0]?.channel === 'telegram' && inf.people[0].verified === true && inf.people[0].voice === false && !JSON.stringify(inf).includes('0912345678'), 'info: kết quả gửi, người nhận, không lộ số');
server.close();

/* ---------- 4. trọn luồng qua route webapp ---------- */
{
  reset(); db.prepare('DELETE FROM alert_invites').run();
  const { mountAlertWeb } = await import('../src/alertWeb.js');
  const svc5 = mk();
  const web = express(); web.use(express.json());
  mountAlertWeb(web, { db, service: svc5, requireAuth: (req, _res, next) => { req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.headers['x-user'])); next(); } });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  const raw = (uid, p, body) => fetch(`http://127.0.0.1:${srv.address().port}/api/alerts/${p}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-user': String(uid) }, body: body && JSON.stringify(body) });
  const api = async (uid, p, body) => (await raw(uid, p, body)).json();
  const owner = 11; const moi = 31; const num = '0911222333';
  const Moi = { id: moi, chat: 1031, phone: num };

  ok((await api(moi, 'me/phone', { phone: '0911 222 333' })).error === 'consent_required', 'số của mình: phải đồng ý mới lưu');
  ok((await api(moi, 'me/phone', { phone: '19001234', consent: true })).error === 'phone_invalid', 'từ chối đầu số lạ');
  const p = await api(moi, 'me/phone', { phone: '0911 222 333', consent: true });
  ok(p.ok && p.phone.masked === '091xxxx333' && p.phone.verified === false, 'lưu số, chưa xác nhận');
  ok(!JSON.stringify(db.prepare('SELECT * FROM alert_phones').all()).includes(num), 'số của tài khoản được mã hoá trong DB');

  await link(Moi, svc5);
  ok((await api(moi, 's1/g13/link', {})).error === 'forbidden', 'không phải chủ: không tạo được mã mời');
  ok((await api(owner, 's1/g13/members', { phone: num })).error === 'bad_request', 'không còn mời theo số điện thoại');
  const made = await api(owner, 's1/g13/link', { ack: true });
  ok(made.ok && made.token.length >= 20 && !JSON.stringify(db.prepare('SELECT * FROM alert_links').all()).includes(made.token), 'tạo mã mời; DB chỉ giữ mã băm');
  ok((await api(owner, 'me/link/preview', { token: made.token })).error === 'link_own_gateway', 'chủ không dùng mã của mình');
  const look = await api(moi, 'me/link/preview', { token: made.token });
  ok(look.ok && look.owner === 'chu' && look.control === false, 'người được mời xem trước: của ai, quyền gì');
  ok((await api(moi, 'me/link/claim', { token: made.token })).ok && svc5.people.recipients('s1', 'g13').length === 0, 'xin vào: chủ chưa đồng ý thì chưa là thành viên');
  ok((await api(moi, 'me/link/claim', { token: made.token })).error === 'link_invalid', 'mã dùng một lần');
  ok((await api(moi, 'settings')).me.waiting.some((w) => w.device === 'g13'), 'người xin vào thấy đang chờ chủ xác nhận');
  const req = svc5.people.requests('s1', 'g13')[0];
  ok(req.username === 'moi', 'chủ thấy tên tài khoản người xin vào');
  ok(svc5.people.answerLink(moi, 's1', 'g13', req.id, true).error === 'forbidden', 'người khác không duyệt được');
  ok((await api(owner, 's1/g13/link/answer', { id: req.id, accept: true })).ok && svc5.people.recipients('s1', 'g13').length === 1, 'chủ đồng ý → thành thành viên');

  const shown = (await api(owner, 'settings')).gateways.find((g) => g.device === 'g13');
  ok(shown.people[0].username === 'moi' && shown.requests.length === 0 && !JSON.stringify(shown).includes(num), 'chủ thấy thành viên, không thấy số của họ');
  const mineView = (await api(moi, 'settings')).gateways.find((g) => g.device === 'g13');
  ok(mineView && mineView.owner === false && mineView.member === false && mineView.points.length === 0 && mineView.people.length === 0 && !mineView.services, 'người nhận chỉ xem cảnh báo');
  ok((await api(moi, 's1/g13/settings', { keys: [] })).error === 'forbidden' && (await api(moi, 's1/g13/snooze', { minutes: 60 })).error === 'forbidden', 'không được cấp quyền: không đổi cài đặt / tạm tắt');
  ok(shown.people[0].control === false && shown.people[0].alert === true, 'mặc định: thành viên không điều khiển, có nhận cảnh báo');
  await api(owner, 's1/g13/members', { userId: moi, ack: true, snooze: true, control: true, alert: false });
  const { mayControlShare, mutedMembers } = await import('../src/gatewayShares.js');
  ok(mayControlShare(db, moi, 's1', 'g13') && mutedMembers(db, 's1', 'g13').has(moi) && svc5.people.recipients('s1', 'g13').length === 0, 'chủ cho điều khiển + tắt nhận cảnh báo');
  svc5.people.invite(owner, 's1', 'g13', { userId: moi, ack: true, snooze: true });
  ok(!mayControlShare(db, moi, 's1', 'g13') && svc5.people.recipients('s1', 'g13').length === 1, 'đặt lại: chỉ giám sát, nhận cảnh báo');
  ok((await api(moi, 's1/g13/snooze', { minutes: 60 })).ok && (await api(moi, 's1/g13/snooze', { minutes: 0 })).ok, 'chủ cấp quyền tạm tắt → làm được');
  await api(owner, 's1/g13/settings', { station: 'Trại cá', keys: ['ao.oxy'], offline: true });
  n = sent.length;
  const t5 = Date.now();
  const a5 = svc5.gatewayAlert('s1', 'g13', { key: 'ao.oxy', level: 'low', text: 'Oxy thấp 2.1' }, t5, t5);
  await svc5.tick(t5 + 61_000);
  ok(chats(n) === '1031', 'cảnh báo thật → tin tới người đã đồng ý');
  await api(owner, 's1/g13/members', { userId: moi, ack: false });
  ok((await api(moi, 's1/g13/ack', { id: a5.id })).error === 'forbidden', 'bỏ quyền "Đã nhận" → không bấm được');
  await api(owner, 's1/g13/members', { userId: moi, ack: true });
  ok((await api(moi, 's1/g13/ack', { id: a5.id })).ok, 'có quyền → bấm "Đã nhận"');
  const past = (await api(moi, 'history')).items;
  ok(past.some((i) => i.id === a5.id && i.station === 'Trại cá' && i.text === 'Oxy thấp 2.1' && i.state === 'acked' && i.canAck === false), 'mục Thông báo: người nhận đọc lại cảnh báo cũ');
  ok(past.every((i) => i.device === 'g13') && !JSON.stringify(past).includes(num), 'mục Thông báo: chỉ gateway mình được xem, không lộ số');
  const seen = past.find((i) => i.id === a5.id);
  ok(seen.key === 'ao.oxy' && seen.level === 'low' && seen.cleared === false && seen.canClear === true, 'mục Thông báo: biết cảm biến lỗi, tắt được');
  await api(owner, 's1/g13/members', { userId: moi, ack: false });
  ok((await api(moi, 's1/g13/clear', { id: a5.id })).error === 'forbidden', 'bỏ quyền "Đã nhận" → không tắt được cảnh báo');
  await api(owner, 's1/g13/members', { userId: moi, ack: true });
  ok((await api(moi, 's1/g13/clear', { id: 999999 })).error === 'not_found', 'tắt cảnh báo không có thật');
  ok((await api(moi, 's1/g13/clear', { id: a5.id })).ok, 'tắt cảnh báo dưới cảm biến');
  const gone = (await api(owner, 'history')).items.filter((i) => i.key === 'ao.oxy' && i.id <= a5.id);
  ok(gone.length > 0 && gone.every((i) => i.cleared && !i.canClear && i.state !== 'open'), 'đã tắt: mọi người thấy là đã tắt, không còn đang mở');

  // rời giữa lúc cảnh báo đang chờ → không gửi nữa
  reset(); n = sent.length;
  const t6 = t5 + 7_200_000;
  const a6 = svc5.gatewayAlert('s1', 'g13', { key: 'ao.oxy', level: 'low', text: 'Oxy thấp 2.0' }, t6, t6);
  await api(moi, 'me/gateways/s1/g13', { action: 'leave' });
  await svc5.tick(t6 + 61_000);
  ok(a6.state === 'open' && alerts(n).length === 0, 'rời giữa chừng: cảnh báo đang chờ cũng không gửi');
  ok((await api(owner, 's1/g13/test', {})).error === 'no_recipient', 'không còn người nhận');
  const again = svc5.people.createLink(owner, 's1', 'g13');
  svc5.people.claimLink(moi, again.token);
  svc5.people.answerLink(owner, 's1', 'g13', svc5.people.requests('s1', 'g13')[0].id, false);
  ok(svc5.people.list('s1', 'g13').length === 0 && svc5.people.requests('s1', 'g13').length === 0, 'chủ từ chối → không vào');
  const old = svc5.people.createLink(owner, 's1', 'g13');
  const fresh = svc5.people.createLink(owner, 's1', 'g13');
  ok(svc5.people.previewLink(moi, old.token).error === 'link_invalid' && svc5.people.previewLink(moi, fresh.token).ok, 'tạo mã mới thì mã cũ hết dùng');
  ok(svc5.people.previewLink(moi, fresh.token, Date.now() + 25 * 3_600_000).error === 'link_invalid', 'mã hết hạn sau 24 giờ');
  svc5.people.cancelLink(owner, 's1', 'g13');
  ok(svc5.people.previewLink(moi, fresh.token).error === 'link_invalid', 'chủ huỷ mã');

  ok((await api(owner, 's1/g13/members', { self: true })).state === 'accepted', 'chủ tự thêm mình: không cần lời mời');
  await api(owner, 'me/phone', { phone: chu.phone, consent: true });
  await link(chu, svc5);
  n = sent.length;
  ok((await api(owner, 's1/g13/test', {})).state === 'open', 'nút Gửi thử');
  for (let i = 0; i < 20 && !alerts(n).length; i++) await new Promise((x) => setTimeout(x, 50));
  ok(chats(n) === '1011' && alerts(n)[0].text.includes('GỬI THỬ'), 'gửi thử tới chủ');
  await api(moi, 'me/phone', { phone: chu.phone, consent: true });
  svc5.people.markVerified(moi);
  ok((await api(owner, 'settings')).me.phone.verified === false, 'số được xác nhận ở tài khoản khác → tài khoản cũ mất xác nhận');
  for (const id of [moi, 21, 22, 12]) join(svc5, owner, 's1', 'g13', id);
  // gói Cơ bản: 5 người dùng kể cả chủ → mời được 4; chủ tự thêm mình không tính
  ok(svc5.people.list('s1', 'g13').length === 5 && svc5.people.createLink(owner, 's1', 'g13').error === 'too_many', 'đủ 4 thành viên theo gói Cơ bản');
  ok((await api(owner, 'settings')).gateways.find((g) => g.device === 'g13').memberLimit === 4, 'webapp nhận giới hạn theo gói');
  setGatewayPlan(db, 's1', 'g13', { plan: 'factory' });
  ok(svc5.people.memberLimit('s1', 'g13') === null && svc5.people.createLink(owner, 's1', 'g13').ok, 'Lưu trữ 100: không giới hạn');
  setGatewayPlan(db, 's1', 'g13', { plan: 'trial' });
  ok(svc5.people.createLink(owner, 's1', 'g13').error === 'too_many' && svc5.people.list('s1', 'g13').length === 5, 'Miễn phí: không mời thêm, người đã vào vẫn ở lại');
  srv.close();
}

/* ---------- gửi song song ---------- */
{
  reset();
  await link(An);
  const held = []; const texts = [];
  const slow = { ...bot, send: (chat, text) => new Promise((res) => { texts.push({ chat, text }); held.push(() => res({ state: 'accepted' })); }) };
  const ps = mk({ ALERT_SEND_PARALLEL: '3' }, slow);
  const pt = Date.now() + 50 * 86_400_000;
  const made = [31, 32, 33, 34, 35].map((i) => { addHw(`g${i}`); crew(`g${i}`, [[An]]); return ps.createEvent({ site: 's1', device: `g${i}`, eventId: 'par', key: 'test', text: 'x', station: 'Kho' }, pt); });
  ok(made.every((e) => e.state === 'open'), 'song song: 5 sự kiện mở');
  const pause = () => new Promise((x) => setTimeout(x, 20));
  const one = ps.tick(pt);
  await pause();
  ok(texts.length === 3, 'tin đang chờ gửi: không quá ALERT_SEND_PARALLEL');
  const two = ps.tick(pt);
  await pause();
  ok(texts.length === 3, 'lượt chồng lên: không vượt giới hạn, không gửi đôi');
  let done = false;
  const all = Promise.all([one, two]).then(() => { done = true; });
  for (let i = 0; i < 200 && !done; i++) { held.splice(0).forEach((release) => release()); await pause(); }
  ok(done, 'song song: các lượt kết thúc');
  if (done) await all;
  // chủ (đã liên kết Telegram) cũng được nhận: 5 sự kiện × 2 người
  const jobs = db.prepare("SELECT COUNT(*) AS n FROM alert_jobs WHERE event_id IN (" + made.map((e) => e.id).join() + ") AND state != 'cancelled'").get().n;
  ok(texts.length === 10 && jobs === 10, 'mỗi việc gửi đúng một lần');
  ok(!db.prepare("SELECT 1 FROM alert_jobs WHERE state = 'sending'").get(), 'không còn việc kẹt ở trạng thái đang gửi');
}
{
  /* ---- ngưỡng chủ gateway tự đặt trên webapp: server so với telemetry ---- */
  const { migrateGatewayConfigs } = await import('../src/gatewayConfig.js');
  migrateGatewayConfigs(db);
  db.prepare("INSERT INTO gateway_configs (tenant_id, site, device, rev, hash, devices, updated_at) VALUES ('default', 's1', 'g13', 1, 'h', ?, 0)")
    .run(JSON.stringify([{ id: 'tank', name: 'Bồn', fields: [{ key: 'level', lbl: 'Mức nước', widget: 'tank', unit: '%' }, { key: 'run', lbl: 'Bơm', widget: 'toggle', writable: true }] }]));
  const lim = mk();
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE device = 'g13'").get().n;
  const before = count(); const n0 = () => count() - before;
  ok(lim.limitFields('s1', 'g13', 'tank').map((f) => f.key).join() === 'tank.level', 'chỉ số đo đặt được ngưỡng (không gồm đầu ra điều khiển)');
  ok(lim.setLimit('s1', 'g13', { key: 'tank.run', high: 1 }).error === 'bad_key' && lim.setLimit('s1', 'g13', { key: 'tank.level', low: 90, high: 20 }).error === 'bad_value', 'từ chối khoá lạ / thấp không nhỏ hơn cao');
  ok(lim.setLimit('s1', 'g13', { key: 'tank.level', low: 20, high: 90, level: 'normal' }).ok && lim.webSettings('s1', 'g13').data.keys.includes('tank.level') && lim.webSettings('s1', 'g13').data.levels['tank.level'] === 'normal', 'đặt ngưỡng: được chọn gửi theo mức đã chọn');
  const t0 = Date.now();
  lim.observe('s1', 'g13', { tank: { level: 50 } }, t0);
  ok(n0() === 0, 'trong ngưỡng: không báo');
  lim.observe('s1', 'g13', { tank: { level: 95 } }, t0 + 1000);
  lim.observe('s1', 'g13', { tank: { level: 96 } }, t0 + 2000);
  ok(n0() === 1 && db.prepare("SELECT level FROM alert_events WHERE device = 'g13' ORDER BY id DESC").get().level === 'high', 'vượt ngưỡng cao: đúng một cảnh báo');
  lim.observe('s1', 'g13', { tank: { level: 10 } }, t0 + 3000);
  ok(n0() === 2, 'xuống dưới ngưỡng thấp: báo loại thấp');
  db.prepare("UPDATE gateway_configs SET devices = ? WHERE device = 'g13'").run(JSON.stringify([{ id: 'tank', name: 'Bồn', fields: [{ key: 'level', lbl: 'Mức nước', widget: 'tank', unit: '%' }, { key: 'door', lbl: 'Cửa', widget: 'kpi', min: 0, max: 1 }] }]));
  ok(lim.limitFields('s1', 'g13', 'tank').find((f) => f.key === 'tank.door').onOff && lim.setLimit('s1', 'g13', { key: 'tank.door', high: 0.5 }).ok, 'đầu vào bật/tắt: nhận ra và đặt "báo khi bật"');
  lim.observe('s1', 'g13', { tank: { door: 1 } }, t0 + 4000);
  const door = db.prepare("SELECT * FROM alert_events WHERE device = 'g13' AND key = 'tank.door'").get();
  ok(door?.text.endsWith('đang bật') && A.messages(door).type === 'tín hiệu đang bật', 'lời cảnh báo nói "đang bật", không nói ngưỡng');
  ok(lim.setLimit('s1', 'g13', { key: 'tank.level', low: '', high: '' }).ok && !lim.userLimits('s1', 'g13').has('tank.level') && !lim.webSettings('s1', 'g13').data.keys.includes('tank.level'), 'bỏ cả hai ô: xoá ngưỡng');
}
db.close?.();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} FAIL` : 'Alert smoke passed');
process.exit(fails ? 1 : 0);
