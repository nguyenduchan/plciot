// Số liệu live tổng quan của gateway (gatewayLive.js): đếm gói 60 s, xin board gửi mẫu dày, chỉ trả số cơ bản. node scripts/smoke-gateway-live.js
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { meterPacket, noteTelemetryHw, trafficOf, liveOf, resetGatewayLive } from '../src/gatewayLive.js';
import { initGatewayHealthTables, healthIngest } from '../src/gatewayHealth.js';
import { initNetUsageTables } from '../src/netUsage.js';

const db = new Database(':memory:');
initGatewayHealthTables(db);
initNetUsageTables(db);
db.exec('CREATE TABLE gateway_clients (site TEXT, device TEXT, version TEXT, last_seen INTEGER); CREATE TABLE devices (site TEXT, device TEXT, mqtt_id TEXT)');
const t0 = Math.floor(Date.now() / 1000) * 1000 - 120_000;   // tròn giây: cửa sổ đếm theo giây
db.prepare('INSERT INTO gateway_clients VALUES (?, ?, ?, ?)').run('u1', 'g1', 'mcu-0.7.0', t0);
db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('u1', 'g1', '0123456789abcdef');
const dev = { site: 'u1', device: 'g1' };

for (let i = 0; i < 100; i += 1) {   // mỗi 1 s một lần gửi, chia 2 phần
  meterPacket('u1', 'g1', 'telemetry', 100, 'up', t0 + i * 1000);
  meterPacket('u1', 'g1', 'telemetry', 100, 'up', t0 + i * 1000 + 20);
}
meterPacket('u1', 'g1', 'cmd', 50, 'down', t0 + 99_500);
const now = t0 + 99_900;
const tr = trafficOf('u1', 'g1', now);
assert.equal(tr.upMsgs, 120, 'chỉ giữ 60 s');
assert.equal(tr.upBytes, 12_000);
assert.equal(tr.downMsgs, 1);
assert.equal(tr.telemetryEveryMs, 1000, 'các phần của một lần gửi tính một lần');
assert.equal(trafficOf('u1', 'khác', now).upMsgs, 0);

const sent = [];
const callGateway = async (id, o) => { sent.push({ id, ...o }); return { status: 200, body: '{"Ok":true}' }; };
let r = liveOf(db, 'u1', 'g1', { callGateway, now });
assert.equal(r.online, true);
assert.equal(sent.length, 1);
assert.equal(sent[0].appr, 'debug');
assert.deepEqual(JSON.parse(sent[0].body), { Op: 'health.live', Sec: 10, Hold: 180, By: 'owner' });
liveOf(db, 'u1', 'g1', { callGateway, now: now + 5000 });
assert.equal(sent.length, 1, 'không gửi lại khi còn hạn');

healthIngest(db, dev, { q: 'hl', k: 'live', s: { hf: 90_000, c0: 12, c1: 30, lk: '4g', sg: -80, sn: 'poll', go: 'modbus' } });
r = liveOf(db, 'u1', 'g1', { callGateway, now: Date.now() });
assert.equal(r.health.live, true);
assert.deepEqual(r.health.s, { hf: 90_000, c0: 12, c1: 30, sg: -80, lk: '4g' }, 'không trả tên task / thao tác chặn');

resetGatewayLive();
db.prepare('UPDATE gateway_clients SET version = ?, last_seen = ?').run('pc-1.2', Date.now());
sent.length = 0;
r = liveOf(db, 'u1', 'g1', { callGateway });
assert.equal(r.health, null);
assert.equal(sent.length, 0, 'gateway không phải board: không gửi lệnh');
resetGatewayLive();
db.prepare('UPDATE gateway_clients SET version = ?').run('mcu-0.7.34-dev');
noteTelemetryHw('u1', 'g1', Buffer.from('{"schema":2,"hw":{"hf":1000,"c0":5,"lk":"wifi","sn":"x","tc":"hỏng"},"d":{"a":{"v":1}}}'));
sent.length = 0;
r = liveOf(db, 'u1', 'g1', { callGateway });
assert.deepEqual(r.health.s, { hf: 1000, c0: 5, lk: 'wifi' }, 'đọc số đo kèm gói giám sát, bỏ khoá lạ / sai kiểu');
assert.equal(sent.length, 0, 'đã có số đo kèm gói: không xin mẫu riêng');
console.log('smoke-gateway-live: OK');
