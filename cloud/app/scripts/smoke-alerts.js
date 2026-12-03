#!/usr/bin/env node
/**
 * Cảnh báo gọi tự động / SMS — docs/ALERT-CALL-SMS.md. Không gửi gì ra ngoài (adapter giả / fetch giả).
 *  1) adapter eSMS, Stringee, SpeedSMS: đúng URL/thân yêu cầu, phân loại accepted/rejected/unknown.
 *  2) hàng đợi: gộp trùng, gọi lại, leo thang, phím 1, hạn mức, khởi động lại, mất kết nối, đổi chủ, sự cố diện rộng.
 *  3) route gateway: chữ ký gắn với nội dung; callback; số điện thoại không nằm trần trong DB.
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
const P = await import('../src/alertProviders.js');
const { ensureKeyColumns, parsePubkey, requestMessage } = await import('../src/gatewayKey.js');

/* ---------- 1. adapter ---------- */
const seen = [];
let answer = { status: 200, body: { CodeResult: '100', SMSID: 'abc' } };
const fakeFetch = async (url, opts) => {
  seen.push({ url: String(url), opts });
  if (answer === 'timeout') throw Object.assign(new Error('x'), { name: 'TimeoutError' });
  return { status: answer.status, ok: answer.status < 400, json: async () => answer.body };
};
const env = {
  ALERT_VOICE_PROVIDER: 'esms', ALERT_SMS_PROVIDER: 'esms', ALERT_ESMS_API_KEY: 'k', ALERT_ESMS_SECRET: 's', ALERT_ESMS_VOICE_TEMPLATE: 'T1',
};
let pr = P.loadProviders(env, fakeFetch);
let r = await pr.voice.send({ phone: '0912345678', vars: { station: 'Bơm|1', type: 'mất kết nối' }, requestId: 'r1', callbackUrl: 'https://x/cb' });
let u = new URL(seen.at(-1).url);
ok(r.state === 'accepted' && r.ref === 'abc' && u.protocol === 'https:' && u.pathname.endsWith('/MakeCallTemplate_V2') && u.searchParams.get('VariableListStr') === 'Bơm 1||mất kết nối', 'eSMS voice: HTTPS + biến kịch bản');
r = await pr.sms.send({ phone: '0912345678', text: 'hi', requestId: 'r2' });
let body = JSON.parse(seen.at(-1).opts.body);
ok(r.state === 'accepted' && body.SmsType === '8' && body.Phone === '0912345678' && !('Brandname' in body), 'eSMS SMS đầu số cố định');
answer = { status: 200, body: { CodeResult: '103' } };
ok((await pr.sms.send({ phone: '0912345678', text: 'x', requestId: 'r3' })).state === 'rejected', 'eSMS hết tiền → rejected');
answer = 'timeout';
r = await pr.voice.send({ phone: '0912345678', vars: { station: 'a', type: 'b' }, requestId: 'r4', callbackUrl: 'https://x' });
ok(r.state === 'unknown' && !JSON.stringify(r).includes('0912'), 'timeout → unknown, lỗi không chứa số');
pr = P.loadProviders({ ALERT_VOICE_PROVIDER: 'stringee', ALERT_SMS_PROVIDER: 'speedsms', ALERT_STRINGEE_KEY_SID: 'SKx', ALERT_STRINGEE_KEY_SECRET: 'sec', ALERT_STRINGEE_FROM: '842473000000', ALERT_SPEEDSMS_TOKEN: 'tk' }, fakeFetch);
answer = { status: 200, body: { r: 0 } };
r = await pr.voice.send({ phone: '0912345678', answerUrl: 'https://x/a' });
body = JSON.parse(seen.at(-1).opts.body);
const jwt = seen.at(-1).opts.headers['X-STRINGEE-AUTH'].split('.');
ok(r.state === 'accepted' && body.to[0].number === '84912345678' && body.answer_url === 'https://x/a', 'Stringee callout');
ok(crypto.createHmac('sha256', 'sec').update(`${jwt[0]}.${jwt[1]}`).digest('base64url') === jwt[2] && JSON.parse(Buffer.from(jwt[1], 'base64url')).rest_api === true, 'Stringee JWT ký đúng');
answer = { status: 200, body: { status: 'success', data: { tranId: 7 } } };
r = await pr.sms.send({ phone: '0912345678', text: 'a b' });
u = new URL(seen.at(-1).url);
ok(r.state === 'accepted' && r.ref === '7' && u.searchParams.get('content') === 'a b' && u.searchParams.get('access-token') === 'tk', 'SpeedSMS GET');
answer = { status: 502, body: {} };
ok((await pr.sms.send({ phone: '0912345678', text: 'x' })).state === 'unknown', '5xx → unknown');
ok(P.loadProviders({ ALERT_VOICE_PROVIDER: 'esms' }).voice === null && P.loadProviders({}).sms === null, 'thiếu cấu hình / để trống → tắt kênh');

