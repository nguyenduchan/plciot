#!/usr/bin/env node
/**
 * Bot Telegram của cảnh báo — docs/ALERT-CALL-SMS.md §Telegram. Bot API giả, không gửi gì ra ngoài.
 * Chạy: node scripts/smoke-telegram.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const T = await import('../src/alertTelegram.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const sent = [];
let reply = () => ({ status: 200, body: { ok: true, result: { message_id: 1, username: 'plc_test_bot' } } });
const fakeFetch = async (url, opts) => {
  const method = String(url).split('/').pop();
  sent.push({ method, body: JSON.parse(opts.body) });
  const r = reply(method);
  return { status: r.status, json: async () => r.body };
};
const env = { APP_JWT_SECRET: 'x'.repeat(32), TELEGRAM_BOT_TOKEN: '1:test', ALERT_CONFIRM_SEC: '0', ALERT_REPEAT_MIN: '10', ALERT_ROUNDS: '2' };
const db = openDb(tmp);
migrateNocode(db);
ensureKeyColumns(db);
A.initAlertTables(db);
const quiet = { error: () => {} };
const telegram = T.loadTelegram(env, fakeFetch);
const pushed = [];
const s = A.createAlertService(db, { env, providers: { voice: null, sms: null, zalo: null }, telegram, log: quiet, notify: (...a) => pushed.push(a) });

const user = (name) => Number(db.prepare("INSERT INTO users (username, password_hash, folder_path, role) VALUES (?, 'x', ?, 'operator')").run(name, name).lastInsertRowid);
const owner = user('chu');
const other = user('khac');
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
const row = { site: 's', device: 'g1', claimed_by: owner };
for (const c of cols) if (!(c.name in row) && ((c.notnull && c.dflt_value == null && !c.pk) || (c.pk && !/INT/i.test(c.type)))) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-g1`;
const names = Object.keys(row);
db.prepare(`INSERT INTO hardware_devices (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((k) => row[k]));

const msg = (chat, extra) => ({ message: { chat: { id: chat, type: 'private' }, from: { id: chat }, ...extra } });
const contact = (chat, phone, ownerOfContact = chat) => msg(chat, { contact: { phone_number: phone, user_id: ownerOfContact } });
const last = () => sent.filter((x) => x.method === 'sendMessage').at(-1)?.body;
const open = async (userId, chat, now) => {
  const r = await s.telegram.startLink(userId, { consent: true }, now);
  await s.telegram.handleUpdate(msg(chat, { text: `/start ${new URL(r.url).searchParams.get('start')}` }), now);
  return r;
};
const now = Date.now();

ok(s.enabled(), 'chỉ có Telegram cũng bật được cảnh báo');
ok((await s.telegram.startLink(owner, { consent: true }, now)).error === 'phone_missing', 'chưa lưu số thì không liên kết');
s.people.setPhone(owner, { phone: '0912345678', consent: true });
ok((await s.telegram.startLink(owner, {}, now)).error === 'consent_required', 'bắt buộc đồng ý');
await s.telegram.handleUpdate(msg(111, { text: '/start' }), now);
await s.telegram.handleUpdate(contact(111, '+84912345678'), now);
ok(!s.telegram.chatOf(owner) && !s.people.myPhone(owner).verified, 'không có mã từ webapp thì chia sẻ số không gắn gì');
const link = await open(owner, 111, now);
ok(link.url.startsWith('https://t.me/plc_test_bot?start=') && last().text.includes('"chu"') && last().reply_markup.keyboard[0][0].request_contact, 'bot nói rõ tài khoản và xin số');
await s.telegram.handleUpdate(contact(111, '+84912345678', 999), now);
ok(!s.telegram.chatOf(owner), 'danh thiếp của người khác bị từ chối');
await s.telegram.handleUpdate(contact(111, '84987654321'), now);
ok(!s.telegram.chatOf(owner) && last().text.includes('KHÔNG trùng'), 'số khác số đã cài bị từ chối');
await s.telegram.handleUpdate(contact(111, '84912345678'), now);
ok(s.telegram.chatOf(owner) === '111' && s.people.myPhone(owner).verified, 'số trùng → liên kết và xác nhận số');

ok(s.people.invite(owner, 's', 'g1', { self: true, voice: true }).ok, 'chủ tự thêm mình');
const ev = s.createEvent({ site: 's', device: 'g1', eventId: 'e1', key: 'a.temp', text: 'nóng', station: 'Bơm 1' }, now);
ok(ev.state === 'open', 'tạo sự kiện chỉ với Telegram');
sent.length = 0;
await s.tick(now);
ok(sent.length === 1 && last().chat_id === '111' && last().text.includes('Bơm 1') && last().reply_markup.inline_keyboard[0][0].callback_data === `ack:${ev.id}`, 'gửi tin có nút Đã nhận');
await s.tick(now + 11 * 60_000);
ok(sent.filter((x) => x.method === 'sendMessage').length === 2, 'chưa xác nhận → nhắc lại');
const press = (chat) => s.telegram.handleUpdate({ callback_query: { id: 'q', data: `ack:${ev.id}`, message: { chat: { id: chat } } } }, now + 12 * 60_000);
const state = () => db.prepare('SELECT state FROM alert_events WHERE id = ?').get(ev.id).state;
const again = s.createEvent({ site: 's', device: 'g1', eventId: 'e2', key: 'a.hum', text: 'ẩm', station: 'Bơm 1' }, now);
await press(222);
ok(sent.at(-1).body.text.includes('không có quyền'), 'chat lạ không bấm được');
db.prepare("UPDATE alert_events SET state = 'open' WHERE id = ?").run(ev.id);
await press(111);
ok(state() === 'acked', 'bấm Đã nhận trong Telegram đóng sự kiện');

reply = (m) => (m === 'sendMessage' ? { status: 403, body: { ok: false, description: 'bot was blocked' } } : { status: 200, body: { ok: true, result: {} } });
await s.tick(now + 13 * 60_000);
ok(db.prepare("SELECT state FROM alert_jobs WHERE event_id = ? AND channel = 'telegram' ORDER BY id LIMIT 1").get(again.id).state === 'failed', 'bị chặn → ghi thất bại');
reply = () => ({ status: 200, body: { ok: true, result: { message_id: 2 } } });

s.people.setPhone(other, { phone: '0987654321', consent: true });
await open(other, 111, now);
await s.telegram.handleUpdate(contact(111, '0987654321'), now);
ok(s.telegram.chatOf(other) === '111' && !s.telegram.chatOf(owner), 'một chat chỉ gắn một liên kết');
s.people.setPhone(other, { phone: '0977777777', consent: true });
ok(!s.telegram.chatOf(other), 'đổi số → liên kết hết hiệu lực');
await open(owner, 111, now);
await s.telegram.handleUpdate(contact(111, '0912345678'), now + 11 * 60_000);
ok(!s.telegram.chatOf(owner), 'mã hết hạn');
await open(owner, 111, now);
await s.telegram.handleUpdate(contact(111, '0912345678'), now);
await s.telegram.handleUpdate(msg(111, { text: '/stop' }), now);
ok(!s.telegram.chatOf(owner), '/stop bỏ liên kết');

/* người có gateway trong tài khoản: mặc định nhận MỌI cảnh báo qua Telegram, kể cả khi chủ chưa cài gì */
const member = user('nguoinha');
db.prepare("UPDATE users SET notify_site = 's', notify_device = 'g1' WHERE id = ?").run(member);
s.people.setPhone(member, { phone: '0966666666', consent: true });
await open(member, 222, now);
await s.telegram.handleUpdate(contact(222, '0966666666'), now);
db.prepare('DELETE FROM alert_web').run(); db.prepare('DELETE FROM alert_fallback').run();
const to222 = () => sent.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === '222').length;
let t = now + 86_400_000; let n0 = to222();
const any = s.gatewayAlert('s', 'g1', { key: 'x.y', level: 'high', text: 'Nóng' }, t, t);
await s.tick(t);
ok(any.state === 'open' && to222() === n0 + 1, 'cảnh báo chưa chọn vẫn tới người có gateway');
await s.tick(t + 20 * 60_000);
ok(to222() === n0 + 1, 'cảnh báo chưa chọn không nhắc lại');
t += 86_400_000; n0 = to222();
s.onStatus('s', 'g1', 'offline', t);
await s.tick(t + 400_000);
ok(to222() === n0, 'gateway tắt từ trước khi theo dõi: không báo dồn');
s.onStatus('s', 'g1', 'online', t); s.onStatus('s', 'g1', 'offline', t + 1000);
await s.tick(t + 302_000);
ok(to222() === n0 + 1 && s.info('s', 'g1').fallback === false, 'mặc định báo mất kết nối qua Telegram, không đổi cài đặt của chủ');
db.prepare("UPDATE users SET notify_site = 'x' WHERE id = ?").run(member);
t += 86_400_000; n0 = to222();
s.gatewayAlert('s', 'g1', { key: 'x.z', level: 'high', text: 'Nóng' }, t, t);
await s.tick(t);
ok(to222() === n0, 'không còn gateway trong tài khoản → thôi nhận');

