// Kiểm gatewayHealth.js: board báo vượt ngưỡng → trạng thái + nhật ký + hướng xử lý; hết vượt → ok; tổng hợp ngày; bỏ bản trùng.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initGatewayHealthTables, healthIngest, healthOverview, healthFleet, healthIncidents, healthIncidentCount, healthLive, healthDump, analyzeDump, resetHealthRate } from '../src/gatewayHealth.js';

const db = new Database(':memory:');
db.exec('CREATE TABLE gateway_clients (site TEXT, device TEXT, version TEXT, last_seen INTEGER)');
db.prepare('INSERT INTO gateway_clients VALUES (?, ?, ?, ?)').run('u1', 'gw1', 'mcu-0.7.9-dev', Date.now());
initGatewayHealthTables(db);
const dev = { site: 'u1', device: 'gw1' };
const T = 1_800_000_000_000;

assert.equal(healthIngest(db, dev, { k: 'bogus', lv: 'warn' }, T), false, 'loại lạ bị bỏ');
assert.equal(healthIngest(db, dev, { k: 'heap', lv: 'xxx' }, T), false, 'mức lạ bị bỏ');
assert.equal(healthIngest(db, dev, { k: 'heap', lv: 'warn', v: 20000, th: 24576, ref: 'aabbccdd11223344', ts: T / 1000, s: { hf: 20000, hb: 9000, sn: 'cloud' } }, T), true);
assert.equal(healthIngest(db, dev, { k: 'heap', lv: 'warn', v: 20000, th: 24576, ref: 'aabbccdd11223344' }, T + 1), false, 'bản trùng ref bị bỏ');
let o = healthOverview(db, 'u1', 'gw1');
assert.equal(o.worst, 'warn'); assert.equal(o.state.length, 1); assert.match(o.state[0].advice, /RAM trong/);
assert.equal(o.snapshot.hf, 20000);

healthIngest(db, dev, { k: 'stack', lv: 'crit', v: 300, th: 512, t: 'dns', ref: '1122334455667788' }, T + 10);
o = healthOverview(db, 'u1', 'gw1');
assert.equal(o.worst, 'crit'); assert.match(o.state.find((x) => x.kind === 'stack').advice, /dns/);
assert.equal(healthFleet(db).gateways.length, 2);
assert.equal(healthFleet(db).byKind[0].kind, 'stack', 'crit xếp trước');

healthIngest(db, dev, { k: 'heap', lv: 'ok', v: 60000, th: 24576, ref: '99887766aabbccdd' }, T + 20);
o = healthOverview(db, 'u1', 'gw1');
assert.equal(o.state.find((x) => x.kind === 'heap').level, 'ok'); assert.equal(o.state.find((x) => x.kind === 'heap').advice, null);
assert.equal(healthFleet(db).gateways.length, 1, 'heap đã hết vượt ngưỡng');

assert.equal(healthIngest(db, dev, { k: 'day', a: { heap: [50000, 45000, 66000], psram: [99, 98, 99], evil: [1, 2, 3], stack: ['x', 1, 2] } }, T + 30), true);
o = healthOverview(db, 'u1', 'gw1');
assert.equal(o.daily.length, 1); assert.deepEqual(o.daily[0].agg.heap, [50000, 45000, 66000]); assert.equal(o.daily[0].agg.evil, undefined); assert.equal(o.daily[0].agg.stack, undefined);

assert.equal(healthIngest(db, dev, { k: 'live', s: { hf: 41000, hb: 30000 } }, T + 40), true, 'mẫu live nhận');
assert.equal(healthIngest(db, dev, { k: 'live', s: { hf: 41001 } }, T + 41), false, 'live dày hơn 2 s bị bỏ');
assert.equal(healthIngest(db, dev, { k: 'live', s: { hf: 40500 } }, T + 3000), true);
assert.equal(healthLive('u1', 'gw1', 0).samples.length, 2); assert.equal(healthLive('u1', 'gw1', T + 100).samples.length, 1, 'chỉ mẫu sau mốc since');
assert.equal(healthOverview(db, 'u1', 'gw1').events.filter((e) => e.kind === 'live').length, 0, 'live không vào nhật ký');