/* ---------- chuẩn hoá ---------- */
ok(A.normalizePhone('+84 912.345.678') === '0912345678' && A.normalizePhone('1900 1234') === null && A.normalizePhone('+12025550100') === null, 'chỉ số di động VN');
ok(!/http|0912345678/.test(A.cleanText('Bơm http://x.y gọi 0912345678 <ngay>', 100)), 'lọc link và số trong nội dung');

/* ---------- 2. hàng đợi ---------- */
const db = openDb(tmp);
const { migrateNocode } = await import('../src/nocode.js');
migrateNocode(db);
ensureKeyColumns(db);
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
db.prepare("INSERT INTO users (id, username, password_hash, folder_path, role) VALUES (11,'chu','x','f','operator'), (12,'khac','x','f','operator')").run();
const cols = db.prepare('PRAGMA table_info(hardware_devices)').all();
const addHw = (device) => {
  const row = { site: 's1', device, claimed_by: 11, gw_pubkey: spki, activated_hw: parsePubkey(spki).hw };
  for (const c of cols) if (c.notnull && c.dflt_value == null && !c.pk && !(c.name in row)) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-${device}`;
  for (const c of cols) if (c.pk && !(c.name in row) && !/INT/i.test(c.type)) row[c.name] = `${c.name}-${device}`;
  const k = Object.keys(row);
  db.prepare(`INSERT INTO hardware_devices (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]));
};
for (let i = 1; i <= 8; i++) addHw(`g${i}`);
const B = await import('../src/billing.js');
B.grantPoints(db, 11, 1000, { by: 'test' });
const points = () => B.pointsOf(db, 11);

const sent = [];
let voiceReply = () => ({ state: 'accepted', ref: 'x' });
const providers = { voice: P.dryRun('voice', sent, () => voiceReply()), sms: P.dryRun('sms', sent) };
const baseEnv = { APP_JWT_SECRET: 'test-secret-0123456789', ALERT_COOLDOWN_MIN: '30', ALERT_PHONE_VOICE_PER_HOUR: '50', ALERT_PHONE_SMS_PER_HOUR: '50', ALERT_GATEWAY_VOICE_PER_DAY: '50', ALERT_GATEWAY_SMS_PER_DAY: '50', ALERT_TOTAL_PER_DAY: '500', ALERT_CONFIRM_SEC: '0', ALERT_ROUNDS: '1' };
const mk = (extra = {}) => A.createAlertService(db, { env: { ...baseEnv, ...extra }, providers, log: { error() {} } });
const s = mk();
const people = [{ name: 'An', phone: '0912345678', voice: true, sms: true }, { name: 'Bình', phone: '0987654321', voice: true }];
let t = Date.now();
const ev = (device, k, id, extra = {}) => s.createEvent({ site: 's1', device, eventId: id, key: k, level: 'high', text: 'Bồn: Mức vượt ngưỡng cao (95 %)', station: 'Trạm bơm', ts: t, recipients: people, ...extra }, t);
const run = async (ms = 0) => { t += ms; await s.tick(t); };
const tokenOf = (msg) => msg.callbackUrl.split('/').pop();
const state = (id) => db.prepare('SELECT state, reason, recipients_enc FROM alert_events WHERE id = ?').get(id);

