#!/usr/bin/env node
// Đăng nhập PC bằng QR + xác nhận trên điện thoại (qrLogin.js): chạy server thật, tài khoản trên điện thoại tạo qua mã Telegram (bot giả).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-'));
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'data'), MQTT_CONFIG_DIR: path.join(tmp, 'mqtt'), APP_JWT_SECRET: 'x'.repeat(32), RATE_LIMIT_AUTH: '1000', RATE_LIMIT_SENSITIVE: '1000', LOGIN_VERIFY_PER_MIN: '1000',
  SHARD_CONTAINER: 'qr-smoke-no-such-container', REAUTH_DISABLED: 'true', WEBAPP_PUBLIC_URL: 'https://app.example.test',
});
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.MQTT_CONFIG_DIR, { recursive: true });

const { openDb } = await import('../src/db.js');
await import('../src/securityAdapter.js');
const { configure, mountAuthentication, PRIVACY_NOTICE_VERSION } = await import('@plciot/security');
const { mountEasyLogin, TG_START_PREFIX } = await import('../src/easyLogin.js');
const { createAlertTelegram, initTelegramTables } = await import('../src/alertTelegram.js');
const { mountQrLogin, describeAgent } = await import('../src/qrLogin.js');
const { migrateUserDevices } = await import('../src/userDevices.js');

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };
const db = openDb(process.env.DATA_DIR);
migrateUserDevices(db);
configure({ secret: () => process.env.APP_JWT_SECRET, publicUrl: () => process.env.WEBAPP_PUBLIC_URL, canControl: () => true, brand: { rpName: 't' } });
const app = express();
app.use(express.json());
const webappSrc = fs.existsSync(path.resolve(here, '../../../webapp')) ? path.resolve(here, '../../../webapp') : '/app/shell';
const api = mountAuthentication(app, { db, appPayload: (u) => ({ version: u.version }), registrationContext: { dataDir: process.env.DATA_DIR, webappSrc } });
const tgSent = [];
const bot = { username: 'test_bot', polling: true, call: async () => ({ state: 'accepted', result: {} }), send: async (chat, text) => { tgSent.push(text); return { state: 'accepted' }; } };
const easy = mountEasyLogin(app, { db, security: api, registrationContext: { dataDir: process.env.DATA_DIR, webappSrc }, telegram: bot });
initTelegramTables(db);
const tg = createAlertTelegram(db, { bot, people: {}, ack: () => ({}), consentVersion: 't' });
tg.setLoginHandler(TG_START_PREFIX, easy.telegramStart);
mountQrLogin(app, { db, security: api });
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, body, token, device = 'pc-device-1', ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36') => {
  const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-device-id': device, 'user-agent': ua, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const consent = { consent: true, privacyVersion: PRIVACY_NOTICE_VERSION };
/** Một tài khoản đã đăng nhập trên điện thoại; mỗi chat là một tài khoản. */
async function phoneUser(chat) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const start = await call('/api/login/telegram/start', { challenge: crypto.createHash('sha256').update(secret).digest('base64url') });
  await tg.handleUpdate({ message: { chat: { type: 'private', id: chat }, from: { id: chat }, text: `/start ${new URL(start.body.url).searchParams.get('start')}` } });
  return (await call('/api/login/telegram/verify', { secret, code: tgSent.at(-1).match(/<code>(\d{6})<\/code>/)[1], ...consent }, null, 'phone-device-1')).body;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');
async function newCode() {
  const secret = crypto.randomBytes(32).toString('base64url');
  const r = await call('/api/login/qr/start', { challenge: sha(secret) });
  return { secret, ...r.body, status: r.status };
}