/* nhắc dồn: cảnh báo khẩn nhắn mỗi phút tới khi bấm "Đã nhận" hoặc đủ số tin */
{
  const told = [];
  const mk = (extra = {}, providers = { voice: null, sms: null, zalo: null }) => A.createAlertService(db, { env: { ...env, ALERT_ROUNDS: '3', ALERT_TELEGRAM_TIMES: '7', ...extra }, providers, telegram, log: quiet, notify: (...a) => told.push(a) });
  const n = mk();
  await open(owner, 111, now);
  await n.telegram.handleUpdate(contact(111, '0912345678'), now);
  db.prepare("UPDATE alert_jobs SET state = 'cancelled' WHERE state IN ('queued','sending','waiting')").run();
  db.prepare("UPDATE alert_events SET state = 'done' WHERE state = 'open'").run();
  const to111 = () => sent.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === '111' && x.body.text.includes('Trạm:'));
  const status = (id) => db.prepare('SELECT state, reason FROM alert_events WHERE id = ?').get(id);
  const run = async (svc, from, minutes) => { for (let i = 0; i <= minutes; i++) await svc.tick(from + i * 60_000); };
  let at = now + 10 * 86_400_000; let base = to111().length;
  const a = n.createEvent({ site: 's', device: 'g1', eventId: 'n1', key: 'n.one', text: 'nóng', station: 'Bơm 1' }, at);
  await n.tick(at); await n.tick(at + 30_000);
  ok(to111().length === base + 1, 'chưa tới một phút thì chưa nhắc');
  await run(n, at + 60_000, 20);
  ok(to111().length === base + 7 && to111().at(-1).body.text.includes('Nhắc lần 7/7') && to111().at(-1).body.reply_markup, 'nhắc mỗi phút đủ số tin, tin nhắc có nút Đã nhận');
  ok(status(a.id).state === 'done' && status(a.id).reason === 'unconfirmed', 'hết lượt → đóng, chưa ai xác nhận');
  ok(told.filter((x) => x[2].includes('Chưa ai xác nhận')).length === 1, 'qua 5 tin báo đẩy một lần');
  ok(n.info('s', 'g1').events.find((e) => e.id === a.id).results.length === 1, 'danh sách chỉ giữ tin Telegram cuối của mỗi người');
  at += 86_400_000; base = to111().length;
  const b = n.createEvent({ site: 's', device: 'g1', eventId: 'n2', key: 'n.two', text: 'nóng', station: 'Bơm 1' }, at);
  await run(n, at, 2);
  await n.telegram.handleUpdate({ callback_query: { id: 'q', data: `ack:${b.id}`, message: { chat: { id: 111 } } } }, at + 150_000);
  await run(n, at + 180_000, 10);
  ok(to111().length === base + 3 && status(b.id).state === 'acked', 'bấm Đã nhận → ngừng nhắc');
  at += 86_400_000; base = to111().length;
  const c = n.createEvent({ site: 's', device: 'g1', eventId: 'n3', key: 'n.three', text: 'nóng', station: 'Bơm 1' }, at);
  await n.tick(at);
  db.prepare("UPDATE alert_jobs SET state = 'sending' WHERE event_id = ? AND state = 'queued'").run(c.id);
  n.recover(at + 60_000);
  await n.tick(at + 3 * 60_000);
  ok(to111().length === base + 2, 'khởi động lại giữa lúc gửi: chuỗi nhắc vẫn tiếp');
  db.prepare("UPDATE alert_events SET state = 'done' WHERE id = ?").run(c.id);
  reply = () => ({ status: 429, body: { ok: false, description: 'Too Many Requests' } });
  at += 86_400_000; base = to111().length;
  n.createEvent({ site: 's', device: 'g1', eventId: 'n4', key: 'n.four', text: 'nóng', station: 'Bơm 1' }, at);
  await run(n, at, 2);
  ok(to111().length === base + 3, 'Telegram báo quá nhịp: tin sau vẫn gửi');
  reply = () => ({ status: 200, body: { ok: true, result: { message_id: 3 } } });
  await run(n, at + 3 * 60_000, 10);
  /* có tin nhắn trả phí: vòng nhắc lại SMS vẫn chạy theo nhịp riêng, không chờ chuỗi Telegram */
  const paidSent = [];
  const P = await import('../src/alertProviders.js');
  const B = await import('../src/billing.js');
  const p = mk({ ALERT_PAID_CHANNELS: 'on', ALERT_TELEGRAM_TIMES: '25', ALERT_ROUNDS: '2' }, { voice: null, sms: P.dryRun('sms', paidSent), zalo: null });
  B.grantPoints(db, owner, 10, { by: 'test' });
  p.services.setVip(owner, 1);
  p.services.setPrefs(owner, 's', 'g1', { sms: true });
  p.people.invite(owner, 's', 'g1', { self: true, sms: true });
  at = Date.now() + 40 * 86_400_000 > at ? at + 86_400_000 : at; base = to111().length;
  p.services.setVip(owner, 3, {}, at);
  const d = p.createEvent({ site: 's', device: 'g1', eventId: 'n5', key: 'n.five', text: 'nóng', station: 'Bơm 1' }, at);
  await run(p, at, 11);
  ok(paidSent.length === 2 && status(d.id).state === 'open', 'SMS nhắc lại sau 10 phút trong lúc Telegram đang dồn');
  await run(p, at + 12 * 60_000, 20);
  ok(paidSent.length === 2 && to111().length === base + 25 && status(d.id).reason === 'unconfirmed', 'đủ cả hai chuỗi mới đóng');
}

const leak = await T.loadTelegram(env, async () => { throw new TypeError('https://api.telegram.org/bot1:test'); }).send('1', 'x');
ok(leak.state === 'unknown' && !JSON.stringify(leak).includes('1:test'), 'lỗi không chứa token');
ok(T.loadTelegram({}) === null, 'không có token = tắt');

console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