const e1 = ev('g1', 'tank.level', 'a1');
ok(e1.state === 'open' && ev('g1', 'tank.level', 'a1').duplicate && ev('g1', 'tank.level', 'a2').duplicate, 'gộp trùng theo eventId và cooldown');
ok(!fs.readFileSync(path.join(tmp, 'app.db-wal')).includes('0912345678'), 'số điện thoại không nằm trần trong DB');
await run();
ok(sent.filter((m) => m.channel === 'sms').length === 1 && sent.filter((m) => m.channel === 'voice').length === 1, 'SMS ngay + gọi người đầu');
ok(/^[\x20-\x7e]+$/.test(sent.find((m) => m.channel === 'sms').text), 'SMS không dấu');
s.voiceResult(tokenOf(sent.findLast((m) => m.channel === 'voice')), { final: true, result: 'NO ANSWER' }, t);
await run(121_000);
ok(sent.findLast((m) => m.channel === 'voice').phone === '0912345678' && sent.filter((m) => m.channel === 'voice').length === 2, 'không nghe → gọi lại 1 lần');
await run(181_000);   // không có callback
await run(11_000);
ok(sent.findLast((m) => m.channel === 'voice').phone === '0987654321', 'hết hạn chờ → chuyển người kế tiếp');
const tk = tokenOf(sent.findLast((m) => m.channel === 'voice'));
ok(s.scco(tk, 'call-1')?.[1].action === 'input', 'SCCO có nhận phím');
ok(s.voiceResult(tk, { key: '1' }, t) && state(e1.id).state === 'acked' && state(e1.id).recipients_enc === null, 'bấm 1 → đã nhận, xoá người nhận');
ok(!s.voiceResult(tk, { key: '1' }, t) && s.scco(tk) === null, 'token hết hiệu lực sau khi xong');

const n0 = sent.length;
const old = ev('g2', 'tank.level', 'b1', { ts: t - 3_600_000 });
ok(old.state === 'suppressed' && old.reason === 'stale', 'sự kiện cũ không gọi');
ok(ev('g2', 'k', 'b2', { recipients: [{ phone: '19001234', voice: true }] }).error === 'bad_recipients', 'từ chối đầu số lạ');

voiceReply = () => ({ state: 'rejected', error: 'esms_103' });
const e3 = ev('g3', 'x', 'c1');
await run(); await run(11_000); await run(121_000);
ok(sent.slice(n0).filter((m) => m.channel === 'voice').length === 2 && state(e3.id).state === 'done', 'bị từ chối: không gọi lại cùng số, hết người thì đóng');
voiceReply = () => ({ state: 'accepted' });

const lim = mk({ ALERT_GATEWAY_VOICE_PER_DAY: '1' });
const before = sent.filter((m) => m.channel === 'voice').length;
const e4 = lim.createEvent({ site: 's1', device: 'g4', eventId: 'd1', key: 'y', recipients: [people[1]], ts: t }, t);
await lim.tick(t); t += 181_000; await lim.tick(t); t += 121_000; await lim.tick(t);
ok(sent.filter((m) => m.channel === 'voice').length === before + 1 && state(e4.id).state === 'done', 'hạn mức theo gateway chặn gọi thêm');

// khởi động lại giữa lúc đang gửi
const e5 = ev('g5', 'z', 'e1', { recipients: [people[1]] });
await run();
db.prepare("UPDATE alert_jobs SET state = 'sending' WHERE event_id = ?").run(e5.id);
const count = sent.length;
const s2 = mk(); s2.recover(t); await s2.tick(t);
ok(sent.length === count, 'khởi động lại không gọi đôi');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();

// mất kết nối: chỉ khi bật dự phòng
s.onStatus('s1', 'g6', 'offline', t);
ok(!db.prepare("SELECT 1 FROM alert_events WHERE device = 'g6'").get(), 'chưa bật dự phòng: server không có số, không gọi');
ok(s.setFallback('s1', 'g6', { recipients: [people[0]], station: 'Kho', offlineDelaySec: 300 }, t).stored === 1, 'bật dự phòng');
let c = sent.length;
s.onStatus('s1', 'g6', 'offline', t); await run(60_000);
s.onStatus('s1', 'g6', 'online', t); await run(300_000);
ok(sent.length === c, 'có lại trước hạn → không gọi');
s.onStatus('s1', 'g6', 'offline', t); await run(301_000);
ok(sent.length === c + 2, 'quá hạn → SMS + gọi');
db.prepare("UPDATE hardware_devices SET claimed_by = 12 WHERE device = 'g6'").run();
s.purge(t);
ok(!db.prepare("SELECT 1 FROM alert_fallback WHERE device = 'g6'").get(), 'đổi chủ → xoá số dự phòng');

