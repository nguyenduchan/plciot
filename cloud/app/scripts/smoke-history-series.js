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

/* ---- mã trạng thái nhiều giá trị: lấy giá trị CUỐI của ô, đếm thời gian từng mã + số lần đổi ---- */
{
  const { stateOf, stateSegments, stateStats } = C, MIN = 60_000, T = 1_000_000 * MIN;
  ok(stateOf([T, 1.4]) === 1 && stateOf([T, 1.6]) === 2, 'mã không có cl: làm tròn trung bình');
  ok(stateOf([T, 1.5, 0, 3, 0, 3]) === 3, 'có cl: lấy giá trị cuối ô, không lấy trung bình');
  // 10 phút mã 0, 20 phút mã 2, bỏ trống 10 phút, 10 phút mã 2 rồi mã 1
  const pts = [[T, 0, 0, 0, 0, 0], [T + 10 * MIN, 2, 2, 2, 2, 2], [T + 20 * MIN, 2, 2, 2, 2, 2], [T + 40 * MIN, 2, 2, 2, 2, 2], [T + 50 * MIN, 1, 1, 1, 1, 1]];
  const sg = stateSegments(pts, 10 * MIN, T, T + 60 * MIN);
  ok(sg.length === 5 && sg[0][2] === 0 && sg[4][1] === T + 60 * MIN, 'đoạn mã: đúng số đoạn, cắt theo khung');
  const st = stateStats(pts, 10 * MIN, T, T + 60 * MIN);
  ok(st.seen === 50 * MIN, 'chỗ thiếu số không tính vào thời gian');
  ok(st.list[0].v === 2 && st.list[0].ms === 30 * MIN && Math.round(st.list[0].pct * 100) === 60, 'mã chiếm nhiều nhất đứng đầu: 30/50 phút = 60%');
  ok(st.list.map((x) => x.v).join() === '2,0,1', 'sắp theo thời gian giảm dần');
  ok(st.changes === 2, 'đổi mã giữa hai ô liền nhau: 0→2 và 2→1 (qua chỗ trống không đếm)');
}

/* ---- webapp: số lần bật / tắt trong từng CỘT (HistCore.switchBars) + runStats dùng số đếm chính xác ---- */
{
  const MIN = 60_000, T = 1_000_000 * MIN, step = 10 * MIN;
  // [t, v, lo, hi, op, cl, sw]: ô0 đổi 3 lần trong ô · ô1 đứng yên ở 1 · ô2 bắt đầu 0 (đổi ở chỗ nối) · ô3 dữ liệu cũ chỉ có lo/hi (≥1)
  const pts = [[T, 0.6, 0, 1, 0, 1, 3], [T + step, 1, 1, 1, 1, 1, null], [T + 2 * step, 0.2, 0, 1, 0, 0, 2], [T + 3 * step, 0.5, 0, 1, 1, 0, null]];
  const bars = C.switchBars(pts, step, T, T + 4 * step, 4);
  ok(JSON.stringify(bars) === '[2,0,1,1]', `số lần BẬT theo cột: ${JSON.stringify(bars)} (ô0 đổi 3 lần từ tắt = 2 lần bật · ô1 đứng yên · ô2 nối tắt + đổi 2 trong ô từ tắt = 1 · ô3 nối vào ô bật = 1, đổi 1 từ bật = 0)`);
  ok(C.switchBars(pts, step, T, T + 4 * step, 2).join() === '2,2', 'gộp hai ô vào một cột: cộng dồn');
  const rs = C.runStats(pts, step, T, T + 4 * step);
  ok(rs.switches === 8 && rs.starts === 4, `runStats: ${rs.switches} lần đổi, ${rs.starts} lần bật`);
  ok(C.runStats([[T, 0], [T + step, 1], [T + 2 * step, 0], [T + 3 * step, 1]], step, T, T + 4 * step).starts === 2, 'tắt, bật, tắt, bật = 2 lần bật (đổi ở chỗ nối tính đúng chiều)');
  ok(C.runStats([[T, 1], [T + step, 1], [T + 2 * step, 1]], step, T, T + 3 * step).starts === 0, 'bật suốt: 0 lần bật (không tính lần bật trước khung)');
}