// log chi tiết chia mảnh, gửi lệch thứ tự → ghép, lưu, nhận định
const dump = { fw: 'mcu-0.7.9-dev', k: 'heap', lv: 'crit', v: 12000, th: 16384, s: { hf: 12000, hb: 8000, cc: 2, rb: 'task_wdt' },
  wd: { Tasks: { cloud: { StackFree: 900, MaxGapMs: 9000, LimitMs: 15000 }, lan: { StackFree: 5000, MaxGapMs: 100, LimitMs: 15000 } } },
  mem: { Internal: { Buckets: [{ Max: 64, Count: 500, Bytes: 16000 }, { Max: '>4096', Count: 16, Bytes: 142000 }], FreeMax: 9000 }, Config: { Fields: 400, PackBytes: 80000 } },
  ev: [], err: [{ x: 'RAM trong thấp' }], con: 'HTTPS get ok' };
const txt = JSON.stringify(dump), cut = Math.floor(txt.length / 2);
assert.equal(healthIngest(db, dev, { k: 'dump', ref: 'deadbeef00112233', i: 1, last: true, d: txt.slice(cut) }, T + 5000), true, 'mảnh cuối đến trước');
assert.equal(healthDump(db, 'u1', 'gw1', 'deadbeef00112233'), null, 'chưa đủ mảnh thì chưa lưu');
assert.equal(healthIngest(db, dev, { k: 'dump', ref: 'deadbeef00112233', i: 0, d: txt.slice(0, cut) }, T + 5001), true);
const hd = healthDump(db, 'u1', 'gw1', 'deadbeef00112233');
assert.equal(hd.dump.s.hf, 12000); assert.ok(hd.findings.some((f) => f.level === 'crit' && /cloud/.test(f.text)), 'nhận định stack thấp');
assert.ok(hd.findings.some((f) => /TLS|HTTPS/.test(f.text)) && hd.findings.some((f) => /khối nhỏ|Cấu hình có/.test(f.text)));
assert.equal(healthIngest(db, dev, { k: 'dump', ref: 'zz', i: 0, d: 'x' }, T + 6000), false, 'ref sai bị bỏ');
assert.equal(healthIngest(db, dev, { k: 'dump', ref: 'aaaaaaaa11111111', i: 0, last: true, d: 'không phải json' }, T + 6001), false, 'JSON hỏng bị bỏ');
healthIngest(db, dev, { k: 'crash', lv: 'warn', v: 1, th: 1, t: 'panic', ref: 'deadbeef00112233' }, T + 7000);
assert.equal(healthOverview(db, 'u1', 'gw1').events.find((e) => e.ref === 'deadbeef00112233').hasDump, 1, 'sự kiện biết có log chi tiết');
assert.ok(analyzeDump(null).length === 0);
assert.equal(healthIngest(db, dev, { k: 'dump', ref: 'deadbeef00112233', i: 0, last: true, d: txt }, T + 8000), false, 'dump gửi lại sau khởi động lại không lưu trùng');
healthIngest(db, dev, { k: 'temp', lv: 'warn', v: 80, th: 75, ref: 'cafe0000cafe0000', ts: (T - 10 * 60_000) / 1000 }, T);
const late = healthOverview(db, 'u1', 'gw1').events.find((e) => e.ref === 'cafe0000cafe0000');
assert.equal(late.late, true, 'lỗi xảy ra lúc offline, báo trễ → đánh dấu'); assert.equal(late.boardAt, T - 10 * 60_000);
assert.equal(typeof healthOverview(db, 'u1', 'gw1').online, 'boolean');

