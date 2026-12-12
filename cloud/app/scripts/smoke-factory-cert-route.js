#!/usr/bin/env node
/**
 * Smoke qua HTTP: POST /api/v1/gateway/register thật (server tạm, DB trống) — không chứng chỉ → 403, có chứng chỉ → đăng ký được.
 * Cô lập broker: MQTT_CONFIG_DIR tạm + MQTT_DOCKER_CONTAINER giả đặt TRƯỚC khi import src.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fcert-route-'));
Object.assign(process.env, { MQTT_CONFIG_DIR: tmp, DATA_DIR: tmp, MQTT_DOCKER_CONTAINER: 'none', MQTT_PUBLIC_HOST: 'mqtt.example.test', APP_JWT_SECRET: 'factory-cert-route-secret-16' });
delete process.env.FACTORY_CERT;
delete process.env.FACTORY_CERT_ALLOW;

const { configure, generateClaimRootKeyPair, signToken } = await import('@plciot/security');
const keys = generateClaimRootKeyPair();
process.env.CLAIM_ROOT_PUBLIC_KEY = keys.publicKey;
process.env.CLAIM_ROOT_PRIVATE_KEY = keys.privateKey;
const { makeGateway } = await import('./gw-identity.js');
const factory = makeGateway();
process.env.FACTORY_CERT_PUBKEYS = `t1=${factory.pubkey}`;

const express = (await import('express')).default;
const { openDb } = await import('../src/db.js');
const { mountGatewayLogin } = await import('../src/gatewayLogin.js');
const { migrateUserDevices } = await import('../src/userDevices.js');

const db = openDb(tmp);
migrateUserDevices(db);
configure({ secret: () => process.env.APP_JWT_SECRET, publicUrl: () => 'https://plc.example' });
db.prepare("INSERT INTO users (username, password_hash, folder_path) VALUES ('chu', 'x', 'f')").run();
const user = db.prepare("SELECT * FROM users WHERE username = 'chu'").get();
const token = signToken({ uid: user.id, tv: user.token_version | 0, scope: 'gateway_register' }, process.env.APP_JWT_SECRET, 600);

const app = express();
app.use(express.json());
mountGatewayLogin(app, { db, requireAuth: (_q, _s, next) => next(), jwtSecret: process.env.APP_JWT_SECRET, publicUrl: 'https://plc.example' });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const post = async (url, body) => {
  const r = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const issue = (pk) => {
  const p = Buffer.from(JSON.stringify({ v: 1, kid: 't1', pk, model: 'ws-s3-8di8do', rev: '1', batch: 'smoke', at: Date.now() })).toString('base64url');
  return { p, s: factory.sign(`fcert1|${p}`) };
};
const board = makeGateway(), thief = makeGateway();
const body = (g, fc) => g.registerBody(user.id, { config: { devices: [] }, ...(fc ? { fc } : {}) });

let r = await post('/api/v1/gateway/register', body(board));
assert.deepEqual([r.status, r.body.error], [403, 'factory_cert_required'], 'không chứng chỉ → từ chối');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hardware_devices').get().n, 0, 'bị từ chối thì không cấp gì');
r = await post('/api/v1/gateway/register', body(thief, issue(board.pubkey)));
assert.equal(r.status, 403, 'mượn chứng chỉ máy khác → từ chối');
r = await post('/api/v1/gateway/register', body(board, issue(board.pubkey)));
assert.equal(r.status, 200, `có chứng chỉ → đăng ký được: ${JSON.stringify(r.body).slice(0, 200)}`);
assert.equal(r.body.approved, true);
assert.equal(db.prepare('SELECT batch FROM factory_boards').get().batch, 'smoke');

server.close();
db.close?.();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('factory cert route smoke passed');
process.exit(0);