/* ---- cột giờ chạy theo ngày / tuần / tháng (khung > 2 ngày) ---- */
{
  const HR = 3_600_000, L = (y, mo, d, h = 0) => new Date(y, mo - 1, d, h).getTime();
  const starts = C.runBuckets([[L(2026, 12, 14, 0), 0], [L(2026, 12, 14, 1), 1], [L(2026, 12, 14, 2), 0], [L(2026, 12, 14, 3), 1], [L(2026, 12, 15, 0), 0]], HR, L(2026, 12, 14), L(2026, 12, 16), 'day');
  ok(starts[0][4] === 2 && starts[1][4] === 0, `lần bật theo ngày: ${starts.map((x) => x[4])}`);
  ok(C.runUnit(2 * 86_400_000) === null && C.runUnit(7 * 86_400_000) === 'day' && C.runUnit(60 * 86_400_000) === 'week' && C.runUnit(365 * 86_400_000) === 'month', 'đơn vị cột theo khung: ≤2 ngày không · 7 ngày = ngày · 60 ngày = tuần · 1 năm = tháng');
  // thứ Hai 14/12/2026: bật cả 24 giờ; 15/12: 12 giờ đầu; 16–17/12: không có số liệu; 18/12: 6 giờ
  const pts = [];
  for (let h = 0; h < 24; h++) pts.push([L(2026, 12, 14, h), 1]);
  for (let h = 0; h < 24; h++) pts.push([L(2026, 12, 15, h), h < 12 ? 1 : 0]);
  for (let h = 0; h < 6; h++) pts.push([L(2026, 12, 18, h), 1]);
  const day = C.runBuckets(pts, HR, L(2026, 12, 14), L(2026, 12, 21), 'day');
  ok(day.length === 7 && day[0][1] === 24 && day[1][1] === 12 && day[2][1] === null && day[3][1] === null && day[4][1] === 6 && day[5][1] === null, `ngày: ${JSON.stringify(day.map((x) => x[1]))}`);
  ok(day[0][3] === 24 && day[1][2] === 24 && day[4][2] === 6, 'giờ tối đa của cột 24, giờ có số liệu đúng (cột 18/12 chỉ có 6 giờ)');
  const week = C.runBuckets(pts, HR, L(2026, 12, 9), L(2026, 12, 30), 'week');
  ok(week.length === 4 && week.every(([k]) => new Date(k).getDay() === 1), 'tuần bắt đầu thứ Hai, đủ 4 cột từ 7/12 tới 28/12');
  ok(week[1][1] === 42 && week[1][3] === 168, `tuần 14–20/12 = 24 + 12 + 6 = ${week[1][1]} giờ / tối đa 168`);
  const mon = C.runBuckets(pts, HR, L(2026, 11, 15), L(2027, 1, 10), 'month');
  ok(mon.length === 3 && mon[1][1] === 42 && mon[0][1] === null && mon[1][3] === 744, `tháng: 3 cột (11, 12, 1), tháng 12 = 42 giờ, tối đa 744 giờ`);
}

/* ---- bật / tắt: nhiều kiểu vẽ (cột theo giờ, bản đồ giờ × ngày) ---- */
{
  const HR = 3_600_000, L = (y, mo, d, h = 0) => new Date(y, mo - 1, d, h).getTime();
  ok(C.runUnitAny(3 * HR) === 'hour' && C.runUnitAny(2 * 86_400_000) === 'hour' && C.runUnitAny(7 * 86_400_000) === 'day' && C.runUnitAny(365 * 86_400_000) === 'month', 'đơn vị cột: khung ngắn theo giờ, dài như cũ');
  const hr = C.runBuckets([[L(2026, 12, 14, 0), 1], [L(2026, 12, 14, 1), 0]], HR, L(2026, 12, 14, 0), L(2026, 12, 14, 3), 'hour');
  ok(hr.length === 3 && hr[0][1] === 1 && hr[1][1] === 0 && hr[2][1] === null && hr[0][3] === 1, `cột theo giờ: ${JSON.stringify(hr.map((x) => x[1]))}, giờ tối đa 1`);
}