// Trang admin "Sự cố": mọi gateway, hiện sẵn, đang mở + lịch sử + mất kết nối
db.exec('CREATE TABLE alert_fallback (site TEXT, device TEXT, last_status TEXT, updated_at INTEGER)');
db.exec('CREATE TABLE alert_events (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, device TEXT, source TEXT, key TEXT, state TEXT, reason TEXT, created_at INTEGER, closed_at INTEGER)');
db.prepare("INSERT INTO alert_fallback VALUES ('u9', 'gwoff', 'offline', ?)").run(Date.now() - 3 * 3600_000);
db.prepare("INSERT INTO alert_fallback VALUES ('u1', 'gw1', 'online', ?)").run(Date.now());
db.prepare("INSERT INTO alert_events (site, device, source, key, state, created_at, closed_at) VALUES ('u9','gwoff','status','offline','open',?,NULL)").run(Date.now() - 3 * 3600_000);
db.prepare("INSERT INTO alert_events (site, device, source, key, state, created_at, closed_at) VALUES ('u9','gwx','status','offline','done',?,?)").run(Date.now() - 86_400_000, Date.now() - 80_000_000);
const inc = healthIncidents(db, { status: 'open' }, { nameOf: (s, d) => (d === 'gwoff' ? 'Trạm xa' : ''), ownersOf: () => ['ndhan1'] });
assert.ok(inc.items.some((x) => x.kind === 'offline' && x.site === 'u9' && x.level === 'crit' && x.name === 'Trạm xa' && x.owners[0] === 'ndhan1'), 'gateway mất kết nối hiện sẵn');
assert.equal(inc.counts.total, inc.items.length); assert.equal(inc.counts.crit + inc.counts.warn, inc.counts.total);
assert.ok(inc.items[0].level === 'crit', 'nguy kịch xếp trước');
assert.equal(healthIncidentCount(db).total, inc.counts.total);
assert.ok(healthIncidents(db, { status: 'open' }).items.every((x) => x.level !== 'ok'), 'đang mở không có mục đã khắc phục');
const hist = healthIncidents(db, { status: 'history', days: 7 });
assert.ok(hist.items.length >= 2 && hist.items.some((x) => x.kind === 'offline' && x.closedAt && x.level === 'ok'), 'lịch sử có cả lần mất kết nối đã hết');
assert.ok(hist.items.every((x, i, a) => i === 0 || a[i - 1].at >= x.at), 'lịch sử mới nhất trước');
assert.ok(healthIncidents(db, { status: 'open' }).items.every((x) => x.source !== 'health' || 'hasDump' in x), 'mục đang mở có cờ log');

resetHealthRate();
let ok = 0; for (let i = 0; i < 80; i++) ok += healthIngest(db, dev, { k: 'temp', lv: 'warn', v: 80, th: 75 }, T + 100 + i) ? 1 : 0;
assert.ok(ok <= 60, 'giới hạn tần suất');

// Board khởi động lại (uptime giảm): mức warn cũ của loại khác tự về ok, sập lặp giữ nguyên
resetHealthRate();
const dev2 = { site: 'u9', device: 'gzzz' };
const T2 = T + 10_000_000;
assert.equal(healthIngest(db, dev2, { k: 'dev', lv: 'warn', v: 1, th: 1, t: 'cong-to-1', s: { up: 900 } }, T2), true);
assert.equal(healthIngest(db, dev2, { k: 'crash', lv: 'crit', v: 4, th: 3, s: { up: 905 } }, T2 + 1000), true);
assert.equal(healthIngest(db, dev2, { k: 'gap', lv: 'warn', v: 90, th: 80, t: 'di', s: { up: 30 } }, T2 + 5000), true);
const st2 = Object.fromEntries(db.prepare('SELECT kind, level FROM gateway_health_state WHERE site = ? AND device = ?').all(dev2.site, dev2.device).map((r) => [r.kind, r.level]));
assert.equal(st2.dev, 'ok', 'loại dev cũ về ok sau khởi động lại');
assert.equal(st2.crash, 'crit', 'sập lặp không bị xoá');
assert.equal(st2.gap, 'warn', 'mức vừa báo giữ nguyên');

