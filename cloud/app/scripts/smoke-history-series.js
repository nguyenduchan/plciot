#!/usr/bin/env node
// Biểu đồ cảm biến: server gộp đúng trung bình theo ô (historySeries.js) và webapp chỉ tải khoảng còn thiếu (webapp/history-chart.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'series-'));
process.env.DATA_DIR = dir;
const { openDb } = await import('../src/db.js');
const { insertEvent } = await import('../src/historyStore.js');
const { querySeries, seriesMarks, parseSeries } = await import('../src/historySeries.js');
const db = openDb(dir);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const MIN = 60_000; const H = 3_600_000;

const t0 = Math.floor(Date.now() / H) * H - 10 * H;
const row = (ts, d, extra = {}, src = null) => insertEvent(db, { ts, site: 's', device: 'g', kind: 'telemetry', payload: JSON.stringify({ schema: 2, ...extra, d }), o: null, i: null, a: null, c: null, s: null, src });
row(t0, { env: { t: 20, h: 50 } });
row(t0 + MIN, { env: { t: 30 } });
row(t0 + 10 * MIN, { env: { t: 40, note: 'x' } }, { w: 4 * MIN });
row(t0 + 11 * MIN, { env: { t: 90 } });
row(t0 + 20 * MIN, { other: { z: 1 } });
const q = querySeries(db, { site: 's', device: 'g', series: [['env', 't'], ['env', 'h'], ['env', 'note']], since: t0, until: t0 + H, step: 10 * MIN });
ok(JSON.stringify(q.t) === '[0,1]', `chỉ trả ô có số liệu: ${JSON.stringify(q.t)}`);
ok(q.v[0][0] === 25 && q.v[0][1] === 50, `trung bình theo độ dài cửa sổ: ${JSON.stringify(q.v[0])}`);
ok(q.v[1][0] === 50 && q.v[1][1] === null && q.v[2].every((x) => x === null), 'field thiếu / chữ → null');
ok(parseSeries('[["a","b"]]') && !parseSeries('[["a\\"","b"]]') && !parseSeries('x') && !parseSeries('[]'), 'kiểm tra tham số đường');

const m1 = seriesMarks(db, { site: 's', device: 'g', rev: 0 });
ok(m1.oldest === t0 && m1.bfFrom === null && m1.rev > 0, 'mốc: cũ nhất + rev');
row(t0 - H, { env: { t: 1 } }, {}, 'bf');
ok(seriesMarks(db, { site: 's', device: 'g', rev: m1.rev }).bfFrom === t0 - H, 'gói bù đến sau → báo từ mốc nào phải tải lại');

/* ---- webapp: phần tính khoảng thiếu + gộp từ cấp mịn (không cần trình duyệt) ---- */
const src = fs.readFileSync(new URL('../../../webapp/history-chart.js', import.meta.url), 'utf8');
const box = { window: {}, console };
box.window.window = box.window;
vm.runInNewContext(src, box);
const C = box.window.HistCore;
ok(C.stepFor(H, 1500) === MIN && C.stepFor(24 * H, 1500) === MIN && C.stepFor(H, 1500, 10_000) === 10_000 && C.stepFor(24 * H, 1500, 10 * MIN) === 10 * MIN && C.stepFor(7 * 24 * H, 1500) === 10 * MIN && C.stepFor(365 * 24 * H, 1500) === 6 * H, 'khoảng cách điểm theo nhịp gói, rộng quá mới gộp');
const J = JSON.stringify;
ok(J(C.union([[5, 9], [0, 3], [2, 6]])) === '[[0,9]]' && J(C.subtract([[0, 10]], [[2, 4], [6, 20]])) === '[[0,2],[4,6]]', 'gộp / trừ khoảng');
const rec = C.newRec(); C.put(rec, 0, 10 * MIN, [[0, 1], [MIN, 3]]); C.put(rec, 10 * MIN, 12 * MIN, [[10 * MIN, 7]]);
ok(J(C.gaps([rec], [], 0, 20 * MIN, 5 * MIN)) === J([[10 * MIN, 20 * MIN]]), 'chỉ còn thiếu đoạn cuối');
const fine = C.newRec(); C.put(fine, 0, 10 * MIN, [[0, 2], [MIN, 4], [5 * MIN, 8]]);
const own = C.newRec();
ok(J(C.gaps([own], [fine], 0, 15 * MIN, 5 * MIN)) === J([[10 * MIN, 15 * MIN]]), 'đã có cấp mịn hơn thì không tải lại');
ok(J(C.points(own, [fine], 0, 15 * MIN, 5 * MIN)) === J([[0, 3], [5 * MIN, 8]]), 'gộp cấp mịn thành cấp thưa');

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-history-series OK');
process.exit(fails ? 1 : 0);