ok(describeAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/130 Safari/537') === 'Chrome · Windows' && describeAgent('x Edg/12 Windows') === 'Edge · Windows', 'nhận ra trình duyệt');
ok((await call('/api/login/qr/config')).body.enabled === true, 'cấu hình bật');

const A = await phoneUser(100);
ok(A.token, 'có điện thoại đã đăng nhập');

// bad request
ok((await call('/api/login/qr/start', { challenge: 'ngan' })).body.error === 'bad_request', 'challenge sai định dạng bị từ chối');

// luồng đúng
let c = await newCode();
ok(c.ok && /^[\w-]{22}$/.test(c.id) && /^\d{4}$/.test(c.pin), 'PC xin mã: id 22 ký tự + 4 số');
const dump = JSON.stringify(db.prepare('SELECT * FROM qr_logins').all());
ok(!dump.includes(c.secret) && !dump.includes(`"pin":"${c.pin}"`), 'DB không giữ secret / pin thô');
let r = await call('/api/login/qr/poll', { id: c.id, secret: c.secret });
ok(r.body.status === 'pending', 'chưa quét: pending');
ok((await call('/api/login/qr/poll', { id: c.id, secret: 'sai' })).body.error === 'qr_expired', 'sai secret thì không hỏi được');
ok((await call('/api/login/qr/lookup', { id: c.id })).status === 401, 'quét khi chưa đăng nhập: bị chặn');
r = await call('/api/login/qr/lookup', { id: c.id }, A.token, 'phone-device-1', 'Mozilla/5.0 (iPhone) Safari/604');
ok(r.body.ok && r.body.agent === 'Chrome · Windows' && r.body.ip, 'điện thoại thấy thông tin máy xin vào');
r = await call('/api/login/qr/poll', { id: c.id, secret: c.secret });
ok(r.body.status === 'scanned' && !r.body.token, 'đã quét nhưng CHƯA có token');
ok((await call('/api/login/qr/approve', { id: c.id, pin: c.pin === '0000' ? '1111' : '0000' }, A.token)).body.error === 'qr_pin_wrong', 'sai 4 số');
r = await call('/api/login/qr/poll', { id: c.id, secret: c.secret });
ok(!r.body.token, 'sai pin: vẫn không có token');
r = await call('/api/login/qr/approve', { id: c.id, pin: c.pin }, A.token);
ok(r.body.ok, 'đúng 4 số: cho phép');
r = await call('/api/login/qr/poll', { id: c.id, secret: c.secret });
ok(r.body.token && r.body.userId === A.userId && r.body.keep, 'PC nhận phiên giữ đăng nhập');
const pcToken = r.body.token;
ok((await call('/api/login/qr/poll', { id: c.id, secret: c.secret })).body.error === 'qr_expired', 'phiên chỉ cấp MỘT lần');
ok((await call('/api/account/identities', null, pcToken)).status === 200, 'token PC dùng được');

// danh sách + thu hồi từ điện thoại
r = await call('/api/login/qr/sessions', null, A.token);
ok(r.body.sessions?.length === 1 && r.body.sessions[0].agent === 'Chrome · Windows', 'điện thoại thấy PC đã vào');
ok((await call('/api/login/qr/sessions/revoke', { id: r.body.sessions[0].id }, A.token)).body.ok, 'đăng xuất PC từ điện thoại');
ok((await call('/api/account/identities', null, pcToken)).status === 401, 'token PC hết hiệu lực sau khi thu hồi');
ok((await call('/api/login/qr/sessions', null, A.token)).body.sessions.length === 0, 'danh sách trống');

// 3 lần sai = huỷ
c = await newCode();
await call('/api/login/qr/lookup', { id: c.id }, A.token, 'phone-device-1');
const wrong = c.pin === '9999' ? '8888' : '9999';
for (let i = 0; i < 3; i++) await call('/api/login/qr/approve', { id: c.id, pin: wrong }, A.token);
ok((await call('/api/login/qr/approve', { id: c.id, pin: c.pin }, A.token)).body.error === 'qr_expired', '3 lần sai: mã bị huỷ, đúng cũng không được');
ok((await call('/api/login/qr/poll', { id: c.id, secret: c.secret })).body.status === 'denied', 'PC thấy bị từ chối');

// từ chối
c = await newCode();
await call('/api/login/qr/lookup', { id: c.id }, A.token, 'phone-device-1');
ok((await call('/api/login/qr/approve', { id: c.id, approve: false }, A.token)).body.denied, 'điện thoại từ chối');
ok((await call('/api/login/qr/poll', { id: c.id, secret: c.secret })).body.status === 'denied', 'PC nhận kết quả từ chối');

// người khác không duyệt thay được
const B = await phoneUser(101);
c = await newCode();
await call('/api/login/qr/lookup', { id: c.id }, A.token, 'phone-device-1');
ok((await call('/api/login/qr/lookup', { id: c.id }, B.token)).body.error === 'qr_taken', 'mã đã gắn tài khoản A: B không quét chen được');
ok((await call('/api/login/qr/approve', { id: c.id, pin: c.pin }, B.token)).body.error === 'qr_expired', 'B không duyệt thay A');

// hết hạn
c = await newCode();
db.prepare('UPDATE qr_logins SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, c.id);
ok((await call('/api/login/qr/lookup', { id: c.id }, A.token)).body.error === 'qr_expired', 'mã hết hạn');
// duyệt xong nhưng PC đến sau hạn vẫn nhận (đã duyệt), còn chưa duyệt thì không
c = await newCode();
await call('/api/login/qr/lookup', { id: c.id }, A.token, 'phone-device-1');
await call('/api/login/qr/approve', { id: c.id, pin: c.pin }, A.token);
db.prepare('UPDATE qr_logins SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, c.id);
ok((await call('/api/login/qr/poll', { id: c.id, secret: c.secret })).body.token, 'đã duyệt kịp hạn thì PC vẫn nhận được');

// quản trị không được dùng
db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(B.userId);
c = await newCode();
ok((await call('/api/login/qr/lookup', { id: c.id }, B.token)).body.error === 'qr_login_not_allowed', 'tài khoản quản trị bị chặn');

// kẹp mã trong khi duyệt rồi đổi quyền
db.prepare("UPDATE users SET role = 'operator' WHERE id = ?").run(B.userId);
c = await newCode();
await call('/api/login/qr/lookup', { id: c.id }, B.token, 'phone-device-1');
await call('/api/login/qr/approve', { id: c.id, pin: c.pin }, B.token);
db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(B.userId);
ok((await call('/api/login/qr/poll', { id: c.id, secret: c.secret })).body.error === 'qr_login_not_allowed', 'bị nâng thành quản trị giữa chừng: không cấp phiên');

server.close();
try { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} FAIL` : 'QR login smoke passed');
process.exit(fails ? 1 : 0);
