#!/usr/bin/env node
// Đăng nhập dễ (SMS OTP / Google / Facebook) — chạy server thật, SMS giả lập, nhà cung cấp OAuth giả. Kèm API điểm.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-'));
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'data'), MQTT_CONFIG_DIR: path.join(tmp, 'mqtt'), APP_JWT_SECRET: 'x'.repeat(32), RATE_LIMIT_AUTH: '100', RATE_LIMIT_SENSITIVE: '100', LOGIN_VERIFY_PER_MIN: '100',
  SHARD_CONTAINER: 'easy-smoke-no-such-container', LOGIN_SMS_ENABLED: 'true', REAUTH_DISABLED: 'true',
  LOGIN_GOOGLE_CLIENT_ID: 'gid', LOGIN_GOOGLE_CLIENT_SECRET: 'gsec', LOGIN_FACEBOOK_APP_ID: 'fid', LOGIN_FACEBOOK_APP_SECRET: 'fsec',
  WEBAPP_PUBLIC_URL: 'https://app.example.test',
});
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.MQTT_CONFIG_DIR, { recursive: true });

const { openDb } = await import('../src/db.js');
await import('../src/securityAdapter.js');
const { configure, mountAuthentication, PRIVACY_NOTICE_VERSION } = await import('@plciot/security');
const { mountEasyLogin, easyLoginConfig } = await import('../src/easyLogin.js');
const { mountBilling } = await import('../src/billing.js');
const { migrateUserDevices } = await import('../src/userDevices.js');

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };
const db = openDb(process.env.DATA_DIR);
migrateUserDevices(db);
configure({ secret: () => process.env.APP_JWT_SECRET, publicUrl: () => process.env.WEBAPP_PUBLIC_URL, canControl: () => true, brand: { rpName: 't' } });
const app = express();
app.use(express.json());
const webappSrc = path.resolve(here, '../../../webapp');
const api = mountAuthentication(app, { db, appPayload: (u) => ({ version: u.version }), registrationContext: { dataDir: process.env.DATA_DIR, webappSrc } });

