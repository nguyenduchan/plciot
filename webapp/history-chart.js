'use strict';
/*
 * Biểu đồ số liệu cảm biến có lưu trên cloud (docs/HISTORY-CHARTS.md).
 *  - Đường nhỏ 24 giờ dưới mỗi số đo; chạm vào → biểu đồ lớn (kéo / chụm / lăn để phóng to).
 *  - Vẽ ngay từ số đã có trên máy (IndexedDB + số liệu trực tiếp đang nhận), chỉ hỏi server khoảng còn thiếu (/api/history/series).
 * Phần đầu (HistCore) là tính toán thuần, test bằng cloud/app/scripts/smoke-history-series.js.
 */
(function () {
  const MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;
  const STEPS = [10e3, 30e3, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 6 * HOUR, 12 * HOUR, DAY];
  /** Khoảng cách giữa hai điểm: đúng nhịp lưu của gói (planMs); khung xem rộng quá maxPts điểm thì mới gộp thưa hơn. */
  const stepFor = (span, maxPts, planMs = MIN) => [...STEPS, planMs].sort((a, b) => a - b).find((s) => s >= planMs && span / s <= maxPts) || DAY;
  function union(list) {
    const out = [];
    for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
      const last = out[out.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b); else if (b > a) out.push([a, b]);
    }
    return out;
  }
  function subtract(base, cut) {
    let out = union(base);
    for (const [a, b] of cut) out = out.flatMap(([x, y]) => (b <= x || a >= y ? [[x, y]] : [[x, Math.min(a, y)], [Math.max(b, x), y]].filter(([p, q]) => q > p)));
    return out;
  }
  /** mm = bản ghi có thêm nhỏ nhất / lớn nhất / đầu / cuối của ô (lo / hi / op / cl; null = bằng chính giá trị) — dùng cho nến. */
  const newRec = (mm = false) => (mm ? { iv: [], t: [], v: [], lo: [], hi: [], op: [], cl: [], sw: [] } : { iv: [], t: [], v: [] });
  const lower = (t, x) => { let a = 0, b = t.length; while (a < b) { const m = (a + b) >> 1; if (t[m] < x) a = m + 1; else b = m; } return a; };
  /** Số liệu server cho [from, to); chỉ đánh dấu "đã có" tới coverTo (ô đang chạy còn đổi nên lần sau hỏi lại). */
  function put(rec, from, coverTo, pts, to = coverTo) {
    const i = lower(rec.t, from), j = lower(rec.t, Math.max(to, from));
    rec.t.splice(i, j - i, ...pts.map((p) => p[0]));
    rec.v.splice(i, j - i, ...pts.map((p) => p[1]));
    if (rec.lo) for (const [k, n] of [['lo', 2], ['hi', 3], ['op', 4], ['cl', 5], ['sw', 6]]) (rec[k] ||= []).splice(i, j - i, ...pts.map((p) => p[n] ?? null));
    if (coverTo > from) rec.iv = union([...rec.iv, [from, coverTo]]);
  }
  const covered = (recs, step) => union(recs.flatMap((r) => r.iv.map(([a, b]) => [Math.ceil(a / step) * step, Math.floor(b / step) * step])));
  /** Khoảng còn phải tải: chưa có ở đúng độ dày này và cũng không dựng được từ độ dày mịn hơn. */
  const gaps = (own, finer, from, to, step) => subtract([[from, to]], covered([...own, ...finer], step));
  /** Điểm để vẽ: của đúng độ dày, ô nào chưa có thì gộp từ bản mịn hơn (hoặc số liệu trực tiếp). */
  function points(own, finer, from, to, step, mm = false) {
    const out = new Map(), rng = new Map();
    for (let i = lower(own.t, from); i < own.t.length && own.t[i] < to; i++) {
      out.set(own.t[i], own.v[i]);
      if (mm) rng.set(own.t[i], [own.lo?.[i] ?? own.v[i], own.hi?.[i] ?? own.v[i], own.op?.[i] ?? own.v[i], own.cl?.[i] ?? own.v[i], own.sw?.[i] ?? null]);
    }
    for (const r of finer) {
      const acc = new Map();
      for (let i = lower(r.t, from); i < r.t.length && r.t[i] < to; i++) {
        const b = Math.floor(r.t[i] / step) * step;
        const lo = r.lo?.[i] ?? r.v[i], hi = r.hi?.[i] ?? r.v[i], op = r.op?.[i] ?? r.v[i], cl = r.cl?.[i] ?? r.v[i];
        const sw = r.sw?.[i] ?? 0, a = acc.get(b);   // mẫu mịn đi theo thứ tự thời gian: đầu = của mẫu đầu, cuối = của mẫu cuối
        if (a) { a[0] += r.v[i]; a[1]++; if (lo < a[2]) a[2] = lo; if (hi > a[3]) a[3] = hi; if ((a[5] >= 0.5) !== (op >= 0.5)) a[6]++; a[6] += sw; a[5] = cl; } else acc.set(b, [r.v[i], 1, lo, hi, op, cl, sw]);   // sw: đổi ngay trong mẫu + đổi giữa hai mẫu liền nhau
      }
      for (const [b, [sum, n, lo, hi, op, cl, sw]] of acc) if (!out.has(b)) { out.set(b, Number((sum / n).toPrecision(7))); if (mm) rng.set(b, [lo, hi, op, cl, sw || null]); }
    }
    const list = [...out].sort((x, y) => x[0] - y[0]);
    return mm ? list.map(([t, v]) => { const r = rng.get(t); return [t, v, Math.min(r[0], v), Math.max(r[1], v), r[2], r[3], r[4]]; }) : list;   // mm: [t, v, nhỏ nhất, lớn nhất, đầu, cuối, số lần đổi 0 ↔ 1 trong ô]
  }
  /** Bỏ mọi thứ từ mốc này (gói bù đến sau) hoặc trước mốc này (server đã xoá). */
  function uncover(rec, fromTs) { rec.iv = subtract(rec.iv, [[fromTs, Infinity]]); const i = lower(rec.t, fromTs); rec.t.length = i; rec.v.length = i; if (rec.lo) for (const k of ['lo', 'hi', 'op', 'cl', 'sw']) if (rec[k]) rec[k].length = i; }
  function dropBefore(rec, ts) { rec.iv = subtract(rec.iv, [[0, ts]]); const i = lower(rec.t, ts); rec.t.splice(0, i); rec.v.splice(0, i); if (rec.lo) for (const k of ['lo', 'hi', 'op', 'cl', 'sw']) rec[k]?.splice(0, i); }

  /** Nhịp lưu của dữ liệu có tuổi `age` theo các tầng của gói: levels = [[cũ hơn (ms), nhịp (ms)], …]. */
  const planAt = (levels, age) => (levels || []).reduce((ms, [older, every]) => (age >= older ? every : ms), MIN);
  /** Khoảng cách điểm cho cả khung [from, to): theo tầng THƯA NHẤT mà khung chạm tới (phía cũ nhất), để mọi điểm cùng độ dày —
      dữ liệu mới (lưu mỗi phút) lẫn dữ liệu cũ (mỗi 10 phút / giờ) không còn trộn hai độ dày: giờ chạy, lượng dùng, cột, nến đều đúng. */
  const frameStep = (levels, now, from, to, maxPts) => stepFor(to - from, maxPts, planAt(levels, now - from));

  /* ---- Điểm bật / tắt (0..1 = tỷ lệ thời gian bật trong ô): giờ chạy, số lần đóng cắt, lần chạy dài nhất.
     pts = [t, v, nhỏ nhất, lớn nhất, đầu, cuối] (hai cột đầu là đủ); mỗi điểm giữ nguyên tới hết ô `step` hoặc tới điểm kế (chỗ thiếu số không tính). */
  const ON = 0.5, clamp01 = (v) => Math.max(0, Math.min(1, v));
  /** Các đoạn [bắt đầu, kết thúc, v, điểm] đã cắt theo khung [from, to). */
  function segments(pts, step, from, to) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = Math.max(pts[i][0], from), b = Math.min(pts[i][0] + step, i + 1 < pts.length ? pts[i + 1][0] : to, to);
      if (b > a) out.push([a, b, clamp01(pts[i][1]), pts[i]]);
    }
    return out;
  }
  /** Số lần đổi trạng thái NGAY TRONG một ô: số đếm chính xác của server (p[6], từ 18/12/2026) hoặc, dữ liệu cũ, cận dưới suy từ nhỏ nhất / lớn nhất. */
  const inCell = (p, op, cl) => (p[6] != null ? p[6] : p[2] != null && p[3] != null && p[2] < ON && p[3] >= ON ? (op !== cl ? 1 : 2) : 0);
  /** Số lần BẬT (tắt → bật) trong n lần đổi trạng thái bắt đầu từ trạng thái `on`: bắt đầu từ tắt thì lần đổi thứ 1, 3, 5… là bật. */
  const risingIn = (n, on) => (n % 2 === 0 ? n / 2 : on ? (n - 1) / 2 : (n + 1) / 2);
  /** Mỗi ô: [thời điểm đầu ô, số lần bật, số lần đổi] = đổi ở chỗ nối với ô trước (nếu liền nhau) + đổi ngay trong ô. Là số TỐI THIỂU theo nhịp báo của gateway. */
  function startsList(pts, step, from, to) {
    const out = []; let prevCl = null, prevEnd = null;
    for (const [a, b, , p] of segments(pts, step, from, to)) {
      const op = (p[4] ?? p[1]) >= ON, cl = (p[5] ?? p[1]) >= ON;
      let starts = 0, n = 0;
      if (prevCl !== null && prevEnd !== null && a - prevEnd <= step && prevCl !== op) { n++; if (op) starts++; }   // đổi ở chỗ nối: vào ô bằng trạng thái bật = một lần bật
      const inN = inCell(p, op, cl); n += inN; starts += risingIn(inN, op);
      out.push([a, starts, n]);
      prevCl = cl; prevEnd = b;
    }
    return out;
  }
  /** Số lần bật trong từng CỘT (`cols` cột đều nhau của khung). */
  function switchBars(pts, step, from, to, cols) {
    const colMs = (to - from) / cols, out = new Array(cols).fill(0);
    for (const [a, starts] of startsList(pts, step, from, to)) out[Math.min(cols - 1, Math.max(0, Math.floor((a - from) / colMs)))] += starts;
    return out;
  }
  function runStats(pts, step, from, to) {
    let on = 0, seen = 0, longest = 0, cur = 0, sw = 0, starts = 0, prevCl = null, prevEnd = null;
    for (const [, s] of startsList(pts, step, from, to)) starts += s;
    for (const [a, b, v, p] of segments(pts, step, from, to)) {
      if (prevEnd !== null && a - prevEnd > step) cur = 0;   // chỗ thiếu số cắt đoạn chạy liền
      on += v * (b - a); seen += b - a;
      if (v >= ON) { cur += b - a; if (cur > longest) longest = cur; } else cur = 0;
      const op = (p[4] ?? p[1]) >= ON, cl = (p[5] ?? p[1]) >= ON;
      if (prevCl !== null && prevEnd !== null && a - prevEnd <= step && prevCl !== op) sw++;   // đổi trạng thái giữa hai ô liền nhau
      sw += inCell(p, op, cl);
      prevCl = cl; prevEnd = b;
    }
    return { on, seen, pct: seen ? on / seen : 0, switches: sw, starts, longest };
  }
  /** Trường MÃ TRẠNG THÁI (0/1/2/3…): trung bình của các mã vô nghĩa → lấy giá trị CUỐI của ô (cl), dữ liệu cũ chưa có thì làm tròn trung bình. */
  const stateOf = (p) => Math.round(p[5] ?? p[1]);
  /** Các đoạn [bắt đầu, kết thúc, mã] theo khung [from, to); chỗ thiếu số để trống. */
  function stateSegments(pts, step, from, to) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = Math.max(pts[i][0], from), b = Math.min(pts[i][0] + step, i + 1 < pts.length ? pts[i + 1][0] : to, to);
      if (b > a) out.push([a, b, stateOf(pts[i])]);
    }
    return out;
  }
  /** Thời gian ở từng mã (giảm dần) + số lần đổi mã giữa hai ô liền nhau (cận dưới: đổi trong một ô không đếm được). */
  function stateStats(pts, step, from, to) {
    const ms = new Map(); let seen = 0, changes = 0, prev = null, prevEnd = null;
    for (const [a, b, v] of stateSegments(pts, step, from, to)) {
      ms.set(v, (ms.get(v) || 0) + (b - a)); seen += b - a;
      if (prev !== null && prevEnd !== null && a - prevEnd <= step && prev !== v) changes++;
      prev = v; prevEnd = b;
    }
    return { seen, changes, list: [...ms].map(([v, d]) => ({ v, ms: d, pct: seen ? d / seen : 0 })).sort((x, y) => y.ms - x.ms) };
  }
  /** Giờ chạy theo từng giờ (khung ≤ 2 ngày) hoặc từng ngày giờ máy: [mốc, số giờ]. */
  function runBars(pts, step, from, to) {
    const hourly = to - from <= 2 * DAY, acc = new Map();
    for (const [a, b, v] of segments(pts, step, from, to)) {
      let t = a;
      while (t < b) {
        const k = hourly ? Math.floor(t / HOUR) * HOUR : new Date(t).setHours(0, 0, 0, 0);
        const end = Math.min(b, hourly ? k + HOUR : new Date(k).setHours(24, 0, 0, 0));
        acc.set(k, (acc.get(k) || 0) + (v * (end - t)) / HOUR);
        t = end;
      }
    }
    return [...acc].sort((x, y) => x[0] - y[0]).map(([k, h]) => [k, Number(h.toFixed(3))]);
  }
  /** Đơn vị cột giờ chạy theo độ dài khung: > 2 ngày mới hiện (khung ngắn đã có dòng thời gian); ≤ 35 ngày theo ngày, ≤ 120 ngày theo tuần, dài hơn theo tháng. */
  const runUnit = (span) => (span <= 2 * DAY ? null : span <= 35 * DAY ? 'day' : span <= 120 * DAY ? 'week' : 'month');
  const runUnitAny = (span) => (span <= 2 * DAY ? 'hour' : runUnit(span));   // như runUnit nhưng khung ngắn → theo giờ (khi người dùng bật cột giờ chạy / tỷ lệ bật)
  const bucketStart = (t, unit) => { const d = new Date(t); if (unit === 'hour') { d.setMinutes(0, 0, 0); return d.getTime(); } d.setHours(0, 0, 0, 0); if (unit === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); if (unit === 'month') d.setDate(1); return d.getTime(); };   // tuần bắt đầu thứ Hai, giờ máy
  const bucketNext = (k, unit) => { if (unit === 'hour') return k + HOUR; const d = new Date(k); if (unit === 'month') d.setMonth(d.getMonth() + 1); else d.setDate(d.getDate() + (unit === 'week' ? 7 : 1)); return d.getTime(); };
  /** Giờ chạy theo ngày / tuần / tháng giờ máy, ĐỦ mọi cột của khung: [mốc đầu, giờ chạy, giờ có số liệu, giờ tối đa của cột, số lần bật]; chỗ chưa có số liệu → giờ chạy null. */
  function runBuckets(pts, step, from, to, unit) {
    const acc = new Map();
    for (const [a, b, v] of segments(pts, step, from, to)) {
      let t = a;
      while (t < b) {
        const k = bucketStart(t, unit), end = Math.min(b, bucketNext(k, unit)), cur = acc.get(k) || [0, 0];
        cur[0] += (v * (end - t)) / HOUR; cur[1] += (end - t) / HOUR; acc.set(k, cur); t = end;
      }
    }
    const st = new Map();
    for (const [a, s] of startsList(pts, step, from, to)) { const k = bucketStart(a, unit); st.set(k, (st.get(k) || 0) + s); }
    const out = [];
    for (let k = bucketStart(from, unit); k < to; k = bucketNext(k, unit)) {
      const a = acc.get(k);
      out.push([k, a ? Number(a[0].toFixed(3)) : null, a ? Number(a[1].toFixed(3)) : 0, (bucketNext(k, unit) - k) / HOUR, st.get(k) || 0]);
    }
    return out;
  }
  /** "5 giờ 12 phút", "2 ngày 3 giờ". */
  function fmtDur(ms) {
    const m = Math.round(ms / MIN);
    if (m < 60) return `${m} phút`;
    const h = Math.floor(m / 60);
    if (h >= 48) return `${Math.floor(h / 24)} ngày${h % 24 ? ` ${h % 24} giờ` : ''}`;
    return `${h} giờ${m % 60 ? ` ${m % 60} phút` : ''}`;
  }

  window.HistCore = { planAt, frameStep, stepFor, union, subtract, newRec, put, gaps, points, uncover, dropBefore, STEPS, segments, runStats, startsList, switchBars, runBars, runUnit, runUnitAny, runBuckets, bucketNext, fmtDur, stateOf, stateSegments, stateStats };
  if (!window.document) return;

  /* ------------------------------------------------------------ bộ nhớ trên máy ------------------------------------------------------------ */
  const session = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };
  function owner() {
    const t = session()?.token;
    if (!t) return '';
    try { const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return String(p.sub ?? p.uid ?? p.id ?? p.username ?? 'me'); } catch { return 'me'; }
  }
  let dbP = null;
  function idb() {
    dbP ||= new Promise((res) => {
      try {
        const r = indexedDB.open('plc-hist', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('rec');
        r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); dbP = null; }; res(r.result); };
        r.onerror = r.onblocked = () => res(null);
      } catch { res(null); }
    });
    return dbP;
  }
  const req = (r) => new Promise((res) => { r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); });
  const mem = new Map();   // khoá → bản ghi (bộ nhớ; IndexedDB hỏng / chậm thì vẫn chạy được)
  const keyOf = (gw, s, step, mm = false) => `${owner()}|${gw}|${s.child}|${s.field}|${step}${mm ? '|mm2' : ''}`;   // mm2: có thêm sw (bản mm cũ không có số lần đổi — bỏ, tải lại)
  async function loadRec(k, mm = false) {
    let r = mem.get(k);
    if (r) return r;
    const d = await idb();
    const v = d ? await Promise.race([req(d.transaction('rec').objectStore('rec').get(k)), new Promise((res) => setTimeout(res, 1500))]) : null;
    r = mem.get(k) || v || newRec(mm);
    mem.set(k, r);
    return r;
  }
  async function saveRec(k, r) {
    if (r.t.length > 20000) dropBefore(r, r.t[r.t.length - 20000]);
    const d = await idb();
    try { d?.transaction('rec', 'readwrite').objectStore('rec').put(r, k); } catch { /* đầy bộ nhớ: chỉ giữ trong RAM */ }
  }
  /** Sửa mọi bản ghi của một gateway (gói bù đến sau, server đã xoá bớt). */
  async function eachRec(gw, fn) {
    const prefix = `${owner()}|${gw}|`;
    const d = await idb();
    const keys = new Set([...mem.keys(), ...(d ? (await req(d.transaction('rec').objectStore('rec').getAllKeys())) || [] : [])].filter((k) => k.startsWith(prefix) && !k.endsWith('|meta')));
    for (const k of keys) { const r = await loadRec(k); if (fn(r) !== false) await saveRec(k, r); }
  }

  /* ------------------------------------------------------------ số liệu trực tiếp ------------------------------------------------------------ */
  const live = new Map();      // "base|child|field" → Map(phút → [tổng, số mẫu])
  const tracked = new Map();   // "base|child" → Set(field) đang có biểu đồ
  const last = new Map();      // "base|child|field" → [lúc nhận, giá trị] mới nhất
  const FRESH = 2 * MIN;       // quá lâu không có số mới: không còn là "hiện tại"
  const lastOf = (s) => last.get(`${s.base}|${s.child}|${s.field}`);
  const isFresh = (s) => Date.now() - (lastOf(s)?.[0] || 0) < FRESH;
  /** Đường luôn kết thúc ở số trực tiếp mới nhất. */
  function withLast(s, pts, from, to, step) {
    const l = lastOf(s);
    if (!l || l[0] < from || l[0] > to + MIN) return pts;
    const b = Math.floor(l[0] / step) * step;
    return [...pts.filter((p) => p[0] < b), l];
  }
  function sample(base, child, obj) {
    const fields = tracked.get(`${base}|${child}`);
    if (!fields) return;
    const m = Math.floor(Date.now() / MIN) * MIN;
    for (const f of fields) {
      const v = typeof obj[f] === 'boolean' ? Number(obj[f]) : obj[f];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const k = `${base}|${child}|${f}`;
      let map = live.get(k);
      if (!map) live.set(k, map = new Map());
      const a = map.get(m);
      if (a) { a[0] += v; a[1]++; if (v < a[2]) a[2] = v; if (v > a[3]) a[3] = v; a[5] = v; } else map.set(m, [v, 1, v, v, v, v]);
      if (map.size > 1500) map.delete(map.keys().next().value);
      last.set(k, [Date.now(), v]);
      const s = byKey.get(k);
      if (s) s.dirty = true;
    }
  }
  function liveRec(s) {
    const map = live.get(`${s.base}|${s.child}|${s.field}`);
    return map ? { iv: [], t: [...map.keys()], v: [...map.values()].map(([sum, n]) => sum / n), lo: [...map.values()].map((a) => a[2]), hi: [...map.values()].map((a) => a[3]), op: [...map.values()].map((a) => a[4]), cl: [...map.values()].map((a) => a[5]) } : newRec();
  }

  /* ------------------------------------------------------------ tải phần còn thiếu ------------------------------------------------------------ */
  const info = new Map();      // gw → { history, storeMs, levels }
  /** Số điểm trên đồ thị theo BỀ RỘNG màn: mỗi điểm cách nhau ≥ PX_PER_PT px để ngón tay rê chọn từng điểm được và đường không thành khối đặc
      (điện thoại 300 px ≈ 37 điểm, máy tính 1100 px ≈ 137). Dải đã giữ nhỏ nhất / lớn nhất của ô nên ít điểm không mất đỉnh nhọn. */
  const PX_PER_PT = 8, MIN_PTS = 32, MAX_PTS = 160;
  const ptsFor = (px) => Math.max(MIN_PTS, Math.min(MAX_PTS, Math.floor((px || 320) / PX_PER_PT)));
  const CHART_PTS = 1500;      // 24 giờ mỗi 1 phút = 1440 điểm: hiện đủ nhịp của gói
  /** Nhịp gói áp dụng cho dữ liệu có tuổi `age`. */
  const planMs = (gw, age) => planAt(info.get(gw)?.levels, age);
  const queue = new Map();     // gw → Promise: mỗi gateway hỏi lần lượt, không tải trùng
  const finerSteps = (gw, step) => [...new Set([...STEPS, ...(info.get(gw)?.levels || []).map((l) => l[1])])].filter((x) => x < step && step % x === 0).sort((a, b) => b - a);
  const recsOf = async (gw, s, step, mm = false) => ({ own: await loadRec(keyOf(gw, s, step, mm), mm), finer: await Promise.all(finerSteps(gw, step).map((x) => loadRec(keyOf(gw, s, x, mm), mm))) });
  async function read(gw, s, from, to, step, mm = false) {
    const { own, finer } = await recsOf(gw, s, step, mm);
    return points(own, [...finer, liveRec(s)], from, to, step, mm);
  }

  async function fetchRange(gw, list, since, until, step, mm = false) {
    const [site, dev] = gw.split('/');
    const metaKey = `${owner()}|${gw}|meta`;
    const meta = await loadRec(metaKey);
    const s = session();
    const q = new URLSearchParams({ site, gw: dev, step: String(step), since: String(since), until: String(until), s: JSON.stringify(list.map((x) => [x.child, x.field])) });
    if (meta.rev) q.set('rev', String(meta.rev));
    if (mm) q.set('mm', '1');
    const r = await fetch(`${s.apiBase || location.origin}/api/history/series?${q}`, { headers: { Authorization: `Bearer ${s.token}` }, cache: 'no-store' });
    if (!r.ok) throw new Error(`http_${r.status}`);
    const d = await r.json();
    if (!d.history) {
      info.set(gw, { history: false });
      await eachRec(gw, (rec) => { uncover(rec, 0); });
      return false;
    }
    info.set(gw, { history: true, storeMs: d.storeMs, levels: d.levels, newest: d.newest });
    let redo = false;
    if (d.bfFrom != null) { await eachRec(gw, (rec) => { uncover(rec, d.bfFrom); }); redo = d.bfFrom < since; }
    if (d.oldest != null) await eachRec(gw, (rec) => (rec.t[0] < d.oldest - DAY ? dropBefore(rec, d.oldest - DAY) : false));
    meta.rev = d.rev;
    await saveRec(metaKey, meta);
    // ô mới nhất còn đang được server ghi: chưa coi là "đã có"
    const settled = Math.floor((Date.now() - Math.max(2 * d.storeMs, 2 * MIN)) / d.step) * d.step;
    for (let k = 0; k < list.length; k++) {
      const key = keyOf(gw, list[k], step, mm);
      const rec = await loadRec(key, mm);
      const pts = d.t.map((b, i) => [d.since + b * d.step, d.v[k][i], d.lo?.[k]?.[i] ?? null, d.hi?.[k]?.[i] ?? null, d.op?.[k]?.[i] ?? null, d.cl?.[k]?.[i] ?? null, d.sw?.[k]?.[i] ?? null]).filter((p) => p[1] != null);
      put(rec, d.since, Math.min(d.until, settled), pts, d.until);
      await saveRec(key, rec);
    }
    return redo;
  }

  /** Bảo đảm máy có số liệu của các đường trong [from, to) ở độ dày `step`. */
  function ensure(gw, list, from, to, step, again = true, mm = false) {
    const run = async () => {
      if (!session()?.token || info.get(gw)?.history === false) return;
      const need = [];
      for (const s of list) {
        const { own, finer } = await recsOf(gw, s, step, mm);
        need.push({ s, g: gaps([own], finer, from, to, step) });
      }
      let ranges = union(need.flatMap((n) => n.g.map(([a, b]) => [a, b + 30 * step]))).map(([a, b]) => [a, Math.min(b - 30 * step, to)]);
      if (ranges.length > 3) ranges = [...ranges.slice(0, 2), [ranges[2][0], ranges[ranges.length - 1][1]]];
      let redo = false;
      for (const [a, b] of ranges) {
        const want = need.filter((n) => n.g.some(([x, y]) => x < b && y > a)).map((n) => n.s);
        const span = 1900 * step;   // giới hạn số ô một lần của server
        for (let x = a; x < b; x += span) for (let i = 0; i < want.length; i += 32) redo = (await fetchRange(gw, want.slice(i, i + 32), x, Math.min(b, x + span), step, mm)) || redo;
      }
      if (redo && again) setTimeout(() => ensure(gw, list, from, to, step, false, mm).then(changed), 0);
    };
    const p = (queue.get(gw) || Promise.resolve()).then(run);
    queue.set(gw, p.catch(() => {}));
    return p;
  }

  /* ------------------------------------------------------------ đường nhỏ trên thẻ ------------------------------------------------------------ */
  const NUMERIC = new Set(['kpi', 'gauge', 'tank', 'ring', 'sparkline', 'line', 'bar', 'toggle', 'slider', 'status', 'chip', 'state']);
  const BINARY = new Set(['toggle', 'status', 'chip']);   // bật / tắt: thang 0–1, ghi % thời gian bật
  const CHART_KIND = new Set(['sparkline', 'line', 'bar']);
  const REASK = 10 * MIN;
  const series = new Map();    // id → { id, gw, base, child, field, label, unit, title, svg, to, asked }
  const byKey = new Map();     // "base|child|field" → cùng đối tượng
  const wanted = new Set();
  let flushTimer = null;
  const changed = () => { for (const s of series.values()) s.dirty = true; redrawCards(); };
  let redrawTimer = null;
  function redrawCards() { clearTimeout(redrawTimer); redrawTimer = setTimeout(() => window.DevicesUi?.refresh(), 100); }

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v) => (v == null ? '—' : String(Number(v.toPrecision(Math.abs(v) >= 1000 ? 6 : 4))));

  /** Đường nhỏ = đúng nhịp lưu nhỏ nhất của gói (vd mỗi 1 phút) trong 24 giờ. */
  const sparkStep = (gw) => info.get(gw)?.storeMs || MIN;
  /** 24 giờ cuối cùng có số đã cũ: dữ liệu đó đã thưa theo tầng của gói, vẽ đúng độ dày thưa đó (không thì giờ chạy bị đếm thiếu). */
  const oldStep = (gw, newest) => Math.max(sparkStep(gw), planMs(gw, Date.now() - (newest - DAY)));
  /* Loại biểu đồ chuẩn theo loại số liệu; người dùng đổi được ở biểu đồ phóng to (nhớ theo từng cảm biến). */
  /* Chỉ giữ kiểu hợp với từng loại số liệu (bớt lựa chọn thừa):
       bật / tắt  → Dòng thời gian (mặc định) · Giờ chạy (cột)
       số đếm cộng dồn (kWh, m³, xung…) → Cột lượng dùng (mặc định) · Đường
       giá trị đặt (slider) → Bậc thang (đổi là nhảy)
       còn lại (nhiệt độ, điện áp, mức, áp suất…) → Đường + dải nhỏ nhất–lớn nhất (mặc định, chốt 2026-12-18: khung rộng vẫn thấy biên độ thật) · Đường · Nến */
  const COUNTER_UNIT = /^(kwh|wh|mwh|kvarh|m3|m³|xung|pulse|lần|sp)$/i;   // số đếm cộng dồn: vẽ cột lượng dùng
  const isCounter = (s) => { const q = window.PlcQIcons?.forField(s.field, s.unit, s.label, s.kind); return COUNTER_UNIT.test(s.unit || '') || q === 'count' || q === 'rain'; };
  /** MỖI LOẠI SỐ LIỆU MỘT KIỂU BIỂU ĐỒ, không có nút đổi (chốt 2026-12-18): mã trạng thái → dòng thời gian nhiều màu · bật / tắt → dòng thời gian + giờ chạy ·
      giá trị đặt → bậc thang · số đếm cộng dồn → cột lượng dùng · số đo thường → đường + dải. Mã `typesOf` giữ dạng danh sách để chỗ khác dùng chung. */
  const typesOf = (s) => (s.states ? [['timeline', 'Trạng thái']] : s.binary ? [['timeline', 'Dòng thời gian']]
    : s.kind === 'slider' ? [['step', 'Bậc thang']]
      : isCounter(s) ? [['bar', 'Cột']] : [['band', 'Đường + dải']]);
  const autoType = (s) => typesOf(s)[0][0];
  /** Bật / tắt: nhiều kiểu vẽ, người dùng ẩn / hiện từng kiểu (nhớ theo cảm biến). Mặc định: dòng thời gian + giờ chạy (khung > 2 ngày) hoặc + số lần bật (khung ngắn). */
  const LAYERS = [['tl', 'Dòng thời gian'], ['run', 'Giờ chạy'], ['duty', 'Tỷ lệ bật'], ['starts', 'Số lần bật']];
  const layerKey = (s) => `plc.chart2v.${s.id}`;
  function layersOn(s, span) {
    let saved = null; try { saved = JSON.parse(localStorage.getItem(layerKey(s))); } catch { /* */ }
    const ok = Array.isArray(saved) ? saved.filter((k) => LAYERS.some((x) => x[0] === k)) : [];
    return new Set(ok.length ? ok : ['tl', span > 2 * DAY ? 'run' : 'starts']);
  }
  /** Màu theo loại số đo (cùng bảng với ô số đo trên màn giám sát, ios-app.css .dw.vt[data-q]); bật / tắt = xanh lá; không rõ loại = màu chính. */
  const Q_COLORS = [[['temp', 'thermo', 'flame'], '#ff7a45'], [['humidity', 'drop', 'rain', 'snow'], '#32ade6'], [['level', 'flow', 'pipe', 'wave', 'pump', 'valve'], '#0a84ff'],
    [['pressure', 'ph', 'chem', 'vib'], '#af52de'], [['voltage', 'current', 'power', 'energy', 'bolt', 'light', 'bulb'], '#ff9f0a'], [['freq', 'speed', 'eff', 'leaf', 'oxygen', 'battery'], '#30c26b'], [['alarm', 'warn', 'fuel'], '#ff453a']];
  /** Dịu màu cho biểu đồ lớn (nền tối, nhìn lâu): pha 32% về xám cùng độ sáng — giữ nguyên sắc, bớt chói (như bảng màu biểu đồ của Grafana / Home Assistant). */
  function soften(hex, k = 0.32) {
    const n = parseInt(hex.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255];
    const g = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
    return `#${c.map((x) => Math.round(x * (1 - k) + g * k).toString(16).padStart(2, '0')).join('')}`;
  }
  function qColor(s) {
    if (s.binary) return soften('#30d158');
    const q = window.PlcQIcons?.forField(s.field, s.unit, s.label, s.kind);
    const c = Q_COLORS.find(([ids]) => ids.includes(q))?.[1];
    return c ? soften(c) : null;
  }
  /** Mã trạng thái do server khai (widget.states = [{ v, t, c? }]): nhãn + màu từng mã; mã lạ → "Mã N" xám. Màu theo thứ tự khai, đã pha dịu. */
  const STATE_COLORS = ['#30d158', '#0a84ff', '#ff9f0a', '#af52de', '#32ade6', '#ff7a45', '#ffd60a', '#ff453a'];
  const stateInfo = (s, v) => {
    const i = (s.states || []).findIndex((x) => Number(x.v) === v);
    if (i < 0) return { t: Number.isFinite(v) ? `Mã ${v}` : 'Mã khác', c: '#8e8e93' };
    return { t: s.states[i].t, c: /^#[0-9a-f]{6}$/i.test(s.states[i].c || '') ? soften(s.states[i].c) : soften(STATE_COLORS[i % STATE_COLORS.length]) };
  };
  const typeKey = (s) => `plc.chart2.${s.id}`;   // chart2: bỏ các lựa chọn lúc so sánh kiểu (18/12/2026) để mọi cảm biến theo mặc định mới
  const chartType = (s) => { let t = null; try { t = localStorage.getItem(typeKey(s)); } catch { /* */ } return typesOf(s).some((x) => x[0] === t) ? t : autoType(s); };
  /** Bật / tắt cần thêm nhỏ nhất / lớn nhất của ô để đếm số lần đóng cắt trong ô. */
  const wantMm = (s) => ['candle', 'band'].includes(chartType(s)) || s.binary || !!s.states;
  /** Số cộng dồn (chỉ tăng) → lượng dùng của từng ô; không phải thì giữ nguyên. */
  function usage(s, pts) {
    if (chartType(s) !== 'bar' || s.binary || !COUNTER_UNIT.test(s.unit || '') || pts.length < 3) return null;
    if (pts[pts.length - 1][1] <= pts[0][1] || pts.some((p, i) => i && p[1] < pts[i - 1][1])) return null;
    return pts.slice(1).map((p, i) => [p[0], Number((p[1] - pts[i][1]).toPrecision(7))]);
  }

  /* ---- Nến (kiểu giao dịch): mở / cao / thấp / đóng của từng khoảng, dựng từ các điểm ĐÃ LƯU. Mỗi điểm lưu có trung bình + nhỏ nhất / lớn nhất
     của ô (server ghi từ 18/12/2026; dữ liệu cũ hơn chỉ có trung bình nên nến phẳng). Thu nhỏ khung thì nến dày hơn, phóng to thì nến mịn tới đúng nhịp lưu. */
  const CANDLES = 40, MA_N = 5;
  // Khung nến theo thang cố định như Binance (1p, 5p, 15p, 1g, 4g, 1 ngày…) và ô nến canh theo mốc tròn (ngày theo giờ VN, UTC+7);
  // nến lớn = gộp nến nhỏ: mở = mở của nến đầu, đóng = đóng của nến cuối, cao = lớn nhất, thấp = nhỏ nhất.
  const M = 60000, FRAMES = [1, 3, 5, 15, 30, 60, 120, 240, 360, 720, 1440, 4320, 10080].map((m) => m * M), TZ = 7 * 3600000;
  function candlesOf(pts, from, to, fine) {
    const want = (to - from) / CANDLES;
    let ms = FRAMES.find((f) => f >= want && f >= fine && f % fine === 0);
    if (!ms) ms = Math.max(fine, Math.round(want / fine) * fine);
    const off = ms >= 1440 * M && ms % (1440 * M) === 0 ? TZ : 0;
    const out = { ms, t: [], o: [], h: [], l: [], c: [], ma: [], avg: [] }, sum = [], cnt = [];
    let key = null;
    for (const [t, v, lo, hi, op, cl] of pts) {
      if (t < from - ms) continue;
      const k = Math.floor((t + off) / ms), L = lo ?? v, H = hi ?? v;
      if (k !== key) { key = k; out.t.push(Math.min(k * ms - off + ms / 2, to - ms * 0.4)); out.o.push(op ?? v); out.h.push(H); out.l.push(L); out.c.push(cl ?? v); sum.push(v); cnt.push(1); continue; }
      const i = out.t.length - 1;
      sum[i] += v; cnt[i]++;
      if (H > out.h[i]) out.h[i] = H;
      if (L < out.l[i]) out.l[i] = L;
      out.c[i] = cl ?? v;
    }
    out.t.forEach((_, i) => out.avg.push(Number((sum[i] / cnt[i]).toPrecision(7))));
    out.c.forEach((_, i) => { out.ma.push(i + 1 < MA_N ? null : Number((out.c.slice(i + 1 - MA_N, i + 1).reduce((a, b) => a + b, 0) / MA_N).toPrecision(7))); });
    return out;
  }

  const COLS = 120;   // số cột của đường nhỏ (khung ~150–330 px)
  function thin(pts, from, to) {
    if (pts.length <= COLS * 2) return pts;
    const out = [];
    let col = -1, lo = null, hi = null, last = null;
    const push = () => { if (lo) out.push(...(lo === hi ? [lo] : lo[0] < hi[0] ? [lo, hi] : [hi, lo])); };
    for (const p of pts) {
      const c = Math.floor(((p[0] - from) / (to - from)) * COLS);
      if (c !== col) { push(); col = c; lo = hi = p; } else { if (p[1] < lo[1]) lo = p; if (p[1] > hi[1]) hi = p; }
      last = p;
    }
    push();
    if (out[out.length - 1] !== last) out.push(last);   // luôn kết thúc ở số mới nhất
    return out;
  }
  function sparkSvg(pts, from, to, type, binary) {
    let lo = binary ? 0 : Infinity, hi = binary ? 1 : -Infinity;
    for (const [, v] of pts) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const min = lo;   // số ghi dưới đường là thấp nhất THẬT, không phải đáy thang vẽ
    if (type === 'bar') lo = Math.min(0, lo);
    const flat = hi - lo < 1e-9;
    const x = (t) => (((t - from) / (to - from)) * 200).toFixed(1);
    const y = (v) => (flat ? 18 : 33 - ((v - lo) / (hi - lo)) * 30).toFixed(1);
    const g = thin(pts, from, to).map(([t, v]) => [x(t), y(v)]);
    if (type === 'bar') return { svg: `<svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true"><path class="hc-bar" d="${g.map(([a, b]) => `M${a} 36V${b}`).join('')}"/></svg>`, lo: min, hi };
    // một đường liền, nối qua cả chỗ thiếu số
    const d = g.map(([a, b], i) => (i ? (type === 'step' ? `H${a}V${b}` : `L${a} ${b}`) : `M${a} ${b}`)).join('') + (g.length === 1 ? 'h.1' : '');
    const area = type !== 'line' && g.length > 1 ? `${d}L${g[g.length - 1][0]} 36L${g[0][0]} 36Z` : '';
    return { svg: `<svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true">${area ? `<path class="hc-area" d="${area}"/>` : ''}<path d="${d}"/></svg>`, lo: min, hi };
  }
  /** Đường + dải 24 giờ (thẻ ngoài giám sát): gộp COLS cột; đường nối trung bình từng cột, dải mờ = nhỏ nhất – lớn nhất của cột.
      Cùng cách trục như biểu đồ lớn (yRange: không phóng nhiễu nhỏ). */
  function bandSvg(pts, from, to) {
    const span = to - from, cols = new Array(COLS).fill(null);
    for (const p of pts) {
      const c = Math.min(COLS - 1, Math.floor(((p[0] - from) / span) * COLS));
      if (c < 0) continue;
      const v = p[1], l = p[2] ?? v, h = p[3] ?? v, a = cols[c];
      if (!a) cols[c] = [v, 1, l, h]; else { a[0] += v; a[1]++; if (l < a[2]) a[2] = l; if (h > a[3]) a[3] = h; }
    }
    const list = cols.map((a, c) => (a ? { x: (((c + 0.5) / COLS) * 200).toFixed(1), v: a[0] / a[1], l: a[2], h: a[3] } : null)).filter(Boolean);
    let lo = Infinity, hi = -Infinity;
    for (const q of list) { if (q.l < lo) lo = q.l; if (q.h > hi) hi = q.h; }
    const [y0, y1] = yRange(lo, hi), y = (v) => (33 - ((v - y0) / (y1 - y0)) * 30).toFixed(1);
    const line = list.map((q, i) => `${i ? 'L' : 'M'}${q.x} ${y(q.v)}`).join('') + (list.length === 1 ? 'h.1' : '');
    const band = list.length > 1 ? `${list.map((q, i) => `${i ? 'L' : 'M'}${q.x} ${y(q.h)}`).join('')}${[...list].reverse().map((q) => `L${q.x} ${y(q.l)}`).join('')}Z` : '';
    return { svg: `<svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true">${band ? `<path class="hc-band" d="${band}"/>` : ''}<path d="${line}"/></svg>`, lo, hi };
  }
  /** Băng chạy / dừng 24 giờ: mỗi cột (1/COLS khung) đậm theo tỷ lệ thời gian bật; cột không có số thì để trống. */
  function timelineSvg(pts, from, to, step) {
    const span = to - from, on = new Array(COLS).fill(0), cov = new Array(COLS).fill(0);
    for (const [a, b, v] of window.HistCore.segments(pts, step, from, to)) {
      for (let c = Math.floor(((a - from) / span) * COLS); c <= Math.min(COLS - 1, Math.floor(((b - from) / span) * COLS)); c++) {
        const ov = Math.min(b, from + ((c + 1) / COLS) * span) - Math.max(a, from + (c / COLS) * span);
        if (ov > 0) { on[c] += v * ov; cov[c] += ov; }
      }
    }
    const w = 200 / COLS;
    const rects = on.map((o, c) => {
      if (cov[c] <= 0) return '';
      const f = o / cov[c];
      return `<rect x="${(c * w).toFixed(2)}" y="6" width="${(w + 0.3).toFixed(2)}" height="24"${f < 0.02 ? ' class="hc-off"' : ` fill-opacity="${(0.3 + 0.7 * f).toFixed(2)}"`}/>`;
    }).join('');
    return { svg: `<svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`, lo: 0, hi: 1 };
  }
  /** Đường nhỏ cho mã trạng thái: mỗi cột tô màu của mã chiếm nhiều thời gian nhất trong cột. */
  function stateSvg(s, pts, from, to, step) {
    const span = to - from, acc = Array.from({ length: COLS }, () => new Map());
    for (const [a, b, v] of window.HistCore.stateSegments(pts, step, from, to)) {
      for (let c = Math.floor(((a - from) / span) * COLS); c <= Math.min(COLS - 1, Math.floor(((b - from) / span) * COLS)); c++) {
        const ov = Math.min(b, from + ((c + 1) / COLS) * span) - Math.max(a, from + (c / COLS) * span);
        if (ov > 0) acc[c].set(v, (acc[c].get(v) || 0) + ov);
      }
    }
    const w = 200 / COLS;
    const rects = acc.map((m, c) => {
      if (!m.size) return '';
      const v = [...m].sort((x, y) => y[1] - x[1])[0][0];
      return `<rect x="${(c * w).toFixed(2)}" y="6" width="${(w + 0.3).toFixed(2)}" height="24" fill="${stateInfo(s, v).c}"/>`;
    }).join('');
    return `<svg viewBox="0 0 200 36" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
  }
  async function buildSpark(s) {
    let step = sparkStep(s.gw);
    const inf = info.get(s.gw);
    let to = Math.ceil(Date.now() / step) * step;
    // 24 giờ qua không có số (gateway tắt): vẽ 24 giờ cuối cùng CÓ số đã lưu, ghi rõ ngày
    const old = inf?.newest != null && inf.newest < to - DAY && !isFresh(s);
    if (old) { step = oldStep(s.gw, inf.newest); to = Math.ceil((inf.newest + 1) / step) * step; }
    const from = to - DAY;
    const pts = old ? points((await loadRec(keyOf(s.gw, s, step))), [], from, to, step) : withLast(s, await read(s.gw, s, from, to, step), from, to, step);
    let html = '';
    if (pts.length && inf?.history !== false) {
      const used = usage(s, pts);
      const type = chartType(s), st = s.binary ? window.HistCore.runStats(pts, step, from, Math.min(to, Date.now())) : null;
      const g = s.states ? { svg: stateSvg(s, pts, from, to, step), lo: 0, hi: 0 } : s.binary ? timelineSvg(pts, from, to, step) : type === 'band' ? bandSvg(used || pts, from, to) : sparkSvg(used || pts, from, to, type === 'band' ? 'line' : type, s.binary);
      const ss = s.states ? window.HistCore.stateStats(pts, step, from, Math.min(to, Date.now())) : null;
      const sum = ss ? (ss.list[0] ? `${esc(stateInfo(s, ss.list[0].v).t)} ${Math.round(ss.list[0].pct * 100)}% · đổi ${ss.changes} lần` : '—') : used ? `Dùng ${fmt(used.reduce((a, p) => a + p[1], 0))} ${esc(s.unit)}` : st ? `Chạy ${window.HistCore.fmtDur(st.on)} · ${Math.round(st.pct * 100)}%${st.starts ? ` · ${st.starts} lần bật` : ''}` : `${fmt(g.lo)} – ${fmt(g.hi)}${s.unit ? ' ' + esc(s.unit) : ''}`;
      const d = new Date(to);
      const head = old ? `24 giờ đến ${p2(d.getDate())}/${p2(d.getMonth() + 1)}` : '24 giờ';
      html = `<button type="button" class="hc-spark" data-hc="${esc(s.id)}" aria-label="Phóng to biểu đồ ${esc(s.label)}">${g.svg}<span><i>${head} · mỗi ${stepName(step)}</i></span><span><i>${sum}</i></span></button>`;
    }
    s.dirty = false; s.at = Date.now();
    if (html !== s.html) { s.html = html; redrawCards(); }
  }
  async function flush() {
    flushTimer = null;
    const byGw = new Map();
    for (const id of wanted) { const s = series.get(id); if (!byGw.has(s.gw)) byGw.set(s.gw, []); byGw.get(s.gw).push(s); }
    wanted.clear();
    for (const [gw, list] of byGw) {
      await Promise.all(list.map(buildSpark));   // vẽ ngay từ số đã có trên máy
      try {
        const load = async () => {
          const step = sparkStep(gw), to = Math.ceil(Date.now() / step) * step;
          await ensure(gw, list, to - DAY, to, step);
          const newest = info.get(gw)?.newest;
          if (newest != null && newest < to - DAY) { const ost = oldStep(gw, newest), end = Math.ceil((newest + 1) / ost) * ost; await ensure(gw, list, end - DAY, end, ost); }
          return step;
        };
        if (await load() !== sparkStep(gw)) await load();   // nhịp của gói chỉ biết sau lần hỏi đầu
      } catch (e) { list.forEach((s) => { s.asked = Date.now() - REASK + MIN; }); console.warn('history', e.message); }
      await Promise.all(list.map(buildSpark));
    }
  }
  /** devices.js gọi khi dựng một ô số liệu: trả HTML đường nhỏ (rỗng nếu gateway không lưu / chưa có số). */
  function spark(dev, w, cur, visible = true) {
    if (!dev.gw?.site || !dev.gw.device || !w.bind || w.locked || !NUMERIC.has(w.kind)) return '';
    if (!CHART_KIND.has(w.kind) && dev.widgets.some((x) => x.bind === w.bind && CHART_KIND.has(x.kind))) return '';   // đã có ô biểu đồ riêng
    const gw = `${dev.gw.site}/${dev.gw.device}`, base = dev.gw.base || '';
    const id = `${gw}/${dev.childId}/${w.bind}`;
    let s = series.get(id);
    if (!s) {
      series.set(id, s = { id, gw, base, child: dev.childId, field: w.bind, html: '', asked: 0, at: 0, dirty: true });
      byKey.set(`${base}|${dev.childId}|${w.bind}`, s);
      const k = `${base}|${dev.childId}`;
      if (!tracked.has(k)) tracked.set(k, new Set());
      tracked.get(k).add(w.bind);
    }
    Object.assign(s, { states: Array.isArray(w.states) && w.states.length ? w.states : null, cur, kind: w.kind, onText: w.onText || 'Bật', offText: w.offText || 'Tắt', binary: BINARY.has(w.kind) || (w.kind === 'kpi' && w.min != null && Number(w.min) === 0 && Number(w.max) === 1), label: w.label || w.bind, unit: w.unit || '', title: dev.title || dev.childId, low: w.low ?? null, high: w.high ?? null });
    // thẻ chưa cuộn tới: giữ chỗ, chưa đọc / tải gì
    if (!visible) return s.html || (info.get(gw)?.history === false ? '' : '<div class="hc-spark hc-wait"></div>');
    const now = Date.now();
    if (now - s.asked > REASK) { s.asked = now; wanted.add(id); flushTimer ||= setTimeout(flush, 250); }
    else if (((s.dirty && now - s.at > 5000) || now - s.at > MIN) && !s.busy) { s.busy = true; buildSpark(s).finally(() => { s.busy = false; }); }   // số trực tiếp: vẽ lại mỗi phút, không tải gì
    return s.html;
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { for (const s of series.values()) s.asked = 0; redrawCards(); } });

  /* ------------------------------------------------------------ biểu đồ lớn ------------------------------------------------------------ */
  const RANGES = [['1 giờ', HOUR], ['6 giờ', 6 * HOUR], ['24 giờ', DAY], ['7 ngày', 7 * DAY], ['30 ngày', 30 * DAY], ['1 năm', 365 * DAY]];
  const stepName = (s) => (window.PlanRanges ? window.PlanRanges.every(s / 1000) : `${s / 1000} giây`);   // cùng cách ghi với trang Gói dịch vụ
  const p2 = (n) => String(n).padStart(2, '0');
  const when = (ms) => { const d = new Date(ms); return `${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`; };
  let view = null;   // { s, from, to, el, u, step, seq }

  const css = document.createElement('style');
  css.textContent = `
.hc-spark{display:block;width:100%;min-height:0;margin:8px 0 0;padding:4px 6px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;cursor:zoom-in;text-align:left}
.hc-spark svg{display:block;width:100%;height:36px}
.hc-spark path{fill:none;stroke:var(--q,var(--acc));stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.hc-spark path.hc-bar{stroke-width:1.2;stroke-linecap:butt}
.hc-types{display:flex;gap:4px}
.hc-types button{flex:1 1 0;min-width:0;width:auto;min-height:32px;margin:0;padding:2px;font-size:12px;white-space:nowrap}
.hc-types button.sel{background:var(--hq,var(--fg));color:var(--hq-ink,var(--card))}
.hc-spark rect{fill:var(--q,var(--acc));stroke:none}
.hc-spark rect.hc-off{fill:var(--line)}
.hc-spark path.hc-band{stroke:none;fill:var(--q,var(--acc));opacity:.3}
.hc-spark path.hc-area{stroke:none;fill:var(--q,var(--acc));opacity:.16}
.hc-spark{min-width:0}
.hc-wait{height:74px;box-sizing:border-box;cursor:default}
.hc-spark span{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--mut);font-variant-numeric:tabular-nums}
.hc-spark i{font-style:normal;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hc-modal{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:#0009}
.hc-box{display:flex;flex-direction:column;gap:8px;width:min(1100px,100%);height:100%;box-sizing:border-box;background:var(--card);color:var(--fg);padding:calc(10px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom))}
@media (min-width:700px){.hc-box{height:min(680px,92vh);border-radius:14px;padding:16px}}
.hc-head{display:flex;align-items:center;gap:8px}
.hc-head h3{flex:1;margin:0;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hc-head button,.hc-tools button{width:auto;min-width:44px;min-height:40px;margin:0;padding:6px 12px}
.hc-ranges{display:flex;gap:4px}
.hc-ranges button{flex:1 1 0;min-width:0;width:auto;min-height:40px;margin:0;padding:6px 2px;font-size:12px;white-space:nowrap}
.hc-ranges button.sel{background:var(--hq,var(--fg));color:var(--hq-ink,var(--card))}
.hc-now b{color:var(--hq,inherit)}
.hc-now{display:flex;align-items:baseline;gap:8px;font-variant-numeric:tabular-nums}
.hc-now b{font-size:32px;line-height:1.1}
.hc-now small{font-size:12px;color:var(--mut)}
.hc-read{min-height:20px;font-size:13px;font-variant-numeric:tabular-nums}
.hc-read b{font-size:15px;margin-right:4px}
.hc-nav{display:flex;align-items:center;gap:6px;font-size:12px}
.hc-nav button{width:auto;min-width:40px;min-height:36px;margin:0;padding:4px 10px}
.hc-period{flex:1;text-align:center;font-variant-numeric:tabular-nums}
.hc-day{position:relative;display:flex;align-items:center;justify-content:center;width:40px;height:36px;border:1px solid var(--line);border-radius:8px;font-size:18px}
.hc-day input{position:absolute;inset:0;width:100%;height:100%;min-height:0;margin:0;padding:0;opacity:0;cursor:pointer}
.hc-plot{position:relative;flex:1;min-height:160px;overflow:hidden}
.hc-plot .u-over{touch-action:none;cursor:grab}
.hc-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;color:var(--mut)}
.hc-empty:empty{display:none}
.hc-stats{display:flex;gap:6px;font-size:12px;color:var(--mut);font-variant-numeric:tabular-nums;text-align:center}
.hc-stats span{flex:1;border:1px solid var(--line);border-radius:8px;padding:4px}
.hc-stats b{display:block;font-size:15px;color:var(--fg)}
.hc-stats small{display:block;font-size:11px}
.hc-tools{display:flex;align-items:center;gap:6px}
.hc-note{flex:1;font-size:12px;color:var(--mut)}
.hc-plan{font-size:11px;color:var(--mut)}
.hc-types[hidden]{display:none}
.hc-layers{display:flex;flex-wrap:wrap;gap:4px}.hc-layers[hidden]{display:none}
.hc-layers button{flex:0 0 auto;width:auto;min-height:30px;margin:0;padding:2px 10px;font-size:12px;white-space:nowrap;border-radius:999px;opacity:.6}
.hc-layers button[hidden]{display:none}
.hc-layers button.on{background:var(--hq,var(--fg));color:var(--hq-ink,var(--card));opacity:1}
.hc-sw{display:flex;flex-direction:column;gap:3px}.hc-sw[hidden]{display:none}
.hc-sw .hd{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--mut)}.hc-sw .hd b{color:var(--fg)}
.hc-swcols{display:flex;align-items:flex-end;gap:2px;height:64px;border-bottom:1px solid var(--line);margin-left:var(--pl,0);margin-right:var(--pr,0)}
.hc-swcols.t{display:block;position:relative;gap:0}.hc-swcols.t .c{position:absolute;top:0;bottom:0;flex:none;padding:0 1px;box-sizing:border-box}
.hc-swcols .c{flex:1 1 0;min-width:0;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;cursor:pointer;-webkit-tap-highlight-color:transparent}
.hc-swcols .c i{display:block;width:100%;min-height:0;border-radius:3px 3px 0 0;background:var(--hq,var(--acc));opacity:.85}.hc-swcols .c.sel i{opacity:1;outline:2px solid var(--fg)}
.hc-swcols .c b{font:600 10px/1 system-ui,sans-serif;color:var(--mut);margin-bottom:2px}
.hc-legend{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--mut)}.hc-legend:empty{display:none}.hc-legend i{font-style:normal;display:inline-flex;align-items:center;gap:5px}.hc-legend b{width:10px;height:10px;border-radius:3px;display:inline-block}
.hc-stats span{border-top:2px solid var(--hq,var(--line))}`;
  document.head.appendChild(css);

  function close() {
    if (!view) return;
    clearInterval(view.timer); view.u?.destroy(); view.ro?.disconnect(); view.el.remove(); view = null;
    document.removeEventListener('keydown', onKey);
  }
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  function open(id) {
    const s = series.get(id);
    if (!s || !window.uPlot) return false;
    close();
    const el = document.createElement('div');
    el.className = 'hc-modal';
    el.innerHTML = `<div class="hc-box" role="dialog" aria-modal="true" aria-label="Biểu đồ ${esc(s.label)}">
      <div class="hc-head"><h3>${esc(s.title)} · ${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</h3><button type="button" data-back-close class="close" aria-label="Đóng">✕</button></div>
      <div class="hc-ranges">${RANGES.map(([n, ms]) => `<button type="button" data-r="${ms}">${n}</button>`).join('')}</div>
      <div class="hc-now" aria-live="polite"></div>
      <div class="hc-types"${typesOf(s).length < 2 ? ' hidden' : ''}>${typesOf(s).map(([k, n]) => `<button type="button" data-t="${k}">${n}</button>`).join('')}</div>
      <div class="hc-layers"${s.binary && !s.states ? '' : ' hidden'}>${LAYERS.map(([k, n]) => `<button type="button" data-l="${k}" aria-pressed="false">${n}</button>`).join('')}</div>
      <div class="hc-read"></div>
      <div class="hc-nav"><button type="button" data-p="-1" aria-label="Khoảng trước">‹</button><span class="hc-period"></span><button type="button" data-p="1" aria-label="Khoảng sau">›</button><span class="hc-day">📅<input type="date" class="hc-date" aria-label="Xem một ngày"></span><button type="button" data-now>Bây giờ</button></div>
      <div class="hc-plot"><div class="hc-empty">Đang tải…</div></div>
      <div class="hc-sw hc-run" hidden></div>
      <div class="hc-sw hc-duty" hidden></div>
      <div class="hc-sw hc-starts" hidden></div>
      <div class="hc-sw hc-swb" hidden></div>
      <div class="hc-legend"></div>
      <div class="hc-stats"></div>
      <div class="hc-plan"></div>
      <div class="hc-tools"><span class="hc-note"></span><button type="button" data-z="2" aria-label="Thu nhỏ">−</button><button type="button" data-z="0.5" aria-label="Phóng to">+</button></div>
    </div>`;
    document.body.appendChild(el);
    const qc = qColor(s); if (qc) { const bx = el.querySelector('.hc-box'); bx.style.setProperty('--hq', qc); bx.style.setProperty('--hq-ink', '#fff'); }
    view = { s, el, from: Date.now() - DAY, to: Date.now(), seq: 0, u: null };
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('.close')) return close();
      const r = e.target.closest('[data-r]'); if (r) return show(Date.now() - Number(r.dataset.r), Date.now());
      const t = e.target.closest('[data-t]');
      if (t) {   // đổi loại biểu đồ: dựng lại, nhớ cho cảm biến này
        try { localStorage.setItem(typeKey(view.s), t.dataset.t); } catch { /* */ }
        view.u?.destroy(); view.u = null; view.s.dirty = true; view.s.at = 0;
        buildSpark(view.s);
        return show(view.from, view.to);
      }
      const l = e.target.closest('[data-l]');
      if (l) {   // ẩn / hiện một kiểu vẽ của bật / tắt; luôn còn ít nhất một kiểu
        const cur = layersOn(view.s, view.to - view.from);
        if (cur.has(l.dataset.l)) { if (cur.size > 1) cur.delete(l.dataset.l); } else cur.add(l.dataset.l);
        try { localStorage.setItem(layerKey(view.s), JSON.stringify([...cur])); } catch { /* */ }
        return paint();
      }
      const z = e.target.closest('[data-z]'); if (z) return zoom(Number(z.dataset.z), 0.5);
      const span = view.to - view.from;
      const p = e.target.closest('[data-p]'); if (p) return show(view.from + Number(p.dataset.p) * span, view.to + Number(p.dataset.p) * span);
      if (e.target.closest('[data-now]')) show(Date.now() - span, Date.now());
    });
    el.querySelector('.hc-date').addEventListener('change', (e) => {
      const from = new Date(`${e.target.value}T00:00:00`).getTime();   // giờ địa phương
      if (Number.isFinite(from) && from < Date.now()) show(from, from + DAY);
    });
    el.querySelector('.hc-date').addEventListener('click', (e) => { try { e.target.showPicker?.(); } catch { /* trình duyệt tự mở */ } });
    document.addEventListener('keydown', onKey);
    view.ro = new ResizeObserver(() => { const b = view?.el.querySelector('.hc-plot'); if (view?.u && b.clientWidth && b.clientHeight) { view.u.setSize({ width: b.clientWidth, height: b.clientHeight }); alignPanels(view); } const nt = ptsFor(b?.clientWidth); if (view?.ptsT && (nt > view.ptsT * 1.6 || nt < view.ptsT / 1.6)) paint(); });   // xoay ngang / đổi cỡ: dựng lại cho đúng số điểm
    
    view.ro.observe(el.querySelector('.hc-plot'));
    const age = Date.now() - (info.get(s.gw)?.newest || Date.now());   // số mới nhất đã cũ: mở khoảng đủ rộng để thấy
    if (age > DAY) view.from = Date.now() - (RANGES.find(([, ms]) => ms >= age * 1.2) || RANGES[RANGES.length - 1])[1];
    show(view.from, view.to);
    nowLine();
    view.timer = setInterval(tick, 1000);
    return true;
  }
  /** Giá trị HIỆN TẠI: luôn ở đầu biểu đồ phóng to, dù đang xem khoảng quá khứ. */
  function nowLine() {
    const v = view; if (!v) return;
    const l = lastOf(v.s);
    let x = v.s.cur?.();
    if (x == null || x === '') x = l ? l[1] : v.pts?.[v.pts.length - 1]?.[1];
    const text = x == null ? '—' : v.s.binary ? (Number(x) > 0 ? v.s.onText : v.s.offText) : `${typeof x === 'number' ? window.fullNum?.(x) ?? x : x}${v.s.unit ? ' ' + v.s.unit : ''}`;
    const newest = l?.[0] || info.get(v.s.gw)?.newest;
    const html = `<small>${isFresh(v.s) ? 'Hiện tại' : 'Giá trị cuối'}</small><b>${esc(text)}</b><small>${newest ? esc(when(newest).slice(0, isFresh(v.s) ? 5 : 16)) : ''}</small>`;
    const box = v.el.querySelector('.hc-now');
    if (box.innerHTML !== html) box.innerHTML = html;
  }
  /** Mỗi giây: cập nhật số hiện tại; đang xem tới "nay" thì khung giờ trôi theo số mới. */
  function tick() {
    const v = view; if (!v) return;
    nowLine();
    if (!v.follow || v.busy || !isFresh(v.s) || Date.now() - v.painted < 5000) return;
    const span = v.to - v.from;
    v.to = Date.now(); v.from = v.to - span;
    paint();
  }
  function zoom(f, at) {
    const span = view.to - view.from, next = Math.min(5 * 365 * DAY, Math.max(10 * MIN, span * f));
    const from = view.from + (span - next) * at;
    show(from, from + next);
  }
  let fetchTimer = null;
  function show(from, to) {
    if (!view) return;
    const now = Date.now();
    if (to > now) { from -= to - now; to = now; }
    view.from = from; view.to = to;
    view.follow = now - to < MIN;
    const span = to - from;
    const short = (ms) => { const d = new Date(ms); return span <= 2 * DAY ? `${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}` : `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`; };
    view.el.querySelector('.hc-period').textContent = `${short(from)} – ${now - to < MIN ? 'nay' : short(to)}`;
    view.el.querySelector('[data-p="1"]').disabled = now - to < MIN;
    view.el.querySelectorAll('[data-r]').forEach((b) => b.classList.toggle('sel', Math.abs(Number(b.dataset.r) - span) < span * 0.01 && now - to < MIN));
    paint();
    clearTimeout(fetchTimer);
    const my = ++view.seq;
    fetchTimer = setTimeout(async () => {
      if (!view || view.seq !== my) return;
      const step = view.step, v = view;
      v.loading = true; v.error = ''; paint();
      try { await ensure(v.s.gw, [v.s], Math.floor(from / step) * step, Math.ceil(to / step) * step, step, true, wantMm(v.s)); } catch { v.error = 'Không tải thêm được — đang hiện số đã lưu trên máy.'; }
      if (view === v && v.seq === my) { v.loading = false; paint(); }
    }, 200);
  }
  /** Vùng vẽ của biểu đồ chính (không tính trục Y): các cột bên dưới dùng đúng lề trái / phải này nên cùng khung thời gian, thẳng hàng theo chiều dọc. */
  const plotWidth = (v) => v.u?.over?.clientWidth || v.el.querySelector('.hc-plot')?.clientWidth || v.el.querySelector('.hc-box')?.clientWidth || 320;
  function alignPanels(v) {
    const o = v.u?.over, bx = v.el.querySelector('.hc-box'), pl = v.el.querySelector('.hc-plot');
    if (!o || !bx || !pl || !o.clientWidth || !pl.clientWidth) return;   // biểu đồ chính đang ẩn: giữ lề cũ
    const left = o.offsetLeft, right = Math.max(0, pl.clientWidth - left - o.clientWidth);
    bx.style.setProperty('--pl', `${left}px`); bx.style.setProperty('--pr', `${right}px`);
  }
  const SW_NOTE = 'Số tối thiểu theo nhịp báo của gateway: đổi nhanh hơn nhịp báo thì không thấy.';
  /** Cột theo giờ (khung ≤ 2 ngày) / ngày / tuần / tháng của điểm bật / tắt. kind: 'run' = giờ chạy · 'duty' = % thời gian bật · 'starts' = số lần bật (khung > 2 ngày; khung ngắn có cột riêng `swBars`). Chạm / rê vào cột để đọc. */
  function bucketUi(v, raw, step, from, to, kind) {
    const box = v.el.querySelector(`.hc-${kind}`); if (!box) return;
    const H = window.HistCore, D = H.fmtDur;
    if (!v.L.has(kind) || (kind === 'starts' && !H.runUnit(to - from))) { box.hidden = true; return; }
    const unit = H.runUnitAny(to - from);
    const list = H.runBuckets(raw, step, from, Math.min(to, Date.now() + HOUR), unit);
    const have = list.filter((x) => x[1] != null);
    if (list.length < 2 || !have.length) { box.hidden = true; return; }
    const name = { hour: 'giờ', day: 'ngày', week: 'tuần', month: 'tháng' }[unit];
    // giá trị của cột: run = giờ chạy · duty = 0..1 · starts = lần; null = chưa có số liệu
    const val = ([, h, seen, , n]) => (h == null ? null : kind === 'run' ? h : kind === 'duty' ? (seen ? h / seen : 0) : n);
    const vals = list.map(val), vmax = Math.max(0, ...vals.filter((x) => x != null));
    const scale = kind === 'duty' ? 1 : kind === 'run' ? Math.max(vmax, 0.25 * list[0][3]) : Math.max(vmax, 4);   // không phóng giá trị nhỏ thành cột đầy
    const pw = plotWidth(v), label = true;   // chiều rộng vùng vẽ: cột đặt theo THỜI GIAN trong cùng vùng với biểu đồ trên, mỗi cột tự quyết có đủ chỗ ghi số
    const lab = (x) => (kind === 'duty' ? `${Math.round(x * 100)}` : kind === 'starts' ? `${x}` : unit === 'hour' ? `${Math.round(x * 60)}` : `${Number(x.toFixed(1))}`);
    const fmtK = (k) => {
      const d = new Date(k), dm = d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
      if (unit === 'hour') return `${p2(d.getHours())}:00 ${dm}`;
      if (unit === 'month') return `tháng ${d.getMonth() + 1}/${d.getFullYear()}`;
      return unit === 'week' ? `tuần từ ${dm}` : d.toLocaleDateString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit' });
    };
    const sum = (i) => have.reduce((a, x) => a + x[i], 0), starts = list.reduce((a, x) => a + x[4], 0);
    const title = { run: unit === 'hour' ? 'Thời gian chạy mỗi giờ (số trên cột = phút)' : `Giờ chạy mỗi ${name}`, duty: `Tỷ lệ bật mỗi ${name} (%)`, starts: `Số lần bật mỗi ${name}` }[kind];
    const head = { run: `Trung bình <b>${esc(D((sum(1) / have.length) * HOUR))}</b>/${name}${starts ? ` · <b>≥ ${starts}</b> lần bật` : ''}`, duty: `Trung bình <b>${sum(2) ? Math.round((sum(1) / sum(2)) * 100) : 0}%</b>`, starts: `Tổng <b>≥ ${starts}</b> lần bật` }[kind];
    box.hidden = false;
    box.innerHTML = `<div class="hd"><span>${title}</span><span class="rd">${head}</span></div>
      <div class="hc-swcols t">${vals.map((x, i) => { const k = list[i][0], l = Math.max(0, (k - from) / (to - from)), r = Math.min(1, (H.bucketNext(k, unit) - from) / (to - from)); return `<span class="c" data-i="${i}" style="left:${(l * 100).toFixed(3)}%;width:${(Math.max(0, r - l) * 100).toFixed(3)}%">${label && x && (r - l) * pw >= 22 ? `<b>${lab(x)}</b>` : ''}<i style="height:${x ? Math.max(3, Math.round((x / scale) * 44)) : 0}px"${x == null ? ' hidden' : ''}></i></span>`; }).join('')}</div>`
      + ((kind === 'starts' || (kind === 'run' && !v.L.has('starts'))) && starts ? `<div class="muted" style="font-size:11px">${SW_NOTE}</div>` : '');
    const read = box.querySelector('.rd');
    const pick = (e) => {
      const c = e.target.closest?.('.c'); if (!c) return;
      box.querySelectorAll('.c.sel').forEach((x) => x.classList.remove('sel')); c.classList.add('sel');
      const [k, h, seen, cap, n] = list[Number(c.dataset.i)];
      const part = seen < cap * 0.98 ? ` <span class="muted">(có số liệu ${esc(D(seen * HOUR))}/${esc(D(cap * HOUR))})</span>` : '';
      read.innerHTML = h == null ? `${esc(fmtK(k))}: <b>chưa có số liệu</b>`
        : kind === 'run' ? `<b>${esc(D(h * HOUR))}</b>${n ? ` · ${n} lần bật` : ''} · ${esc(fmtK(k))}${part}`
          : kind === 'duty' ? `<b>${Math.round((seen ? h / seen : 0) * 100)}%</b> · bật ${esc(D(h * HOUR))} / ${esc(D(seen * HOUR))} · ${esc(fmtK(k))}`
            : `<b>${n}</b> lần bật · ${esc(fmtK(k))}${part}`;
    };
    box.querySelector('.hc-swcols').addEventListener('click', pick);
    box.querySelector('.hc-swcols').addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') pick(e); });
  }
  /** Cột "số lần bật mỗi cột" (khung ≤ 2 ngày) dưới dòng thời gian của DI / DO — cột nào cao là chỗ đóng cắt dày. Chạm / rê vào cột để đọc số và khoảng giờ. */
  function swBars(v, raw, step, from, to) {
    const box = v.el.querySelector('.hc-swb'); if (!box) return;
    if (!v.L.has('starts') || window.HistCore.runUnit(to - from)) { box.hidden = true; return; }   // khung > 2 ngày: cột số lần bật theo ngày / tuần / tháng ở `bucketUi`
    const px = plotWidth(v);
    const cols = Math.max(12, Math.min(48, Math.floor(px / 12)));   // cột ≥ ~12 px: ngón tay chạm được từng cột
    const bars = window.HistCore.switchBars(raw, step, from, to, cols), total = bars.reduce((a, b) => a + b, 0), max = Math.max(1, ...bars), colMs = (to - from) / cols;
    const label = px / cols >= 17;
    if (!total) { box.hidden = true; return; }   // không có lần bật nào: khỏi chiếm chỗ
    box.hidden = false;
    box.innerHTML = `<div class="hd"><span>Số lần bật mỗi cột (${esc(window.HistCore.fmtDur(colMs))})</span><span id="hc-swread">Tổng <b>≥ ${total}</b> lần bật</span></div>
      <div class="hc-swcols">${bars.map((n, i) => `<span class="c" data-i="${i}">${label && n ? `<b>${n}</b>` : ''}<i style="height:${n ? Math.max(3, Math.round((n / max) * 44)) : 0}px"></i></span>`).join('')}</div>`;
    const read = box.querySelector('#hc-swread');
    const pick = (e) => {
      const c = e.target.closest?.('.c'); if (!c) return;
      box.querySelectorAll('.c.sel').forEach((x) => x.classList.remove('sel')); c.classList.add('sel');
      const i = Number(c.dataset.i), a = from + i * colMs;
      read.innerHTML = `<b>${bars[i]}</b> lần bật · ${esc(when(a))}`;
    };
    box.querySelector('.hc-swcols').addEventListener('click', pick);
    box.querySelector('.hc-swcols').addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') pick(e); });
    box.insertAdjacentHTML('beforeend', `<div class="muted" style="font-size:11px">${SW_NOTE}</div>`);
  }
  async function paint() {
    const v = view; if (!v) return;
    const box = v.el.querySelector('.hc-plot');
    const span = v.to - v.from;
    const plan = planMs(v.s.gw, Date.now() - v.from), planNew = planMs(v.s.gw, Date.now() - v.to);   // plan = tầng thưa nhất của khung (phía cũ)
    const type = chartType(v.s);
    const bin = !!v.s.binary;
    v.L = bin && !v.s.states ? layersOn(v.s, span) : new Set();
    v.el.querySelectorAll('[data-l]').forEach((b) => { const on = v.L.has(b.dataset.l); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    box.style.display = bin && !v.s.states && !v.L.has('tl') ? 'none' : '';   // ẩn dòng thời gian: các kiểu còn lại vẫn vẽ
    const target = ptsFor(box.clientWidth); v.ptsT = target;
    // bật / tắt, mã trạng thái: giữ mịn (không vẽ điểm; đếm giờ chạy / đổi trạng thái đúng); còn lại theo bề rộng màn
    const step = stepFor(span, bin || v.s.states ? CHART_PTS : type === 'bar' ? 48 : target, plan);   // cột: ít mà to mới đọc được; nến: mỗi nến ~6 điểm; bật/tắt: mịn để đếm giờ chạy đúng
    v.step = step;
    v.el.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('sel', b.dataset.t === type));
    const from = v.from, to = v.to;
    v.painted = Date.now();
    const stored = await read(v.s.gw, v.s, Math.floor(from / step) * step, to, step, wantMm(v.s));
    if (view !== v || v.from !== from || v.to !== to) return;
    const raw = type === 'bar' && !bin ? stored : withLast(v.s, stored, from, to, step);
    v.cand = null;
    const used = usage(v.s, raw);
    v.tl = (bin || v.s.states) && type === 'timeline' ? { pts: raw, step } : null;   // dòng thời gian: vẽ từng đoạn theo điểm gốc
    v.runBars = bin && type === 'bar';
    const pts = used || (v.runBars ? window.HistCore.runBars(raw, step, from, to) : raw);
    const xs = [], ys = [];
    for (const p of pts) { xs.push(p[0] / 1000); ys.push(v.s.states ? window.HistCore.stateOf(p) : p[1]); }
    const inView = pts.filter((p) => p[0] >= from - step);
    v.el.querySelector('.hc-empty').textContent = inView.length ? '' : v.loading ? 'Đang tải…' : 'Chưa có số liệu trong khoảng này.';
    const unit = v.s.unit ? ` ${v.s.unit}` : '';
    v.el.querySelector('.hc-stats').textContent = '';
    if (inView.length) {
      if (v.s.states) {
        const ss = window.HistCore.stateStats(raw, step, from, to), D = window.HistCore.fmtDur;
        v.el.querySelector('.hc-stats').innerHTML = ss.list.slice(0, 4).map((x) => `<span style="border-top:2px solid ${stateInfo(v.s, x.v).c}">${esc(stateInfo(v.s, x.v).t)}<b>${esc(D(x.ms))}</b><small>${Math.round(x.pct * 100)}%</small></span>`).join('')
          + `<span>Đổi trạng thái<b>≥ ${ss.changes} lần</b><small>&nbsp;</small></span>`;
        const declared = v.s.states.map((x) => Number(x.v)), other = ss.list.filter((x) => !declared.includes(x.v));
        v.el.querySelector('.hc-legend').innerHTML = declared.map((c) => `<i><b style="background:${stateInfo(v.s, c).c}"></b>${esc(stateInfo(v.s, c).t)}</i>`).join('')
          + (other.length ? `<i><b style="background:${stateInfo(v.s, NaN).c}"></b>Mã khác (${other.length} giá trị)</i>` : '');   // mã chưa khai gộp một dòng (trường số đo khai nhầm thành mã không làm chú giải dài hàng trăm dòng)
      } else {
      const mm = type === 'candle' || type === 'band', lowOf = (p) => (mm ? p[2] ?? p[1] : p[1]), highOf = (p) => (mm ? p[3] ?? p[1] : p[1]);   // nến: nhỏ nhất / lớn nhất thật của ô
      const lo = inView.reduce((a, b) => (lowOf(b) < lowOf(a) ? b : a)), hi = inView.reduce((a, b) => (highOf(b) > highOf(a) ? b : a));
      const avg = inView.reduce((a, b) => a + b[1], 0) / inView.length;
      v.el.querySelector('.hc-stats').innerHTML = [['Thấp nhất', lowOf(lo), lo[0]], ['Trung bình', avg, null], ['Cao nhất', highOf(hi), hi[0]]]
        .map(([n, x, t]) => `<span>${n}<b>${esc(fmt(x) + unit)}</b><small>${t == null ? '&nbsp;' : esc(when(t).slice(0, 11))}</small></span>`).join('');
      if (used) v.el.querySelector('.hc-stats').insertAdjacentHTML('afterbegin', `<span>Tổng dùng<b>${esc(fmt(used.reduce((a, b) => a + b[1], 0)) + unit)}</b><small>&nbsp;</small></span>`);
      if (bin) {
        const st = window.HistCore.runStats(raw, step, from, to), D = window.HistCore.fmtDur;
        v.el.querySelector('.hc-stats').innerHTML = [
          ['Giờ chạy', D(st.on), `trong ${D(st.seen)} có số liệu`],
          ['Tỷ lệ bật', `${Math.round(st.pct * 100)}%`, '&nbsp;'],
          ['Số lần bật', `≥ ${st.starts} lần`, 'tắt → bật'],
          ['Chạy liền dài nhất', D(st.longest), '&nbsp;'],
        ].map(([n, x, t]) => `<span>${n}<b>${esc(x)}</b><small>${t}</small></span>`).join('');
      }
      }
    }
    for (const k of ['run', 'duty', 'starts']) bucketUi(v, raw, step, from, to, k);
    swBars(v, raw, step, from, to);
    v.el.querySelector('.hc-note').textContent = v.error || `${v.loading ? 'Đang tải thêm… · ' : ''}${planNew < plan ? `Khung có cả dữ liệu mới (lưu mỗi ${stepName(planNew)}) lẫn cũ (mỗi ${stepName(plan)}): vẽ đều mỗi ${stepName(step)} cho công bằng — phóng to phần gần hiện tại để thấy chi tiết hơn.` : step <= plan ? `Mỗi điểm ${stepName(step)}, đúng nhịp lưu của gói.` : `Khung rộng: mỗi điểm là trung bình ${stepName(step)} — phóng to để thấy đủ mỗi ${stepName(plan)}.`}`;
    v.el.querySelector('.hc-plan').textContent = (info.get(v.s.gw)?.levels || []).map(([, every, label]) => `${label} mỗi ${stepName(every)}`).join(' · ');
    v.pts = inView;
    readout(null);
    let data = [xs, ys];
    if (type === 'band') data = [xs, ys, pts.map((p) => p[2] ?? p[1]), pts.map((p) => p[3] ?? p[1])];
    v.band = type === 'band';
    if (type === 'band') v.el.querySelector('.hc-note').textContent = v.error || `${v.loading ? 'Đang tải thêm… · ' : ''}Đường = trung bình mỗi ${stepName(step)}; dải mờ = nhỏ nhất – lớn nhất trong ô (dữ liệu từ 18/12/2026; trước đó dải trùng đường).`;
    if (type === 'candle') {
      const c = candlesOf(pts, from, to, step);
      v.cand = c;
      data = [c.t.map((t) => t / 1000), c.o, c.h, c.l, c.c, c.ma, c.avg];
      v.el.querySelector('.hc-note').textContent = v.error || `${v.loading ? 'Đang tải thêm… · ' : ''}Mỗi nến ${stepName(c.ms)}${c.ms <= step ? ' (bằng nhịp lưu: nến phẳng)' : ''} · đường tím nối trung bình từng nến · nến xanh dương = đóng ≥ mở, cam = giảm · đường vàng = trung bình ${MA_N} nến.`;
    }
    if (!v.u) v.u = plot(box, data, type);
    else v.u.setData(data, false);
    v.u.setScale('x', { min: from / 1000, max: to / 1000 });
    alignPanels(v);
  }
  function readout(i) {
    const v = view; if (!v) return;
    const unit = v.s.unit ? ` ${v.s.unit}` : '';
    const d = v.u?.data;
    if (v.cand && d && i != null && d[4]?.[i] != null) {
      const f = (x) => esc(fmt(x)), up = d[4][i] >= d[1][i], pct = d[1][i] ? ((d[4][i] - d[1][i]) / Math.abs(d[1][i])) * 100 : 0;
      v.el.querySelector('.hc-read').innerHTML = `<span class="muted">Mở</span> <b>${f(d[1][i])}</b> <span class="muted">Cao</span> <b>${f(d[2][i])}</b> <span class="muted">Thấp</span> <b>${f(d[3][i])}</b> <span class="muted">Đóng</span> <b style="color:${up ? '#2563eb' : '#f97316'}">${f(d[4][i])} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)</b> <span class="muted">TB</span> <b>${f(d[6][i])}</b>${unit ? ` <span class="muted">${esc(unit.trim())}</span>` : ''} <span class="muted">· ${esc(when(d[0][i] * 1000 - v.cand.ms / 2))}</span>`;
      return;
    }
    let t = null, y = null;
    if (i != null && d && d[1][i] != null) { t = d[0][i] * 1000; y = d[1][i]; }
    if (v.band && t != null && d[2]?.[i] != null) { v.el.querySelector('.hc-read').innerHTML = `<b>${esc(fmt(y) + unit)}</b> <span class="muted">trung bình · thấp nhất</span> <b>${esc(fmt(d[2][i]))}</b> <span class="muted">cao nhất</span> <b>${esc(fmt(d[3][i]))}</b> <span class="muted">· ${esc(when(t))}</span>`; return; }
    const D = window.HistCore.fmtDur;
    const text = v.s.states ? stateInfo(v.s, y).t : v.tl ? (y >= 0.98 ? v.s.onText : y < 0.02 ? v.s.offText : `${v.s.onText} ${Math.round(y * 100)}%`) : v.runBars ? `chạy ${D(y * HOUR)}` : fmt(y) + unit;
    v.el.querySelector('.hc-read').innerHTML = t == null ? '' : `<b>${esc(text)}</b> <span class="muted">· ${esc(when(t))}</span>`;
  }
  function plot(box, data, type) {
    const css2 = getComputedStyle(document.documentElement);
    const color = (n) => css2.getPropertyValue(n).trim() || '#888';
    const ac = qColor(view.s) || color('--acc');
    const axis = { stroke: color('--mut'), grid: { stroke: color('--line'), width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    const xLabels = (u, ticks) => {
      const span = u.scales.x.max - u.scales.x.min;
      return ticks.map((s) => { const d = new Date(s * 1000); return span <= 2 * 86400 ? `${p2(d.getHours())}:${p2(d.getMinutes())}` : span <= 120 * 86400 ? `${p2(d.getDate())}/${p2(d.getMonth() + 1)}` : `${p2(d.getMonth() + 1)}/${d.getFullYear()}`; });
    };
    const u = new window.uPlot({
      width: box.clientWidth || 320, height: box.clientHeight || 260,
      legend: { show: false },
      cursor: { y: false, drag: { x: false, y: false }, points: { size: 9 } },
      scales: { x: { time: true }, y: { range: (_u, lo, hi) => (type === 'timeline' ? [0, 1] : lo != null && (type === 'bar' || view?.s.binary) ? [Math.min(0, lo), view?.s.binary && type !== 'bar' ? 1.1 : hi + (Math.abs(hi - Math.min(0, lo)) * 0.08 || 1)] : lo == null ? [0, 1] : yRange(lo, hi)) } },
      axes: [{ ...axis, values: xLabels, space: 70 }, { ...axis, size: 52, show: type !== 'timeline' }],
      bands: type === 'band' ? [{ series: [3, 2], fill: alpha(ac, '22') }] : undefined,
      series: type === 'timeline' ? [{}, { paths: () => null, points: { show: false } }] : type === 'band' ? [{}, { stroke: ac, width: 1.75, points: { show: true, size: 4, filter: alone } }, ...[0, 1].map(() => ({ stroke: alpha(ac, '66'), width: 1, points: { show: false } }))] : type === 'candle' ? [{}, ...['Mở', 'Cao', 'Thấp', 'Đóng'].map((label) => ({ label, paths: () => null, points: { show: false } })), { label: 'MA', stroke: '#f5a524', width: 1.5, points: { show: false } }, { label: 'TB', paths: () => null, points: { show: false } }] : [{}, { stroke: ac, width: type === 'bar' ? 1 : 1.75, points: { show: type !== 'bar', size: 4, filter: alone },
        paths: { bar: () => window.uPlot.paths.bars({ size: [0.7, 40], align: 1 }), step: () => window.uPlot.paths.stepped({ align: 1 }) }[type]?.(),
        fill: type === 'line' ? undefined : type === 'bar' ? `${ac}a0` : (x) => area(x, ac) }],
      hooks: { setCursor: [(x) => readout(x.cursor.idx)], draw: type === 'candle' ? [drawCandles, limits] : type === 'timeline' ? [drawTimeline] : [limits] },
    }, data, box);
    gestures(u);
    return u;
  }
  /** Vẽ nến: thân xanh khi đóng >= mở, đỏ khi giảm; râu từ thấp tới cao; vạch giá hiện tại kéo ngang. */
  function drawCandles(u) {
    const c = view?.cand; if (!c || !c.t.length) return;
    const g = u.ctx, b = u.bbox, r = window.devicePixelRatio || 1;
    const xs = u.scales.x, pxPerMs = b.width / ((xs.max - xs.min) * 1000);
    const w = Math.max(2 * r, Math.min(c.ms * pxPerMs * 0.7, 28 * r));
    const Y = (v) => u.valToPos(v, 'y', true);
    g.save(); g.beginPath(); g.rect(b.left, b.top, b.width, b.height); g.clip();
    g.lineWidth = Math.max(1, r);
    for (let i = 0; i < c.t.length; i++) {
      const x = u.valToPos(c.t[i] / 1000, 'x', true);
      const o = Y(c.o[i]), cl = Y(c.c[i]), hi = Y(c.h[i]), lo = Y(c.l[i]);
      const flat = c.o[i] === c.c[i] && c.h[i] === c.l[i];
      g.strokeStyle = g.fillStyle = flat ? '#8e8e93' : c.c[i] >= c.o[i] ? '#2563eb' : '#f97316';
      g.beginPath(); g.moveTo(x, hi); g.lineTo(x, lo); g.stroke();
      if (flat) { g.beginPath(); g.moveTo(x - w / 2, o); g.lineTo(x + w / 2, o); g.stroke(); }
      else g.fillRect(x - w / 2, Math.min(o, cl), w, Math.max(Math.abs(cl - o), r));
    }
    // đường liền nối trung bình của từng nến (vẽ SAU nến để không bị thân nến che)
    g.strokeStyle = g.fillStyle = '#a855f7'; g.lineWidth = Math.max(1.5, 1.5 * r); g.lineJoin = 'round';
    g.beginPath();
    c.avg.forEach((v, i) => { const x = u.valToPos(c.t[i] / 1000, 'x', true), y = Y(v); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    g.stroke();
    for (let i = 0; i < c.avg.length; i++) { g.beginPath(); g.arc(u.valToPos(c.t[i] / 1000, 'x', true), Y(c.avg[i]), 2 * r, 0, 6.2832); g.fill(); }
    g.lineWidth = Math.max(1, r);
    // nhãn giá cao nhất / thấp nhất của cả khung (như Binance)
    let iH = 0, iL = 0;
    c.t.forEach((_, i) => { if (c.h[i] > c.h[iH]) iH = i; if (c.l[i] < c.l[iL]) iL = i; });
    if (c.h[iH] !== c.l[iL]) {
      g.font = `${11 * r}px system-ui`; g.fillStyle = '#8e8e93';
      for (const [i, v, top] of [[iH, c.h[iH], true], [iL, c.l[iL], false]]) {
        const x = u.valToPos(c.t[i] / 1000, 'x', true), text = `${top ? 'Cao' : 'Thấp'} ${fmt(v)}`, tw = g.measureText(text).width;
        const right = x + tw + 8 * r < b.left + b.width;
        g.textAlign = right ? 'left' : 'right'; g.textBaseline = top ? 'bottom' : 'top';
        g.fillText(text, right ? x + 6 * r : x - 6 * r, Y(v) + (top ? -2 * r : 2 * r));
      }
    }
    const last = c.c[c.c.length - 1], y = Y(last);
    g.strokeStyle = g.fillStyle = '#8e8e93'; g.setLineDash([3 * r, 3 * r]);
    g.beginPath(); g.moveTo(b.left, y); g.lineTo(b.left + b.width, y); g.stroke(); g.setLineDash([]);
    const label = fmt(last); g.font = `${11 * r}px system-ui`; const tw = g.measureText(label).width + 8 * r;
    g.fillRect(b.left + b.width - tw, y - 8 * r, tw, 16 * r);
    g.fillStyle = '#fff'; g.textAlign = 'right'; g.textBaseline = 'middle'; g.fillText(label, b.left + b.width - 4 * r, y);
    g.restore();
  }
  /** Dòng thời gian bật / tắt: một băng ngang; đoạn bật tô màu chính (đậm theo tỷ lệ bật của ô), đoạn tắt xám, chỗ không có số để trống. */
  function drawTimeline(u) {
    const tl = view?.tl; if (!tl) return;
    const g = u.ctx, b = u.bbox, r = window.devicePixelRatio || 1;
    const css2 = getComputedStyle(document.documentElement);
    const acc = qColor(view.s) || css2.getPropertyValue('--acc').trim() || '#2563eb', off = css2.getPropertyValue('--line').trim() || '#ccc';
    const h = Math.min(b.height * 0.6, 64 * r), top = b.top + (b.height - h) / 2;
    const X = (t) => u.valToPos(t / 1000, 'x', true);
    g.save(); g.beginPath(); g.rect(b.left, b.top, b.width, b.height); g.clip();
    if (view.s.states) {
      for (const [a, e, v] of window.HistCore.stateSegments(tl.pts, tl.step, view.from, view.to)) {
        g.fillStyle = stateInfo(view.s, v).c; g.fillRect(X(a), top, Math.max(X(e) - X(a), 1), h);
      }
      g.restore(); return;
    }
    for (const [a, e, v] of window.HistCore.segments(tl.pts, tl.step, view.from, view.to)) {
      const x1 = X(a), x2 = X(e);
      g.globalAlpha = v < 0.02 ? 1 : 0.3 + 0.7 * v;
      g.fillStyle = v < 0.02 ? off : acc;
      g.fillRect(x1, top, Math.max(x2 - x1, 1), h);
    }
    g.restore();
  }
  /** Trục Y cho đường: chừa 8% hai đầu và KHÔNG phóng nhiễu nhỏ thành dao động lớn — khung nhìn tối thiểu 2% độ lớn của số đo
      (điện áp 203 V dao động 0,1 V thì đường gần phẳng ở mọi khung, thay vì kín chiều cao ở khung 1 giờ mà phẳng ở khung 1 tháng). */
  function yRange(lo, hi) {
    const min = Math.max(0.02 * Math.max(Math.abs(lo), Math.abs(hi)), 1e-9);
    if (hi - lo < min) { const mid = (lo + hi) / 2; return [mid - min / 2, mid + min / 2]; }
    return [lo - (hi - lo) * 0.08, hi + (hi - lo) * 0.08];
  }
  /** Thêm độ trong suốt cho màu #rrggbb; màu dạng khác thì giữ nguyên. */
  const alpha = (c, a) => (/^#[0-9a-f]{6}$/i.test(c) ? `${c}${a}` : c);
  /** Chỉ chấm điểm khi cả khung có đúng một điểm (không nối được thành đường). */
  const alone = (u, si) => u.data[si].flatMap((y, i, ys) => (y != null && ys[i - 1] == null && ys[i + 1] == null ? [i] : []));
  /** Nền nhạt dần dưới đường. */
  function area(u, c) {
    if (!/^#[0-9a-f]{6}$/i.test(c) || !u.bbox.height) return 'transparent';
    const g = u.ctx.createLinearGradient(0, u.bbox.top, 0, u.bbox.top + u.bbox.height);
    g.addColorStop(0, `${c}40`); g.addColorStop(1, `${c}00`);
    return g;
  }
  /** Vạch ngưỡng thấp / cao đã đặt cho cảm biến (nét đứt + chữ). */
  function limits(u) {
    const g = u.ctx, b = u.bbox, r = window.devicePixelRatio || 1;
    for (const [value, name, c] of [[view?.s.low, 'Ngưỡng thấp', '#d99a00'], [view?.s.high, 'Ngưỡng cao', '#e0364a']]) {
      if (value == null || !(value >= u.scales.y.min && value <= u.scales.y.max)) continue;
      const y = u.valToPos(Number(value), 'y', true);
      g.save(); g.strokeStyle = g.fillStyle = c; g.lineWidth = r; g.setLineDash([6 * r, 4 * r]);
      g.beginPath(); g.moveTo(b.left, y); g.lineTo(b.left + b.width, y); g.stroke();
      g.font = `${11 * r}px system-ui`; g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillText(`${name} ${value}`, b.left + b.width - 2 * r, y - 2 * r); g.restore();
    }
  }
  /** Một ngón: kéo để xem quá khứ. Hai ngón / lăn chuột: phóng to. Chạm đúp: về khoảng trước đó 24 giờ. */
  function gestures(u) {
    const o = u.over;
    const ptr = new Map();
    let start = null, lastTap = 0, moved = false;
    const xAt = (e) => e.clientX - o.getBoundingClientRect().left;
    const begin = () => {
      const p = [...ptr.values()];
      start = p.length ? { from: view.from, to: view.to, x: p.length > 1 ? (p[0] + p[1]) / 2 : p[0], d: p.length > 1 ? Math.abs(p[0] - p[1]) : 0 } : null;
    };
    o.addEventListener('pointerdown', (e) => { try { o.setPointerCapture(e.pointerId); } catch { /* */ } if (!ptr.size) moved = false; ptr.set(e.pointerId, xAt(e)); begin(); u.setCursor({ left: xAt(e), top: 10 }); });
    o.addEventListener('pointermove', (e) => {
      if (!ptr.has(e.pointerId)) return;
      ptr.set(e.pointerId, xAt(e));
      const p = [...ptr.values()], w = o.clientWidth || 1, span = start.to - start.from;
      const x = p.length > 1 ? (p[0] + p[1]) / 2 : p[0];
      const f = p.length > 1 && start.d > 10 ? start.d / Math.max(10, Math.abs(p[0] - p[1])) : 1;
      if (!moved && f === 1 && Math.abs(x - start.x) < 6) return;
      moved = true;
      const next = Math.min(5 * 365 * DAY, Math.max(10 * MIN, span * f));
      const anchor = start.from + (start.x / w) * span;
      const from = anchor - (x / w) * next;
      show(from, from + next);
    });
    const end = (e) => {
      if (!ptr.delete(e.pointerId)) return;
      begin();
      if (ptr.size || moved) return;
      if (e.type === 'pointerup' && Date.now() - lastTap < 350) show(Date.now() - DAY, Date.now());
      lastTap = Date.now();
    };
    o.addEventListener('pointerup', end);
    o.addEventListener('pointercancel', end);
    o.addEventListener('wheel', (e) => { e.preventDefault(); zoom(e.deltaY > 0 ? 1.3 : 1 / 1.3, xAt(e) / (o.clientWidth || 1)); }, { passive: false });
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('.hc-spark');
    if (b) { e.preventDefault(); open(b.dataset.hc); }
  });

  /** Đăng xuất: xoá số liệu đã lưu trên máy. */
  async function clear() {
    mem.clear(); live.clear(); info.clear(); close();
    const d = await idb(); d?.close(); dbP = null;
    try { indexedDB.deleteDatabase('plc-hist'); } catch { /* */ }
  }

  window.HistChart = { spark, sample, open, close, clear, current: () => (view ? view.s.id : ''), has: (id) => series.has(id) };
}());
