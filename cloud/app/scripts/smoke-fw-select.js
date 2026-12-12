#!/usr/bin/env node
/** Smoke test: chọn phiên bản firmware (mới nhất / LTS), phiên bản tối thiểu theo script đang chạy, update log trong manifest. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import express from 'express';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-fwsel-'));
process.env.APP_JWT_SECRET = 'x'.repeat(32);
process.env.DATA_DIR = tmp;

const { openDb } = await import('../src/db.js');
const { migrateUserDevices } = await import('../src/userDevices.js');
const { setPublisher } = await import('../src/controlPublisher.js');
const { mountMcuOta, mountOtaAdmin, onFwRequest } = await import('../src/mcuOta.js');
const { initScriptTables } = await import('../src/logicScripts.js');
const { scriptMinFw, logicMinFw, fwAtLeast } = await import('../src/fwReq.js');

let fails = 0;
const ok = (c, l) => { if (!c) { fails++; console.error('FAIL', l); } else console.log('ok  ', l); };

ok(scriptMinFw('def loop() end').min === 'mcu-0.6.2', 'script thường cần 0.6.2');
ok(scriptMinFw('if di_rose(1) end').min === 'mcu-0.6.4', 'hàm đợt 1 cần 0.6.4');
ok(scriptMinFw('# min-fw: mcu-0.7.0\ndef loop() end').min === 'mcu-0.7.0', 'script tự khai mức tối thiểu');
ok(scriptMinFw('# di_rose(1) trong chú thích').min === 'mcu-0.6.2', 'chú thích không tính là gọi hàm');
ok(logicMinFw({ Do: [{ Ch: 1 }] }) === null && logicMinFw({ Do: [{ Out: 'a.b' }] }).min === 'mcu-0.4.0', 'bảng logic: đầu ra thiết bị cần 0.4.0');
ok(fwAtLeast('mcu-0.6.10-dev', 'mcu-0.6.4') && !fwAtLeast('mcu-0.6.3', 'mcu-0.6.4') && fwAtLeast('mcu-sim', 'mcu-0.6.4'), 'so phiên bản theo số, bản giả lập không chặn');

const db = openDb(tmp); migrateUserDevices(db); initScriptTables(db);
const MQ = 'b1b2c3d4e5f60718';
if (!db.prepare("PRAGMA table_info('devices')").all().some((c) => c.name === 'mqtt_id')) db.exec('ALTER TABLE devices ADD COLUMN mqtt_id TEXT');
db.prepare(`INSERT INTO devices (tenant_id, site, device, mqtt_user, mqtt_pass, created_at, updated_at, mqtt_id) VALUES ('default', 'siteA', 'gw01', 'u', 'p', ?, ?, ?)`).run(Date.now(), Date.now(), MQ);
db.prepare(`INSERT INTO users (username, password_hash, folder_path, role, notify_site, notify_device) VALUES ('owner1', 'x', 'f', 'operator', 'siteA', 'gw01')`).run();
const setVer = (v) => db.prepare("INSERT OR REPLACE INTO gateway_clients (site, device, version, first_seen, last_seen) VALUES ('siteA','gw01',?,?,?)").run(v, Date.now(), Date.now());

const rel = path.join(tmp, 'releases');
const env = { ...process.env, FW_SIGN_KEY: path.join(tmp, 'k.pem') };
const signer = path.join(here, 'sign-mcu-firmware.js');
execFileSync(process.execPath, [signer, '--genkey'], { env, stdio: 'ignore' });
const bins = {};
const sign = (v, extra) => {
  const bin = path.join(tmp, `${v}.bin`); bins[v] = crypto.randomBytes(20_000); fs.writeFileSync(bin, bins[v]);
  execFileSync(process.execPath, [signer, 'sign', bin, v, ...extra, '--out', path.join(rel, 'mcu')], { env, stdio: 'ignore' });
};
let refused = false;
try { sign('mcu-0.6.0', []); } catch { refused = true; }
ok(refused, 'ký phát hành không có update log → từ chối');
for (const v of ['mcu-0.6.1', 'mcu-0.6.7', 'mcu-0.6.10', 'mcu-0.6.11']) { sign(v, ['--added', `Mới ${v}`, '--fixed', `Sửa ${v}`]); await new Promise((r) => setTimeout(r, 5)); }

setPublisher(async () => {});
const app = express();
app.use(express.json());
app.use((req, _res, next) => { const u = db.prepare('SELECT * FROM users WHERE username = ?').get(req.get('x-test-user') || ''); if (u) req.user = u; next(); });
const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'unauthorized' }));
mountMcuOta(app, { db, requireAuth, security: { authorize: () => ({}) }, releasesDir: rel });
const pass = (req, _res, next) => { req.radmin = { label: 'test', web: true }; next(); };
mountOtaAdmin(app, { db, admin: { limit: pass, requireAdminAny: pass, writeGuard: pass }, releasesDir: rel });
const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
const call = (method, p, b) => fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-test-user': 'owner1' }, body: b ? JSON.stringify(b) : undefined })
  .then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) }));
const history = async () => (await call('GET', '/api/v1/system-history?gw=siteA/gw01')).j;
const approve = (version) => call('POST', '/api/v1/ota/approve', { gw: 'siteA/gw01', version });

setVer('mcu-0.6.10');
let h = await history();
ok(h.choices.length === 1 && h.choices[0].version === 'mcu-0.6.11' && h.choices[0].added[0] === 'Mới mcu-0.6.11' && h.choices[0].fixed[0] === 'Sửa mcu-0.6.11', 'chưa có LTS: chỉ bản mới nhất, có update log');
ok((await call('POST', '/api/v1/radmin/ota/lts', { version: 'mcu-9.9.9', lts: true })).status === 404, 'đánh dấu LTS bản không có → 404');
for (const v of ['mcu-0.6.1', 'mcu-0.6.7']) await call('POST', '/api/v1/radmin/ota/lts', { version: v, lts: true });
h = await history();
ok(h.choices.map((c) => c.version).join() === 'mcu-0.6.11,mcu-0.6.7,mcu-0.6.1' && h.choices[1].lts && h.choices[1].older && !h.choices[1].blocked, 'bản mới nhất + các bản LTS');
ok((await approve('mcu-0.6.10')).j.error === 'already_latest' || (await approve('mcu-0.6.10')).j.error === 'version_not_offered', 'không chọn bản ngoài danh sách');

// script đang chạy đòi 0.6.4 → bản LTS 0.6.1 bị chặn
db.prepare("INSERT INTO logic_script_versions (script_id, ver, src, created_at) VALUES (1, 1, 'if di_rose(1) end', ?)").run(Date.now());
db.prepare("INSERT INTO gateway_script_applies (site, device, script_id, ver, applied_at, result) VALUES ('siteA','gw01',1,1,?,'ok')").run(Date.now());
h = await history();
ok(h.minFw?.min === 'mcu-0.6.4' && h.choices[2].blocked.includes('mcu-0.6.4') && !h.choices[1].blocked, 'thấp hơn yêu cầu của script đang chạy → không chọn được');
const bad = await approve('mcu-0.6.1');
ok(bad.status === 409 && bad.j.error === 'fw_blocked', 'duyệt bản bị chặn → 409');

// board cũ chưa hiểu "bản đã chọn": chỉ bản mới nhất
setVer('mcu-0.6.5');
h = await history();
ok(!h.choices[0].blocked && h.choices[1].blocked.includes('mcu-0.6.10'), 'board cũ chỉ cài được bản mới nhất');

setVer('mcu-0.6.10');
const good = await approve('mcu-0.6.7');
ok(good.status === 200 && good.j.version === 'mcu-0.6.7', 'duyệt bản LTS đã chọn');
h = await history();
ok(h.pending?.to === 'mcu-0.6.7', 'đang chờ cài đúng bản đã chọn');
const sent = [];
const ask = async (q) => { await onFwRequest(db, MQ, Buffer.from(JSON.stringify(q)), { publish: async (_i, _k, p) => sent.push(JSON.parse(p)), releasesDir: rel }); return sent.at(-1); };
ok((await ask({ q: 'info' })).version === 'mcu-0.6.7', 'MQTT: board nhận bản đã duyệt, không phải bản mới nhất');
const d = await ask({ q: 'get', ver: 'mcu-0.6.7', off: 0, n: 8192 });
ok(d.t === 'data' && Buffer.from(d.z, 'base64').equals(bins['mcu-0.6.7'].subarray(0, 8192)), 'MQTT: đúng dữ liệu của bản đã chọn');
ok((await call('GET', '/api/v1/mcu-firmware?v=mcu-0.6.7')).j.version === 'mcu-0.6.7' && (await call('GET', '/api/v1/mcu-firmware')).j.version === 'mcu-0.6.11', 'HTTPS: ?v= trả đúng bản, không có ?v= là bản mới nhất');
ok((await call('GET', '/api/v1/mcu-firmware?v=mcu-9.9.9')).status === 404, '?v= bản không có → 404');

srv.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true });
console.log(fails ? `${fails} lỗi` : 'ĐẠT');
process.exit(fails ? 1 : 0);