const sms = [];
let nonce = '';
const fakeFetch = async (url) => {
  const u = String(url);
  const json = (b) => ({ ok: true, status: 200, json: async () => b });
  if (u.startsWith('https://oauth2.googleapis.com/token')) return json({ id_token: `h.${Buffer.from(JSON.stringify({ sub: 'g-123', iss: 'https://accounts.google.com', aud: 'gid', nonce, exp: Date.now() / 1000 + 60 })).toString('base64url')}.s` });
  if (u.includes('/oauth/access_token')) return json({ access_token: 'at' });
  if (u.includes('/me?')) return json({ id: 'f-9' });
  throw new Error(u);
};
mountEasyLogin(app, { db, security: api, registrationContext: { dataDir: process.env.DATA_DIR, webappSrc }, fetchImpl: fakeFetch, sms: { send: async (m) => { sms.push(m); return { state: 'accepted' }; } } });
mountBilling(app, { db, requireAuth: api.requireAuth, requireAdmin: (_q, _s, n) => n(), reauth: api.reauth, adminWrite: (_q, _s, n) => n() });
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, body, token, device = 'dev-abcdefgh') => {
  const res = await fetch(base + p, { method: body ? 'POST' : 'GET', redirect: 'manual', headers: { 'Content-Type': 'application/json', 'x-device-id': device, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, location: res.headers.get('location'), body: await res.json().catch(() => ({})) };
};
const consent = { consent: true, privacyVersion: PRIVACY_NOTICE_VERSION };

let r = await call('/api/login/easy/config');
ok(r.body.sms && r.body.google && r.body.facebook, 'bật đủ 3 cách');
ok(easyLoginConfig({}).facebookButton && !easyLoginConfig({ LOGIN_FACEBOOK_BUTTON: 'false' }).facebookButton, 'công tắc ẩn nút Facebook');
ok((await call('/api/login/otp/send', { phone: '19001234' })).body.error === 'phone_invalid', 'chặn đầu số lạ');
r = await call('/api/login/otp/send', { phone: '0912 345 678' });
const code = () => sms.at(-1).text.match(/\d{6}/)[0];
ok(r.body.ok && sms.length === 1 && /^Ma xac nhan cua ban la \d{6}$/.test(sms[0].text), 'gửi mã');
ok((await call('/api/login/otp/send', { phone: '0912345678' })).body.error === 'code_wait', 'chờ 60 giây giữa hai mã');
ok((await call('/api/login/otp/verify', { phone: '0912345678', code: code() === '000000' ? '111111' : '000000' })).body.error === 'code_wrong', 'mã sai');
ok((await call('/api/login/otp/verify', { phone: '0912345678', code: code() })).body.error === 'privacy_consent_required', 'tài khoản mới cần đồng ý');
r = await call('/api/login/otp/verify', { phone: '+84912345678', code: code(), ...consent });
ok(r.status === 200 && r.body.token && r.body.created, `tạo tài khoản + đăng nhập (${r.body.error || ''})`);
const token = r.body.token; const uid = r.body.userId;
ok((await call('/api/login/otp/verify', { phone: '0912345678', code: code(), ...consent })).body.error === 'code_expired', 'mã chỉ dùng một lần');
const dump = JSON.stringify([db.prepare('SELECT * FROM login_identities').all(), db.prepare('SELECT * FROM users').all(), db.prepare('SELECT * FROM audit_log').all()]);
ok(!dump.includes('912345678'), 'DB không có số điện thoại');
r = await call('/api/account/identities', null, token);
ok(r.body.identities?.[0]?.provider === 'phone' && r.body.identities[0].hint === '678', 'phiên dùng được');
const age = (ms) => db.prepare('UPDATE app_sessions SET last_seen = ?, background_at = ? WHERE user_id = ?').run(Date.now() - ms, Date.now() - ms, uid);
age(3 * 86_400_000);
ok((await call('/api/account/identities', null, token)).status === 200, 'giữ đăng nhập: 3 ngày không mở vẫn vào, không cần mã mới');
age(31 * 86_400_000);
ok((await call('/api/account/identities', null, token)).body.error === 'app_locked', 'quá 30 ngày không dùng: đăng nhập lại');
db.prepare('UPDATE app_sessions SET last_seen = ?, locked = 0, background_at = NULL WHERE user_id = ?').run(Date.now(), uid);

// Google: đăng nhập mới
const secret = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(secret).digest('base64url');
const start = async (provider) => {
  const s = await call(`/api/login/oauth/${provider}/start?challenge=${challenge}`);
  const u = new URL(s.location); nonce = u.searchParams.get('nonce') || '';
  const cb = await call(`/api/login/oauth/${provider}/callback?state=${u.searchParams.get('state')}&code=abc`);
  return { u, ticket: cb.location.split('#oauth=')[1], location: cb.location };
};
let o = await start('google');
ok(o.u.host === 'accounts.google.com' && o.u.searchParams.get('code_challenge') && o.ticket, 'Google: chuyển hướng + vé');
ok((await call('/api/login/oauth/finish', { ticket: o.ticket, secret: 'khac', ...consent })).body.error === 'oauth_expired', 'vé chỉ dùng được bởi trình duyệt đã bắt đầu');
r = await call('/api/login/oauth/finish', { ticket: o.ticket, secret, ...consent });
ok(r.body.token && r.body.created && r.body.userId !== uid, 'Google: tạo tài khoản');
const gUser = r.body.userId;
o = await start('google');
r = await call('/api/login/oauth/finish', { ticket: o.ticket, secret });
ok(r.body.userId === gUser && !r.body.created, 'Google: lần sau vào đúng tài khoản, không cần đồng ý lại');

// liên kết Facebook vào tài khoản SMS rồi đăng nhập bằng Facebook
r = await call('/api/account/identities/oauth/start', { provider: 'facebook', challenge }, token);
const fu = new URL(r.body.url);
let cb = await call(`/api/login/oauth/facebook/callback?state=${fu.searchParams.get('state')}&code=abc`);
r = await call('/api/login/oauth/finish', { ticket: cb.location.split('#oauth=')[1], secret });
ok(cb.location.startsWith('/index.html#oauth=') && r.body.linked === 'facebook' && !r.body.token, 'liên kết Facebook');
o = await start('facebook');
ok((await call('/api/login/oauth/finish', { ticket: o.ticket, secret })).body.userId === uid, 'Facebook vào tài khoản đã liên kết');

// lỡ đăng nhập Google trước khi liên kết → tài khoản rỗng gUser; liên kết từ tài khoản chính thì chuyển sang
const linkGoogle = async () => {
  const s = await call('/api/account/identities/oauth/start', { provider: 'google', challenge }, token);
  const u = new URL(s.body.url); nonce = u.searchParams.get('nonce') || '';
  const back = await call(`/api/login/oauth/google/callback?state=${u.searchParams.get('state')}&code=abc`);
  return call('/api/login/oauth/finish', { ticket: back.location.split('#oauth=')[1], secret });
};
db.prepare('INSERT INTO bill_points (user_id, delta, reason, ts) VALUES (?, 1, ?, ?)').run(gUser, 'grant', Date.now());
r = await linkGoogle();
ok(r.body.error === 'identity_taken', 'Google của tài khoản đã có dữ liệu: không cho lấy');
db.prepare('DELETE FROM bill_points WHERE user_id = ?').run(gUser);
r = await linkGoogle();
ok(r.body.linked === 'google' && r.body.replacedEmpty, 'Google của tài khoản rỗng: chuyển sang tài khoản đang đăng nhập');
ok(db.prepare('SELECT disabled FROM users WHERE id = ?').get(gUser).disabled === 1, 'tài khoản rỗng bị khoá');
o = await start('google');
ok((await call('/api/login/oauth/finish', { ticket: o.ticket, secret })).body.userId === uid, 'Google vào tài khoản đã liên kết');

db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(uid);
o = await start('facebook');
ok((await call('/api/login/oauth/finish', { ticket: o.ticket, secret })).body.error === 'easy_login_not_allowed', 'quản trị không được đăng nhập kiểu này');
db.prepare("UPDATE users SET role = 'operator' WHERE id = ?").run(uid);

r = await call('/api/billing', null, token);
ok(r.body.points === 0 && r.body.packs.length === 3, 'API điểm');
r = await call('/api/gateway-plans', null, token);
ok(r.body.plans.length === 4, 'API gói');

server.close();
try { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} FAIL` : 'Easy login smoke passed');
process.exit(fails ? 1 : 0);
