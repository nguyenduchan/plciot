#!/usr/bin/env node
/**
 * Kênh app Android — docs/ALERT-CALL-SMS.md §App Android. Firebase giả, không gửi gì ra ngoài.
 * Chạy: node scripts/smoke-android.js
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'android-'));
process.env.DATA_DIR = tmp;
const { openDb } = await import('../src/db.js');
const A = await import('../src/alertCalls.js');
const D = await import('../src/alertAndroid.js');
const { ensureKeyColumns } = await import('../src/gatewayKey.js');
const { migrateNocode } = await import('../src/nocode.js');

const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const account = { project_id: 'du-an-gia', client_email: 'x@du-an-gia.iam.gserviceaccount.com', private_key: pair.privateKey };
const sent = [];
let auths = 0;
let reply = { status: 200, body: {} };
let onSend = null;
const fakeFetch = async (url, opts) => {
  if (String(url).includes('oauth2')) {
    auths++;
    const [h, c, sig] = new URLSearchParams(opts.body).get('assertion').split('.');
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), pair.publicKey, Buffer.from(sig, 'base64url'))) return { ok: false, status: 401, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ access_token: 'acc', expires_in: 3600 }) };
  }
  const m = JSON.parse(opts.body).message;
  sent.push({ ...m, target: String(url), auth: opts.headers.Authorization });
  onSend?.(m);
  return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
};
const env = { APP_JWT_SECRET: 'x'.repeat(32), ALERT_CONFIRM_SEC: '0', ALERT_TELEGRAM_TIMES: '4' };

ok(D.loadAndroid({ ALERT_FCM_FILE: path.join(tmp, 'khong-co.json') }) === null && D.loadAndroid({ ALERT_ANDROID: 'off' }, fakeFetch, account) === null, 'không có khoá Firebase = tắt');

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

const android = D.loadAndroid(env, fakeFetch, account);
const s = A.createAlertService(db, { env, providers: { voice: null, sms: null, zalo: null }, telegram: null, bark: null, android, log: { error() {} }, notify: () => {} });
const now = Date.now();
const PUSH = 'fcm_token:APA91b-gia-lap-0123456789';

ok(s.enabled(), 'chỉ có app Android cũng bật được cảnh báo');
ok(s.android.code(owner, {}).error === 'consent_required', 'bắt buộc đồng ý');
const first = s.android.code(owner, { consent: true });
const codeOf = (r) => new URL(r.link).searchParams.get('code');
ok(first.link.startsWith('plciot://link?code='), 'tạo đường liên kết mở app');
ok(s.android.register({ code: 'sai', push: PUSH }).error === 'code_invalid', 'mã sai bị từ chối');
ok(s.android.register({ code: codeOf(first), push: PUSH }, now + 601_000).error === 'code_invalid', 'mã hết hạn bị từ chối');
const link = s.android.code(owner, { consent: true });
const reg = s.android.register({ code: codeOf(link), push: PUSH, device: 'Máy <thử>' });
ok(reg.ok && reg.account === 'chu' && s.android.status(owner).device === 'Máy thử', 'app đổi mã lấy khoá thiết bị');
ok(s.android.register({ code: codeOf(link), push: PUSH }).error === 'code_invalid', 'mã chỉ dùng một lần');
const saved = db.prepare('SELECT * FROM alert_android').get();
ok(!saved.push_enc.includes(PUSH) && saved.key_hash !== reg.key, 'token đẩy mã hoá, khoá thiết bị chỉ lưu hash');
ok(s.android.refresh({ key: 'sai' }).error === 'not_linked' && s.android.refresh({ key: reg.key, push: `${PUSH}-moi` }).ok, 'đổi token đẩy bằng khoá thiết bị');

ok((await s.android.test(owner)).ok && sent.at(-1).token === `${PUSH}-moi` && sent.at(-1).android.priority === 'HIGH' && sent.at(-1).data.urgent === '1', 'thử chuông khẩn');
ok(sent.at(-1).target.endsWith('/v1/projects/du-an-gia/messages:send') && sent.at(-1).auth === 'Bearer acc' && Object.values(sent.at(-1).data).every((v) => typeof v === 'string'), 'đúng định dạng FCM v1');
await s.android.test(owner);
ok((await s.android.testByKey('sai')).error === 'not_linked' && (await s.android.testByKey(reg.key)).ok && (await s.android.testByKey(reg.key)).error === 'too_soon', 'app tự xin chuông thử bằng khoá thiết bị, có giãn cách');
ok(auths === 1, 'dùng lại token truy cập còn hạn (ký JWT đúng)');

const run = async (from, minutes) => { for (let i = 0; i <= minutes; i++) await s.tick(from + i * 60_000); };
let at = now; sent.length = 0;
const a = s.createEvent({ site: 's', device: 'g1', eventId: 'e1', key: 'a.t', text: 'nóng 92 °C > 80 xem http://x.vn/a', station: 'Bơm' }, at);
// app báo đã đổ chuông ngay trong lúc lời gọi đẩy chưa trả về
onSend = (m) => { onSend = null; s.androidReceived(m.data.ref); };
await run(at, 10);
ok(a.state === 'open' && sent.length === 4 && sent.every((m) => m.data.urgent === '1' && m.data.canAck === '1' && m.data.ref), 'cảnh báo khẩn nhắc dồn đủ số tin');
const d = sent[1].data;
ok(d.detail === 'nóng 92 °C > 80 xem' && d.station === 'Bơm' && d.fault && d.time && d.gateway === 'g1' && d.event === String(a.id) && d.attempt === '2' && sent[0].data.event === d.event, 'đủ chi tiết lỗi cho màn chuông, các lần nhắc cùng một sự cố');
const results = db.prepare("SELECT result FROM alert_jobs WHERE event_id = ? AND channel = 'android' ORDER BY id").all(a.id).map((r) => r.result);
ok(results[0] === 'delivered' && results[1] === 'accepted', 'ghi lại máy đã đổ chuông, không bị ghi đè');
ok(s.androidReceived('sai').error === 'not_found', 'token sai bị từ chối');

at += 86_400_000; sent.length = 0;
s.createEvent({ site: 's', device: 'g1', eventId: 'e2', key: 'a.u', text: 'nóng', station: 'Bơm' }, at);
await run(at, 1);
ok(s.tokenAck(sent[0].data.ref, 'telegram', at + 70_000).error === 'not_found', 'token của kênh này không dùng cho kênh khác');
ok(s.tokenAck(sent[0].data.ref, 'android', at + 70_000).ok, 'bấm Đã nhận trong app');
await run(at + 120_000, 5);
ok(sent.length === 2, 'đã nhận → ngừng đổ chuông');
ok(db.prepare("SELECT 1 FROM audit_log WHERE user_id = ? AND event = 'alert_ack' AND detail LIKE '%android'").get(owner), 'ghi nhật ký ai đã nhận');

at += 86_400_000; sent.length = 0;
s.gatewayAlert('s', 'g1', { key: 'chua.chon', level: 'high', text: 'x' }, at, at);
await run(at, 5);
ok(sent.length === 1 && sent[0].data.urgent === '0' && sent[0].data.canAck === '0', 'cảnh báo chủ chưa chọn: một tin thường');

at += 86_400_000; sent.length = 0;
ok(s.services.setPrefs(owner, 's', 'g1', { android: false }).ok, 'chủ tắt app Android cho gateway');
s.createEvent({ site: 's', device: 'g1', eventId: 'e3', key: 'a.v', text: 'x', station: 'Bơm' }, at);
await run(at, 2);
ok(sent.length === 0 && s.info('s', 'g1').android === false, 'đã tắt thì không gửi');
s.services.setPrefs(owner, 's', 'g1', { android: true });

reply = { status: 404, body: { error: { details: [{ errorCode: 'UNREGISTERED' }] } } };
ok((await s.android.test(owner)).error === 'android_not_linked' && !s.android.status(owner).linked, 'app đã gỡ → tự bỏ liên kết');
reply = { status: 200, body: {} };
const again = s.android.register({ code: codeOf(s.android.code(owner, { consent: true })), push: PUSH });
ok(s.android.unlinkByKey(again.key).ok && s.audience('s', 'g1').length === 0, 'bỏ liên kết từ app');
const leak = await D.loadAndroid(env, async () => { throw new TypeError(`fetch ${PUSH}`); }, account).send(PUSH, {});
ok(leak.state === 'unknown' && !JSON.stringify(leak).includes(PUSH), 'lỗi không chứa token');

/* mặc định (production): KHÔNG còn gọi / SMS / Zalo, kể cả khi máy chủ có nhà cung cấp, chủ có VIP và đã mời người nhận */
{
  const P = await import('../src/alertProviders.js');
  const paid = [];
  const q = A.createAlertService(db, { env, providers: { voice: P.dryRun('voice', paid), sms: P.dryRun('sms', paid), zalo: null }, telegram: null, bark: null, android, log: { error() {} }, notify: () => {} });
  s.android.register({ code: codeOf(s.android.code(owner, { consent: true })), push: PUSH });
  q.services.setVip(owner, 1);
  q.services.setPrefs(owner, 's', 'g1', { voice: true, sms: true, zalo: true });
  q.people.setPhone(owner, { phone: '0912345678', consent: true });
  db.prepare('UPDATE alert_phones SET verified_at = ?').run(Date.now());
  q.people.invite(owner, 's', 'g1', { self: true, voice: true, sms: true });
  at += 86_400_000; sent.length = 0;
  const e = q.createEvent({ site: 's', device: 'g1', eventId: 'off1', key: 'a.off', text: 'x', station: 'Bơm' }, at);
  for (let i = 0; i <= 3; i++) await q.tick(at + i * 60_000);
  const used = db.prepare('SELECT DISTINCT channel FROM alert_jobs WHERE event_id = ?').all(e.id).map((r) => r.channel);
  ok(paid.length === 0 && used.join() === 'android' && sent.length >= 3, 'cảnh báo chỉ đi kênh miễn phí, không gọi / nhắn');
  const view = q.serviceView('s', 'g1').list.map((x) => x.id).join();
  const info = q.info('s', 'g1');
  ok(view === 'telegram,bark,android' && !info.voice && !info.sms && !info.zalo, 'danh sách dịch vụ không còn gọi / SMS / Zalo');
}

console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ ĐẠT');
process.exit(fails ? 1 : 0);
