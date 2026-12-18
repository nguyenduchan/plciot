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
  const newRec = (mm = false) => (mm ? { iv: [], t: [], v: [], lo: [], hi: [], op: [], cl: [] } : { iv: [], t: [], v: [] });
  const lower = (t, x) => { let a = 0, b = t.length; while (a < b) { const m = (a + b) >> 1; if (t[m] < x) a = m + 1; else b = m; } return a; };
  /** Số liệu server cho [from, to); chỉ đánh dấu "đã có" tới coverTo (ô đang chạy còn đổi nên lần sau hỏi lại). */
  function put(rec, from, coverTo, pts, to = coverTo) {
    const i = lower(rec.t, from), j = lower(rec.t, Math.max(to, from));
    rec.t.splice(i, j - i, ...pts.map((p) => p[0]));
    rec.v.splice(i, j - i, ...pts.map((p) => p[1]));
    if (rec.lo) for (const [k, n] of [['lo', 2], ['hi', 3], ['op', 4], ['cl', 5]]) (rec[k] ||= []).splice(i, j - i, ...pts.map((p) => p[n] ?? null));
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
      if (mm) rng.set(own.t[i], [own.lo?.[i] ?? own.v[i], own.hi?.[i] ?? own.v[i], own.op?.[i] ?? own.v[i], own.cl?.[i] ?? own.v[i]]);
    }
    for (const r of finer) {
      const acc = new Map();
      for (let i = lower(r.t, from); i < r.t.length && r.t[i] < to; i++) {
        const b = Math.floor(r.t[i] / step) * step;
        const lo = r.lo?.[i] ?? r.v[i], hi = r.hi?.[i] ?? r.v[i], op = r.op?.[i] ?? r.v[i], cl = r.cl?.[i] ?? r.v[i];
        const a = acc.get(b);   // mẫu mịn đi theo thứ tự thời gian: đầu = của mẫu đầu, cuối = của mẫu cuối
        if (a) { a[0] += r.v[i]; a[1]++; if (lo < a[2]) a[2] = lo; if (hi > a[3]) a[3] = hi; a[5] = cl; } else acc.set(b, [r.v[i], 1, lo, hi, op, cl]);
      }
      for (const [b, [sum, n, lo, hi, op, cl]] of acc) if (!out.has(b)) { out.set(b, Number((sum / n).toPrecision(7))); if (mm) rng.set(b, [lo, hi, op, cl]); }
    }
    const list = [...out].sort((x, y) => x[0] - y[0]);
    return mm ? list.map(([t, v]) => { const r = rng.get(t); return [t, v, Math.min(r[0], v), Math.max(r[1], v), r[2], r[3]]; }) : list;   // mm: [t, v, nhỏ nhất, lớn nhất, đầu, cuối]
  }
  /** Bỏ mọi thứ từ mốc này (gói bù đến sau) hoặc trước mốc này (server đã xoá). */
  function uncover(rec, fromTs) { rec.iv = subtract(rec.iv, [[fromTs, Infinity]]); const i = lower(rec.t, fromTs); rec.t.length = i; rec.v.length = i; if (rec.lo) for (const k of ['lo', 'hi', 'op', 'cl']) if (rec[k]) rec[k].length = i; }
  function dropBefore(rec, ts) { rec.iv = subtract(rec.iv, [[0, ts]]); const i = lower(rec.t, ts); rec.t.splice(0, i); rec.v.splice(0, i); if (rec.lo) for (const k of ['lo', 'hi', 'op', 'cl']) rec[k]?.splice(0, i); }

  window.HistCore = { stepFor, union, subtract, newRec, put, gaps, points, uncover, dropBefore, STEPS };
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
  const keyOf = (gw, s, step, mm = false) => `${owner()}|${gw}|${s.child}|${s.field}|${step}${mm ? '|mm' : ''}`;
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
  const CHART_PTS = 1500;      // 24 giờ mỗi 1 phút = 1440 điểm: hiện đủ nhịp của gói
  /** Nhịp gói áp dụng cho dữ liệu có tuổi `age`. */
  const planMs = (gw, age) => (info.get(gw)?.levels || []).reduce((ms, [older, every]) => (age >= older ? every : ms), MIN);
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
      const pts = d.t.map((b, i) => [d.since + b * d.step, d.v[k][i], d.lo?.[k]?.[i] ?? null, d.hi?.[k]?.[i] ?? null, d.op?.[k]?.[i] ?? null, d.cl?.[k]?.[i] ?? null]).filter((p) => p[1] != null);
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
  const NUMERIC = new Set(['kpi', 'gauge', 'tank', 'ring', 'sparkline', 'line', 'bar', 'toggle', 'slider', 'status', 'chip']);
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
  /* Loại biểu đồ chuẩn theo loại số liệu; người dùng đổi được ở biểu đồ phóng to (nhớ theo từng cảm biến). */
  const TYPES = [['line', 'Đường'], ['smooth', 'Mượt'], ['area', 'Miền'], ['bar', 'Cột'], ['step', 'Bậc thang'], ['candle', 'Nến']];
  const COUNTER_UNIT = /^(kwh|wh|mwh|kvarh|m3|m³|xung|pulse|lần|sp)$/i;   // số đếm cộng dồn: vẽ cột lượng dùng
  function autoType(s) {
    if (s.binary || s.kind === 'slider') return 'step';                  // bật/tắt, giá trị đặt: đổi là nhảy bậc
    const q = window.PlcQIcons?.forField(s.field, s.unit, s.label, s.kind);
    if (COUNTER_UNIT.test(s.unit || '') || q === 'count' || q === 'rain') return 'bar';
    if (s.kind === 'tank' || q === 'level' || q === 'fuel') return 'area';   // mức chứa: tô từ đáy
    if (q === 'temp' || q === 'thermo' || q === 'humidity') return 'smooth'; // đại lượng biến thiên chậm
    return 'line';
  }
  const typeKey = (s) => `plc.chart.${s.id}`;
  const chartType = (s) => { let t = null; try { t = localStorage.getItem(typeKey(s)); } catch { /* */ } return TYPES.some((x) => x[0] === t) ? t : autoType(s); };
  /** Số cộng dồn (chỉ tăng) → lượng dùng của từng ô; không phải thì giữ nguyên. */
  function usage(s, pts) {
    if (chartType(s) !== 'bar' || !COUNTER_UNIT.test(s.unit || '') || pts.length < 3) return null;
    if (pts[pts.length - 1][1] <= pts[0][1] || pts.some((p, i) => i && p[1] < pts[i - 1][1])) return null;
    return pts.slice(1).map((p, i) => [p[0], Number((p[1] - pts[i][1]).toPrecision(7))]);
  }

  /* ---- Nến (kiểu giao dịch): mở / cao / thấp / đóng của từng khoảng, dựng từ các điểm ĐÃ LƯU. Mỗi điểm lưu có trung bình + nhỏ nhất / lớn nhất
     của ô (server ghi từ 18/12/2026; dữ liệu cũ hơn chỉ có trung bình nên nến phẳng). Thu nhỏ khung thì nến dày hơn, phóng to thì nến mịn tới đúng nhịp lưu. */
  const CANDLES = 40, MA_N = 5;
  function candlesOf(pts, from, to, fine) {
    const ms = Math.max(fine, Math.round((to - from) / CANDLES / fine) * fine);
    const out = { ms, t: [], o: [], h: [], l: [], c: [], ma: [], avg: [] }, sum = [], cnt = [];
    let key = null;
    for (const [t, v, lo, hi, op, cl] of pts) {
      if (t < from - ms) continue;
      const k = Math.floor(t / ms), L = lo ?? v, H = hi ?? v;
      if (k !== key) { key = k; out.t.push(Math.min(k * ms + ms / 2, to - ms * 0.4)); out.o.push(op ?? v); out.h.push(H); out.l.push(L); out.c.push(cl ?? v); sum.push(v); cnt.push(1); continue; }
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
    if (type === 'bar' || type === 'area') lo = Math.min(0, lo);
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
  async function buildSpark(s) {
    const step = sparkStep(s.gw), inf = info.get(s.gw);
    let to = Math.ceil(Date.now() / step) * step;
    // 24 giờ qua không có số (gateway tắt): vẽ 24 giờ cuối cùng CÓ số đã lưu, ghi rõ ngày
    const old = inf?.newest != null && inf.newest < to - DAY && !isFresh(s);
    if (old) to = Math.ceil((inf.newest + 1) / step) * step;
    const from = to - DAY;
    const pts = old ? points((await loadRec(keyOf(s.gw, s, step))), [], from, to, step) : withLast(s, await read(s.gw, s, from, to, step), from, to, step);
    let html = '';
    if (pts.length && inf?.history !== false) {
      const used = usage(s, pts);
      const g = sparkSvg(used || pts, from, to, chartType(s), s.binary);
      const sum = used ? `Dùng ${fmt(used.reduce((a, p) => a + p[1], 0))} ${esc(s.unit)}` : s.binary ? `Bật ${Math.round((pts.reduce((a, p) => a + Math.min(1, p[1]), 0) / pts.length) * 100)}% thời gian` : `${fmt(g.lo)} – ${fmt(g.hi)}${s.unit ? ' ' + esc(s.unit) : ''}`;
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
          if (newest != null && newest < to - DAY) { const end = Math.ceil((newest + 1) / step) * step; await ensure(gw, list, end - DAY, end, step); }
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
    Object.assign(s, { cur, kind: w.kind, onText: w.onText || 'Bật', offText: w.offText || 'Tắt', binary: BINARY.has(w.kind) || (w.kind === 'kpi' && w.min != null && Number(w.min) === 0 && Number(w.max) === 1), label: w.label || w.bind, unit: w.unit || '', title: dev.title || dev.childId, low: w.low ?? null, high: w.high ?? null });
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
.hc-types button.sel{background:var(--fg);color:var(--card)}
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
.hc-ranges button.sel{background:var(--fg);color:var(--card)}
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
.hc-plan{font-size:11px;color:var(--mut)}`;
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
      <div class="hc-types">${TYPES.filter(([k]) => !s.binary || k === 'step' || k === 'bar').map(([k, n]) => `<button type="button" data-t="${k}">${n}</button>`).join('')}</div>
      <div class="hc-read"></div>
      <div class="hc-nav"><button type="button" data-p="-1" aria-label="Khoảng trước">‹</button><span class="hc-period"></span><button type="button" data-p="1" aria-label="Khoảng sau">›</button><span class="hc-day">📅<input type="date" class="hc-date" aria-label="Xem một ngày"></span><button type="button" data-now>Bây giờ</button></div>
      <div class="hc-plot"><div class="hc-empty">Đang tải…</div></div>
      <div class="hc-stats"></div>
      <div class="hc-plan"></div>
      <div class="hc-tools"><span class="hc-note"></span><button type="button" data-z="2" aria-label="Thu nhỏ">−</button><button type="button" data-z="0.5" aria-label="Phóng to">+</button></div>
    </div>`;
    document.body.appendChild(el);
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
    view.ro = new ResizeObserver(() => { const b = view?.el.querySelector('.hc-plot'); if (view?.u && b.clientWidth && b.clientHeight) view.u.setSize({ width: b.clientWidth, height: b.clientHeight }); });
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
      try { await ensure(v.s.gw, [v.s], Math.floor(from / step) * step, Math.ceil(to / step) * step, step, true, chartType(v.s) === 'candle'); } catch { v.error = 'Không tải thêm được — đang hiện số đã lưu trên máy.'; }
      if (view === v && v.seq === my) { v.loading = false; paint(); }
    }, 200);
  }
  async function paint() {
    const v = view; if (!v) return;
    const box = v.el.querySelector('.hc-plot');
    const span = v.to - v.from;
    const plan = planMs(v.s.gw, Date.now() - v.to);
    const type = chartType(v.s);
    const step = stepFor(span, type === 'bar' ? 48 : type === 'candle' ? CANDLES * 6 : CHART_PTS, plan);   // cột: ít mà to mới đọc được; nến: mỗi nến ~6 điểm
    v.step = step;
    v.el.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('sel', b.dataset.t === type));
    const from = v.from, to = v.to;
    v.painted = Date.now();
    const stored = await read(v.s.gw, v.s, Math.floor(from / step) * step, to, step, type === 'candle');
    if (view !== v || v.from !== from || v.to !== to) return;
    const raw = type === 'bar' ? stored : withLast(v.s, stored, from, to, step);
    v.cand = null;
    const used = usage(v.s, raw);
    const pts = used || raw;
    const xs = [], ys = [];
    for (const [t, y] of pts) { xs.push(t / 1000); ys.push(y); }
    const inView = pts.filter((p) => p[0] >= from - step);
    v.el.querySelector('.hc-empty').textContent = inView.length ? '' : v.loading ? 'Đang tải…' : 'Chưa có số liệu trong khoảng này.';
    const unit = v.s.unit ? ` ${v.s.unit}` : '';
    v.el.querySelector('.hc-stats').textContent = '';
    if (inView.length) {
      const lowOf = (p) => (type === 'candle' ? p[2] ?? p[1] : p[1]), highOf = (p) => (type === 'candle' ? p[3] ?? p[1] : p[1]);   // nến: nhỏ nhất / lớn nhất thật của ô
      const lo = inView.reduce((a, b) => (lowOf(b) < lowOf(a) ? b : a)), hi = inView.reduce((a, b) => (highOf(b) > highOf(a) ? b : a));
      const avg = inView.reduce((a, b) => a + b[1], 0) / inView.length;
      v.el.querySelector('.hc-stats').innerHTML = [['Thấp nhất', lowOf(lo), lo[0]], ['Trung bình', avg, null], ['Cao nhất', highOf(hi), hi[0]]]
        .map(([n, x, t]) => `<span>${n}<b>${esc(fmt(x) + unit)}</b><small>${t == null ? '&nbsp;' : esc(when(t).slice(0, 11))}</small></span>`).join('');
      if (used) v.el.querySelector('.hc-stats').insertAdjacentHTML('afterbegin', `<span>Tổng dùng<b>${esc(fmt(used.reduce((a, b) => a + b[1], 0)) + unit)}</b><small>&nbsp;</small></span>`);
      if (v.s.binary) v.el.querySelector('.hc-stats').innerHTML = `<span>Tỷ lệ bật<b>${Math.round(Math.min(1, avg) * 100)}%</b><small>trong khung đang xem</small></span>`;
    }
    v.el.querySelector('.hc-note').textContent = v.error || `${v.loading ? 'Đang tải thêm… · ' : ''}${step <= plan ? `Mỗi điểm ${stepName(step)}, đúng nhịp lưu của gói.` : `Khung rộng: mỗi điểm là trung bình ${stepName(step)} — phóng to để thấy đủ mỗi ${stepName(plan)}.`}`;
    v.el.querySelector('.hc-plan').textContent = (info.get(v.s.gw)?.levels || []).map(([, every, label]) => `${label} mỗi ${stepName(every)}`).join(' · ');
    v.pts = inView;
    readout(null);
    let data = [xs, ys];
    if (type === 'candle') {
      const c = candlesOf(pts, from, to, step);
      v.cand = c;
      data = [c.t.map((t) => t / 1000), c.o, c.h, c.l, c.c, c.ma, c.avg];
      v.el.querySelector('.hc-note').textContent = v.error || `${v.loading ? 'Đang tải thêm… · ' : ''}Mỗi nến ${stepName(c.ms)}${c.ms <= step ? ' (bằng nhịp lưu: nến phẳng)' : ''} · đường xanh nối trung bình từng nến · đường vàng = trung bình ${MA_N} nến.`;
    }
    if (!v.u) v.u = plot(box, data, type);
    else v.u.setData(data, false);
    v.u.setScale('x', { min: from / 1000, max: to / 1000 });
  }
  function readout(i) {
    const v = view; if (!v) return;
    const unit = v.s.unit ? ` ${v.s.unit}` : '';
    const d = v.u?.data;
    if (v.cand && d && i != null && d[4]?.[i] != null) {
      const f = (x) => esc(fmt(x)), up = d[4][i] >= d[1][i], pct = d[1][i] ? ((d[4][i] - d[1][i]) / Math.abs(d[1][i])) * 100 : 0;
      v.el.querySelector('.hc-read').innerHTML = `<span class="muted">Mở</span> <b>${f(d[1][i])}</b> <span class="muted">Cao</span> <b>${f(d[2][i])}</b> <span class="muted">Thấp</span> <b>${f(d[3][i])}</b> <span class="muted">Đóng</span> <b style="color:${up ? '#16a34a' : '#dc2626'}">${f(d[4][i])} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)</b> <span class="muted">TB</span> <b>${f(d[6][i])}</b>${unit ? ` <span class="muted">${esc(unit.trim())}</span>` : ''} <span class="muted">· ${esc(when(d[0][i] * 1000 - v.cand.ms / 2))}</span>`;
      return;
    }
    let t = null, y = null;
    if (i != null && d && d[1][i] != null) { t = d[0][i] * 1000; y = d[1][i]; }
    v.el.querySelector('.hc-read').innerHTML = t == null ? '' : `<b>${esc(fmt(y) + unit)}</b> <span class="muted">· ${esc(when(t))}</span>`;
  }
  function plot(box, data, type) {
    const css2 = getComputedStyle(document.documentElement);
    const color = (n) => css2.getPropertyValue(n).trim() || '#888';
    const axis = { stroke: color('--mut'), grid: { stroke: color('--line'), width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    const xLabels = (u, ticks) => {
      const span = u.scales.x.max - u.scales.x.min;
      return ticks.map((s) => { const d = new Date(s * 1000); return span <= 2 * 86400 ? `${p2(d.getHours())}:${p2(d.getMinutes())}` : span <= 120 * 86400 ? `${p2(d.getDate())}/${p2(d.getMonth() + 1)}` : `${p2(d.getMonth() + 1)}/${d.getFullYear()}`; });
    };
    const u = new window.uPlot({
      width: box.clientWidth || 320, height: box.clientHeight || 260,
      legend: { show: false },
      cursor: { y: false, drag: { x: false, y: false }, points: { size: 9 } },
      scales: { x: { time: true }, y: { range: (_u, lo, hi) => (lo != null && (type === 'bar' || type === 'area' || view?.s.binary) ? [Math.min(0, lo), view?.s.binary ? 1.1 : hi + (Math.abs(hi - Math.min(0, lo)) * 0.08 || 1)] : lo == null ? [0, 1] : lo === hi ? [lo - (Math.abs(lo) * 0.05 || 1), hi + (Math.abs(hi) * 0.05 || 1)] : [lo - (hi - lo) * 0.08, hi + (hi - lo) * 0.08]) } },
      axes: [{ ...axis, values: xLabels, space: 70 }, { ...axis, size: 52 }],
      series: type === 'candle' ? [{}, ...['Mở', 'Cao', 'Thấp', 'Đóng'].map((label) => ({ label, paths: () => null, points: { show: false } })), { label: 'MA', stroke: '#f5a524', width: 1.5, points: { show: false } }, { label: 'TB', paths: () => null, points: { show: false } }] : [{}, { stroke: color('--acc'), width: type === 'bar' ? 1 : 2, points: { show: type !== 'bar', size: 4, filter: alone },
        paths: { bar: () => window.uPlot.paths.bars({ size: [0.7, 40], align: 1 }), step: () => window.uPlot.paths.stepped({ align: 1 }), smooth: () => window.uPlot.paths.spline() }[type]?.(),
        fill: type === 'line' ? undefined : type === 'bar' ? `${color('--acc')}b0` : (x) => area(x, color('--acc')) }],
      hooks: { setCursor: [(x) => readout(x.cursor.idx)], draw: type === 'candle' ? [drawCandles, limits] : [limits] },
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
      g.strokeStyle = g.fillStyle = flat ? '#8e8e93' : c.c[i] >= c.o[i] ? '#16a34a' : '#dc2626';
      g.beginPath(); g.moveTo(x, hi); g.lineTo(x, lo); g.stroke();
      if (flat) { g.beginPath(); g.moveTo(x - w / 2, o); g.lineTo(x + w / 2, o); g.stroke(); }
      else g.fillRect(x - w / 2, Math.min(o, cl), w, Math.max(Math.abs(cl - o), r));
    }
    // đường liền nối trung bình của từng nến (vẽ SAU nến để không bị thân nến che)
    g.strokeStyle = g.fillStyle = '#4aa3ff'; g.lineWidth = Math.max(1.5, 1.5 * r); g.lineJoin = 'round';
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
