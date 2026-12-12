#!/usr/bin/env node
/**
 * Mất mạng — docs/ALERTS.md §Mất mạng. Bot và Firebase giả, không gửi gì ra ngoài.
 *  - Trạm còn mất kết nối: nhắc lại theo giờ, một tin mỗi lượt.
 *  - App Android im quá lâu: báo một lần cho người đó và chủ trạm.
 * Chạy: node scripts/smoke-alert-offline.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const db = openDb(tmp);
migrateNocode(db);
ensureKeyColumns(db);
A.initAlertTables(db);
db.prepare("INSERT INTO users (id, username, password_hash, folder_path, role) VALUES (11,'chu','x','f','operator'), (21,'an','x','f','operator')").run();
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
const row = { site: 's', device: 'g1', claimed_by: 11 };
for (const c of cols) if (!(c.name in row) && ((c.notnull && c.dflt_value == null && !c.pk) || (c.pk && !/INT/i.test(c.type)))) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-g1`;
const names = Object.keys(row);
db.prepare(`INSERT INTO hardware_devices (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((k) => row[k]));

const tgSent = [];
const bot = { name: 'telegram', username: 'b', polling: true, call: async () => ({ state: 'accepted', result: {} }), send: async (chat, text, extra) => { tgSent.push({ chat: String(chat), text, extra }); return { state: 'accepted' }; } };
const pushed = [];
const told = [];
const personal = [];
const android = { name: 'android', send: async (to, data) => { pushed.push(data); return { state: 'accepted' }; } };
const env = { APP_JWT_SECRET: 'x'.repeat(32), ALERT_CONFIRM_SEC: '0', ALERT_TELEGRAM_TIMES: '3' };
const mk = () => A.createAlertService(db, { env, telegram: bot, bark: null, android, log: { error() {} }, notify: (...a) => told.push(a), notifyUser: async (...a) => personal.push(a) });
const s = mk();

const link = async (userId, chat, phone) => {
  s.people.setPhone(userId, { phone, consent: true });
  const token = new URL((await s.telegram.startLink(userId, { consent: true })).url).searchParams.get('start');
  const from = { chat: { id: chat, type: 'private' }, from: { id: chat } };
  await s.telegram.handleUpdate({ message: { ...from, text: `/start ${token}` } });
  await s.telegram.handleUpdate({ message: { ...from, contact: { phone_number: phone, user_id: chat } } });
};
await link(11, 1011, '0933444555');
await link(21, 1021, '0912345678');
const { setGatewayPlan } = await import('../src/tagPlans.js');
setGatewayPlan(db, 's', 'g1', { plan: 'basic' });
const invite = s.people.createLink(11, 's', 'g1');
s.people.claimLink(21, invite.token);
s.people.answerLink(11, 's', 'g1', s.people.requests('s', 'g1')[0].id, true);
const alerts = (from) => tgSent.slice(from).filter((m) => m.text.includes('Trạm:'));
const HOUR = 3_600_000;

/* ---------- trạm còn mất kết nối ---------- */
let t = Date.now();
s.setFallback('s', 'g1', { on: true, station: 'Kho', offlineDelaySec: 60 }, t);
s.onStatus('s', 'g1', 'offline', t);
let n = tgSent.length;
for (let i = 1; i <= 5; i++) await s.tick(t + i * 61_000);
ok(alerts(n).length === 6, 'lần đầu: khẩn, nhắc đủ 3 tin cho mỗi người');
t += HOUR / 2;
ok(s.remindOffline(t) === 0, 'chưa đủ một giờ: chưa nhắc lại');
t += HOUR; n = tgSent.length; told.length = 0;
ok(s.remindOffline(t) === 1, 'đủ một giờ mà chưa có lại: nhắc');
await s.tick(t); await s.tick(t + 61_000); await s.tick(t + 122_000);
ok(alerts(n).length === 2 && told.some((m) => m[2].includes('vẫn mất kết nối')) && !told.some((m) => m[2].includes('Không ai xác nhận')), 'mỗi lượt nhắc một tin mỗi người, không nhắc dồn');
ok(s.remindOffline(t + 60_000) === 0, 'không nhắc hai lần trong cùng giờ');
s.snooze('s', 'g1', 120, t);
ok(s.remindOffline(t + HOUR + 1000) === 0, 'đang tạm tắt: không nhắc');
s.snooze('s', 'g1', 0, t);
t += 2 * HOUR; ok(s.remindOffline(t) === 1, 'bật lại: nhắc tiếp');
s.onStatus('s', 'g1', 'online', t + 1000);
ok(s.remindOffline(t + 3 * HOUR) === 0, 'trạm có lại: thôi nhắc');
db.prepare('DELETE FROM alert_fallback').run();
s.onStatus('s', 'g1', 'online', t);   // theo dõi mặc định (chủ chưa bật)
s.onStatus('s', 'g1', 'offline', t + 1000);
await s.tick(t + 400_000);
ok(s.remindOffline(t + 3 * HOUR) === 0, 'chủ chưa bật báo mất kết nối: không nhắc theo giờ');

