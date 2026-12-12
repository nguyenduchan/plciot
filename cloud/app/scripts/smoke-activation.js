#!/usr/bin/env node
/**
 * Smoke: KÍCH HOẠT board mua mới — mã lấy trước (24 giờ, không OTP) và link/QR board tự tạo (claim). Token hai đường này chỉ đăng ký được
 * board CHƯA THUỘC AI; mã ghép thường vẫn đòi OTP.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import Database from 'better-sqlite3';
import { configure, migrateSecurity, generateClaimRootKeyPair } from '@plciot/security';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.chdir(path.join(__dirname, '..'));
const keys = generateClaimRootKeyPair();
process.env.CLAIM_ROOT_PUBLIC_KEY = keys.publicKey;
process.env.CLAIM_ROOT_PRIVATE_KEY = keys.privateKey;
process.env.APP_JWT_SECRET = 'activation-smoke-secret-16chars';
process.env.MQTT_PUBLIC_HOST = 'mqtt.example.test';
process.env.MQTT_PUBLIC_MQTTS_PORT = '48263';
process.env.REAUTH_DISABLED = 'false';
for (const k of ['RATE_LIMIT_GATEWAY_LOGIN', 'RATE_LIMIT_GATEWAY_LOGIN_POLL', 'RATE_LIMIT_GATEWAY_LOGIN_APPROVE', 'RATE_LIMIT_GATEWAY_CODE', 'RATE_LIMIT_GATEWAY_PASSWORD', 'RATE_LIMIT_GATEWAY_REGISTER_USER']) process.env[k] = '1000';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-activate-'));
process.env.MQTT_CONFIG_DIR = tmp;
process.env.DATA_DIR = tmp;

const db = new Database(path.join(tmp, 't.db'));
db.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password_hash TEXT NOT NULL DEFAULT 'x',
    folder_path TEXT NOT NULL DEFAULT 'f', disabled INTEGER DEFAULT 0, setup_complete INTEGER DEFAULT 1,
    notify_site TEXT DEFAULT 'f', notify_device TEXT DEFAULT 'plc01', mqtt_user TEXT, mqtt_pass TEXT,
    role TEXT DEFAULT 'operator', tenant_id TEXT DEFAULT 'default', monitor_scopes TEXT, site_owner INTEGER DEFAULT 0
  );
`);
migrateSecurity(db);
db.exec(`
  CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, profile TEXT NOT NULL DEFAULT 'conveyor-v1', api_key_hash TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, site TEXT NOT NULL, device TEXT NOT NULL,
    mqtt_user TEXT, mqtt_pass TEXT, topic_ns TEXT NOT NULL DEFAULT 'iot', profile TEXT,
    status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(tenant_id, site, device)
  );
`);
configure({ secret: () => process.env.APP_JWT_SECRET, publicUrl: () => 'https://plc.example' });

const { mountGatewayLogin } = await import('../src/gatewayLogin.js');
const { makeGateway } = await import('./gw-identity.js');
const { migrateUserDevices } = await import('../src/userDevices.js');
const { initPushTables } = await import('../src/webPush.js');
migrateUserDevices(db); initPushTables(db);
for (const u of ['a', 'b']) db.prepare('INSERT INTO users (username) VALUES (?)').run(u);
const U = (n) => db.prepare('SELECT * FROM users WHERE username = ?').get(n);

const app = express();
app.use(express.json());
const requireAuth = (req, res, next) => { const u = req.headers['x-user'] && U(req.headers['x-user']); if (!u) return res.status(401).json({ error: 'unauthorized' }); req.user = u; req.tokenPayload = { scope: 'full' }; next(); };
mountGatewayLogin(app, { db, requireAuth, jwtSecret: process.env.APP_JWT_SECRET, publicUrl: 'https://plc.example' });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, url, body, headers = {}) => {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const as = (u) => ({ 'x-user': u });
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const rand = () => crypto.randomBytes(16).toString('base64url');
let failed = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { console.error('FAIL', m); failed += 1; } };
const register = (gw, uid, token) => call('POST', '/api/v1/gateway/register', gw.registerBody(uid, { config: { devices: [] } }), bearer(token));
const claimBody = (gw, dc, claim, ts = Date.now()) => ({ deviceCode: dc, claim, pubkey: gw.pubkey, ts, sig: gw.sign(`claim|${claim}|${ts}`) });

// ---- cách 1: mã lấy trước
ok((await call('POST', '/api/v1/gateway/connect-code', {}, as('a'))).j.error === 'otp_required', 'mã ghép thường vẫn đòi OTP');
const code = await call('POST', '/api/v1/gateway/connect-code', { claimOnly: true }, as('a'));
ok(code.j.ok && /^\d{8}$/.test(code.j.code) && code.j.expiresIn === 86400, 'mã kích hoạt: không cần OTP, sống 24 giờ');
ok((await call('POST', '/api/v1/gateway/connect-code', { claimOnly: true, reuse: true }, as('a'))).j.code === code.j.code, 'mở lại → cùng mã');
ok((await call('POST', '/api/v1/gateway/login/password', { username: 'a', password: 'x', code: code.j.code })).status === 401, 'mã kích hoạt không dùng cho đăng nhập bằng mật khẩu');
const t1 = await call('POST', '/api/v1/gateway/login/code', { code: code.j.code });
ok(t1.j.status === 'approved' && t1.j.token, 'board đổi mã lấy token');
ok((await call('GET', '/api/v1/gateway/mine', null, bearer(t1.j.token))).status === 401, 'token kích hoạt không xem được danh sách gateway');
ok((await call('POST', '/api/v1/gateway/rebind', {}, bearer(t1.j.token))).status === 401, 'token kích hoạt không chuyển gateway sang máy khác được');
const GW = makeGateway();
const reg = await register(GW, U('a').id, t1.j.token);
ok(reg.j.ok && reg.j.approved, `đăng ký board mới bằng token kích hoạt (${reg.status} ${reg.j.error || ''})`);
ok((await call('POST', '/api/v1/gateway/login/code', { code: code.j.code })).status === 401, 'mã chỉ dùng một lần');

// board đã có chủ → quyền kích hoạt không giành được
const codeB = await call('POST', '/api/v1/gateway/connect-code', { claimOnly: true }, as('b'));
const t2 = await call('POST', '/api/v1/gateway/login/code', { code: codeB.j.code });
const steal = await register(GW, U('b').id, t2.j.token);
ok(steal.status === 409 && steal.j.error === 'already_owned', 'board đã có chủ → mã kích hoạt của người khác bị từ chối (already_owned)');

// ---- cách 2: link / QR của board
const G2 = makeGateway(); const dc = rand(); const claim = rand();
ok((await call('POST', '/api/v1/gateway/login/claim/info', { claim }, as('a'))).j.error === 'claim_not_ready', 'board chưa lên mạng → claim_not_ready');
ok((await call('POST', '/api/v1/gateway/login/claim', { ...claimBody(G2, dc, claim), sig: GW.sign(`claim|${claim}|${Date.now()}`) })).j.error === 'invalid_proof', 'không giữ khoá riêng → không gửi được yêu cầu nhận');
ok((await call('POST', '/api/v1/gateway/login/claim', claimBody(G2, dc, claim))).j.ok, 'board gửi yêu cầu nhận');
ok((await call('POST', '/api/v1/gateway/login/poll', { deviceCode: dc })).j.status === 'pending', 'chưa duyệt → pending');
ok((await call('POST', '/api/v1/gateway/login/poll', { deviceCode: claim })).status === 404, 'người cầm link không lấy được token');
const info = await call('POST', '/api/v1/gateway/login/claim/info', { claim }, as('a'));
ok(info.j.ok && info.j.hw.length === 20, 'mở link → thấy mã máy');
ok((await call('POST', '/api/v1/gateway/login/claim/approve', { claim })).status === 401, 'duyệt phải đăng nhập');
ok((await call('POST', '/api/v1/gateway/login/claim/approve', { claim }, as('a'))).j.ok, 'chủ duyệt (không cần OTP)');
ok((await call('POST', '/api/v1/gateway/login/claim/approve', { claim }, as('b'))).status === 404, 'người thứ hai không duyệt đè được');
await new Promise((r) => setTimeout(r, 2100));
const p = await call('POST', '/api/v1/gateway/login/poll', { deviceCode: dc });
ok(p.j.status === 'approved' && p.j.uid === U('a').id, 'board nhận token');
const reg2 = await register(G2, U('a').id, p.j.token);
ok(reg2.j.ok && reg2.j.approved, 'board gắn vào tài khoản người duyệt');

// tạo link mới → link cũ chết
const G3 = makeGateway(); const old = { dc: rand(), claim: rand() }; const nu = { dc: rand(), claim: rand() };
await call('POST', '/api/v1/gateway/login/claim', claimBody(G3, old.dc, old.claim));
await call('POST', '/api/v1/gateway/login/claim', claimBody(G3, nu.dc, nu.claim));
ok((await call('POST', '/api/v1/gateway/login/claim/approve', { claim: old.claim }, as('a'))).status === 404, 'link cũ của cùng board không dùng được nữa');
ok((await call('POST', '/api/v1/gateway/login/claim/info', { claim: nu.claim }, as('a'))).j.ok, 'link mới dùng được');
ok(db.prepare("SELECT COUNT(*) AS n FROM gateway_logins WHERE kind = 'claim' AND id = ?").get(`gc_${info.j.hw}`).n === 1, 'mỗi board một yêu cầu');

server.close();
console.log(failed ? `\n${failed} FAIL` : '\nall ok');
process.exit(failed ? 1 : 0);