// sự cố diện rộng: phải nhiều cả số lượng lẫn tỷ lệ; vẫn nhắn SMS
const told = [];
const m = A.createAlertService(db, { env: { ...baseEnv, ALERT_MASS_OFFLINE: '3' }, providers, log: { error() {} }, notify: (...a) => told.push(a) });
t += 3_600_000;
for (const d of ['g1', 'g2', 'g3']) { m.setFallback('s1', d, { recipients: [people[0]] }, t); m.onStatus('s1', d, 'offline', t); }
c = sent.length; t += 301_000; await m.tick(t);
const burst = sent.slice(c);
ok(burst.length === 3 && burst.every((x) => x.channel === 'sms') && told.filter((x) => x[2].includes('nhiều nơi')).length === 3, 'rớt diện rộng: không gọi, vẫn nhắn SMS + báo đẩy');
t += 3_600_000;
for (let i = 1; i <= 8; i++) m.setFallback('s1', `g${i}`, { recipients: [people[1]] }, t);
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
db.prepare("UPDATE alert_events SET state = 'done' WHERE state = 'open'").run();
for (const d of ['g1', 'g2', 'g3']) m.onStatus('s1', d, 'offline', t);
c = sent.length; t += 301_000; await m.tick(t);
ok(sent.slice(c).filter((x) => x.channel === 'voice').length === 3, '3 trên 8 gateway (dưới 60%): vẫn gọi');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
db.prepare("UPDATE alert_events SET state = 'done' WHERE state = 'open'").run();
db.prepare('DELETE FROM alert_fallback').run();

/* ---------- chống báo giả, nhắc lại, cài trên điện thoại ---------- */
const G = await import('../src/gatewayConfig.js');
const { migrateUserDevices } = await import('../src/userDevices.js');
const { setGatewayPlan, clearTagCache } = await import('../src/tagPlans.js');
migrateUserDevices(db);
G.applyGatewayConfig(db, { site: 's1', device: 'g7', payload: { gw: 'g7', devices: [{ id: 'bon', name: 'Bồn', fields: [{ key: 'muc', lbl: 'Mức', widget: 'gauge', low: 10, high: 90 }] }] } });
db.prepare("INSERT OR IGNORE INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, created_at) VALUES ('dv7', 11, 's1', 'g7', 'bon', 'dynamic', 'Bồn', 1)").run();
setGatewayPlan(db, 's1', 'g7', { plan: 'basic', months: 1 }); clearTagCache();
told.length = 0;
const w = A.createAlertService(db, { env: { ...baseEnv, ALERT_CONFIRM_SEC: '60', ALERT_ROUNDS: '3', ALERT_REPEAT_MIN: '10' }, providers, log: { error() {} }, notify: (...a) => told.push(a) });
const alert = { key: 'bon.muc', level: 'high', text: 'Bồn: Mức vượt ngưỡng cao (95)' };
t += 3_600_000;
ok(w.gatewayAlert('s1', 'g7', alert, t, t) === null, 'chưa cài trên điện thoại: không gọi');
ok(w.saveWeb('s1', 'g7', { recipients: [people[1]], station: 'Trại', keys: ['bon.muc'] }, t).stored === 1, 'lưu cài đặt trên điện thoại');
ok(w.saveWeb('s1', 'g7', { recipients: [{ name: 'B', keep: 0, voice: true }], station: 'Trại', keys: ['bon.muc'] }, t).ok && w.webSettings('s1', 'g7').data.recipients[0].phone === '0987654321', 'giữ số cũ khi không nhập lại');
c = sent.length;
let a1 = w.gatewayAlert('s1', 'g7', alert, t, t);
await w.tick(t);
ok(a1.state === 'open' && sent.length === c, 'cảnh báo ngưỡng chờ 60 giây');
w.observe('s1', 'g7', { bon: { muc: 50 } }, t + 20_000); t += 61_000; await w.tick(t);
ok(sent.length === c && state(a1.id).reason === 'recovered', 'về bình thường trong lúc chờ → huỷ, không tốn điểm');
t += 1000; a1 = w.gatewayAlert('s1', 'g7', alert, t, t);
w.observe('s1', 'g7', { bon: { muc: 95 } }, t + 1000); t += 61_000; await w.tick(t);
ok(sent.length === c + 1, 'vẫn vượt → gọi');
const answerNoKey = async () => { w.voiceResult(tokenOf(sent.findLast((x) => x.channel === 'voice')), { final: true, result: 'ANSWERED' }, t); };
await answerNoKey();
ok(state(a1.id).state === 'open' && told.at(-1)[2].includes('Chưa ai xác nhận'), 'nghe máy không bấm phím: không gọi dồn, hẹn nhắc lại + báo đẩy');
t += 601_000; await w.tick(t);
ok(sent.length === c + 2, 'nhắc lại sau 10 phút');
await answerNoKey(); t += 601_000; await w.tick(t); await answerNoKey();
ok(state(a1.id).reason === 'unconfirmed' && told.at(-1)[2].includes('Không ai xác nhận'), 'hết 3 vòng → báo mọi người kiểm tra tại chỗ');
t += 3_600_000; const a2 = w.gatewayAlert('s1', 'g7', alert, t, t);
ok(w.ack('s1', 'g7', a2.id, t).ok && state(a2.id).state === 'acked', 'bấm "Đã nhận" trên app');
ok(w.snooze('s1', 'g7', 60, t).ok && w.gatewayAlert('s1', 'g7', { ...alert, level: 'low' }, t, t).reason === 'snoozed', 'tạm tắt khi bảo trì');
w.snooze('s1', 'g7', 0, t);
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();

