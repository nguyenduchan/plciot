// Bộ đếm byte theo đường mạng (netUsage.js): nhận gói q:"net", giữ giá trị lớn nhất, bỏ dòng hỏng. node scripts/smoke-net-usage.js
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initNetUsageTables, netIngest, netUsageOf } from '../src/netUsage.js';

const db = new Database(':memory:');
initNetUsageTables(db);
initNetUsageTables(db);   // migration chạy lại an toàn
const dev = { site: 'u1', device: 'g1' };
const now = Date.parse('2026-12-11T10:00:00+07:00');
const today = Math.floor((now + 7 * 3_600_000) / 86_400_000);

assert.equal(netIngest(db, dev, { q: 'net', d: [[today - 1, 10, 20, 0, 0, 0, 0], [today, 100, 200, 5, 6, 7000, 8000]] }, now), 4, 'chỉ ghi đường có byte');
netIngest(db, dev, { q: 'net', d: [[today, 90, 300, 5, 6, 7000, 8000]] }, now + 1000);   // gói cũ / lặp
let u = netUsageOf(db, 'u1', 'g1', now);
assert.deepEqual(u.days.map((x) => x.d), [today - 1, today]);
assert.deepEqual(u.days[1].eth, [100, 300], 'giữ giá trị lớn nhất từng chiều');
assert.deepEqual(u.days[1]['4g'], [7000, 8000]);
assert.equal(u.days[0].wifi, undefined);
assert.equal(u.updatedAt, now + 1000);

for (const bad of [null, {}, { d: 'x' }, { d: [[today]] }, { d: [[today + 5, 1, 1, 1, 1, 1, 1]] }, { d: [[today, -1, 1, 1, 1, 1, 1]] }, { d: [[today, 1.5, 1, 1, 1, 1, 1]] }, { d: [[today - 500, 1, 1, 1, 1, 1, 1]] }]) {
  assert.equal(netIngest(db, dev, bad, now), 0, `bỏ ${JSON.stringify(bad)}`);
}
assert.equal(netUsageOf(db, 'u1', 'khác', now).days.length, 0);
netIngest(db, dev, { d: [[today + 401, 1, 1, 0, 0, 0, 0]] }, now + 401 * 86_400_000);
assert.equal(db.prepare('SELECT count(*) n FROM net_usage WHERE day <= ?').get(today).n, 0, 'xoá số quá 400 ngày');
console.log('smoke-net-usage: OK');