/* ---- mọi khung xem đều có CÙNG số ô vẽ ---- */
{
  const MN = 60_000, HR = 3_600_000, DY = 86_400_000, T0 = 1_000_000 * MN, N = 30;
  // khung 1 giờ → 1 ngày → 1 tuần → 1 tháng → 1 năm: điểm lấy về luôn ≤ ô vẽ (span / N), và gộp ra đúng N ô
  for (const span of [HR, 6 * HR, DY, 7 * DY, 30 * DY, 365 * DY]) {
    const st = C.fetchStepFor(span, N, MN), w = Math.max(Math.ceil(span / N), st);
    ok(st <= span / N && st >= MN, `khung ${Math.round(span / HR)} giờ: bước lấy ${st / MN} phút ≤ ô vẽ ${Math.round(w / MN)} phút`);
    const pts = []; for (let t = T0; t < T0 + span; t += st) pts.push([t, Math.sin(t / HR)]);
    const cells = C.rebin(pts, st, T0, T0 + span, w, false);
    ok(cells.length === N || cells.length === N - 1 || (st > span / N && cells.length < N), `khung ${Math.round(span / HR)} giờ → ${cells.length} ô (N = ${N})`);
  }
  ok(C.fetchStepFor(DY, N, 10 * MN) >= 10 * MN, 'lưu thưa hơn ô vẽ: theo nhịp lưu, không lấy mịn hơn');
  // gộp: trung bình, nhỏ nhất / lớn nhất, đầu / cuối, số lần đổi; last = giá trị muộn nhất
  const raw = [[T0, 10, 8, 12, 9, 11, 1], [T0 + MN, 20, 15, 25, 16, 24, 2], [T0 + 2 * MN, 30, null, null, null, null, null], [T0 + 5 * MN, 40]];
  const c = C.rebin(raw, MN, T0, T0 + 6 * MN, 3 * MN, false);
  ok(c.length === 2 && c[0][1] === 20 && c[0][2] === 8 && c[0][3] === 30 && c[0][4] === 9 && c[0][5] === 30 && c[0][6] === 3, `ô 1: ${JSON.stringify(c[0])}`);
  ok(c[1][0] === T0 + 3 * MN && c[1][1] === 40, 'ô 2 bắt đầu đúng mốc, ô rỗng bị bỏ');
  ok(C.rebin(raw, MN, T0, T0 + 6 * MN, 3 * MN, true)[0][1] === 30, 'last: giá trị muộn nhất của ô (số cộng dồn)');
  ok(C.rebin([[T0 - MN / 2, 5]], MN, T0, T0 + 3 * MN, MN, false)[0][0] === T0, 'điểm bắt đầu trước khung nhưng còn chồng vào khung: tính vào ô đầu');
  // cột bật / tắt theo lưới đều
  const on = [[T0, 1], [T0 + HR, 0], [T0 + 2 * HR, 1]];
  const g = C.runBuckets(on, HR, T0, T0 + 3 * HR, 90 * MN);
  ok(g.length === 2 && g[0][1] === 1.0 && g[0][3] === 1.5 && g[1][0] === T0 + 90 * MN, `lưới 90 phút: ${JSON.stringify(g.map((x) => x[1]))}`);
}

/* ---- bật / tắt khung rộng: mỗi ô có tỷ lệ bật + SỐ LẦN ĐỔI trạng thái ---- */
{
  const HR = 3_600_000, T0 = 1_000_000 * HR, MN = 60_000;
  const pts = [[T0, 0], [T0 + HR, 1], [T0 + 2 * HR, 0], [T0 + 3 * HR, 1]];   // tắt, bật, tắt, bật (mỗi ô 1 giờ)
  const c = C.runBuckets(pts, HR, T0, T0 + 4 * HR, HR);
  ok(c.map((x) => x[5]).join() === '0,1,1,1' && c.map((x) => x[4]).join() === '0,1,0,1', `số lần đổi theo ô ${c.map((x) => x[5])}, số lần bật ${c.map((x) => x[4])}`);
  // ô rộng 2 giờ gộp 2 ô 1 giờ: bật 1 / có số liệu 2 giờ, 1 lần đổi trong ô + 1 ở chỗ nối
  const w2 = C.runBuckets(pts, HR, T0, T0 + 4 * HR, 2 * HR);
  ok(w2.length === 2 && w2[0][1] === 1 && w2[0][2] === 2 && w2[0][5] === 1 && w2[1][5] === 2, `ô 2 giờ: bật ${w2.map((x) => x[1])}, đổi ${w2.map((x) => x[5])}`);
  // một lần bật NGẮN (1 phút trong ô 1 giờ có sw ghi sẵn từ server) không bị mất ở khung rộng
  const short = [[T0, 0, 0, 1, 0, 0, 2]];
  const sc = C.runBuckets(short, HR, T0, T0 + HR, HR);
  ok(sc[0][5] === 2 && sc[0][4] === 1, `lần bật ngắn trong ô: đổi ${sc[0][5]} lần, bật ${sc[0][4]} lần (không mất dù giờ chạy ~0)`);
}