const only = mk({ ALERT_GATEWAYS: 's1/g1' });
ok(only.createEvent({ site: 's1', device: 'g7', eventId: 'z', key: 'k', recipients: people }).error === 'gateway_not_enabled', 'ALERT_GATEWAYS giới hạn gateway khi chạy thử');

/* ---------- điểm trả trước ---------- */
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
t += 3_600_000;
const c0 = points();
const p1 = ev('g7', 'diem', 'p1');
await run();
ok(p1.ok && points() === c0 - 2, 'một SMS + một cuộc gọi = 2 điểm');
s.voiceResult(tokenOf(sent.findLast((m) => m.channel === 'voice')), { final: true, result: 'NO ANSWER' }, t);
ok(points() === c0 - 1, 'không ai nghe → hoàn điểm');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
B.grantPoints(db, 11, -points(), { by: 'test' });
const n1 = sent.length;
const p2 = ev('g7', 'diem2', 'p2');
await run();
ok(sent.length === n1 && state(p2.id).state === 'done' && db.prepare("SELECT COUNT(*) n FROM alert_jobs WHERE event_id = ? AND result = 'no_points'").get(p2.id).n === 2, 'hết điểm → không gửi');
B.grantPoints(db, 11, 100, { by: 'test' });

/* ---------- 3. route ---------- */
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
const payload = JSON.stringify({ eventId: 'h1', k: 'test', lv: 'high', txt: 'thử', station: 'Nhà', ts: Date.now(), recipients: [people[0]] });
let res = await signed('send', payload, payload.replace('0912345678', '0999999999'));
ok(res.status === 403, 'sửa nội dung sau khi ký → từ chối');
res = await signed('send', payload);
ok(res.status === 200 && (await res.json()).state === 'open', 'gửi qua route có chữ ký');
await new Promise((x) => setTimeout(x, 50));
const last = sent.findLast((x) => x.channel === 'voice');
res = await fetch(`${base}/api/alerts/cb/esms/${tokenOf(last)}?CallStatus=ANSWERED&Ivr=1`);
const inf = await (await signed('info', '{}')).json();
ok(res.status === 200 && inf.events[0].state === 'acked' && !JSON.stringify(inf).includes('0912345678'), 'callback eSMS xác nhận; info không lộ số');
server.close();
db.close?.();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} FAIL` : 'Alert smoke passed');
process.exit(fails ? 1 : 0);
