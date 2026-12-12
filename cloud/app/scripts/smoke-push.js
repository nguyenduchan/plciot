#!/usr/bin/env node
/** Offline smoke test: Web Push — đăng ký ẩn danh, chống SSRF, cảnh báo vượt ngưỡng / mất kết nối, dọn đăng ký chết. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-push-'));
process.env.DATA_DIR = tmp;
process.env.PUSH_COOLDOWN_SEC = '300';
const { openDb, upsertUser } = await import('../src/db.js');
const wp = await import('../src/webPush.js');
const al = await import('../src/pushAlerts.js');
const { migrateGatewayConfigs } = await import('../src/gatewayConfig.js');
const { migrateUserDevices } = await import('../src/userDevices.js');

let fails = 0;
const ok = (c, m) => { if (c) console.log('OK', m); else { fails++; console.error('FAIL', m); } };

const db = openDb(tmp);
migrateUserDevices(db); migrateGatewayConfigs(db);
const u1 = upsertUser(db, { username: 'pu1', passwordHash: 'x', folderPath: 'u_pu1', version: '1', notifySite: 'siteA', notifyDevice: 'gw1' });
const u2 = upsertUser(db, { username: 'pu2', passwordHash: 'x', folderPath: 'u_pu2', version: '1', notifySite: 'siteB', notifyDevice: 'gw9' });
const key = (n) => 'A'.repeat(n);
const sub = (host, id) => ({ endpoint: `https://${host}/send/${id}`, keys: { p256dh: key(87), auth: key(22) } });

// --- đăng ký
ok(wp.saveSubscription(db, u1.id, sub('fcm.googleapis.com', 'a')).ok, 'đăng ký FCM hợp lệ');
ok(wp.saveSubscription(db, u1.id, sub('evil.example.com', 'b')).error === 'invalid_endpoint', 'chặn endpoint lạ (SSRF)');
ok(wp.saveSubscription(db, u1.id, { endpoint: 'http://fcm.googleapis.com/x', keys: sub('x', 'c').keys }).error === 'invalid_endpoint', 'chặn http');
ok(wp.saveSubscription(db, u1.id, { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'bad', auth: 'bad' } }).error === 'invalid_keys', 'chặn khoá sai');
ok(wp.saveSubscription(db, u2.id, sub('updates.push.services.mozilla.com', 'm')).ok, 'user 2 đăng ký Mozilla');
for (let i = 0; i < 7; i++) wp.saveSubscription(db, u1.id, sub('fcm.googleapis.com', 'x' + i));
ok(db.prepare('SELECT COUNT(*) n FROM push_subs WHERE user_id=?').get(u1.id).n === 5, 'tối đa 5 thiết bị/user');
const cols = db.prepare("SELECT name FROM pragma_table_info('push_subs')").all().map((c) => c.name).join(',');
ok(!/email|phone|ip|agent|name/.test(cols), `bảng push_subs không có cột cá nhân (${cols})`);

// --- cảnh báo
const sent = [];
let dead = null;
wp.setPushSender(async (s, body) => { if (dead && s.endpoint === dead) { const e = new Error('gone'); e.statusCode = 410; throw e; } sent.push({ ep: s.endpoint, p: JSON.parse(body) }); });
const t0 = Date.now();
const alert = al.parseGatewayAlert(JSON.stringify({ schema: 1, k: 'tank1.level', lv: 'high', v: 95, txt: 'Bồn nước: Mức nước vượt ngưỡng cao (95 %)' }));
ok(alert && alert.level === 'high' && al.parseGatewayAlert('không phải json') === null && al.parseGatewayAlert('{"k":"x"}') === null, 'parse cảnh báo từ gateway (sai dạng bị bỏ)');
al.forwardGatewayAlert(db, { site: 'siteA', device: 'gw1', alert });
await new Promise((r) => setTimeout(r, 50));
ok(sent.length > 0 && sent.every((s) => s.ep.includes('/send/')) && /vượt ngưỡng cao/.test(sent[0].p.b), 'push gửi tới thiết bị của user siteA');
ok(!sent.some((s) => s.ep.includes('mozilla')), 'user siteB không nhận cảnh báo của siteA');
const n0 = sent.length;
// rớt ngắn (có lại trước hạn chờ): không báo
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'offline', now: t0 + 1e6, offlineDelayMs: 60 }) === true, 'mất kết nối: hẹn báo');
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'online', now: t0 + 1e6 + 10 }) === false, 'online: không báo');
await new Promise((r) => setTimeout(r, 120));
ok(sent.length === n0, 'rớt ngắn rồi có lại: không đẩy thông báo');
// mất lâu hơn hạn chờ: báo đúng một lần
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'offline', now: t0 + 2e6, offlineDelayMs: 30 }) === true, 'mất kết nối: hẹn báo (lần 2)');
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'offline', now: t0 + 2e6 + 5, offlineDelayMs: 30 }) === false, 'offline lặp: không hẹn thêm');
await new Promise((r) => setTimeout(r, 120));
ok(sent.length > n0, 'mất quá hạn chờ: push trạng thái đã gửi');
const n1 = sent.length;
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'online', now: t0 + 2e6 + 200_000 }) === true, 'có lại sau khi đã báo mất: báo kết nối lại');
await new Promise((r) => setTimeout(r, 60));
ok(sent.length > n1 && /đã kết nối lại/.test(sent.at(-1).p.b), 'push "đã kết nối lại" đã gửi');
ok(al.evaluateStatusAlert(db, { site: 'siteA', device: 'gw1', text: 'online', now: t0 + 2e6 + 200_001 }) === false, 'online lặp: không báo thêm');

// --- đăng ký chết bị xoá
dead = db.prepare('SELECT endpoint FROM push_subs WHERE user_id=? LIMIT 1').get(u1.id).endpoint;
await wp.pushToUser(db, u1.id, { t: 'x' });
ok(!db.prepare('SELECT 1 FROM push_subs WHERE endpoint=?').get(dead), '410 → xoá đăng ký chết');

// --- API
const app = express(); app.use(express.json());
const requireAuth = (req, _res, next) => { req.user = { id: u2.id }; next(); };
wp.mountPush(app, { db, requireAuth, dataDir: tmp });
const srv = http.createServer(app).listen(0); const port = srv.address().port;
const call = async (p, method = 'GET', body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { s: r.status, b: await r.json() }; };
const k = await call('/api/push/key');
ok(k.s === 200 && k.b.publicKey.length > 60, 'GET /api/push/key');
ok(fs.existsSync(path.join(tmp, 'vapid.json')), 'khoá VAPID tự sinh và lưu');
const s2 = sub('web.push.apple.com', 'ios');
ok((await call('/api/push/subscribe', 'POST', { subscription: s2 })).s === 200, 'POST subscribe (Apple)');
ok((await call('/api/push/status')).b.devices === 2, 'status: 2 thiết bị');
ok((await call('/api/push/unsubscribe', 'POST', { endpoint: s2.endpoint })).b.removed === 1, 'unsubscribe');
const tst = await call('/api/push/test', 'POST', {});
ok(tst.s === 200 && tst.b.sent === 1, 'test push');
ok((await call('/api/push/test', 'POST', {})).s === 429, 'test push bị giới hạn tần suất');
srv.close();

if (fails) { console.error(`\n${fails} test hỏng`); process.exit(1); }
console.log('\nsmoke-push OK');