/* ---------- có kết nối trở lại ---------- */
db.prepare('DELETE FROM alert_fallback').run(); db.prepare('DELETE FROM alert_events').run(); db.prepare('DELETE FROM alert_jobs').run();
const back = (from) => tgSent.slice(from).filter((m) => m.text.includes('Đã kết nối lại'));
t += HOUR;
s.setFallback('s', 'g1', { on: true, station: 'Kho', offlineDelaySec: 60 }, t);
n = tgSent.length;
s.onStatus('s', 'g1', 'offline', t); s.onStatus('s', 'g1', 'online', t + 5000);
await s.tick(t + 70_000);
ok(back(n).length === 0 && alerts(n).length === 0, 'có lại trước hạn báo: không gửi gì');
t += 2 * HOUR;
s.onStatus('s', 'g1', 'offline', t); await s.tick(t + 61_000);
n = tgSent.length;
s.onStatus('s', 'g1', 'online', t + 120_000); await s.tick(t + 120_000);
ok(back(n).length === 2, 'đã báo mất kết nối rồi có lại: mỗi người một tin "Đã kết nối lại"');
s.onStatus('s', 'g1', 'online', t + 130_000); await s.tick(t + 200_000);
ok(back(n).length === 2, 'không gửi lại lần hai');

/* ---------- app Android im ---------- */
const PUSH = 'p'.repeat(60);
const code = new URL(s.android.code(21, { consent: true }).link).searchParams.get('code');
const { key } = s.android.register({ code, push: PUSH, device: 'Galaxy' });
const check = async (at) => s.checkSilentPhones(at);
t += 10 * HOUR;
ok(await check(t) === 0, 'vừa khởi động: chưa kết luận');
t += HOUR + 1000;
ok(await check(t) === 0, 'app bản cũ không báo định kỳ: không theo dõi');
s.android.refresh({ key, beat: true }, t);
ok(await check(t + HOUR / 2) === 0, 'còn trong hạn: không báo');
personal.length = 0; n = tgSent.length;
ok(await check(t + HOUR + 1000) === 1, 'im quá một giờ: báo');
ok(personal.map((p) => p[0]).sort().join() === '11,21' && tgSent.slice(n).map((m) => m.chat).sort().join() === '1011,1021', 'báo người cầm máy và chủ trạm qua kênh khác');
ok(tgSent.slice(n).some((m) => m.chat === '1011' && m.text.includes('"an"')), 'chủ biết máy của ai');
ok(await check(t + 3 * HOUR) === 0, 'mỗi đợt im chỉ báo một lần');
s.android.refresh({ key, beat: true }, t + 3 * HOUR);
ok(await check(t + 5 * HOUR) === 1, 'liên lạc lại rồi im tiếp: báo lại');
ok(s.android.refresh({ key: 'sai', beat: true }).status === 401, 'khoá lạ bị từ chối');

db.close?.();
console.log(fails ? `${fails} FAIL` : 'Offline smoke passed');
process.exit(fails ? 1 : 0);