/* ---- chạm vào một đoạn: bắt đầu / kết thúc của cả đoạn liên tục cùng trạng thái ---- */
{
  const HR = 3_600_000, T0 = 1_000_000 * HR;
  const pts = [[T0, 1], [T0 + HR, 1], [T0 + 2 * HR, 1], [T0 + 3 * HR, 0], [T0 + 4 * HR, 0], [T0 + 5 * HR, 1], [T0 + 8 * HR, 1]];   // bật 0–3 giờ · tắt 3–5 · bật 5–6 · THIẾU 6–8 · bật 8–9
  const r1 = C.runAt(pts, HR, T0, T0 + 9 * HR, T0 + 90 * 60_000, false), r2 = C.runAt(pts, HR, T0, T0 + 9 * HR, T0 + 4 * HR + 1, false);
  ok(r1 && r1[0] === T0 && r1[1] === T0 + 3 * HR, 'chạm vào giữa đoạn bật: bắt đầu 0 giờ, kết thúc 3 giờ (gộp 3 ô liền nhau)');
  ok(r2 && r2[0] === T0 + 3 * HR && r2[1] === T0 + 5 * HR, 'đoạn tắt 3 → 5 giờ');
  ok(C.runAt(pts, HR, T0, T0 + 9 * HR, T0 + 7 * HR, false) === null, 'chỗ thiếu số liệu: không có đoạn');
  const r3 = C.runAt(pts, HR, T0, T0 + 9 * HR, T0 + 5 * HR + 1, false);
  ok(r3 && r3[0] === T0 + 5 * HR && r3[1] === T0 + 6 * HR, 'đoạn bật 5 → 6 giờ không dính sang đoạn sau chỗ thiếu');
  const sp = [[T0, 2], [T0 + HR, 2], [T0 + 2 * HR, 1]];
  const r4 = C.runAt(sp, HR, T0, T0 + 3 * HR, T0 + HR + 5, true);
  ok(r4 && r4[0] === T0 && r4[1] === T0 + 2 * HR, 'mã trạng thái: gộp các ô liền nhau cùng mã');
}

/* ---- DI / DO: số lần đổi 0 ↔ 1 trong từng ô (sw) ---- */
{
  const b0 = t0 + 2 * H;   // vùng riêng, không lẫn dữ liệu ở trên
  // ô 0 (10 phút đầu): 0,1,1,0,1 = 3 lần đổi · ô 1: 1,1 = 0 lần (đứng yên) · ô 2: một mẫu 0 = 0 lần
  [0, 1, 1, 0, 1].forEach((v, i) => row(b0 + i * MIN, { di: { x: v } }));
  row(b0 + 10 * MIN, { di: { x: 1 } }); row(b0 + 11 * MIN, { di: { x: 1 } }); row(b0 + 20 * MIN, { di: { x: 0 } });
  // ô 3: dòng đã gộp có sw=4 (đã đổi 4 lần bên trong) rồi một dòng sau đó đổi nữa
  row(b0 + 30 * MIN, { di: { x: 0.5 } }, { w: 5 * MIN, mn: { di: { x: 0 } }, mx: { di: { x: 1 } }, bg: { di: { x: 0 } }, en: { di: { x: 1 } }, sw: { di: { x: 4 } } });
  row(b0 + 36 * MIN, { di: { x: 0 } });
  const r = querySeries(db, { site: 's', device: 'g', series: [['di', 'x'], ['env', 't']], since: b0, until: b0 + 40 * MIN, step: 10 * MIN, mm: true });
  const at = (n) => r.t.indexOf(n);
  ok(r.sw[0][at(0)] === 3, `sw ô có 0,1,1,0,1: ${r.sw[0][at(0)]}`);
  ok(r.sw[0][at(1)] === null && r.sw[0][at(2)] === null, 'ô đứng yên / một mẫu: null (0 lần)');
  ok(r.sw[0][at(3)] === 5, `dòng đã gộp sw=4 + 1 lần đổi sau đó (1 → 0): ${r.sw[0][at(3)]}`);
  ok(r.sw[1].every((x) => x === null), 'trường không phải 0 / 1 (nhiệt độ): không có sw');
  const noMm = querySeries(db, { site: 's', device: 'g', series: [['di', 'x']], since: b0, until: b0 + 40 * MIN, step: 10 * MIN });
  ok(noMm.sw === undefined, 'không xin mm: không trả sw (đỡ tải)');
}

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-history-series OK');
process.exit(fails ? 1 : 0);
