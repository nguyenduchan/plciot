// Kiểm gatewayPackets.js: che bí mật, gói quan trọng ghi từng dòng, telemetry gộp theo phút, log chẩn đoán không lộ nội dung,
// hành động admin hiện cho chủ, giới hạn lưu.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initGatewayPacketTables, notePacket, noteAdminAction, flushPackets, listPackets, redactText, redactValue, describePacket, PACKET_KEEP_PER_GW } from '../src/gatewayPackets.js';

const db = new Database(':memory:');
initGatewayPacketTables(db);
const S = 'u1', D = 'gw1', T = 1_800_000_000_000;
const buf = (o) => Buffer.from(JSON.stringify(o));

// ---- che bí mật
assert.equal(redactText('Authorization: Bearer abcDEF123.xyz-token'), 'Authorization: Bearer ***');
assert.match(redactText('mqtt 0123456789abcdef0123456789abcdef ok'), /đã che/);
assert.equal(redactText('gọi 0912345678 nhé'), 'gọi *** nhé');
assert.equal(redactText('x?token=SECRET&a=1'), 'x?token=***&a=1');
const rv = redactValue({ ok: true, GatewayKey: 'abc', nested: { password: 'p', field: 'do1' }, list: [{ sig: 'zz', v: 1 }] });
assert.equal(rv.GatewayKey, '***'); assert.equal(rv.nested.password, '***'); assert.equal(rv.nested.field, 'do1'); assert.equal(rv.list[0].sig, '***'); assert.equal(rv.list[0].v, 1);

// ---- gói quan trọng ghi từng dòng
notePacket(db, { site: S, device: D, kind: 'ack', buf: buf({ ok: false, reason: 'timeout' }), dir: 'up', now: T });
notePacket(db, { site: S, device: D, kind: 'cmd', buf: buf({ field: 'do1', value: 1, sig: 'SECRETSIG' }), dir: 'down', now: T + 1000 });
notePacket(db, { site: S, device: D, kind: 'fwq', buf: buf({ q: 'hl', k: 'heap', lv: 'warn', v: 20000, th: 24576 }), dir: 'up', now: T + 2000 });
notePacket(db, { site: S, device: D, kind: 'fwq', buf: buf({ q: 'hl', k: 'dump', ref: 'aa', con: 'console có token=SECRET và dữ liệu nội bộ' }), dir: 'up', now: T + 3000 });
let rows = listPackets(db, S, D);
assert.equal(rows.length, 4, 'bốn gói quan trọng, mỗi gói một dòng');
const cmdRow = rows.find((r) => r.kind === 'cmd');
assert.ok(cmdRow.summary.includes('do1') && !String(cmdRow.body).includes('SECRETSIG') && String(cmdRow.body).includes('***'), 'chữ ký bị che trong lệnh');
const dump = rows.find((r) => r.summary.includes('chẩn đoán'));
assert.ok(dump && dump.body == null && !JSON.stringify(dump).includes('SECRET'), 'log chẩn đoán không lộ nội dung');
assert.equal(rows[0].id > rows[3].id, true, 'mới nhất trước');
assert.equal(describePacket('telemetry', buf({ a: 1 }), 'up'), null, 'telemetry không ghi từng dòng');

// ---- telemetry gộp theo phút
for (let i = 0; i < 5; i++) notePacket(db, { site: S, device: D, kind: 'telemetry', buf: buf({ d: { a: i } }), dir: 'up', now: T + 10_000 + i });
assert.equal(listPackets(db, S, D, { kind: 'telemetry' }).length, 0, 'phút chưa kết thúc: chưa ghi');
flushPackets(db, T + 130_000);
const tele = listPackets(db, S, D, { kind: 'telemetry' });
assert.equal(tele.length, 1, 'gộp thành một dòng'); assert.equal(tele[0].n, 5);
assert.match(tele[0].summary, /5 gói/);

// ---- hành động của admin
noteAdminAction(db, { site: S, device: D, who: 'adm-owner:ndhan', text: 'đọc console token=ABC', now: T + 200_000 });
const adm = listPackets(db, S, D, { dir: 'admin' });
assert.equal(adm.length, 1); assert.ok(adm[0].summary.includes('ndhan') && !adm[0].summary.includes('ABC') && adm[0].label.includes('quản trị'));

// ---- giới hạn: tối đa PACKET_KEEP_PER_GW dòng mỗi gateway, cũ hơn KEEP_DAYS bị xoá
const ins = db.prepare('INSERT INTO gateway_packets (site, device, at, dir, kind, size, n, summary) VALUES (?,?,?,?,?,?,?,?)');
db.exec('BEGIN'); for (let i = 0; i < PACKET_KEEP_PER_GW + 150; i++) ins.run(S, D, T + 300_000 + i, 'up', 'ack', 10, 1, 'x'); db.exec('COMMIT');
flushPackets(db, T + 400_000);
assert.ok(db.prepare('SELECT COUNT(*) c FROM gateway_packets WHERE site = ? AND device = ?').get(S, D).c <= PACKET_KEEP_PER_GW, 'giữ tối đa theo gateway');
ins.run('u2', 'old', T - 30 * 86_400_000, 'up', 'ack', 1, 1, 'cũ');
flushPackets(db, T + 400_000);
assert.equal(db.prepare("SELECT COUNT(*) c FROM gateway_packets WHERE site = 'u2'").get().c, 0, 'quá hạn ngày bị xoá');
// gateway khác không lẫn
assert.equal(listPackets(db, 'u9', 'zz').length, 0);
console.log('smoke-packets OK');
