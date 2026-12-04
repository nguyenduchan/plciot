#!/usr/bin/env node
/**
 * Kênh Bark (đánh thức iPhone) — docs/ALERT-CALL-SMS.md §Bark. Máy chủ Bark giả, không gửi gì ra ngoài.
 * Chạy: node scripts/smoke-bark.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bark-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const B = await import('../src/alertBark.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const KEY = 'AbCdEfGhIjKlMnOpQrSt12';
const sent = [];
let reply = { status: 200, body: { code: 200 } };
const fakeFetch = async (url, opts) => { sent.push({ ...JSON.parse(opts.body), target: String(url) }); return { ok: reply.status === 200, status: reply.status, json: async () => reply.body }; };
const env = { APP_JWT_SECRET: 'x'.repeat(32), ALERT_BARK: 'on', ALERT_CONFIRM_SEC: '0', ALERT_TELEGRAM_TIMES: '4' };

ok(B.loadBark({}) === null && B.loadBark({ ALERT_BARK: 'off' }) === null, 'không bật = tắt');
ok(B.loadBark({ ALERT_BARK: 'on', ALERT_BARK_SERVER: 'http://x' }) === null, 'máy chủ không https = tắt');
ok(B.parseBarkKey(KEY).key === KEY && B.parseBarkKey(`https://api.day.app/${KEY}/Noi%20dung`).key === KEY, 'nhận khoá trần và đường dẫn của app');
ok(B.parseBarkKey(`https://127.0.0.1/${KEY}`).error === 'bark_other_server' && B.parseBarkKey('ngan').error === 'bark_key_invalid', 'từ chối máy chủ khác và khoá sai');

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

const bark = B.loadBark(env, fakeFetch);
const s = A.createAlertService(db, { env, providers: { voice: null, sms: null, zalo: null }, telegram: null, bark, log: { error() {} }, notify: () => {} });
const now = Date.now();

ok(s.enabled(), 'chỉ có Bark cũng bật được cảnh báo');
ok((await s.bark.link(owner, { key: KEY })).error === 'consent_required', 'bắt buộc đồng ý');
reply = { status: 400, body: { code: 400 } };
ok((await s.bark.link(owner, { key: KEY, consent: true })).error === 'bark_key_invalid' && !s.bark.status(owner).linked, 'khoá sai không được lưu');
reply = { status: 200, body: { code: 200 } };
ok((await s.bark.link(owner, { key: `https://api.day.app/${KEY}/x`, consent: true })).ok && s.bark.status(owner).linked, 'liên kết');
ok(!db.prepare('SELECT key_enc FROM alert_bark').get().key_enc.includes(KEY), 'khoá lưu mã hoá');
ok(sent.at(-1).target === 'https://api.day.app/push' && sent.at(-1).level === 'active' && !sent.at(-1).call, 'tin liên kết không đổ chuông');
sent.length = 0;
ok((await s.bark.test(owner)).ok && sent[0].level === 'critical' && sent[0].call === '1' && sent[0].device_key === KEY, 'thử chuông khẩn');

const run = async (from, minutes) => { for (let i = 0; i <= minutes; i++) await s.tick(from + i * 60_000); };
let at = now; sent.length = 0;
const a = s.createEvent({ site: 's', device: 'g1', eventId: 'e1', key: 'a.t', text: 'nóng', station: 'Bơm' }, at);
await run(at, 10);
ok(a.state === 'open' && sent.length === 4 && sent.every((m) => m.level === 'critical' && m.call === '1'), 'cảnh báo khẩn đổ chuông nhắc dồn đủ số tin');
ok(sent[3].body.includes('Nhắc lần 4/4') && !JSON.stringify(sent[3].title).includes(KEY), 'tin nhắc ghi số lần');
ok(db.prepare('SELECT reason FROM alert_events WHERE id = ?').get(a.id).reason === 'unconfirmed', 'hết lượt → chưa ai xác nhận');

at += 86_400_000; sent.length = 0;
const b = s.createEvent({ site: 's', device: 'g1', eventId: 'e2', key: 'a.u', text: 'nóng', station: 'Bơm' }, at);
await run(at, 1);
s.ack('s', 'g1', b.id, at + 70_000);
await run(at + 120_000, 5);
ok(sent.length === 2, 'bấm Đã nhận → ngừng đổ chuông');

at += 86_400_000; sent.length = 0;
s.gatewayAlert('s', 'g1', { key: 'chua.chon', level: 'high', text: 'x' }, at, at);
await run(at, 5);
ok(sent.length === 1 && sent[0].level === 'active' && !sent[0].call, 'cảnh báo chủ chưa chọn: một tin thường, không đổ chuông');

at += 86_400_000; sent.length = 0;
ok(s.services.setPrefs(owner, 's', 'g1', { bark: false }).ok, 'chủ tắt Bark cho gateway');
s.createEvent({ site: 's', device: 'g1', eventId: 'e3', key: 'a.v', text: 'x', station: 'Bơm' }, at);
await run(at, 2);
ok(sent.length === 0 && s.info('s', 'g1').bark === false, 'đã tắt thì không gửi');
s.services.setPrefs(owner, 's', 'g1', { bark: true });

s.bark.unlink(owner);
ok(!s.bark.status(owner).linked && s.audience('s', 'g1').length === 0, 'bỏ liên kết');
const leak = await B.loadBark(env, async () => { throw new TypeError(`fetch ${KEY}`); }).send(KEY, { title: 't', body: 'b' });
ok(leak.state === 'unknown' && !JSON.stringify(leak).includes(KEY), 'lỗi không chứa khoá');

console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
