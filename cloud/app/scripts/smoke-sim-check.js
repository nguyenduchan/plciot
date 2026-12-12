// Sổ các lần nhà mạng báo data (simRelay.js) + hệ số hiệu chỉnh số board đo (webapp/sim-4g.js). node scripts/smoke-sim-check.js [đường dẫn sim-4g.js]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { initSimTables, simIngest, simCheckOf } from '../src/simRelay.js';

const MB = 1048576;
const at = (t) => Date.parse(`2026-12-${t}+07:00`);
const day = (t) => Math.floor((at(t) + 7 * 3_600_000) / 86_400_000);
const kttk = (mb) => `Lưu lượng còn lại của Quý khách là:\n${mb}MB (12KIDMAX30) sử dụng đến 00h00 ngày 04-01-2027.`;

const db = new Database(':memory:');
initSimTables(db);
db.prepare('INSERT INTO sim_check VALUES (?, ?, ?, ?, ?)').run('u1', 'g1', at('09T23:00:00'), kttk(920), JSON.stringify([[day('09T23:00:00'), 1 * MB]]));
initSimTables(db); initSimTables(db);   // bản đang có thành mốc đầu, chỉ một lần
assert.equal(simCheckOf(db, 'u1', 'g1').history.length, 1);
simIngest(db, { site: 'u1', device: 'g1' }, { q: 'sim', id: 'sm-1', sms: { text: 'KTTK', reply: kttk(900) }, days: [[day('09T23:00:00'), 1 * MB], [day('10T12:00:00'), 6 * MB], [day('11T08:00:00'), 3 * MB]] }, at('11T08:00:00'));
const chk = simCheckOf(db, 'u1', 'g1');
assert.deepEqual(chk.history.map((x) => x.ts), [at('09T23:00:00'), at('11T08:00:00')]);
assert.equal(chk.last.ts, at('11T08:00:00'));

// webapp: lấy riêng các hàm thuần trong IIFE
const src = fs.readFileSync(process.argv[2] || new URL('../../../webapp/sim-4g.js', import.meta.url), 'utf8').replace(/\r/g, '');
const grab = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const code = `const DAY = 86400000; const OVERHEAD = 1.1;
${grab('  const vnDayN', '  const dayStr')}
${grab('  function cycleOf', '  // ---- đọc kết quả')}
const latest = (results, pick) => { for (const r of results) { const v = r.body && pick(r.body); if (v) return { ts: r.ts, v }; } return null; };
${grab('  const dayOfTs', '  const times')}
({ usageOf });`;
const { usageOf } = vm.runInNewContext(code);
const plan = { quotaMb: 1000, cycleDay: 4, planName: '12KIDMAX30' };
const net = { updatedAt: at('11T12:00:00'), days: [{ d: day('09T23:00:00'), '4g': [1 * MB, 0] }, { d: day('10T12:00:00'), '4g': [5 * MB, 1 * MB] }, { d: day('11T08:00:00'), '4g': [4 * MB, 0] }] };
const u = usageOf([], plan, chk, net, at('11T12:00:00'));
assert.equal(u.cal.board, 9 * MB, 'phần ngày đầu sau mốc (0) + ngày giữa 6 + ngày cuối 3');
assert.equal(u.cal.carrier, 20 * MB);
assert.ok(Math.abs(u.cal.factor - 20 / 9) < 1e-9);
assert.ok(Math.abs(u.used - (100 * MB + 1 * MB * (20 / 9))) < 1, 'đã dùng = số nhà mạng + phần đếm thêm × hệ số');
const small = { ...chk, history: [{ ...chk.history[0], reply: kttk(905) }, chk.history[1]] };
assert.equal(usageOf([], plan, small, net, at('11T12:00:00')).cal, null, 'chênh dưới 10 MB: không hiệu chỉnh');
const topped = { ...chk, history: [{ ...chk.history[0], reply: kttk(300) }, chk.history[1]] };
assert.equal(usageOf([], plan, topped, net, at('11T12:00:00')).cal, null, 'nạp thêm giữa hai lần: không so');
// sang chu kỳ mới (ngày 4 tháng sau), chưa kiểm tra lần nào: vẫn dùng hệ số của đợt trước cho byte board đếm
const jan = Date.parse('2027-01-10T12:00:00+07:00');
const netJan = { updatedAt: jan, days: [...net.days, { d: Math.floor((jan + 7 * 3_600_000) / 86_400_000), '4g': [9 * MB, 0] }] };
const next = usageOf([], plan, chk, netJan, jan);
assert.equal(next.src, 'board');
assert.ok(Math.abs(next.used - 9 * MB * (20 / 9)) < 1, 'chu kỳ mới: byte board × hệ số');
// gói gia hạn (số còn lại tăng), đợt mới mới có một lần: lấy hệ số đợt trước
const renewed = { ...chk, history: [...chk.history, { ts: jan, reply: kttk(1000), days: [] }] };
assert.ok(Math.abs(usageOf([], plan, renewed, netJan, jan).cal.factor - 20 / 9) < 1e-9);
// quá xa (ngoài số ngày server trả về): bỏ hệ số
assert.equal(usageOf([], plan, chk, netJan, Date.parse('2027-03-01T12:00:00+07:00'))?.cal, null);
console.log('smoke-sim-check: OK');
