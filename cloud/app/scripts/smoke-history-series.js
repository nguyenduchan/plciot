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
// nhỏ nhất / lớn nhất (mm): dòng có mn/mx thì dùng, dòng cũ lấy chính giá trị; ô không biến thiên → null
row(t0 + 30 * MIN, { env: { t: 50 } }, { w: MIN, mn: { env: { t: 35 } }, mx: { env: { t: 80 } }, bg: { env: { t: 40 } }, en: { env: { t: 70 } } });
row(t0 + 31 * MIN, { env: { t: 60 } });
const qm = querySeries(db, { site: 's', device: 'g', series: [['env', 't'], ['env', 'h']], since: t0, until: t0 + H, step: 10 * MIN, mm: true });
const i3 = qm.t.indexOf(3);
ok(i3 >= 0 && qm.lo[0][i3] === 35 && qm.hi[0][i3] === 80, `mm: ô có mn/mx → ${qm.lo[0][i3]}…${qm.hi[0][i3]}`);
ok(qm.lo[0][0] === 20 && qm.hi[0][0] === 30 && qm.lo[0][1] === 40 && qm.hi[0][1] === 90, `mm: nhiều dòng trong ô → nhỏ nhất / lớn nhất của dòng (${qm.lo[0][0]}…${qm.hi[0][0]})`);
ok(qm.lo[1][0] === null && qm.hi[1][0] === null, 'mm: field không biến thiên → null (không tải thừa)');
ok(qm.op[0][i3] === 40 && qm.cl[0][i3] === 60, `mm: đầu = bg của dòng sớm nhất, cuối = giá trị của dòng muộn nhất trong ô → ${qm.op[0][i3]} → ${qm.cl[0][i3]}`);
ok(qm.op[0][0] === 20 && qm.cl[0][0] === 30, `mm: dòng cũ không có bg / en → đầu / cuối lấy từ dòng sớm nhất / muộn nhất (${qm.op[0][0]} → ${qm.cl[0][0]})`);
ok(JSON.stringify(querySeries(db, { site: 's', device: 'g', series: [['env', 't']], since: t0, until: t0 + H, step: 10 * MIN }).lo) === undefined, 'không xin mm: không thêm lo / hi');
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

/* ---- bật / tắt: giờ chạy, đóng cắt, chạy liền dài nhất, giờ chạy theo ngày ---- */
{
  const S = 10 * MIN, b0 = Math.floor(Date.now() / H) * H - 6 * H;
  // 0:00–1:00 bật, 1:00–2:00 tắt, 2:00–2:30 bật, 2:30–3:00 ô nửa bật (0.5), 3:00–3:30 thiếu số, 3:30–4:00 bật
  const cells = [];
  for (let i = 0; i < 6; i++) cells.push([b0 + i * S, 1]);
  for (let i = 6; i < 12; i++) cells.push([b0 + i * S, 0]);
  for (let i = 12; i < 15; i++) cells.push([b0 + i * S, 1]);
  cells.push([b0 + 15 * S, 0.5, 0, 1, 1, 0]);
  for (let i = 21; i < 24; i++) cells.push([b0 + i * S, 1]);
  const st = C.runStats(cells, S, b0, b0 + 4 * H);
  ok(st.on === 125 * MIN && st.seen === 190 * MIN, `giờ chạy cộng đúng theo tỷ lệ bật của ô, chỗ thiếu số không tính: ${C.fmtDur(st.on)} / có số ${C.fmtDur(st.seen)}`);
  ok(st.longest === 60 * MIN, `chạy liền dài nhất (chỗ thiếu số cắt đoạn): ${C.fmtDur(st.longest)}`);
  ok(st.switches === 3, `đóng cắt: bật→tắt, tắt→bật, ô nửa bật (đầu bật, cuối tắt); qua chỗ thiếu số không đoán: ${st.switches}`);
  const bars = C.runBars(cells, S, b0, b0 + 4 * H);
  ok(Math.abs(bars.reduce((a, p) => a + p[1], 0) - st.on / H) < 0.01, `giờ chạy theo cột cộng lại bằng tổng: ${J(bars.map((p) => p[1]))}`);
  ok(C.fmtDur(0) === '0 phút' && C.fmtDur(90 * MIN) === '1 giờ 30 phút' && C.fmtDur(60 * MIN) === '1 giờ' && C.fmtDur(50 * H) === '2 ngày 2 giờ', 'ghi thời gian bằng chữ');
}

/* ---- lưu không đều theo tuổi: khung xem chạm tầng thưa thì cả khung vẽ theo độ dày thưa ---- */
{
  const D = 24 * H, lv = [[0, MIN], [30 * D, 10 * MIN], [180 * D, H], [730 * D, D]], now = 1_800_000_000_000;
  ok(C.planAt(lv, 5 * D) === MIN && C.planAt(lv, 31 * D) === 10 * MIN && C.planAt(lv, 200 * D) === H && C.planAt(lv, 800 * D) === D, 'nhịp lưu theo tuổi dữ liệu');
  ok(C.frameStep(lv, now, now - D, now, 1500) === MIN, '24 giờ gần đây: mỗi phút');
  ok(C.frameStep(lv, now, now - 30.5 * D, now - 29.5 * D, 1500) === 10 * MIN, 'khung 24 giờ vắt qua mốc 30 ngày: theo tầng thưa (10 phút), không trộn 1 phút với 10 phút');
  ok(C.frameStep(lv, now, now - 100 * D, now - 99 * D, 1500) === 10 * MIN && C.frameStep(lv, now, now - 400 * D, now - 399 * D, 1500) === H, 'khung ở vùng cũ: đúng nhịp tầng đó');
  // dữ liệu cũ lưu mỗi 10 phút, bật suốt 2 giờ: vẽ ở độ dày 10 phút thì giờ chạy đủ 2 giờ (không bị đếm thiếu ×10)
  const old10 = Array.from({ length: 12 }, (_, i) => [i * 10 * MIN, 1]);
  ok(C.runStats(old10, 10 * MIN, 0, 2 * H).on === 2 * H, 'giờ chạy đúng khi dữ liệu cũ thưa');
}

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-history-series OK');
process.exit(fails ? 1 : 0);
