'use strict';
/**
 * Tab "🧩 Giao diện": chỉ có nút "＋ Thêm logic"; mỗi hàng thêm vào là MỘT mục logic của một đầu ra, chọn loại ngay trên hàng:
 *   Điều khiển (BẬT khi / TẮT khi…) → mã Berry + testcase (nút "Tạo script từ giao diện"; tab "📜 Berry script" chỉ có mã);
 *   Luật firmware (chỉ cho bật khi, liên động, tự tắt, hẹn giờ, mất mạng…) → text DSL gửi đề xuất như trước.
 * Cài đặt của chủ trạm và hẹn giờ do FIRMWARE thực hiện; board cho script nhường đầu ra đang chạy tự động, hoặc đang trong giờ hẹn.
 * Các hàng script được cất ở dòng "# rows:{…}" để mở lại sửa tiếp. Testcase tự sinh chỉ kiểm mã đúng với các hàng, KHÔNG kiểm đúng ý muốn.
 * Cuối file có LGRowsGen (sinh mã, không đụng DOM).
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const host = $('#lg-ui');
  const ownerBox = $('#lg-owner');
  if (!host || !ownerBox || !$('#sc-src') || !window.LG) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const NUM = /^-?\d+(\.\d+)?$/;
  const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
  const kind = (s) => (/^di[1-8]$/.test(s) ? 'di' : /^do[1-8]$/.test(s) ? 'do' : s === 'time' || s === 'day' || s === 'net' ? s : 'val');
  const OPS = {
    di: [['1', 'đang đóng'], ['0', 'đang hở']],
    do: [['1', 'đang bật'], ['0', 'đang tắt']],
    val: [['gt', '> lớn hơn'], ['ge', '≥ từ … trở lên'], ['lt', '< nhỏ hơn'], ['le', '≤ từ … trở xuống'], ['eq', '= bằng'], ['ne', '≠ khác'], ['in', 'trong khoảng'], ['out', 'ngoài khoảng'], ['lost', 'mất số liệu']],
    time: [['in', 'trong khung'], ['out', 'ngoài khung']],
    day: [['in', 'là'], ['out', 'không phải']],
    net: [['lost', 'mất kết nối'], ['ok', 'đang kết nối']],
  };
  const DAYS = [['12345', 'thứ 2 – thứ 6'], ['67', 'thứ 7, chủ nhật'], ['1', 'thứ 2'], ['2', 'thứ 3'], ['3', 'thứ 4'], ['4', 'thứ 5'], ['5', 'thứ 6'], ['6', 'thứ 7'], ['7', 'chủ nhật']];
  const mkCond = (s, j) => {
    const k = kind(s);
    return { j: j || 'and', s, op: OPS[k][0][0], a: k === 'time' ? '06:00' : k === 'day' ? '12345' : '', b: k === 'time' ? '18:00' : '', h: '' };
  };
  const mkRule = (out) => ({ out, on: [], off: [], els: 'off', lost: 'off', von: '1', voff: '0' });

  let M = [];            // luật chạy bằng script (NẾU – THÌ)
  let owner = [];        // hẹn giờ / cài đặt của chủ trạm đang chạy: [{id, timer:[], user}]
  let fields = null;     // bảng thiết bị board báo
  let gwKey = '';
  let lastGen = null;    // mã vừa tạo từ giao diện
  let sample = true;     // ô script đang là mẫu
  let autoNote = '';
  let baseline = null;   // text luật firmware lúc nạp: khác đi mới hiện phần gửi đề xuất
  const opened = new Set(); // hàng đã thêm nhưng còn để trống / đang ở giá trị mặc định: "đầu_ra|loại"

  /* ---------- tên hiển thị ---------- */
  const names = () => window.LG?.names?.() || {};
  const label = (s) => {
    const n = names();
    if (kind(s) === 'di') return n.di?.[s.slice(2)] || '';
    if (kind(s) === 'do') return n.do?.[s.slice(2)] || '';
    return n.f?.[s] || n.out?.[s] || '';
  };
  const nameOf = (s) => {
    const k = kind(s);
    if (k === 'time') return 'giờ';
    if (k === 'day') return 'hôm nay';
    if (k === 'net') return 'mạng';
    const code = k === 'val' ? s : s.toUpperCase();
    return label(s) ? `${code} (${label(s)})` : code;
  };
  const valueKeys = () => {
    if (fields?.length) return fields.map((f) => f.Key);
    const v = window.LG?.info?.()?.values || {};
    return Object.entries(v).flatMap(([d, f]) => Object.keys(f || {}).map((k) => `${d}.${k}`));
  };
  const writable = () => (fields || []).filter((f) => f.W && !f.Local).map((f) => f.Key);
  const targets = () => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `do${n}`).concat(writable());
  const phrase = (c) => {
    const k = kind(c.s);
    const op = (OPS[k].find((o) => o[0] === c.op) || ['', ''])[1];
    let t;
    if (k === 'val') t = c.op === 'lost' ? `${nameOf(c.s)} mất số liệu` : c.op === 'in' || c.op === 'out' ? `${nameOf(c.s)} ${op} ${c.a} – ${c.b}` : `${nameOf(c.s)} ${op.split(' ')[0]} ${c.a}`;
    else if (k === 'time') t = `giờ ${op} ${c.a} – ${c.b}`;
    else if (k === 'day') t = `hôm nay ${op} ${(DAYS.find((d) => d[0] === c.a) || ['', c.a])[1]}`;
    else t = `${nameOf(c.s)} ${op}`;
    return Number(c.h) > 0 ? `${t} liên tục ${c.h} giây` : t;
  };
  const sentence = (list) => list.map((c, i) => `${i ? (c.j === 'or' ? ' HOẶC ' : ' VÀ ') : ''}${phrase(c)}`).join('');
  const ruleText = (r) => {
    const isDo = kind(r.out) === 'do';
    const parts = [];
    if (r.on.length) parts.push(`${isDo ? 'BẬT' : `ghi ${r.von}`} khi ${sentence(r.on)}`);
    if (r.off.length) parts.push(`${isDo ? 'TẮT' : `ghi ${r.voff}`} khi ${sentence(r.off)}`);
    parts.push(r.els === 'off' ? `còn lại ${isDo ? 'TẮT' : `ghi ${r.voff}`}` : 'còn lại giữ nguyên');
    return `${nameOf(r.out)}: ${parts.join('; ')}.`;
  };

  /* ---------- kiểm hàng ---------- */
  function problem() {
    for (const r of M) {
      const who = nameOf(r.out);
      if (!r.on.length && !r.off.length) return `${who}: chưa có điều kiện nào`;
      if (kind(r.out) === 'val') {
        if (!NUM.test(r.von) || !NUM.test(r.voff)) return `${who}: giá trị ghi phải là số`;
        const f = (fields || []).find((x) => x.Key === r.out);
        for (const v of [r.von, r.voff]) if (f && ((f.Min != null && Number(v) < f.Min) || (f.Max != null && Number(v) > f.Max))) return `${who}: ${v} ngoài giới hạn ${f.Min ?? ''}..${f.Max ?? ''} đã đặt cho thiết bị`;
      }
      for (const c of [...r.on, ...r.off]) {
        const k = kind(c.s);
        if (c.h !== '' && !(NUM.test(c.h) && Number(c.h) >= 0 && Number(c.h) <= 3600)) return `${who}: "liên tục" từ 0 đến 3600 giây`;
        if (k === 'time' && !(TIME.test(c.a) && TIME.test(c.b))) return `${who}: giờ viết dạng 06:30`;
        if (k === 'val' && c.op !== 'lost' && !NUM.test(c.a)) return `${who}: chưa nhập số cho ${nameOf(c.s)}`;
        if (k === 'val' && (c.op === 'in' || c.op === 'out') && !(NUM.test(c.b) && Number(c.a) <= Number(c.b))) return `${who}: khoảng của ${nameOf(c.s)} cần hai số, số trước nhỏ hơn`;
      }
    }
    return '';
  }

  /* ---------- phần firmware thực hiện ---------- */
  const outName = (id) => (/^do[1-8]$/.test(id) ? nameOf(id) : id);
  const dur = (sec) => (sec % 3600 === 0 ? `${sec / 3600} giờ` : sec % 60 === 0 ? `${sec / 60} phút` : `${sec} giây`);
  const dayText = (t) => (t.Date ? `một lần ${t.Date}` : !t.Days?.length ? 'mỗi ngày' : t.Days.map((d) => (d === 7 ? 'CN' : `T${d + 1}`)).join(', '));
  const timerOwner = (t) => `${[t.On && `bật ${t.On}`, t.Off && `tắt ${t.Off}`].filter(Boolean).join(', ')} (${dayText(t)})`;
  const userText = (u) => {
    const out = [];
    if (u?.Mode === 'level') out.push(`tự động theo ${u.Field}: bật tại ${u.On}, tắt tại ${u.Off}`);
    if (u?.Mode === 'cycle') out.push(`tự động chu kỳ: chạy ${dur(u.OnSec)}, nghỉ ${dur(u.OffSec)}`);
    if (u?.MaxOnSec) out.push(`tự tắt sau ${dur(u.MaxOnSec)}`);
    return out;
  };
  const ownerParts = (o) => [...(o.timer.length ? [`hẹn giờ ${o.timer.map(timerOwner).join('; ')}${o.user?.Mode ? ' — đang tự động nên hẹn giờ không chạy' : ''}`] : []), ...userText(o.user)];
  const formOuts = () => window.LG?.model?.()?.outs || [];
  /** Khi nào board cho script nhường đầu ra này: 'auto' = suốt lúc chủ trạm cho chạy tự động, 'timer' = trong giờ hẹn, '' = không. */
  function yields(id) {
    const w = owner.find((x) => x.id === id);
    if (w?.user?.Mode) return 'auto';
    if (w?.timer.length || formOuts().find((x) => x.id === id)?.timers.some((t) => t.on || t.off)) return 'timer';
    return '';
  }
  const YIELD_WARN = {
    auto: 'đang được chủ trạm cho chạy tự động: board cho script nhường đầu ra này, phần script sẽ không tác động.',
    timer: 'có hẹn giờ: trong giờ hẹn board làm theo hẹn giờ, ngoài giờ hẹn script điều khiển.',
  };
  const YIELD_NOTE = { auto: ' -> script nhường', timer: ' -> script nhường trong giờ hẹn', '': '' };
  /** Chú thích trong script: mọi thứ trên giao diện mà firmware thực hiện. */
  function firmwareNotes() {
    const form = formOuts();
    const ids = [...new Set([...form.map((o) => o.id), ...owner.map((o) => o.id)])];
    const lines = [];
    for (const id of ids) {
      const o = form.find((x) => x.id === id);
      const parts = [];
      if (o?.need.length) parts.push(`chỉ cho bật khi ${o.need.map((x) => (x.t === 'di' ? `di${x.n}=${x.is}` : `${x.field}${x.op}${x.val}`)).join(', ')}${o.hold ? ' (mất điều kiện thì tắt)' : ''}`);
      if (String(o?.block || '').trim()) parts.push(`liên động ${o.block}`);
      if (String(o?.maxon || '').trim()) parts.push(`tự tắt sau ${o.maxon}`);
      const timers = (o?.timers || []).filter((t) => t.on || t.off);
      if (timers.length) parts.push(`hẹn giờ ${timers.map((t) => `${[t.on && `bật ${t.on}`, t.off && `tắt ${t.off}`].filter(Boolean).join(', ')} (${t.date || t.days || 'mỗi ngày'})`).join('; ')}`);
      if (o?.off?.mode && o.off.mode !== 'hold') parts.push(`mất mạng: ${window.LG.MODE_VN[o.off.mode] || o.off.mode}`);
      const w = owner.find((x) => x.id === id);
      if (w?.user) parts.push(`chủ trạm đặt ${userText(w.user).join(', ')}`);
      else if (w?.timer.length && !timers.length) parts.push(`hẹn giờ đang chạy ${w.timer.map(timerOwner).join('; ')}`);
      if (parts.length) lines.push(`#  ${id}: ${parts.join('; ')}${YIELD_NOTE[yields(id)]}`.replace(/[\r\n]+/g, ' '));
    }
    return lines.length ? ['# Firmware thực hiện (script không thay đổi được):', ...lines] : [];
  }
  const generate = () => window.LGRowsGen(M, sentence, firmwareNotes());

  function drawOwner() {
    const list = owner.map((o) => ({ id: o.id, parts: ownerParts(o) })).filter((o) => o.parts.length);
    ownerBox.innerHTML = list.length
      ? `<b>👤 Hẹn giờ / tự động đang chạy trên gateway</b> <span class="help">firmware thực hiện, chủ trạm sửa bằng nút ⏰</span><ul>${list.map((o) => `<li><b>${esc(outName(o.id))}</b>: ${esc(o.parts.join(' · '))}</li>`).join('')}</ul>`
      : '';
  }

  /* ---------- hàng logic: mỗi thứ là một hàng, không có hàng cố định ---------- */
  const SCRIPT_TYPES = [['on', 'BẬT khi'], ['off', 'TẮT khi'], ['else', 'Không điều kiện nào đúng'], ['nodata', 'Khi mất số liệu / giờ']];
  const FW_TYPES = [['need', 'Chỉ cho bật khi'], ['block', 'Liên động (không bật cùng)'], ['maxon', 'Tự tắt sau'], ['timer', 'Hẹn giờ'], ['offline', 'Khi mất mạng'], ['allow', 'Chủ trạm được tự đặt'], ['tz', 'Múi giờ']];
  const isScript = (t) => SCRIPT_TYPES.some((x) => x[0] === t);
  const model = () => window.LG.model();
  const fw = (id) => model().outs.find((o) => o.id === id);
  const fwMake = (id) => fw(id) || model().outs[model().outs.push({ id, need: [], hold: false, block: '', maxon: '', timers: [], off: null, allow: '' }) - 1];
  const rule = (id) => M.find((r) => r.out === id);
  const ruleMake = (id) => rule(id) || M[M.push(mkRule(id)) - 1];
  const offBase = (mode, wait) => ({ wait: wait || '', mode, from: '', to: '', target: '', invert: false, field: '', dir: '<=', on: '', off: '', age: '', onT: '', offT: '' });
  const fwOutIds = () => [...Object.keys(names().do || {}).map((c) => `do${c}`), ...Object.keys(names().out || {})];
  const allOuts = () => [...new Set([...targets(), ...fwOutIds(), ...model().outs.map((o) => o.id), ...M.map((r) => r.out)])];

  function rows() {
    const out = [];
    for (const id of allOuts()) {
      const r = rule(id); const o = fw(id);
      const push = (type, i) => out.push({ type, out: id, i });
      if (r) {
        r.on.forEach((c, i) => push('on', i));
        r.off.forEach((c, i) => push('off', i));
        if (r.els === 'keep' || opened.has(`${id}|else`)) push('else');
        if (r.lost === 'skip' || opened.has(`${id}|nodata`)) push('nodata');
      }
      if (o) {
        o.need.forEach((c, i) => push('need', i));
        if (String(o.block || '').trim() || opened.has(`${id}|block`)) push('block');
        if (String(o.maxon || '').trim() || opened.has(`${id}|maxon`)) push('maxon');
        o.timers.forEach((t, i) => push('timer', i));
        if (o.off) push('offline');
        if (String(o.allow || '').trim() || opened.has(`${id}|allow`)) push('allow');
      }
    }
    if (String(model().tz) !== '7' || opened.has('|tz')) out.push({ type: 'tz', out: '' });
    return out;
  }
  /** Đầu ra không còn hàng nào thì bỏ khỏi chương trình / script. */
  function tidy() {
    M = M.filter((r) => r.on.length || r.off.length || r.els === 'keep' || r.lost === 'skip' || opened.has(`${r.out}|else`) || opened.has(`${r.out}|nodata`));
    const m = model();
    m.outs = m.outs.filter((o) => o.need.length || o.timers.length || o.off || [o.block, o.maxon, o.allow].some((x) => String(x || '').trim()) || ['block', 'maxon', 'allow'].some((k) => opened.has(`${o.id}|${k}`)));
  }
  /** Bỏ một hàng, trả lại dữ liệu của nó (để chuyển sang đầu ra / loại khác). */
  function take(it) {
    const r = rule(it.out); const o = fw(it.out);
    opened.delete(`${it.out}|${it.type}`);
    if (it.type === 'on' || it.type === 'off') return r[it.type].splice(it.i, 1)[0];
    if (it.type === 'else') { r.els = 'off'; return null; }
    if (it.type === 'nodata') { r.lost = 'off'; return null; }
    if (it.type === 'need') { const c = o.need.splice(it.i, 1)[0]; if (!o.need.length) o.hold = false; return c; }
    if (it.type === 'timer') return o.timers.splice(it.i, 1)[0];
    if (it.type === 'tz') { model().tz = '7'; return null; }
    if (it.type === 'offline') { const x = o.off; o.off = null; return x; }
    if (it.type === 'allow') delete o.draft;
    const v = o[it.type]; o[it.type] = ''; return v;
  }
  function add(type, id, data) {
    if (type === 'on' || type === 'off') { ruleMake(id)[type].push(data || mkCond('di1')); return; }
    if (type === 'else') { ruleMake(id).els = 'keep'; opened.add(`${id}|else`); return; }
    if (type === 'nodata') { ruleMake(id).lost = 'skip'; opened.add(`${id}|nodata`); return; }
    if (type === 'tz') { opened.add('|tz'); return; }
    const o = fwMake(id);
    if (type === 'need') o.need.push(data || { t: 'di', n: '1', is: '1' });
    else if (type === 'timer') o.timers.push(data || { on: '06:00', off: '06:30', days: '', date: '' });
    else if (type === 'offline') o.off = o.off || data || offBase('off');
    else { opened.add(`${id}|${type}`); if (type === 'allow') delete o.draft; o[type] = data || o[type] || { block: '', maxon: '30m', allow: 'cycle' }[type]; }
  }

  /* ---------- hiển thị ---------- */
  const box = document.createElement('div');
  box.className = 'rw';
  const opts = (items, val) => items.map(([v, t]) => `<option value="${esc(v)}"${String(v) === String(val) ? ' selected' : ''}>${esc(t)}</option>`).join('');
  const sel = (f, val, items, label, cls) => `<select data-f="${f}"${cls ? ` class="${cls}"` : ''} aria-label="${label}">${opts(items, val)}</select>`;
  const mini = (t, html) => `<label class="rw-mini">${t}${html}</label>`;
  // Chỉ số được gõ; giờ / ngày / đơn vị / giá trị còn lại đều chọn (tránh gõ sai cú pháp).
  const numIn = (f, val, ph) => `<input type="number" step="any" data-f="${f}" value="${esc(val)}" placeholder="${esc(ph)}" aria-label="${esc(ph)}" inputmode="decimal">`;
  const hm = (v) => (/^\d:\d\d$/.test(v) ? `0${v}` : v || '');
  const timeIn = (f, val, label) => `<input type="time" data-f="${f}" value="${esc(hm(val))}" aria-label="${esc(label)}">`;
  const dateIn = (f, val, label) => `<input type="date" data-f="${f}" value="${esc(val || '')}" aria-label="${esc(label)}">`;
  const UNITS = [['s', 'giây'], ['m', 'phút'], ['h', 'giờ'], ['d', 'ngày']];
  const durIn = (key, val, label, unit) => {
    const m = /^(\d+(?:\.\d+)?)([smhd])?$/i.exec(String(val || '').trim());
    return `<span class="rw-dur" data-k="${key}"><input type="number" min="0" step="any" data-f="dn" value="${m ? m[1] : ''}" aria-label="${esc(label)}" inputmode="decimal">${sel('du', m ? (m[2] || 's').toLowerCase() : unit, UNITS, `${label}: đơn vị`)}</span>`;
  };
  const durText = (el) => {
    const w = el.closest('.rw-dur'); const n = w.querySelector('input').value.trim();
    return n === '' ? '' : `${n}${w.querySelector('select').value}`;
  };
  const WEEK = [['t2', 'T2'], ['t3', 'T3'], ['t4', 'T4'], ['t5', 'T5'], ['t6', 'T6'], ['t7', 'T7'], ['cn', 'CN']];
  const daySet = (text) => {
    const set = new Set(); const ids = WEEK.map((d) => d[0]);
    for (const part of String(text || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean)) {
      const [a, b] = part.split('-'); const ia = ids.indexOf(a); const ib = b === undefined ? ia : ids.indexOf(b);
      if (ia < 0 || ib < 0) continue;
      for (let i = ia; ; i = (i + 1) % 7) { set.add(ids[i]); if (i === ib) break; }
    }
    return set;
  };
  const dayBoxes = (text) => {
    const on = daySet(text);
    return `<span class="rw-days">Thứ (không chọn = mỗi ngày):${WEEK.map(([v, t]) => `<label class="lg-chk"><input type="checkbox" data-f="day" value="${v}"${on.has(v) ? ' checked' : ''}> ${t}</label>`).join('')}</span>`;
  };
  /** "allow …" ⇄ các ô chọn. Dòng ngưỡng chưa đủ (thiếu giá trị / số) giữ trong bản nháp, chưa ghi vào chương trình. */
  const allowParts = (o) => {
    if (!o.draft) {
      const parts = String(o.allow || '').split(',').map((x) => x.trim()).filter(Boolean);
      o.draft = {
        cycle: parts.some((x) => /^cycle$/i.test(x)),
        levels: parts.map((x) => /^level\s+(\S+)\s+(-?[\d.]+)\.\.(-?[\d.]+)$/i.exec(x)).filter(Boolean).map((m) => ({ f: m[1], min: m[2], max: m[3] })),
      };
    }
    return o.draft;
  };
  const allowText = (d) => [...d.levels.filter((l) => l.f && NUM.test(l.min) && NUM.test(l.max)).map((l) => `level ${l.f} ${l.min}..${l.max}`), ...(d.cycle ? ['cycle'] : [])].join(', ');
  function allowHtml(o) {
    const d = allowParts(o);
    const lines = d.levels.map((l, i) => `<span class="rw-lvl" data-l="${i}">Theo ngưỡng của <select data-f="lf" aria-label="Giá trị">${srcOptions(l.f, true)}</select>${mini('Từ', numIn('lmin', l.min, 'số'))}${mini('Đến', numIn('lmax', l.max, 'số'))}<button type="button" class="lg-x" data-lvdel title="Bỏ ngưỡng này">✕</button></span>`).join('');
    return `<label class="lg-chk"><input type="checkbox" data-f="cyc"${d.cycle ? ' checked' : ''}> chạy theo chu kỳ</label>${lines}${d.levels.length < 4 ? '<button type="button" data-lvadd>＋ Theo ngưỡng</button>' : ''}`;
  }
  function srcOptions(val, onlyData) {
    const nums = [1, 2, 3, 4, 5, 6, 7, 8];
    const item = (v, t) => `<option value="${esc(v)}"${v === val ? ' selected' : ''}>${esc(t)}</option>`;
    const group = (g, keys) => (keys.length ? `<optgroup label="${g}">${keys.map((k) => item(k, nameOf(k))).join('')}</optgroup>` : '');
    const vk = [...new Set(valueKeys().concat(val && kind(val) === 'val' ? [val] : []))].sort();
    const base = `${val ? '' : '<option value="" selected disabled>— chọn nguồn —</option>'}${group('Đầu vào trên board', nums.map((n) => `di${n}`))}${group('Giá trị thiết bị', vk)}`;
    return onlyData ? base : `${base}${group('Đầu ra đang', nums.map((n) => `do${n}`))}<optgroup label="Thời gian / mạng">${item('time', 'Giờ trong ngày')}${item('day', 'Thứ trong tuần')}${item('net', 'Kết nối mạng')}</optgroup>`;
  }
  function scriptCond(it) {
    const r = rule(it.out); const c = r[it.type][it.i]; const k = kind(c.s);
    let value = '';
    if (k === 'time') value = timeIn('a', c.a, 'Từ giờ') + timeIn('b', c.b, 'Đến giờ');
    else if (k === 'day') value = sel('a', c.a, DAYS, 'Thứ');
    else if (k === 'val' && (c.op === 'in' || c.op === 'out')) value = numIn('a', c.a, 'từ') + numIn('b', c.b, 'đến');
    else if (k === 'val' && c.op !== 'lost') value = numIn('a', c.a, 'số');
    const join = it.i ? sel('j', c.j, [['and', 'VÀ'], ['or', 'HOẶC']], 'Nối', 'rw-j') : '';
    const write = kind(it.out) === 'val' && !it.i ? mini('Ghi giá trị', numIn(it.type === 'on' ? 'von' : 'voff', it.type === 'on' ? r.von : r.voff, 'số')) : '';
    return `${join}<select data-f="s" aria-label="Nguồn">${srcOptions(c.s)}</select>${sel('op', c.op, OPS[k], 'So sánh')}${value}<span class="rw-h">${numIn('h', c.h, 'liên tục… giây')}</span>${write}`;
  }
  const AGES = [['', 'mặc định'], ['10s', '10 giây'], ['30s', '30 giây'], ['60s', '1 phút'], ['5m', '5 phút'], ['10m', '10 phút']];
  const ageSel = (val) => mini('Số liệu cũ tối đa', sel('age', val || '', AGES.some((a) => a[0] === (val || '')) ? AGES : [...AGES, [val, val]], 'Số liệu cũ tối đa'));
  function body(it) {
    const o = fw(it.out);
    if (it.type === 'on' || it.type === 'off') return scriptCond(it);
    if (it.type === 'else') return sel('els', rule(it.out).els, [['keep', 'Giữ nguyên'], ['off', 'Tắt']], 'Khi đó');
    if (it.type === 'nodata') return sel('lost', rule(it.out).lost, [['skip', 'Coi điều kiện đó là sai'], ['off', 'Tắt']], 'Khi đó');
    if (it.type === 'need') {
      const c = o.need[it.i]; const isDi = c.t === 'di';
      const src = `<select data-f="nsrc" aria-label="Nguồn">${srcOptions(isDi ? `di${c.n}` : c.field, true)}</select>`;
      const onoff = (f, v) => sel(f, v, [['1', isDi ? 'đang đóng' : '1 · bật'], ['0', isDi ? 'đang hở' : '0 · tắt']], 'Giá trị');
      const rest = isDi ? onoff('is', c.is) : `${sel('nop', c.op, [['>=', '≥'], ['<=', '≤'], ['=', '=']], 'So sánh')}${c.op === '=' ? onoff('val', c.val) : numIn('val', c.val, 'số')}${ageSel(c.age)}`;
      return `${src}${rest}${it.i ? '<span class="help">(và)</span>' : `<label class="lg-chk"><input type="checkbox" data-f="hold"${o.hold ? ' checked' : ''}> mất điều kiện thì tự tắt</label>`}`;
    }
    if (it.type === 'block') {
      const cur = String(o.block || '').split(',').map((x) => x.trim()).filter(Boolean);
      return [...new Set([...fwOutIds(), ...model().outs.map((x) => x.id), ...cur])].filter((x) => x !== it.out)
        .map((id) => `<label class="lg-chk"><input type="checkbox" data-f="blk" value="${esc(id)}"${cur.includes(id) ? ' checked' : ''}> ${esc(nameOf(id))}</label>`).join('') || '<span class="help">Chưa có đầu ra nào khác.</span>';
    }
    if (it.type === 'maxon') return durIn('maxon', o.maxon, 'Chạy tối đa', 'm');
    if (it.type === 'allow') return allowHtml(o);
    if (it.type === 'tz') return mini('UTC+', numIn('tz', model().tz, '7'));
    if (it.type === 'timer') {
      const t = o.timers[it.i];
      return `${mini('Bật', timeIn('on', t.on, 'Giờ bật'))}${mini('Tắt', timeIn('off', t.off, 'Giờ tắt'))}${mini('Một lần vào ngày', dateIn('date', t.date, 'Ngày chạy một lần'))}${t.date ? '' : dayBoxes(t.days)}`;
    }
    const x = o.off;
    const modes = [['hold', 'Giữ nguyên'], ['off', 'Tắt'], ['on', 'Bật'], ['schedule', 'Theo giờ'], ['follow', 'Theo đầu vào / thiết bị'], ['level', 'Theo mức (bơm bồn…)'], ['cycle', 'Chạy theo chu kỳ']];
    let extra = '';
    if (x.mode === 'schedule') extra = mini('Bật', timeIn('from', x.from, 'Giờ bật')) + mini('Tắt', timeIn('to', x.to, 'Giờ tắt'));
    else if (x.mode === 'follow') extra = `<select data-f="target" aria-label="Nguồn">${srcOptions(x.target, true)}</select><label class="lg-chk"><input type="checkbox" data-f="invert"${x.invert ? ' checked' : ''}> đảo</label>`;
    else if (x.mode === 'level') extra = `<select data-f="field" aria-label="Giá trị">${srcOptions(x.field, true)}</select>${sel('dir', x.dir, [['<=', 'bật khi thấp (≤)'], ['>=', 'bật khi cao (≥)']], 'Chiều')}${mini('Bật tại', numIn('on', x.on, '20'))}${mini('Tắt tại', numIn('off', x.off, '90'))}${ageSel(x.age)}`;
    else if (x.mode === 'cycle') extra = mini('Bật trong', durIn('onT', x.onT, 'Thời gian bật', 'm')) + mini('Tắt trong', durIn('offT', x.offT, 'Thời gian tắt', 'm'));
    return `${mini('Chờ (trống = 60 giây)', durIn('wait', x.wait, 'Thời gian chờ', 's'))}${sel('mode', x.mode, modes, 'Làm gì')}${extra}`;
  }
  let list = [];
  function typeOptions(it) {
    const group = (g, items) => `<optgroup label="${g}">${opts(items, it.type)}</optgroup>`;
    const scriptOk = targets().includes(it.out) || isScript(it.type);
    return `${scriptOk ? group('Điều khiển (chạy bằng script)', SCRIPT_TYPES) : ''}${group('Luật firmware', FW_TYPES)}`;
  }
  function rowHtml(it, n) {
    const out = it.type === 'tz' ? '' : sel('out', it.out, allOuts().map((id) => [id, nameOf(id)]), 'Đầu ra', 'rw-out');
    return `<div class="lr${isScript(it.type) ? ' lr-s' : ''}" data-n="${n}">
      <div class="lr-h">${out}${sel0(it)}<span class="lg-sp"></span><button type="button" class="lg-x" data-delrow title="Xoá hàng">✕</button></div>
      <div class="lr-b">${body(it)}</div></div>`;
  }
  const sel0 = (it) => `<select data-f="type" class="rw-type" aria-label="Loại logic">${typeOptions(it)}</select>`;
  const notesHtml = () => M.map((r) => {
    const y = yields(r.out);
    return `<p class="help rw-say">${esc(ruleText(r))}</p>${y ? `<div class="lg-w">${esc(nameOf(r.out))} ${YIELD_WARN[y]}</div>` : ''}`;
  }).join('');
  function foot() {
    const here = window.LG.tab() === 'ui';
    const f = $('#lg-dslfoot');
    if (f) f.hidden = !here || baseline === null || window.LG.toText(model()) === baseline;
    ownerBox.hidden = !here || !ownerBox.textContent;
  }
  function draw() {
    list = rows();
    box.innerHTML = `${list.map(rowHtml).join('')}
      <div class="rw-line"><button type="button" data-add class="rw-add">＋ Thêm logic</button></div>
      <div id="rw-notes">${notesHtml()}</div>
      ${M.length ? '<div class="rw-line"><button type="button" data-gen class="primary">📜 Tạo script từ giao diện</button></div>' : ''}
      <p id="rw-state" class="help" role="status"></p>`;
    host.replaceChildren(box);
    foot();
  }
  const state = (t, cls) => { const s = box.querySelector('#rw-state'); if (s) { s.textContent = t || ''; s.className = `help ${cls || ''}`; } };
  const scSay = (t, cls) => { const s = $('#sc-state'); s.textContent = t; s.className = `help ${cls || ''}`; };
  function set(id, v) { const el = $(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }
  /** Đưa giao diện thành script ở tab Berry script. */
  function create() {
    const p = problem();
    if (p) return state(`Chưa tạo được — ${p}.`, 'bad');
    const g = generate();
    window.LG.show('script'); // lần mở đầu tab này điền mẫu: phải mở trước rồi mới ghi
    const cur = $('#sc-src').value;
    if (cur.trim() && !sample && cur !== lastGen?.src && !confirm('Thay mã đang có trong tab Berry script bằng script tạo từ giao diện?')) return undefined;
    lastGen = g; sample = false;
    set('#sc-src', g.src); set('#sc-tests', g.tests);
    if (!$('#sc-name').value.trim()) set('#sc-name', 'Tạo từ giao diện');
    const note = M.map(ruleText).join(' ');
    if (!$('#sc-note').value.trim() || $('#sc-note').value === autoNote) { autoNote = note.length > 300 ? `${note.slice(0, 299)}…` : note; $('#sc-note').value = autoNote; }
    state('');
    return scSay(M.length ? '✔ Đã tạo script từ giao diện — bấm “Kiểm tra + chạy testcase”.' : 'Đã tạo script từ giao diện. Chưa có hàng NẾU – THÌ nên script không điều khiển gì (firmware chạy mọi luật) — không cần gửi duyệt.', M.length ? 'good' : '');
  }
  function commit(full) {
    window.LG.push();
    if (full) draw();
    else { const n = box.querySelector('#rw-notes'); if (n) n.innerHTML = notesHtml(); foot(); }
    const p = problem(); state(p ? `Còn thiếu: ${p}.` : '');
  }
  function edit(e) {
    const el = e.target; const f = el.dataset?.f; const row = el.closest('.lr'); if (!f || !row) return;
    const it = list[row.dataset.n]; if (!it) return;
    const v = el.type === 'checkbox' ? el.checked : el.value.trim();
    const r = rule(it.out); const o = fw(it.out);
    let full = el.tagName === 'SELECT' && f !== 'du';
    if (['block', 'maxon', 'allow'].includes(it.type) && f !== 'type' && f !== 'out') opened.add(`${it.out}|${it.type}`);
    if (f === 'type') {
      const data = take(it);
      const cond = ['on', 'off'];
      add(v, it.out || targets()[0], cond.includes(it.type) && cond.includes(v) ? data : undefined); tidy();
    } else if (f === 'out') { const data = take(it); add(it.type, v, data || undefined); box.dataset.last = v; tidy(); }
    else if (it.type === 'on' || it.type === 'off') {
      const c = r[it.type][it.i];
      if (f === 'von' || f === 'voff') r[f] = v; else if (f === 's') r[it.type][it.i] = mkCond(v, c.j); else c[f] = v;
    } else if (f === 'els' || f === 'lost') r[f] = v;
    else if (it.type === 'need') {
      const c = o.need[it.i];
      if (f === 'hold') o.hold = v;
      else if (f === 'nsrc') { const di = /^di([1-8])$/.exec(v); o.need[it.i] = di ? { t: 'di', n: di[1], is: c.t === 'di' ? c.is : '1' } : c.t === 'f' ? { ...c, field: v } : { t: 'f', field: v, op: '>=', val: '', age: '' }; }
      else if (f === 'nop') { c.op = v; if (v === '=' && !['0', '1'].includes(String(c.val))) c.val = '1'; }
      else c[f] = v;
    } else if (f === 'blk') {
      const cur = new Set(String(o.block || '').split(',').map((x) => x.trim()).filter(Boolean));
      if (v) cur.add(el.value); else cur.delete(el.value);
      o.block = [...cur].join(', '); full = false;
    } else if (it.type === 'timer') {
      const t = o.timers[it.i];
      if (f === 'day') t.days = WEEK.map((d) => d[0]).filter((d) => row.querySelector(`[data-f="day"][value="${d}"]`).checked).join(',').replace(/^t2,t3,t4,t5,t6,t7,cn$/, '');
      else { if (f === 'date') full = !!v !== !!t.date; t[f] = v; }
    } else if (it.type === 'offline') {
      if (f === 'mode') o.off = offBase(v, o.off.wait);
      else if (f === 'dn' || f === 'du') o.off[el.closest('.rw-dur').dataset.k] = durText(el);
      else o.off[f] = v;
    } else if (it.type === 'maxon') o.maxon = durText(el);
    else if (it.type === 'allow') {
      const d = allowParts(o);
      if (f === 'cyc') d.cycle = v;
      else d.levels[el.closest('.rw-lvl').dataset.l][{ lf: 'f', lmin: 'min', lmax: 'max' }[f]] = v;
      o.allow = allowText(d); full = false;
    } else if (f === 'tz') model().tz = v;
    else o[f] = v;
    commit(full);
  }
  box.addEventListener('input', (e) => { if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') edit(e); });
  box.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT' || e.target.type === 'checkbox') edit(e); });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.gen !== undefined) create();
    else if (b.dataset.add !== undefined) {
      const id = box.dataset.last || list.filter((x) => x.out).pop()?.out || targets()[0];
      add(targets().includes(id) ? 'on' : 'need', id); commit(true);
    } else if (b.dataset.lvadd !== undefined || b.dataset.lvdel !== undefined) {
      const it = list[b.closest('.lr').dataset.n]; const o = fw(it.out); const d = allowParts(o);
      if (b.dataset.lvadd !== undefined) d.levels.push({ f: '', min: '0', max: '100' });
      else d.levels.splice(Number(b.closest('.rw-lvl').dataset.l), 1);
      o.allow = allowText(d); opened.add(`${it.out}|allow`); commit(true);
    } else if (b.dataset.delrow !== undefined) { take(list[b.closest('.lr').dataset.n]); tidy(); commit(true); }
  });

  $('#sc-src').addEventListener('input', (e) => { if (e.isTrusted) sample = false; });
  document.addEventListener('sc-loaded', (e) => {
    sample = !!e.detail?.sample; lastGen = null; autoNote = '';
    const saved = /^# rows:(.*)$/m.exec($('#sc-src').value);
    if (!saved) return; // script không tạo từ giao diện: giữ các hàng đang soạn
    try { M = window.LGRowsGen.unpack(JSON.parse(saved[1])); } catch { /* dòng rows hỏng */ }
  });
  // sang tab script: nhắc nếu giao diện đã đổi sau lần tạo
  document.addEventListener('lg-tab', (e) => {
    if (e.detail === 'script' && lastGen && $('#sc-src').value === lastGen.src && (problem() || generate().src !== lastGen.src)) scSay('Giao diện đã đổi sau lần tạo script này — quay lại tab Giao diện bấm “Tạo script”.', 'bad');
  });
  const redraw = () => { if (window.LG.tab() === 'ui' && !window.LG.broken() && !box.contains(document.activeElement)) draw(); };
  document.addEventListener('lg-draw', draw);
  document.addEventListener('lg-text-set', () => { opened.clear(); baseline = window.LG.toText(model()); redraw(); foot(); });
  document.addEventListener('sc-board', (e) => { fields = e.detail?.Fields || []; redraw(); });
  document.addEventListener('lg-owner', (e) => { owner = e.detail || []; drawOwner(); redraw(); foot(); });
  document.addEventListener('lg-info', (e) => {
    const key = `${e.detail.site}/${e.detail.device}`;
    if (key !== gwKey) { gwKey = key; M = []; lastGen = null; fields = null; delete box.dataset.last; }
    redraw();
    window.LGScript?.readBoard(); // cần bảng thiết bị của board cho ô chọn nguồn / đầu ra
  });
  document.addEventListener('lg-names', () => { drawOwner(); redraw(); });
  drawOwner();
  if (window.LG.tab() === 'ui') draw();
})();

