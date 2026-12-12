#!/usr/bin/env node
/**
 * Bật / tắt kênh cảnh báo — docs/ALERTS.md §Kênh. Adapter giả, không gửi gì ra ngoài.
 * Chạy: node scripts/smoke-alert-services.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const T = await import('../src/alertTelegram.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const db = openDb(tmp);
migrateNocode(db);
ensureKeyColumns(db);
A.initAlertTables(db);
const owner = Number(db.prepare("INSERT INTO users (username, password_hash, folder_path, role) VALUES ('chu', 'x', 'chu', 'operator')").run().lastInsertRowid);
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
const row = { site: 's', device: 'g1', claimed_by: owner };
for (const c of cols) if (!(c.name in row) && ((c.notnull && c.dflt_value == null && !c.pk) || (c.pk && !/INT/i.test(c.type)))) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-g1`;
const names = Object.keys(row);
db.prepare(`INSERT INTO hardware_devices (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((k) => row[k]));

const tgSent = [];
const telegram = T.loadTelegram({ TELEGRAM_BOT_TOKEN: '1:t', TELEGRAM_BOT_USERNAME: 'b' }, async (url, opts) => { tgSent.push(JSON.parse(opts.body)); return { status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }; });
const env = { APP_JWT_SECRET: 'x'.repeat(32), ALERT_CONFIRM_SEC: '0' };
const s = A.createAlertService(db, { env, telegram, bark: null, android: null, log: { error() {} }, notify: () => {} });
s.people.setPhone(owner, { phone: '0912345678', consent: true });
const token = new URL((await s.telegram.startLink(owner, { consent: true })).url).searchParams.get('start');
const chat = { chat: { id: 5, type: 'private' }, from: { id: 5 } };
await s.telegram.handleUpdate({ message: { ...chat, text: `/start ${token}` } });
await s.telegram.handleUpdate({ message: { ...chat, contact: { phone_number: '84912345678', user_id: 5 } } });

let n = 0;
async function fire() {
  tgSent.length = 0; n += 1;
  const r = s.createEvent({ site: 's', device: 'g1', eventId: `e${n}`, key: `a.t${n}`, text: 'nóng', station: 'Bơm' });
  await s.tick();
  if (r.id) s.ack('s', 'g1', r.id);
  return { r, tg: tgSent.filter((m) => m.chat_id === '5').length };
}

ok((await fire()).tg === 1, 'mặc định: Telegram bật, không cần gói nào');
ok(s.serviceView('s', 'g1').list.map((x) => x.id).join() === 'telegram,bark,android', 'chỉ có ba kênh miễn phí');
ok(s.services.setUserPrefs(owner + 1, { telegram: false }).ok && s.services.prefs('s', 'g1').telegram === true, 'người khác tắt kênh của họ: gateway mình không đổi');
ok(s.services.setUserPrefs(owner, { telegram: false }).ok, 'chủ tắt Telegram');
let x = await fire();
ok(x.tg === 0 && x.r.reason === 'no_channel', 'đã tắt thì không gửi');
s.services.setUserPrefs(owner, { telegram: true });
s.services.setSwitch('telegram', false);
x = await fire();
ok(x.tg === 0 && s.serviceView('s', 'g1').list[0].available === false, 'quản trị tắt toàn hệ thống');
s.services.setSwitch('telegram', true);
ok((await fire()).tg === 1, 'bật lại');
console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
