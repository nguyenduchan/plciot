#!/usr/bin/env node
/**
 * Cảnh báo gọi tự động / SMS — docs/ALERT-CALL-SMS.md. Không gửi gì ra ngoài (adapter giả / fetch giả).
 *  1) adapter eSMS, SpeedSMS: đúng URL/thân yêu cầu, phân loại accepted/rejected/unknown.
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
let r = await pr.voice.send({ phone: '0912345678', vars: { station: 'Bơm|1', type: 'mất kết nối', time: '14:05 03/12' }, requestId: 'r1', callbackUrl: 'https://x/cb' });
let u = new URL(seen.at(-1).url);
ok(r.state === 'accepted' && r.ref === 'abc' && u.protocol === 'https:' && u.pathname.endsWith('/MakeCallTemplate_V2') && u.searchParams.get('VariableListStr') === 'Bơm 1||mất kết nối||14:05 03/12', 'eSMS voice: HTTPS + biến kịch bản');
r = await pr.sms.send({ phone: '0912345678', text: 'hi', requestId: 'r2', callbackUrl: 'https://x/cb-sms' });
let body = JSON.parse(seen.at(-1).opts.body);
ok(r.state === 'accepted' && body.SmsType === '8' && body.Phone === '0912345678' && body.CallbackUrl === 'https://x/cb-sms' && !('Brandname' in body), 'eSMS SMS đầu số cố định');
answer = { status: 200, body: { CodeResult: '103' } };
ok((await pr.sms.send({ phone: '0912345678', text: 'x', requestId: 'r3' })).state === 'rejected', 'eSMS hết tiền → rejected');
answer = 'timeout';
r = await pr.voice.send({ phone: '0912345678', vars: { station: 'a', type: 'b' }, requestId: 'r4', callbackUrl: 'https://x' });
ok(r.state === 'unknown' && !JSON.stringify(r).includes('0912'), 'timeout → unknown, lỗi không chứa số');
pr = P.loadProviders({ ALERT_SMS_PROVIDER: 'speedsms', ALERT_SPEEDSMS_TOKEN: 'tk' }, fakeFetch);
answer = { status: 200, body: { status: 'success', data: { tranId: 7 } } };
r = await pr.sms.send({ phone: '0912345678', text: 'a b' });
body = JSON.parse(seen.at(-1).opts.body);
ok(r.state === 'accepted' && r.ref === '7' && seen.at(-1).opts.method === 'POST' && !seen.at(-1).url.includes('?') && body.to[0] === '84912345678' && body.content === 'a b' && body.sms_type === 2
  && Buffer.from(seen.at(-1).opts.headers.Authorization.slice(6), 'base64').toString() === 'tk:x', 'SpeedSMS POST: khoá ở header, số dạng 84…');
{
  const st = P.loadProviders({ ALERT_SMS_PROVIDER: 'stringee', ALERT_STRINGEE_KEY_SID: 'SKx', ALERT_STRINGEE_KEY_SECRET: 'sec', ALERT_STRINGEE_BRANDNAME: 'TEN' }, fakeFetch).sms;
  answer = { status: 200, body: { smsSent: 1, result: [{ r: 0 }] } };
  const good = await st.send({ phone: '0912345678', text: 'a b' });
  const sentBody = JSON.parse(seen.at(-1).opts.body).sms[0];
  ok(good.state === 'accepted' && seen.at(-1).url === 'https://api.stringee.com/v1/sms' && sentBody.from === 'TEN' && sentBody.to === '84912345678' && sentBody.text === 'a b', 'Stringee SMS: đúng URL và thân yêu cầu');
  answer = { status: 200, body: { smsSent: 0, result: [{ r: 4, msg: 'x' }] } };
  ok((await st.send({ phone: '0912345678', text: 'x' })).state === 'rejected', 'Stringee SMS bị từ chối');
  ok(P.loadProviders({ ALERT_SMS_PROVIDER: 'stringee', ALERT_STRINGEE_KEY_SID: 'SKx', ALERT_STRINGEE_KEY_SECRET: 'sec' }).sms === null, 'Stringee SMS thiếu Brandname → tắt kênh');
}
answer = { status: 502, body: {} };
ok((await pr.sms.send({ phone: '0912345678', text: 'x' })).state === 'unknown', '5xx → unknown');
ok(P.loadProviders({ ALERT_VOICE_PROVIDER: 'esms' }).voice === null && P.loadProviders({}).sms === null, 'thiếu cấu hình / để trống → tắt kênh');

const zenv = { ALERT_ZALO_PROVIDER: 'esms', ALERT_ESMS_API_KEY: 'k', ALERT_ESMS_SECRET: 's', ALERT_ZALO_OA_ID: 'oa1', ALERT_ZALO_TEMPLATE: '200607', ALERT_ZALO_OTP_TEMPLATE: '200608' };
ok(P.loadProviders({ ALERT_ZALO_PROVIDER: 'esms' }).zalo === null && P.loadProviders({}).zalo === null, 'Zalo thiếu OA / mẫu → tắt kênh');
answer = { status: 200, body: { CodeResult: '100', SMSID: 'z1' } };
const zdata = P.zaloData({ mucdo: 'KHẨN CẤP', tram: 'T'.repeat(60), loai: 'mất kết nối', chitiet: '', gio: '14:05 03/12', ma: 'CB1' });
r = await P.loadProviders(zenv, fakeFetch).zalo.send({ phone: '0912345678', data: zdata, requestId: 'z', callbackUrl: 'https://x/cb-z' });
body = JSON.parse(seen.at(-1).opts.body);
ok(r.state === 'accepted' && seen.at(-1).url.endsWith('/SendZaloMessage_V6/') && body.OAID === 'oa1' && body.TempID === '200607' && body.Phone === '0912345678' && body.CallbackUrl === 'https://x/cb-z' && body.Sandbox === '0', 'eSMS Zalo ZNS: đúng URL và thân yêu cầu');
ok(body.TempData.tram.length === 30 && body.TempData.su_co === 'mất kết nối' && body.TempData.chi_tiet === 'Không có', 'biến mẫu ZNS: cắt độ dài, không để rỗng');
ok(P.zaloData({ tram: 'A' }, { ALERT_ZALO_PARAMS: 'station_name=tram' }).station_name === 'A', 'đổi tên biến mẫu');

/* mã xác nhận qua Zalo, hỏng thì SMS */
const otpSms = [];
const smsStub = P.dryRun('sms', otpSms);
const otp = () => P.zaloOtpSender(zenv, smsStub, fakeFetch);
ok(P.zaloOtpSender({ ...zenv, ALERT_ZALO_OTP_TEMPLATE: '' }, smsStub) === null, 'chưa có mẫu mã → mã vẫn đi SMS');
await otp().send({ phone: '0912345678', text: 'ma 123456', code: '123456', requestId: 'o1' });
body = JSON.parse(seen.at(-1).opts.body);
const otpToken = body.CallbackUrl.split('/').pop();
ok(body.TempID === '200608' && body.TempData.otp === '123456' && otpSms.length === 0, 'mã đi Zalo, chưa tốn SMS');
await P.zaloOtpResult(otpToken, { delivered: false });
await P.zaloOtpResult(otpToken, { delivered: false });
ok(otpSms.length === 1 && otpSms[0].text === 'ma 123456', 'Zalo báo không tới → một SMS mang cùng mã');
answer = { status: 200, body: { CodeResult: '789' } };
r = await otp().send({ phone: '0912345678', text: 'ma 654321', code: '654321', requestId: 'o2' });
ok(r.state === 'accepted' && otpSms.length === 2, 'Zalo từ chối ngay → SMS');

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
const V = await import('../src/alertServices.js');
A.initAlertTables(db);
/** Phần lớn test dưới đây chạy kênh trả phí: chủ 11 có VIP và bật đủ dịch vụ (mặc định tắt — xem smoke-alert-services.js). */
const paidSvc = V.createAlertServices(db);
paidSvc.setVip(11, 36, { by: 'test' }, Date.now() - 86_400_000);
const addHw = (device) => {
  const row = { site: 's1', device, claimed_by: 11, gw_pubkey: spki, activated_hw: parsePubkey(spki).hw };
  for (const c of cols) if (c.notnull && c.dflt_value == null && !c.pk && !(c.name in row)) row[c.name] = /INT/i.test(c.type) ? 0 : `${c.name}-${device}`;
  for (const c of cols) if (c.pk && !(c.name in row) && !/INT/i.test(c.type)) row[c.name] = `${c.name}-${device}`;
  const k = Object.keys(row);
  db.prepare(`INSERT INTO hardware_devices (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]));
  paidSvc.setPrefs(11, 's1', device, { zalo: true, voice: true, sms: true });
};
for (let i = 1; i <= 8; i++) addHw(`g${i}`);
const B = await import('../src/billing.js');
B.grantPoints(db, 11, 1000, { by: 'test' });
const points = () => B.pointsOf(db, 11);

const sent = [];
let voiceReply = () => ({ state: 'accepted', ref: 'x' });
const providers = { voice: P.dryRun('voice', sent, () => voiceReply()), sms: P.dryRun('sms', sent) };
const baseEnv = { ALERT_PAID_CHANNELS: 'on', ALERT_ANDROID: 'off', APP_JWT_SECRET: 'test-secret-0123456789', ALERT_COOLDOWN_MIN: '30', ALERT_PHONE_VOICE_PER_HOUR: '50', ALERT_PHONE_SMS_PER_HOUR: '50', ALERT_GATEWAY_VOICE_PER_DAY: '50', ALERT_GATEWAY_SMS_PER_DAY: '50', ALERT_TOTAL_PER_DAY: '500', ALERT_CONFIRM_SEC: '0', ALERT_ROUNDS: '1' };
const mk = (extra = {}) => A.createAlertService(db, { env: { ...baseEnv, ...extra }, providers, log: { error() {} } });
const s = mk();
db.prepare("INSERT INTO users (id, username, password_hash, folder_path, role) VALUES (21,'an','x','f','operator'), (22,'binh','x','f','operator'), (23,'cuong','x','f','operator')").run();
const An = { id: 21, phone: '0912345678' }; const Binh = { id: 22, phone: '0987654321' };
const account = (who) => { s.people.setPhone(who.id, { phone: who.phone, consent: true }); s.people.markVerified(who.id); };
account(An); account(Binh);
/** Đặt danh sách người nhận của một gateway: mời rồi người đó đồng ý. */
const crew = (device, list, owner = 11) => {
  db.prepare('DELETE FROM alert_members WHERE device = ?').run(device);
  for (const [who, ch = {}] of list) {
    db.prepare('DELETE FROM alert_invites').run();   // không đụng hạn mức mời trong ngày
    const inv = s.people.invite(owner, 's1', device, { phone: who.phone, voice: true, sms: true, ...ch });
    if (inv.error) throw new Error(`invite ${device}: ${inv.error}`);
    const answer = s.people.respond(who.id, 's1', device, 'accept');
    if (answer.error) throw new Error(`accept ${device}: ${answer.error}`);
  }
};
for (let i = 1; i <= 8; i++) crew(`g${i}`, [[An], [Binh]]);
let t = Date.now();
const ev = (device, k, id, extra = {}) => s.createEvent({ site: 's1', device, eventId: id, key: k, level: 'high', text: 'Bồn: Mức vượt ngưỡng cao (95 %)', station: 'Trạm bơm', ts: t, ...extra }, t);
const run = async (ms = 0) => { t += ms; await s.tick(t); };
const tokenOf = (msg) => msg.callbackUrl.split('/').pop();
const state = (id) => db.prepare('SELECT state, reason, recipients_enc FROM alert_events WHERE id = ?').get(id);

const e1 = ev('g1', 'tank.level', 'a1');
ok(e1.state === 'open' && ev('g1', 'tank.level', 'a1').duplicate && ev('g1', 'tank.level', 'a2').duplicate, 'gộp trùng theo eventId và cooldown');
ok(!fs.readFileSync(path.join(tmp, 'app.db-wal')).includes('0912345678'), 'số điện thoại không nằm trần trong DB');
await run();
ok(sent.filter((m) => m.channel === 'sms').length === 2 && sent.filter((m) => m.channel === 'voice').length === 1, 'SMS ngay cho mọi người (người được gọi cũng nhận) + gọi người đầu');
ok(/^[\x20-\x7e]+$/.test(sent.find((m) => m.channel === 'sms').text), 'SMS không dấu');
s.voiceResult(tokenOf(sent.findLast((m) => m.channel === 'voice')), { final: true, result: 'NO ANSWER' }, t);
await run(121_000);
ok(sent.findLast((m) => m.channel === 'voice').phone === '0912345678' && sent.filter((m) => m.channel === 'voice').length === 2, 'không nghe → gọi lại 1 lần');
await run(181_000);   // không có callback
await run(11_000);
ok(sent.findLast((m) => m.channel === 'voice').phone === '0987654321', 'hết hạn chờ → chuyển người kế tiếp');
const tk = tokenOf(sent.findLast((m) => m.channel === 'voice'));
ok(s.voiceResult(tk, { key: '1' }, t) && state(e1.id).state === 'acked' && state(e1.id).recipients_enc === null, 'bấm 1 → đã nhận, xoá người nhận');
ok(!s.voiceResult(tk, { key: '1' }, t), 'token hết hiệu lực sau khi xong');

const n0 = sent.length;
const old = ev('g2', 'tank.level', 'b1', { ts: t - 3_600_000 });
ok(old.state === 'suppressed' && old.reason === 'stale', 'sự kiện cũ không gọi');
const injected = ev('g2', 'k', 'b2', { recipients: [{ phone: '0999999999', voice: true }] });
await run();
ok(injected.state === 'open' && sent.slice(n0).every((x) => [An.phone, Binh.phone].includes(x.phone)), 'số gateway gửi kèm bị bỏ qua, chỉ gọi tài khoản đã đồng ý');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
const n0b = sent.length;

voiceReply = () => ({ state: 'rejected', error: 'esms_103' });
const e3 = ev('g3', 'x', 'c1');
await run(); await run(11_000); await run(121_000);
ok(sent.slice(n0b).filter((m) => m.channel === 'voice').length === 2 && state(e3.id).state === 'done', 'bị từ chối: không gọi lại cùng số, hết người thì đóng');
voiceReply = () => ({ state: 'accepted' });

const lim = mk({ ALERT_GATEWAY_VOICE_PER_DAY: '1' });
const before = sent.filter((m) => m.channel === 'voice').length;
crew('g4', [[Binh, { sms: false }]]);
const e4 = lim.createEvent({ site: 's1', device: 'g4', eventId: 'd1', key: 'y', ts: t }, t);
await lim.tick(t); t += 181_000; await lim.tick(t); t += 121_000; await lim.tick(t);
ok(sent.filter((m) => m.channel === 'voice').length === before + 1 && state(e4.id).state === 'done', 'hạn mức theo gateway chặn gọi thêm');

// khởi động lại giữa lúc đang gửi
crew('g5', [[Binh]]);
const e5 = ev('g5', 'z', 'e1');
await run();
db.prepare("UPDATE alert_jobs SET state = 'sending' WHERE event_id = ?").run(e5.id);
const count = sent.length;
const s2 = mk(); s2.recover(t); await s2.tick(t);
ok(sent.length === count, 'khởi động lại không gọi đôi');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();

// mất kết nối: chỉ khi bật dự phòng
s.onStatus('s1', 'g6', 'offline', t);
ok(!db.prepare("SELECT 1 FROM alert_events WHERE device = 'g6'").get(), 'chưa bật dự phòng: không gọi');
crew('g6', [[An]]);
ok(s.setFallback('s1', 'g6', { on: true, station: 'Kho', offlineDelaySec: 300 }, t).stored === 1, 'bật dự phòng');
let c = sent.length;
s.onStatus('s1', 'g6', 'offline', t); await run(60_000);
s.onStatus('s1', 'g6', 'online', t); await run(300_000);
ok(sent.length === c, 'có lại trước hạn → không gọi');
s.onStatus('s1', 'g6', 'offline', t); await run(301_000);
ok(sent.length === c + 2, 'quá hạn → SMS + gọi');
db.prepare("UPDATE hardware_devices SET claimed_by = 12 WHERE device = 'g6'").run();
s.purge(t);
ok(!db.prepare("SELECT 1 FROM alert_fallback WHERE device = 'g6'").get() && !db.prepare("SELECT 1 FROM alert_members WHERE device = 'g6'").get(), 'đổi chủ → tắt dự phòng, bỏ danh sách người nhận');

// sự cố diện rộng: phải nhiều cả số lượng lẫn tỷ lệ; vẫn nhắn SMS
const told = [];
const m = A.createAlertService(db, { env: { ...baseEnv, ALERT_MASS_OFFLINE: '3' }, providers, log: { error() {} }, notify: (...a) => told.push(a) });
t += 3_600_000;
for (const d of ['g1', 'g2', 'g3']) { crew(d, [[An]]); m.setFallback('s1', d, { on: true }, t); m.onStatus('s1', d, 'offline', t); }
c = sent.length; t += 301_000; await m.tick(t);
const burst = sent.slice(c);
ok(burst.length === 3 && burst.every((x) => x.channel === 'sms') && told.filter((x) => x[2].includes('nhiều nơi')).length === 3, 'rớt diện rộng: không gọi, vẫn nhắn SMS + báo đẩy');
t += 3_600_000;
for (const d of ['g1', 'g2', 'g3']) crew(d, [[Binh, { sms: false }]]);
for (const i of [1, 2, 3, 4, 5, 7, 8]) m.setFallback('s1', `g${i}`, { on: true }, t);
crew('g6', [[An]], 12); db.prepare("INSERT INTO alert_fallback (site, device, owner_id, data_enc, last_status, updated_at) VALUES ('s1','g6',12,'v1.x','online',0)").run();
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
ok(w.gatewayAlert('s1', 'g7', alert, t - 5000, t).reason === 'push_only', 'chưa cài trên điện thoại: không gọi, chỉ ghi lịch sử');
crew('g7', []);
ok(w.saveWeb('s1', 'g7', { station: 'Trại', keys: ['bon.muc'], recipients: [{ phone: '0999999999', voice: true }] }, t).stored === 0, 'số nhập tay trong cài đặt gateway không được lưu');
ok(w.webSettings('s1', 'g7').data.recipients === undefined, 'cài đặt gateway không chứa số điện thoại');
crew('g7', [[Binh]]);
c = sent.length;
let a1 = w.gatewayAlert('s1', 'g7', alert, t, t);
await w.tick(t);
ok(a1.state === 'open' && sent.length === c, 'cảnh báo ngưỡng chờ 60 giây');
w.observe('s1', 'g7', { bon: { muc: 50 } }, t + 20_000); t += 61_000; await w.tick(t);
ok(sent.length === c && state(a1.id).reason === 'recovered', 'về bình thường trong lúc chờ → huỷ, không tốn điểm');
t += 1000; a1 = w.gatewayAlert('s1', 'g7', alert, t, t);
w.observe('s1', 'g7', { bon: { muc: 95 } }, t + 1000); t += 61_000; await w.tick(t);
const calls = () => sent.filter((m) => m.channel === 'voice').length;
const cv = calls() - sent.slice(c).filter((m) => m.channel === 'voice').length;
ok(calls() === cv + 1 && sent.length === c + 2, 'vẫn vượt → gọi kèm SMS');
const answerNoKey = async () => { w.voiceResult(tokenOf(sent.findLast((x) => x.channel === 'voice')), { final: true, result: 'ANSWERED' }, t); };
await answerNoKey();
ok(state(a1.id).state === 'open' && told.at(-1)[2].includes('Chưa ai xác nhận'), 'nghe máy không bấm phím: không gọi dồn, hẹn nhắc lại + báo đẩy');
t += 601_000; await w.tick(t);
ok(calls() === cv + 2 && sent.length === c + 3, 'nhắc lại sau 10 phút (chỉ gọi lại)');
await answerNoKey(); t += 601_000; await w.tick(t); await answerNoKey();
ok(state(a1.id).reason === 'unconfirmed' && told.at(-1)[2].includes('Không ai xác nhận'), 'hết 3 vòng → báo mọi người kiểm tra tại chỗ');
t += 3_600_000; const a2 = w.gatewayAlert('s1', 'g7', alert, t, t);
ok(w.ack('s1', 'g7', a2.id, t).ok && state(a2.id).state === 'acked', 'bấm "Đã nhận" trên app');
ok(w.snooze('s1', 'g7', 60, t).ok && w.gatewayAlert('s1', 'g7', { ...alert, level: 'low' }, t, t).reason === 'snoozed', 'tạm tắt khi bảo trì');
w.snooze('s1', 'g7', 0, t);
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();

const only = mk({ ALERT_GATEWAYS: 's1/g1' });
ok(only.createEvent({ site: 's1', device: 'g7', eventId: 'z', key: 'k' }).error === 'gateway_not_enabled', 'ALERT_GATEWAYS giới hạn gateway khi chạy thử');

/* ---------- điểm trả trước ---------- */
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
t += 3_600_000;
crew('g7', [[An], [Binh]]);
const c0 = points();
const p1 = ev('g7', 'diem', 'p1');
await run();
ok(p1.ok && points() === c0 - 3, 'hai SMS + một cuộc gọi = 3 điểm');
s.voiceResult(tokenOf(sent.findLast((m) => m.channel === 'voice')), { final: true, result: 'NO ANSWER' }, t);
ok(points() === c0 - 2, 'không ai nghe → hoàn điểm cuộc gọi');
db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
B.grantPoints(db, 11, -points(), { by: 'test' });
const n1 = sent.length;
const p2 = ev('g7', 'diem2', 'p2');
await run();
ok(sent.length === n1 && state(p2.id).state === 'done' && db.prepare("SELECT COUNT(*) n FROM alert_jobs WHERE event_id = ? AND result = 'no_points'").get(p2.id).n === 3, 'hết điểm → không gửi');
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
crew('g8', [[An]]);
const payload = JSON.stringify({ eventId: 'h1', k: 'test', lv: 'high', txt: 'thử', station: 'Nhà', ts: Date.now() });
let res = await signed('send', payload, payload.replace('Nhà', 'Kho'));
ok(res.status === 403, 'sửa nội dung sau khi ký → từ chối');
res = await signed('send', payload);
ok(res.status === 200 && (await res.json()).state === 'open', 'gửi qua route có chữ ký');
await new Promise((x) => setTimeout(x, 50));
const last = sent.findLast((x) => x.channel === 'voice');
res = await fetch(`${base}/api/alerts/cb/esms/${tokenOf(last)}?CallStatus=ANSWERED&Ivr=1`);
const inf = await (await signed('info', '{}')).json();
ok(res.status === 200 && inf.events[0].state === 'acked' && !JSON.stringify(inf).includes('0912345678'), 'callback eSMS xác nhận; info không lộ số');
server.close();

/* ---------- 4. ba mức ---------- */
{
  const zsent = []; const pushed = [];
  const zp = { voice: P.dryRun('voice', zsent), sms: P.dryRun('sms', zsent) };
  const z = A.createAlertService(db, { env: { ...baseEnv, ALERT_ROUNDS: '2' }, providers: zp, log: { error() {} }, notify: (...a) => pushed.push(a) });
    const mkEv = (device, id, extra = {}) => z.createEvent({ site: 's1', device, eventId: id, key: 'tank.level', level: 'high', text: 'Mức 95 %', station: 'Trạm bơm', ts: t, ...extra }, t);
  const go = async (ms = 0) => { t += ms; await z.tick(t); };
  const channels = (from) => zsent.slice(from).map((m) => m.channel).join(',');
  db.prepare('DELETE FROM alert_sends').run();
  for (const d of ['g9', 'g10', 'g11', 'g12']) { addHw(d); crew(d, [[An, { sms: false }]]); }
  B.grantPoints(db, 11, 100, { by: 'test' });

  let n = zsent.length;
  mkEv('g9', 'z1');   // chưa phân loại → khẩn
  await go();
  ok(channels(n) === 'voice,sms', 'khẩn: gọi kèm SMS (bắt buộc, kể cả khi bỏ chọn SMS)');
  ok(/^\[KHAN CAP\] Tram bom: /.test(zsent.at(-1).text) && /Nội dung đã được gửi qua tin nhắn/.test(zsent.at(-2).text), 'mẫu chuẩn SMS + lời thoại');

  n = zsent.length;
  const normal = mkEv('g10', 'z2', { grade: 'normal' });
  await go(); await go(700_000);
  ok(channels(n) === 'sms' && /^\[CANH BAO\]/.test(zsent.at(-1).text) && state(normal.id).state === 'done', 'thường: chỉ SMS, không gọi, không nhắc lại');

  n = zsent.length;
  const light = mkEv('g11', 'z3', { grade: 'light' });
  await go();
  ok(light.state === 'suppressed' && light.reason === 'push_only' && zsent.length === n, 'nhẹ: không gửi trả phí (chỉ web push)');

  const saved = z.saveWeb('s1', 'g12', { station: 'Kho', keys: ['a.x', 'a.y'], levels: { 'a.x': 'normal', 'a.y': 'light' }, offlineLevel: 'urgent', securityLevel: 'normal' }, t);
  ok(saved.ok && z.gradeOf('s1', 'g12', 'a.x') === 'normal' && z.gradeOf('s1', 'g12', 'a.y') === 'light' && z.gradeOf('s1', 'g12', 'offline', 'status') === 'urgent' && z.gradeOf('s1', 'g12', 'sec.pair') === 'normal' && z.gradeOf('s1', 'g12', 'b.z') === 'urgent', 'mức theo cài đặt; điểm chưa phân loại = khẩn');
  z.saveWeb('s1', 'g12', { station: 'Kho', keys: ['a.x'] }, t);
  ok(z.gradeOf('s1', 'g12', 'a.x') === 'normal', 'app cũ lưu lại không mất phân loại');
  const sms = A.messages({ id: 1, station: 'Trạm bơm số một rất dài', source: 'gateway', key: 'a.x', level: 'high', text: 'x '.repeat(80), urgent: 1, created_at: t }).sms;
  ok(sms.length <= 160 && /^\[KHAN CAP\] Tram .* Luc \d\d:\d\d \d\d\/\d\d\.$/.test(sms), 'SMS chuẩn ≤160, giữ giờ');
}

/* ---------- 5. trọn luồng qua route webapp: số của chính mình + OTP, mời tài khoản, đồng ý / từ chối / chặn ---------- */
{
  addHw('g13'); B.grantPoints(db, 11, 50, { by: 'test' });
  db.prepare('DELETE FROM alert_sends').run(); db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run(); db.prepare('DELETE FROM alert_invites').run();
  db.prepare("INSERT INTO users (id, username, password_hash, folder_path, role) VALUES (31,'moi','x','f','operator')").run();
  const { mountAlertWeb } = await import('../src/alertWeb.js');
  const out = [];
  const prov = { voice: null, sms: null };
  const svc5 = A.createAlertService(db, { env: { ...baseEnv }, providers: prov, log: { error() {} }, notify: () => {} });
  const web = express(); web.use(express.json());
  mountAlertWeb(web, { db, service: svc5, requireAuth: (req, _res, next) => { req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.headers['x-user'])); next(); } });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  const api = async (uid, p, body) => { const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/alerts/${p}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-user': String(uid) }, body: body && JSON.stringify(body) }); return res.json(); };
  const chu = 11; const moi = 31;

  ok((await api(moi, 'me/phone', { phone: '0911 222 333' })).error === 'consent_required', 'số của mình: phải đồng ý mới lưu');
  ok((await api(moi, 'me/phone', { phone: '19001234', consent: true })).error === 'phone_invalid', 'từ chối đầu số lạ');
  const p = await api(moi, 'me/phone', { phone: '0911 222 333', consent: true });
  ok(p.ok && p.phone.masked === '091xxxx333' && p.phone.verified === false, 'lưu số, chưa xác nhận');
  ok(!JSON.stringify(db.prepare('SELECT * FROM alert_phones').all()).includes('0911222333'), 'số của tài khoản được mã hoá trong DB');
  ok((await api(moi, 'me/phone/code', {})).error === 'otp_unavailable', 'chưa có đường gửi mã: xác nhận để sau');

  const num = '0911222333';
  ok((await api(moi, 's1/g13/members', { phone: num, voice: true })).error === 'forbidden', 'không phải chủ: không mời được');
  ok((await api(chu, 's1/g13/members', { phone: '19001234', voice: true })).error === 'phone_invalid', 'mời: chỉ số di động VN');
  const nobody = await api(chu, 's1/g13/members', { phone: '0977000111', voice: true });
  const some = await api(chu, 's1/g13/members', { phone: num, voice: true, ack: true });
  ok(some.state === 'sent' && JSON.stringify(some) === JSON.stringify(nobody), 'mời theo số: trả lời giống nhau dù số có tài khoản hay không');
  ok(!JSON.stringify(db.prepare('SELECT * FROM alert_invites').all()).includes('0977000111'), 'số được mời chỉ lưu mã băm + 3 số cuối');
  ok((await api(moi, 'settings')).me.invites.length === 0, 'số chưa xác nhận: chưa thấy lời mời');
  ok(svc5.people.recipients('s1', 'g13').length === 0, 'mới mời → không ai bị gọi');

  prov.voice = P.dryRun('voice', out); prov.sms = P.dryRun('sms', out);
  ok((await api(moi, 'me/phone/code', {})).channel === 'sms', 'gửi mã xác nhận');
  const code = out.at(-1).text.match(/\d{6}/)[0];
  ok((await api(moi, 'me/phone/code', {})).error === 'code_wait', 'chờ 60 giây mới xin mã mới');
  ok((await api(moi, 'me/phone/verify', { code: code === '000000' ? '111111' : '000000' })).error === 'code_wrong', 'sai mã');
  ok((await api(moi, 'me/phone/verify', { code })).phone.verified === true, 'đúng mã → đã xác nhận');
  const inv = (await api(moi, 'settings'));
  ok(inv.me.invites[0]?.state === 'pending' && !inv.gateways.some((g) => g.device === 'g13'), 'xác nhận xong: thấy lời mời, chưa thấy gateway');
  ok(svc5.people.recipients('s1', 'g13').length === 0, 'chưa đồng ý → không nhận');
  ok((await api(moi, 'me/gateways/s1/g13', { action: 'accept' })).ok && svc5.people.recipients('s1', 'g13').length === 1, 'đồng ý → thành người nhận');

  const shown = (await api(chu, 'settings')).gateways.find((g) => g.device === 'g13');
  ok(shown.people[0].username === 'moi' && shown.people[0].tail === '333' && shown.sent.length === 1 && !JSON.stringify(shown).includes(num), 'chủ thấy người đã nhận + lời mời đang chờ, không thấy số đầy đủ');
  const mineView = (await api(moi, 'settings')).gateways.find((g) => g.device === 'g13');
  ok(mineView && mineView.owner === false && mineView.member === false && mineView.points.length === 0 && mineView.people.length === 0 && mineView.balance === null, 'người nhận chỉ xem cảnh báo');
  ok((await api(moi, 's1/g13/settings', { keys: [] })).error === 'forbidden' && (await api(moi, 's1/g13/snooze', { minutes: 60 })).error === 'forbidden', 'không được cấp quyền: không đổi cài đặt / tạm tắt');
  await api(chu, 's1/g13/members', { userId: 31, voice: true, ack: true, snooze: true });
  ok((await api(moi, 's1/g13/snooze', { minutes: 60 })).ok && (await api(moi, 's1/g13/snooze', { minutes: 0 })).ok, 'chủ cấp quyền tạm tắt → làm được');
  await api(chu, 's1/g13/members', { userId: 31, voice: true, ack: false });
  await api(chu, 's1/g13/settings', { station: 'Trại cá', keys: ['ao.oxy'], offline: true });
  out.length = 0;
  const t5 = Date.now();
  const a5 = svc5.gatewayAlert('s1', 'g13', { key: 'ao.oxy', level: 'low', text: 'Oxy thấp 2.1' }, t5, t5);
  await svc5.tick(t5 + 61_000);
  ok(out.map((m) => m.channel).sort().join() === 'sms,voice' && out.every((m) => m.phone === '0911222333'), 'cảnh báo thật → gọi + SMS tới người đã đồng ý');
  ok((await api(moi, 's1/g13/ack', { id: a5.id })).error === 'forbidden', 'bỏ quyền "Đã nhận" → không bấm được');
  await api(chu, 's1/g13/members', { userId: 31, voice: true, ack: true });
  ok((await api(moi, 's1/g13/ack', { id: a5.id })).ok, 'có quyền → bấm "Đã nhận"');
  const past = (await api(moi, 'history')).items;
  ok(past.some((i) => i.id === a5.id && i.station === 'Trại cá' && i.text === 'Oxy thấp 2.1' && i.state === 'acked' && i.canAck === false), 'mục Thông báo: người nhận đọc lại cảnh báo cũ');
  ok(past.every((i) => i.device === 'g13') && !JSON.stringify(past).includes(num), 'mục Thông báo: chỉ gateway mình được xem, không lộ số');
  const seen = past.find((i) => i.id === a5.id);
  ok(seen.key === 'ao.oxy' && seen.level === 'low' && seen.cleared === false && seen.canClear === true, 'mục Thông báo: biết cảm biến lỗi, tắt được');
  await api(chu, 's1/g13/members', { userId: 31, voice: true, ack: false });
  ok((await api(moi, 's1/g13/clear', { id: a5.id })).error === 'forbidden', 'bỏ quyền "Đã nhận" → không tắt được cảnh báo');
  await api(chu, 's1/g13/members', { userId: 31, voice: true, ack: true });
  ok((await api(moi, 's1/g13/clear', { id: 999999 })).error === 'not_found', 'tắt cảnh báo không có thật');
  ok((await api(moi, 's1/g13/clear', { id: a5.id })).ok, 'tắt cảnh báo dưới cảm biến');
  const gone = (await api(chu, 'history')).items.filter((i) => i.key === 'ao.oxy' && i.id <= a5.id);
  ok(gone.length > 0 && gone.every((i) => i.cleared && !i.canClear && i.state !== 'open'), 'đã tắt: mọi người thấy là đã tắt, không còn đang mở');

  // rời giữa lúc cảnh báo đang chờ → không gửi nữa
  db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run(); out.length = 0;
  const t6 = t5 + 7_200_000;
  const a6 = svc5.gatewayAlert('s1', 'g13', { key: 'ao.oxy', level: 'low', text: 'Oxy thấp 2.0' }, t6, t6);
  await api(moi, 'me/gateways/s1/g13', { action: 'block' });
  await svc5.tick(t6 + 61_000);
  ok(a6.state === 'open' && out.length === 0, 'chặn giữa chừng: cảnh báo đang chờ cũng không gửi');
  await api(chu, 's1/g13/members', { phone: num, voice: true });
  ok((await api(moi, 'settings')).me.invites.every((i) => i.state === 'blocked'), 'đã chặn: lời mời mới không hiện');
  ok((await api(chu, 's1/g13/members/remove', { userId: 31 })).error === 'not_found', 'chủ không xoá được dấu chặn');
  ok((await api(chu, 's1/g13/test', {})).error === 'no_recipient', 'không còn người nhận');
  await api(moi, 'me/gateways/s1/g13', { action: 'unblock' });
  await api(chu, 's1/g13/members', { phone: num, voice: true });
  ok((await api(moi, 'me/gateways/s1/g13', { action: 'decline' })).ok, 'từ chối');
  await api(chu, 's1/g13/members', { phone: num, voice: true });
  ok((await api(moi, 'settings')).me.invites.length === 0, 'vừa từ chối: lời mời mới chưa hiện trong 24 giờ');
  for (const i of (await api(chu, 'settings')).gateways.find((g) => g.device === 'g13').sent) await api(chu, 's1/g13/members/cancel', { inviteId: i.id });
  ok((await api(chu, 'settings')).gateways.find((g) => g.device === 'g13').sent.length === 0, 'chủ huỷ lời mời');

  ok((await api(chu, 's1/g13/members', { self: true, voice: true })).state === 'accepted', 'chủ tự thêm mình: không cần lời mời');
  await api(chu, 'me/phone', { phone: '0933444555', consent: true }); svc5.people.markVerified(chu);
  out.length = 0;
  ok((await api(chu, 's1/g13/test', {})).state === 'open', 'nút Gọi thử');
  for (let i = 0; i < 20 && out.length < 2; i++) await new Promise((x) => setTimeout(x, 50));
  ok(out.length === 2 && out.every((m) => m.phone === '0933444555'), 'gọi thử tới số của chủ');
  await api(moi, 'me/phone', { phone: '0933444555', consent: true });
  svc5.people.markVerified(31);
  ok((await api(chu, 'settings')).me.phone.verified === false, 'số được xác nhận ở tài khoản khác → tài khoản cũ mất xác nhận');
  for (const phone of ['0912345678', '0987654321']) await api(chu, 's1/g13/members', { phone, voice: true });
  ok((await api(chu, 's1/g13/members', { phone: '0966000222', voice: true })).error === 'too_many', 'tối đa 3 người (kể cả lời mời đang chờ)');
  let blockedByLimit = false;
  for (let i = 0; i < 12 && !blockedByLimit; i++) blockedByLimit = (await api(chu, 's1/g13/members', { phone: '0912345678', voice: true })).error === 'invite_limit';
  ok(blockedByLimit, 'giới hạn số lời mời mỗi ngày');
  srv.close();
}
/* ---------- 6. kết quả SMS báo về sau (eSMS CallbackUrl) ---------- */
{
  addHw('g14'); B.grantPoints(db, 11, 20, { by: 'test' });
  db.prepare('DELETE FROM alert_sends').run(); db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
  const out = []; const pushed = [];
  const svc6 = A.createAlertService(db, { env: { ...baseEnv }, providers: { voice: null, sms: P.dryRun('sms', out) }, log: { error() {} }, notify: (...a) => pushed.push(a) });
  const web = express(); web.use(express.json());
  A.mountAlertCalls(web, { db, service: svc6, start: false });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  const cb = (msg, q) => fetch(`http://127.0.0.1:${srv.address().port}${new URL(msg.callbackUrl).pathname}?${q}`).then((r) => r.status);
  const send = async (id) => {
    const t6 = Date.now() + out.length * 1000;
    const e = svc6.createEvent({ site: 's1', device: 'g14', eventId: id, key: 'test', text: 'x', station: 'Kho' }, t6);
    await svc6.tick(t6);
    return e;
  };
  const job = (e) => db.prepare('SELECT state, result FROM alert_jobs WHERE event_id = ?').get(e.id);
  crew('g14', [[An, { voice: false }]]);
  const before = B.pointsOf(db, 11);
  const bad = await send('s6a');
  ok(/\/api\/alerts\/cb\/esms-sms\/[\w-]{20,}$/.test(out.at(-1).callbackUrl) && B.pointsOf(db, 11) === before - 1, 'SMS kèm địa chỉ báo kết quả');
  await cb(out.at(-1), 'SendStatus=2&SendSuccess=0&SendFailed=0');
  ok(job(bad).result === 'accepted', 'chưa có kết quả cuối: chưa đổi gì');
  ok(await cb(out.at(-1), 'SendStatus=5&SendSuccess=0&SendFailed=1') === 200 && job(bad).state === 'failed' && job(bad).result === 'send_failed', 'báo thất bại được ghi');
  await cb(out.at(-1), 'SendStatus=5&SendSuccess=0&SendFailed=1');
  ok(B.pointsOf(db, 11) === before && state(bad.id).reason === 'send_failed' && pushed.length === 1, 'hoàn điểm một lần, lịch sử + báo đẩy');
  const good = await send('s6b');
  await cb(out.at(-1), 'SendStatus=5&SendSuccess=1&SendFailed=0');
  await cb(out.at(-1), 'SendStatus=5&SendSuccess=0&SendFailed=1');
  ok(job(good).result === 'delivered' && B.pointsOf(db, 11) === before - 1 && pushed.length === 1, 'tin tới máy: giữ điểm, bỏ qua callback đến sau');
  ok(svc6.smsResult('khong-co-token', { delivered: false }) === false, 'token lạ bị bỏ qua');
  srv.close();
}
/* ---------- cuộc gọi hỏng: hoàn điểm (callback hoặc hỏi lại) ---------- */
{
  const o = A.voiceOutcome;
  ok(o({ SendStatus: '2', SentResult: '0' }).final === false, 'còn chờ gọi: SentResult=0 chưa phải thất bại');
  ok(o({ SendStatus: 5, SentResult: 0 }).failed && o({ SendStatus: '5', SentResult: '0', CallStatus: 'NOANSWERED' }).failed, 'xong + SentResult=0 → gọi không được');
  ok(!o({ SendStatus: 5, SentResult: 0, CallStatus: 'ANSWERED' }).failed && o({ SendStatus: 5, SentResult: 1 }).result === 'answered', 'đã nghe máy: không coi là hỏng');

  answer = { status: 200, body: { CodeResponse: '100', SendStatus: 5, SentResult: 0, CallDuration: 0 } };
  const real = P.loadProviders(env, fakeFetch).voice;
  const body1 = await real.result('ref-1');
  u = new URL(seen.at(-1).url);
  ok(body1.SendStatus === 5 && u.host === 'voiceapi.esms.vn' && u.pathname.endsWith('/GetSendStatus') && u.searchParams.get('ReferenceId') === 'ref-1', 'eSMS: hỏi kết quả cuộc gọi');

  db.prepare("UPDATE alert_jobs SET state = 'cancelled', result = NULL").run();
  db.prepare('DELETE FROM alert_sends').run();
  const out = []; let report = { SendStatus: 5, SentResult: 0 };
  const prov = { voice: { ...P.dryRun('voice', out), result: async () => report }, sms: null };
  const vs = A.createAlertService(db, { env: baseEnv, providers: prov, log: { error() {} }, notify: () => {} });
  const web = express();
  A.mountAlertCalls(web, { db, service: vs, start: false });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  crew('g14', [[An, { sms: false }]]);
  let vt = Date.now() + 20 * 86_400_000;
  const send = async (id) => { vt += 3_600_000; const e = vs.createEvent({ site: 's1', device: 'g14', eventId: id, key: 'test', text: 'x', station: 'Kho' }, vt); out.length = 0; await vs.tick(vt); return e; };
  const job = (e) => db.prepare('SELECT state, result FROM alert_jobs WHERE event_id = ? AND attempt = 1').get(e.id);
  const stop = () => db.prepare("UPDATE alert_jobs SET state = 'cancelled' WHERE state = 'queued'").run();

  let p0 = points();
  const v1 = await send('v1');
  await fetch(`http://127.0.0.1:${srv.address().port}${new URL(out[0].callbackUrl).pathname}?SendStatus=2&SentResult=0`);
  ok(job(v1).state === 'waiting' && points() === p0 - 1, 'callback lúc còn chờ: chưa đổi gì');
  await fetch(`http://127.0.0.1:${srv.address().port}${new URL(out[0].callbackUrl).pathname}?SendStatus=5&SentResult=0&CallDuration=0`);
  ok(job(v1).result === 'send_failed' && points() === p0, 'callback báo gọi không được (không có CallStatus) → hoàn điểm');
  ok(db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND attempt = 2 AND state = 'queued'").get(v1.id), 'gọi lại một lần');
  stop();

  p0 = points();
  const v2 = await send('v2');
  await vs.tick(vt + 181_000);
  ok(job(v2).result === 'send_failed' && points() === p0, 'không có callback: hỏi lại, gọi hỏng → hoàn điểm');
  stop();

  report = { SendStatus: 5, SentResult: 1, CallStatus: 'ANSWERED', Ivr: '1' };
  p0 = points();
  const v3 = await send('v3');
  await vs.tick(vt + 181_000);
  ok(state(v3.id).state === 'acked' && points() === p0 - 1, 'hỏi lại thấy đã bấm 1 → đã nhận, giữ điểm');

  report = null;
  p0 = points();
  const v4 = await send('v4');
  await vs.tick(vt + 181_000);
  ok(job(v4).result === 'no_confirm' && points() === p0 - 1, 'không hỏi được: xử lý như cũ');
  stop();
  srv.close();
}

/* ---------- Stringee: chờ tạo giọng đọc (r=13) ---------- */
{
  const venv = { ALERT_VOICE_PROVIDER: 'stringee', ALERT_STRINGEE_KEY_SID: 'SKx', ALERT_STRINGEE_KEY_SECRET: 'sec', ALERT_STRINGEE_FROM: '842473000000', ALERT_STRINGEE_TTS_WAIT_MS: '0' };
  const answers = (list) => { let i = 0; const v = P.loadProviders(venv, async () => ({ ok: true, status: 200, json: async () => ({ r: list[Math.min(i++, list.length - 1)], call_id: 'c1' }) })).voice; return { v, count: () => i }; };
  let t = answers([13, 13, 0]);
  ok((await t.v.send({ phone: '0912345678', actions: [] })).state === 'accepted' && t.count() === 3, 'Stringee r=13 → gửi lại tới khi đặt được cuộc gọi');
  t = answers([13]);
  const res = await t.v.send({ phone: '0912345678', actions: [] });
  ok(res.state === 'rejected' && res.error === 'stringee_13' && t.count() === 4, 'Stringee r=13 mãi → dừng sau 3 lần gửi lại');
  t = answers([4]);
  await t.v.send({ phone: '0912345678', actions: [] });
  ok(t.count() === 1, 'Stringee lỗi khác → không gửi lại');
}

/* ---------- Stringee: callout, nội dung cuộc gọi, bấm phím, sự kiện kết thúc, giới hạn kênh ---------- */
{
  const senv = { ALERT_VOICE_PROVIDER: 'stringee', ALERT_STRINGEE_KEY_SID: 'SKx', ALERT_STRINGEE_KEY_SECRET: 'sec', ALERT_STRINGEE_FROM: '842473000000' };
  let n = 0;
  answer = { status: 200, body: { r: 0 } };
  const voice = P.loadProviders(senv, async (url, opts) => { const res = await fakeFetch(url, opts); return { ...res, json: async () => ({ r: 0, call_id: `call-${++n}` }) }; }).voice;
  db.prepare("UPDATE alert_jobs SET state = 'cancelled', result = NULL").run();
  db.prepare('DELETE FROM alert_sends').run();
  const key = 'k'.repeat(32);
  const ss = A.createAlertService(db, { env: { ...baseEnv, ALERT_STRINGEE_EVENT_KEY: key, ALERT_VOICE_CHANNELS: '1', ALERT_OTP_CHANNEL: 'voice' }, providers: { voice, sms: null }, log: { error() {} }, notify: () => {} });
  const web = express(); web.use(express.json());
  A.mountAlertCalls(web, { db, service: ss, start: false });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  const local = (url) => `http://127.0.0.1:${srv.address().port}${new URL(url).pathname}`;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  crew('g14', [[An, { sms: false }]]); crew('g13', [[An, { sms: false }]]);
  let st = Date.now() + 30 * 86_400_000;
  const make = (device, id) => ss.createEvent({ site: 's1', device, eventId: id, key: 'test', text: 'x', station: 'Kho' }, st);
  const job = (e) => db.prepare('SELECT state, result, provider_ref FROM alert_jobs WHERE event_id = ? AND attempt = 1').get(e.id);
  const lastBody = () => JSON.parse(seen.at(-1).opts.body);

  let p0 = points();
  const a = make('g14', 'sg1'); const b = make('g13', 'sg2');
  await ss.tick(st);
  const first = lastBody();
  const jwt = seen.at(-1).opts.headers['X-STRINGEE-AUTH'].split('.');
  ok(first.to[0].number === '84912345678' && first.from.number === '842473000000' && /\/cb\/stringee\/answer\/[\w-]{20,}$/.test(first.answer_url), 'Stringee callout');
  ok(crypto.createHmac('sha256', 'sec').update(`${jwt[0]}.${jwt[1]}`).digest('base64url') === jwt[2] && JSON.parse(Buffer.from(jwt[1], 'base64url')).rest_api === true, 'Stringee JWT ký đúng');
  ok(job(a).state === 'waiting' && job(b).state === 'queued', 'hết kênh gọi: cuộc sau chờ trong hàng');
  const script = await (await fetch(local(first.answer_url))).json();
  ok(script[0].action === 'talk' && script[0].text.includes('Trạm Kho') && script[1].action === 'input', 'SCCO đọc cảnh báo và nhận phím');
  ok((await post(local('https://x/api/alerts/cb/stringee/event/sai-khoa'), { call_status: 'ended', call_id: job(a).provider_ref })).status === 404 && job(a).state === 'waiting', 'Event URL sai khoá → bỏ');
  await post(local(`https://x/api/alerts/cb/stringee/event/${key}`), { call_status: 'ringing', call_id: job(a).provider_ref });
  ok(job(a).state === 'waiting', 'đang đổ chuông: chưa đổi gì');
  await post(local(`https://x/api/alerts/cb/stringee/event/${key}`), { call_status: 'ended', call_id: job(a).provider_ref, answerDuration: 0 });
  await new Promise((x) => setTimeout(x, 50));
  ok(job(a).result === 'no answer' && points() === p0, 'không nhấc máy → hoàn điểm');
  ok(db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND attempt = 2 AND state = 'queued'").get(a.id), 'hẹn gọi lại một lần');
  db.prepare("UPDATE alert_jobs SET state = 'cancelled' WHERE attempt = 2").run();   // sự kiện tới theo giờ thật, giờ test ở tương lai
  await ss.tick(st + 1000);
  ok(job(b).state === 'waiting', 'có kênh trống → gọi cuộc kế');
  const second = lastBody();
  await post(local(second.answer_url.replace('/answer/', '/input/')), { dtmf: '1' });
  ok(state(b.id).state === 'acked', 'bấm 1 → đã nhận');
  ok((await (await fetch(local(second.answer_url))).json()).length === 0, 'cuộc đã xong: không đọc lại nội dung');

  db.prepare("UPDATE alert_jobs SET state = 'cancelled'").run();
  ok(ss.people.otpChannel() === 'voice', 'mã xác nhận đọc bằng Stringee');
  db.prepare('DELETE FROM alert_otp_sends').run();
  const who = ss.people.setPhone(23, { phone: '0900000023', consent: true });
  const sentCode = await ss.people.sendCode(23, '127.0.0.1');
  ok(!who.error && !sentCode.error && lastBody().actions?.[0].action === 'talk' && /\d \d \d \d \d \d/.test(lastBody().actions[0].text), 'cuộc gọi đọc mã gửi kèm nội dung');
  srv.close();
}

/* ---------- Zalo trước, SMS dự phòng ---------- */
{
  db.prepare("UPDATE alert_jobs SET state = 'cancelled', result = NULL").run();
  db.prepare('DELETE FROM alert_sends').run();
  const out = []; let zreply = () => ({ state: 'accepted', ref: 'z' });
  const prov = { voice: null, sms: P.dryRun('sms', out), zalo: P.dryRun('zalo', out, () => zreply()) };
  const zs = A.createAlertService(db, { env: baseEnv, providers: prov, log: { error() {} }, notify: () => {} });
  const web = express();
  A.mountAlertCalls(web, { db, service: zs, start: false });
  const srv = await new Promise((res) => { const x = web.listen(0, '127.0.0.1', () => res(x)); });
  const cb = async (msg, q) => { await fetch(`http://127.0.0.1:${srv.address().port}${new URL(msg.callbackUrl).pathname}?${q}`); await new Promise((x) => setTimeout(x, 30)); };
  crew('g14', [[An, { voice: false }]]);
  let zt = Date.now() + 10 * 86_400_000;
  const send = async (id) => { zt += 600_000; const e = zs.createEvent({ site: 's1', device: 'g14', eventId: id, key: 'test', text: 'x', station: 'Trạm Kho' }, zt); out.length = 0; await zs.tick(zt); return e; };
  const job = (e) => db.prepare('SELECT state, result, provider FROM alert_jobs WHERE event_id = ?').get(e.id);
  const channels = () => out.map((m) => m.channel).join();
  const FAILED = 'SendStatus=5&SendSuccess=0&SendFailed=1';

  let p0 = points();
  const z1 = await send('z1');
  const first = out[0];
  ok(channels() === 'zalo' && first.data.tram === 'Kho' && /\/cb\/esms-zalo\/[\w-]{20,}$/.test(first.callbackUrl) && job(z1).state === 'waiting' && points() === p0 - 1, 'có Zalo: gửi Zalo, chờ kết quả, chưa SMS');
  out.length = 0;
  await cb(first, FAILED);
  await zs.tick(zt + 5000);
  ok(channels() === 'sms' && job(z1).provider === 'dryrun' && job(z1).state === 'done' && points() === p0 - 1 && out[0].requestId !== first.requestId, 'Zalo không tới → SMS thay, vẫn chỉ trừ 1 điểm');
  const sms = out[0];
  await cb(first, FAILED);
  ok(job(z1).result === 'accepted' && points() === p0 - 1, 'callback Zalo đến lại: bỏ qua');
  await cb(sms, FAILED);
  ok(job(z1).result === 'send_failed' && points() === p0, 'SMS thay cũng hỏng → hoàn điểm');

  p0 = points();
  const z2 = await send('z2');
  await cb(out[0], 'SendStatus=5&SendSuccess=1&SendFailed=0');
  await zs.tick(zt + 300_000);
  ok(job(z2).result === 'delivered' && state(z2.id).state === 'done' && channels() === 'zalo' && points() === p0 - 1, 'Zalo tới máy: không SMS');

  const z3 = await send('z3');
  await zs.tick(zt + 181_000);
  ok(job(z3).state === 'done' && job(z3).result === 'no_report' && state(z3.id).state === 'done' && channels() === 'zalo', 'Zalo không báo gì: không gửi đôi');

  zreply = () => ({ state: 'rejected', error: 'esms_789' });
  p0 = points();
  const z4 = await send('z4');
  ok(channels() === 'zalo,sms' && job(z4).state === 'done' && job(z4).provider === 'dryrun' && points() === p0 - 1, 'Zalo bị từ chối ngay → SMS luôn');

  zreply = () => ({ state: 'unknown', error: 'timeout' });
  await send('z5');
  ok(channels() === 'zalo', 'Zalo timeout: có thể đã gửi → không SMS');

  zreply = () => ({ state: 'accepted' });
  p0 = points();
  const z6 = await send('z6');
  await zs.smsResult(out[0].callbackUrl.split('/').pop(), { delivered: false }, zt);
  zs.ack('s1', 'g14', z6.id, zt);
  ok(job(z6).state === 'cancelled' && points() === p0, 'đóng sự kiện trước khi SMS thay kịp gửi → hoàn điểm');

  prov.sms = null;
  p0 = points();
  const z7 = await send('z7');
  ok(zs.enabled() && channels() === 'zalo' && job(z7).state === 'done', 'chỉ bật Zalo: vẫn là kênh tin nhắn');
  await cb(out[0], FAILED);
  ok(job(z7).result === 'send_failed' && points() === p0, 'chỉ Zalo mà không tới → hoàn điểm');
  srv.close();
}

/* ---------- gửi song song ---------- */
{
  db.prepare("UPDATE alert_jobs SET state = 'cancelled', result = NULL").run();
  db.prepare('DELETE FROM alert_sends').run();
  B.grantPoints(db, 11, 100, { by: 'test' });
  const held = []; const texts = []; const calls = [];
  const slowSms = { name: 'dryrun', send: (m) => new Promise((res) => { texts.push(m); held.push(() => res({ state: 'accepted', ref: 's' })); }) };
  const fastVoice = { name: 'dryrun', send: async (m) => { calls.push(m); return { state: 'accepted', ref: 'v' }; } };
  const ps = A.createAlertService(db, { env: { ...baseEnv, ALERT_SEND_PARALLEL: '3' }, providers: { voice: fastVoice, sms: slowSms }, log: { error() {} }, notify: () => {} });
  const pt = Date.now() + 50 * 86_400_000;
  const made = [31, 32, 33, 34, 35].map((n) => { addHw(`g${n}`); crew(`g${n}`, [[An]]); return ps.createEvent({ site: 's1', device: `g${n}`, eventId: 'par', key: 'test', text: 'x', station: 'Kho' }, pt); });
  ok(made.every((e) => e.state === 'open'), 'song song: 5 sự kiện mở');
  const pause = () => new Promise((x) => setTimeout(x, 20));
  const one = ps.tick(pt);
  await pause();
  ok(texts.length === 3, 'tin nhắn đang chờ nhà cung cấp: không quá ALERT_SEND_PARALLEL');
  ok(calls.length === 5, 'SMS chậm không chặn cuộc gọi');
  const two = ps.tick(pt);
  await pause();
  ok(texts.length === 3, 'lượt chồng lên: không vượt giới hạn, không gửi đôi');
  let done = false;
  const all = Promise.all([one, two]).then(() => { done = true; });
  for (let n = 0; n < 200 && !done; n++) { held.splice(0).forEach((release) => release()); await pause(); }
  ok(done, 'song song: các lượt kết thúc');
  if (done) await all;
  ok(texts.length === 5 && calls.length === 5 && new Set([...texts, ...calls].map((m) => m.requestId)).size === 10, 'mỗi việc gửi đúng một lần');
  ok(!db.prepare("SELECT 1 FROM alert_jobs WHERE state = 'sending'").get(), 'không còn việc kẹt ở trạng thái đang gửi');
}
db.close?.();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} FAIL` : 'Alert smoke passed');
process.exit(fails ? 1 : 0);
