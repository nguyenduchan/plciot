#!/usr/bin/env node
/**
 * Bật / tắt dịch vụ cảnh báo + gói VIP — docs/ALERT-CALL-SMS.md §Dịch vụ. Adapter giả, không gửi gì ra ngoài.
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
const P = await import('../src/alertProviders.js');
const T = await import('../src/alertTelegram.js');
const B = await import('../src/billing.js');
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
const sent = [];
const providers = { voice: P.dryRun('voice', sent), sms: P.dryRun('sms', sent), zalo: null };
const env = { ALERT_PAID_CHANNELS: 'on', APP_JWT_SECRET: 'x'.repeat(32), ALERT_CONFIRM_SEC: '0', ALERT_ROUNDS: '1' };
const mk = (extra = {}) => A.createAlertService(db, { env: { ...env, ...extra }, providers, telegram, log: { error() {} }, notify: () => {} });
const s = mk();
B.grantPoints(db, owner, 100, { by: 'test' });
s.people.setPhone(owner, { phone: '0912345678', consent: true });
s.people.markVerified(owner);
s.people.invite(owner, 's', 'g1', { self: true, voice: true });
const { token } = { token: new URL((await s.telegram.startLink(owner, { consent: true })).url).searchParams.get('start') };
const chat = { chat: { id: 5, type: 'private' }, from: { id: 5 } };
await s.telegram.handleUpdate({ message: { ...chat, text: `/start ${token}` } });
await s.telegram.handleUpdate({ message: { ...chat, contact: { phone_number: '84912345678', user_id: 5 } } });

let n = 0;
async function fire(service = s) {
  sent.length = 0; tgSent.length = 0; n += 1;
  const r = service.createEvent({ site: 's', device: 'g1', eventId: `e${n}`, key: `a.t${n}`, text: 'nóng', station: 'Bơm' });
  await service.tick();
  if (r.id) service.ack('s', 'g1', r.id);
  return { r, paid: sent.length, tg: tgSent.filter((m) => m.chat_id === '5').length };
}

{
  sent.length = 0; tgSent.length = 0;
  s.services.setVip(owner, 1);
  s.services.setPrefs(owner, 's', 'g1', { voice: true, sms: true });
  const before = B.pointsOf(db, owner);
  const t0 = Date.now() - 1000;
  const r = s.gatewayAlert('s', 'g1', { key: 'chua.chon', level: 'high', text: 'x' }, t0);
  await s.tick();
  ok(r.id && sent.length === 0 && B.pointsOf(db, owner) === before, 'cảnh báo chủ chưa chọn không bao giờ tốn điểm');
  s.services.setPrefs(owner, 's', 'g1', { voice: false, sms: false });
  s.services.setVip(owner, 0);
}
let x = await fire();
ok(x.paid === 0 && x.tg === 1 && B.pointsOf(db, owner) === 100, 'mặc định: chỉ Telegram, không trừ điểm');
ok(s.services.setPrefs(owner, 's', 'g1', { voice: true }).error === 'vip_required', 'chưa VIP không bật được kênh trả phí');
ok(s.services.setPrefs(owner + 1, 's', 'g1', { telegram: false }).error === 'forbidden', 'chỉ chủ gateway đổi được');
ok(s.services.setVip(owner, 1, { by: 'admin' }).vip.active, 'quản trị cấp VIP');
x = await fire();
ok(x.paid === 0, 'có VIP nhưng chủ chưa bật thì chưa gọi / nhắn');
ok(s.services.setPrefs(owner, 's', 'g1', { voice: true, sms: true }).ok, 'VIP bật được gọi + SMS');
x = await fire();
ok(x.paid === 2 && x.tg === 1 && B.pointsOf(db, owner) === 98, 'VIP: gọi + SMS (trừ 2 điểm) + Telegram');
s.services.setSwitch('voice', false);
x = await fire();
ok(x.paid === 1 && x.tg === 1, 'quản trị tắt gọi toàn hệ thống: còn SMS + Telegram');
s.services.setSwitch('voice', true);
s.services.setPrefs(owner, 's', 'g1', { telegram: false });
x = await fire();
ok(x.paid === 2 && x.tg === 0, 'chủ tắt Telegram');
s.services.setPrefs(owner, 's', 'g1', { telegram: true });
const view = s.serviceView('s', 'g1');
ok(view.vip.active && view.list.find((i) => i.id === 'zalo').available === false && view.list.find((i) => i.id === 'sms').on, 'dữ liệu cho webapp');
x = await fire(mk({ ALERT_GATEWAYS: 's/khac' }));
ok(x.r.state === 'open' && x.paid === 0 && x.tg === 1, 'ALERT_GATEWAYS chỉ giới hạn kênh tốn tiền');

// việc đang chờ mà hết VIP trước khi gửi: không gọi, Telegram vẫn đi
sent.length = 0; tgSent.length = 0;
const w = s.createEvent({ site: 's', device: 'g1', eventId: 'late', key: 'a.late', text: 'x', station: 'Bơm' });
s.services.setVip(owner, 0);
await s.tick();
ok(sent.length === 0 && tgSent.length === 1 && db.prepare("SELECT COUNT(*) AS n FROM alert_jobs WHERE event_id = ? AND result = 'channel_off'").get(w.id).n === 2, 'hết VIP giữa chừng');
const until = s.services.setVip(owner, 1, {}, 1000).vip.until;
ok(s.services.setVip(owner, 1, {}, 2000).vip.until === until + 30 * 86_400_000, 'gia hạn cộng nối tiếp');
ok(s.services.setVip(owner, 99).error === 'bad_months' && s.services.setSwitch('fax', true).error === 'bad_request', 'kiểm đầu vào');

console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