/** Hàng NẾU – THÌ → {src, tests}. Không đụng DOM. Bộ mô phỏng ở dưới PHẢI chạy đúng như mã Berry sinh ra. */
(function () {
  const kind = (s) => (/^di[1-8]$/.test(s) ? 'di' : /^do[1-8]$/.test(s) ? 'do' : s === 'time' || s === 'day' || s === 'net' ? s : 'val');
  const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const num = (v) => String(Math.round(Number(v) * 10000) / 10000);
  const conds = (r) => [...r.on, ...r.off];
  const needsData = (c) => (kind(c.s) === 'val' && c.op !== 'lost') || c.s === 'time' || c.s === 'day';

  const pack = (M) => M.map((r) => [r.out, r.els, r.lost, r.von, r.voff, ...[r.on, r.off].map((l) => l.map((c) => [c.j === 'or' ? 1 : 0, c.s, c.op, c.a, c.b, c.h]))]);
  const unpack = (a) => a.map(([out, els, lost, von, voff, on, off]) => {
    const list = (l) => l.map(([j, s, op, x, y, h]) => ({ j: j ? 'or' : 'and', s: String(s), op: String(op), a: String(x), b: String(y), h: String(h) }));
    return { out: String(out), els, lost, von: String(von), voff: String(voff), on: list(on), off: list(off) };
  });

  /* ---------- mã Berry ---------- */
  function berry(M, notes) {
    const keys = [...new Set(M.flatMap(conds).filter((c) => kind(c.s) === 'val').map((c) => c.s))];
    const v = (k) => `v${keys.indexOf(k) + 1}`;
    const all = M.flatMap(conds);
    const useTime = all.some((c) => c.s === 'time');
    const useDay = all.some((c) => c.s === 'day');
    const useHold = all.some((c) => Number(c.h) > 0);
    const test = (c) => {
      const k = kind(c.s);
      if (k === 'di' || k === 'do') return `${c.op === '1' ? '' : '!'}${k === 'di' ? 'di' : 'get_do'}(${c.s.slice(2)})`;
      if (k === 'net') return c.op === 'lost' ? '!online()' : 'online()';
      if (k === 'time') {
        const a = mins(c.a), b = mins(c.b);
        const inside = a <= b ? `(tm >= ${a} && tm < ${b})` : `(tm >= ${a} || tm < ${b})`;
        return `(tm != nil && ${c.op === 'in' ? inside : `!${inside}`})`;
      }
      if (k === 'day') {
        const inside = `(${c.a.split('').map((d) => `wd == ${d}`).join(' || ')})`;
        return `(wd != nil && ${c.op === 'in' ? inside : `!${inside}`})`;
      }
      const x = v(c.s);
      if (c.op === 'lost') return `${x} == nil`;
      if (c.op === 'in') return `(${x} != nil && ${x} >= ${num(c.a)} && ${x} <= ${num(c.b)})`;
      if (c.op === 'out') return `(${x} != nil && (${x} < ${num(c.a)} || ${x} > ${num(c.b)}))`;
      const op = { gt: '>', ge: '>=', lt: '<', le: '<=', eq: '==', ne: '!=' }[c.op];
      return `(${x} != nil && ${x} ${op} ${num(c.a)})`;
    };
    const out = [`# rows:${JSON.stringify(pack(M))}`, '# Sinh từ tab Giao diện của trang soạn logic.', ...notes];
    if (useHold) out.push('var th = {}', 'def held(k, c, s)', '  if !c', '    if th.contains(k) th.remove(k) end', '    return false', '  end', '  if !th.contains(k) th[k] = now() end', '  return now() - th[k] >= s', 'end');
    out.push('def loop()');
    for (const k of keys) out.push(`  var ${v(k)} = val(${JSON.stringify(k)})`);
    if (useTime) out.push('  var hh = hour()', '  var tm = hh == nil ? nil : hh * 60 + minute()');
    if (useDay) out.push('  var wd = weekday()');
    M.forEach((r, ri) => {
      let n = 0;
      const expr = (list) => {
        const groups = [[]];
        list.forEach((c, i) => {
          const name = `c${ri + 1}_${++n}`;
          out.push(`  var ${name} = ${Number(c.h) > 0 ? `held("${name}", ${test(c)}, ${num(c.h)})` : test(c)}`);
          if (i && c.j === 'or') groups.push([]);
          groups[groups.length - 1].push(name);
        });
        return list.length ? groups.map((g) => g.join(' && ')).join(' || ') : '';
      };
      out.push(`  # ${r.out}`);
      const on = expr(r.on), off = expr(r.off);
      const act = (isOn) => (kind(r.out) === 'do' ? `set_do(${r.out.slice(2)}, ${isOn})` : `set(${JSON.stringify(r.out)}, ${num(isOn ? r.von : r.voff)})`);
      const missing = r.lost === 'off' ? [...new Set(conds(r).filter(needsData).map((c) => (c.s === 'time' ? 'tm' : c.s === 'day' ? 'wd' : v(c.s))))].map((x) => `${x} == nil`).join(' || ') : '';
      const branches = [];
      if (missing) branches.push([missing, false]);
      if (off) branches.push([off, false]);
      if (on) branches.push([on, true]);
      branches.forEach(([c, isOn], i) => out.push(`  ${i ? 'elif' : 'if'} ${c}`, `    ${act(isOn)}`));
      if (r.els === 'off') out.push('  else', `    ${act(false)}`);
      out.push('  end');
    });
    out.push('end', '');
    return out.join('\n');
  }

  /* ---------- mô phỏng cùng quy tắc để viết "expect" ---------- */
  function condTrue(c, w) {
    const k = kind(c.s);
    if (k === 'di') return !!w.di[c.s.slice(2)] === (c.op === '1');
    if (k === 'do') return !!w.dos[c.s.slice(2)] === (c.op === '1');
    if (k === 'net') return c.op === 'lost' ? !w.online : w.online;
    if (k === 'time') {
      const a = mins(c.a), b = mins(c.b);
      const inside = a <= b ? w.tm >= a && w.tm < b : w.tm >= a || w.tm < b;
      return c.op === 'in' ? inside : !inside;
    }
    if (k === 'day') return c.a.includes(String(w.wd)) === (c.op === 'in');
    const v = w.val[c.s];
    if (c.op === 'lost') return v == null;
    if (v == null) return false;
    const a = Number(c.a), b = Number(c.b);
    return { gt: v > a, ge: v >= a, lt: v < a, le: v <= a, eq: v === a, ne: v !== a, in: v >= a && v <= b, out: v < a || v > b }[c.op];
  }
  const world = () => ({ di: {}, dos: {}, val: {}, written: {}, online: true, tm: 720, wd: 1, now: 0, acc: 0, held: {} });
  function tick(M, w) {
    M.forEach((r, ri) => {
      let n = 0;
      const expr = (list) => {
        let any = false, run = true;
        list.forEach((c, i) => {
          const id = `${ri}_${++n}`;
          let x = condTrue(c, w);
          if (Number(c.h) > 0) {
            if (!x) delete w.held[id];
            else { if (!(id in w.held)) w.held[id] = Math.floor(w.now); x = Math.floor(w.now) - w.held[id] >= Number(c.h); }
          }
          if (i && c.j === 'or') { any = any || run; run = true; }
          run = run && x;
        });
        return list.length ? any || run : false;
      };
      const on = expr(r.on), off = expr(r.off);
      const missing = r.lost === 'off' && conds(r).some((c) => needsData(c) && kind(c.s) === 'val' && w.val[c.s] == null);
      const isOn = missing || off ? false : on ? true : r.els === 'off' ? false : null;
      if (isOn === null) return;
      if (kind(r.out) === 'do') w.dos[r.out.slice(2)] = isOn;
      else w.written[r.out] = Number(num(isOn ? r.von : r.voff));
    });
    w.now += 0.5; w.acc += 0.5;
    if (w.acc >= 60) { w.acc -= 60; if (++w.tm >= 1440) { w.tm = 0; w.wd = (w.wd % 7) + 1; } }
  }

  /** Chọn đầu vào cho một nhóm điều kiện đúng, đồng thời để các điều kiện khác sai nhiều nhất có thể. */
  function inputs(M, group) {
    const all = M.flatMap(conds);
    const pick = {};
    for (const s of new Set(all.map((c) => c.s))) {
      const k = kind(s);
      if (k === 'do') continue; // trạng thái đầu ra không đặt được từ testcase
      const mine = all.filter((c) => c.s === s);
      let cand;
      if (k === 'di') cand = [false, true];
      else if (k === 'net') cand = [true, false];
      else if (k === 'day') cand = [1, 2, 3, 4, 5, 6, 7];
      else if (k === 'time') cand = [720, ...mine.flatMap((c) => [mins(c.a), (mins(c.a) + 1439) % 1440, mins(c.b)])];
      else {
        const nums = mine.flatMap((c) => [c.a, c.b]).filter((x) => x !== '').map(Number);
        cand = [0, 1, ...nums.flatMap((x) => [x, x - 1, x + 1]), ...(nums.length > 1 ? [(Math.min(...nums) + Math.max(...nums)) / 2] : []), null].map((x) => (x === null ? null : Number(num(x))));
      }
      const wantLost = group.some((c) => c.s === s && c.op === 'lost');
      let best = null, bestScore = -Infinity;
      for (const x of cand) {
        const w = world();
        if (k === 'di') w.di[s.slice(2)] = x;
        else if (k === 'net') w.online = x;
        else if (k === 'day') w.wd = x;
        else if (k === 'time') w.tm = x;
        else w.val[s] = x;
        let score = x === null && !wantLost ? -50 : 0;
        for (const c of mine) if (condTrue(c, w)) score += group.includes(c) ? 100 : -1;
        if (score > bestScore) { best = x; bestScore = score; }
      }
      pick[s] = best;
    }
    return pick;
  }

  function testcases(M, sentence) {
    const out = [];
    let total = 0, count = 0;
    const maxHold = Math.max(0, ...M.flatMap(conds).map((c) => Number(c.h) || 0));
    const wait = maxHold + 2;
    const apply = (w, pick, lines) => {
      let clock = false;
      for (const [s, x] of Object.entries(pick)) {
        const k = kind(s);
        if (k === 'di') { w.di[s.slice(2)] = x; if (x) lines.push(`  ${s} = 1`); }
        else if (k === 'net') { w.online = x; if (!x) lines.push('  online = 0'); }
        else if (k === 'day') { w.wd = x; clock = true; }
        else if (k === 'time') { w.tm = x; clock = true; }
        else { w.val[s] = x; if (x !== null) lines.push(`  ${s} = ${num(x)}`); }
      }
      if (clock) lines.push(`  time = ${hhmm(w.tm)} ${w.wd}`);
    };
    const run = (w, lines) => {
      for (let i = 0; i < wait * 2; i++) tick(M, w);
      total += wait;
      lines.push(`  wait ${wait}`);
      let n = 0;
      for (const r of M) {
        if (kind(r.out) === 'do') { lines.push(`  expect ${r.out} ${w.dos[r.out.slice(2)] ? 'on' : 'off'}`); n++; }
        else if (r.out in w.written) { lines.push(`  expect ${r.out} ${w.written[r.out]}`); n++; }
      }
      return n;
    };
    const scenario = (title, group, lose) => {
      if (count >= 16 || total + wait * 2 > 19000) return;
      const w = world(); const lines = [`test ${title.replace(/#/g, '').slice(0, 100)}`];
      // điều kiện "DOn đang bật" không đặt trực tiếp được: cho đúng luôn điều kiện bật của luật điều khiển DOn đó
      const want = [...group];
      for (let i = 0; i < want.length && i < 60; i++) {
        const c = want[i];
        if (kind(c.s) !== 'do' || c.op !== '1') continue;
        for (const x of groups(M.find((r) => r.out === c.s)?.on || [])[0] || []) if (!want.includes(x)) want.push(x);
      }
      apply(w, inputs(M, want), lines);
      let n = run(w, lines);
      if (lose) { w.val[lose] = null; lines.push(`  ${lose} = lost`); n += run(w, lines); }
      if (n) { out.push(lines.join('\n')); count++; }
    };
    const groups = (list) => list.reduce((g, c, i) => { if (i && c.j === 'or') g.push([]); g[g.length - 1].push(c); return g; }, [[]]).filter((g) => g.length);
    M.forEach((r) => {
      for (const [list, word] of [[r.on, 'bật'], [r.off, 'tắt']]) {
        for (const g of groups(list)) scenario(`${r.out} ${word}: ${sentence(g.map((c, i) => (i ? c : { ...c, j: 'and' })))}`, g);
      }
      const lose = conds(r).find((c) => kind(c.s) === 'val' && c.op !== 'lost');
      if (r.lost === 'off' && lose) scenario(`${r.out}: mất số liệu ${lose.s}`, groups(r.on)[0] || [], lose.s);
    });
    scenario('không điều kiện nào đúng', []);
    if (!out.length) out.push('test script không điều khiển đầu ra\n  wait 1\n  expect do1 off');
    return `${out.join('\n\n')}\n`;
  }

  const gen = (M, sentence, notes = []) => ({ src: berry(M, notes), tests: testcases(M, sentence) });
  gen.unpack = unpack;
  window.LGRowsGen = gen;
})();