// Gói 'vừa khởi động' (boot:1) xoá mức warn cũ dù uptime không tụt
resetHealthRate();
const dev3 = { site: 'u9', device: 'gyyy' };
const T3 = T + 20_000_000;
assert.equal(healthIngest(db, dev3, { k: 'dev', lv: 'warn', v: 1, th: 1, t: 'x', s: { up: 20 } }, T3), true);
assert.equal(healthIngest(db, dev3, { k: 'snap', boot: 1, s: { up: 40 } }, T3 + 1000), true);
assert.equal(db.prepare('SELECT level FROM gateway_health_state WHERE site = ? AND device = ? AND kind = ?').get(dev3.site, dev3.device, 'dev').level, 'ok', 'boot snap xoá cảnh báo cũ');

// Gói khởi động có lý do bình thường xoá cả 'crash' cũ; lý do panic thì giữ
resetHealthRate();
const dev4 = { site: 'u9', device: 'gxxx' };
const T4 = T + 30_000_000;
assert.equal(healthIngest(db, dev4, { k: 'crash', lv: 'warn', v: 1, th: 1, t: 'panic', s: { up: 5 } }, T4), true);
assert.equal(healthIngest(db, dev4, { k: 'snap', boot: 1, s: { up: 40, rb: 'panic' } }, T4 + 1000), true);
assert.equal(db.prepare('SELECT level FROM gateway_health_state WHERE site = ? AND device = ? AND kind = ?').get(dev4.site, dev4.device, 'crash').level, 'warn', 'khởi động do panic giữ crash');
assert.equal(healthIngest(db, dev4, { k: 'snap', boot: 1, s: { up: 40, rb: 'usb' } }, T4 + 2000), true);
assert.equal(db.prepare('SELECT level FROM gateway_health_state WHERE site = ? AND device = ? AND kind = ?').get(dev4.site, dev4.device, 'crash').level, 'ok', 'khởi động bình thường xoá crash cũ');

// Số đo mới (CPU từng nhân, sóng, rớt cloud, lỗi đọc, chu kỳ đọc, hàng đợi, đồng hồ, NVS)
resetHealthRate();
const dev5 = { site: 'u9', device: 'gnew' };
const T5 = T + 40_000_000;
const newKinds = [['cpu0', 85, 70, 'lan 41%'], ['cpu1', 95, 90, 'cloud 60%'], ['nvs', 82, 80, '410 / 500 mục'], ['sig', -80, -75, 'wifi -80 dBm'], ['drops', 5, 4, ''],
  ['mbe', 30, 20, 'cong-to-yada'], ['mbl', 800, 600, 'cong-to-yada'], ['load', 90, 80, 'chu kỳ 900 / 1000 ms'], ['queue', 60, 50, ''], ['time', 15, 10, '']];
for (const [k, v, th, t] of newKinds) {
  assert.equal(healthIngest(db, dev5, { k, lv: 'warn', v, th, t, s: { up: 100, c0: 80, c1: 20, sg: -80, lk: 'wifi', fk: 900, tk: 1500, nv: 82, dr: 5, me: 30, ml: 800, lo: 90, qb: 60, tu: 15 } }, T5 + 1000), true, `loại ${k} nhận được`);
}
const ov5 = healthOverview(db, dev5.site, dev5.device);
assert.equal(ov5.state.length, newKinds.length, 'mọi loại mới có trạng thái');
assert.ok(ov5.state.every((r) => r.label && r.unit && r.advice), 'mọi loại mới có nhãn / đơn vị / gợi ý');
assert.ok(ov5.snapshot?.c0 === 80 && ov5.snapshot.lk === 'wifi' && ov5.snapshot.fk === 900 && ov5.snapshot.sg === -80, 'ảnh chụp giữ số đo mới');
assert.equal(healthIngest(db, dev5, { k: 'day', a: { cpu0: [30, 10, 80], cpu1: [20, 5, 50], lat: [90, 40, 300], load: [10, 2, 40] }, s: { up: 200 } }, T5 + 2000), true, 'tổng hợp ngày có CPU');
console.log('smoke-health OK');
