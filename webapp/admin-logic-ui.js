'use strict';
/**
 * Trang soạn logic offline: tab "🧩 Giao diện" (form) song song với tab "⌨ Code" (text DSL).
 * Form ⇄ text: form sinh ra đúng text cú pháp cloud/app/src/logicDsl.js rồi đẩy vào #lg-text (sự kiện 'input' → server kiểm + dịch bảng).
 * Chuyển từ Code sang Giao diện: phân tích lại text; dòng nào form không hiểu → ở lại tab Code và báo lỗi.
 * Lưu ý: form viết lại text nên bỏ các chú thích "#".
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const ta = $('#lg-text'); const host = $('#lg-ui');
  if (!ta || !host) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FIELD = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  let names = {}; let model = { tz: '7', outs: [] }; let tab = 'ui';

  /* ---------- text → model ---------- */
  function parseCond(p) {
    let m = /^di([1-8])\s*=\s*([01])$/i.exec(p);
    if (m) return { t: 'di', n: m[1], is: m[2] };
    m = /^(\S+?)\s*(>=|<=|=)\s*(-?\d+(?:\.\d+)?)(?:\s+age\s+(\S+))?$/i.exec(p);
    if (!m || !FIELD.test(m[1])) throw new Error(`điều kiện "${p}"`);
    return { t: 'f', field: m[1], op: m[2], val: m[3], age: m[4] || '' };
  }
  function parseTimer(spec) {
    const t = spec.trim().split(/\s+/); const e = { on: '', off: '', days: '', date: '' }; let i = 1;
    if (/^on$/i.test(t[0])) e.on = t[1]; else if (/^off$/i.test(t[0])) e.off = t[1];
    else { const m = /^(\S+)-(\S+)$/.exec(t[0] || ''); if (!m) throw new Error(`timer "${spec}"`); e.on = m[1]; e.off = m[2]; i = 1; }
    if (/^(on|off)$/i.test(t[0])) i = 2;
    const rest = t.slice(i).join('');
    if (/^\d{4}-\d{2}-\d{2}$/.test(rest)) e.date = rest; else e.days = rest;
    return e;
  }
  function parseOffline(rest) {
    const om = /^([^:]*):\s*(.+)$/.exec(rest); if (!om) throw new Error(`offline "${rest}"`);
    const o = { wait: om[1].trim(), mode: '', from: '', to: '', target: '', invert: false, field: '', dir: '<=', on: '', off: '', age: '', onT: '', offT: '' };
    const t = om[2].trim().split(/\s+/); o.mode = (t[0] || '').toLowerCase();
    if (['hold', 'off', 'on'].includes(o.mode)) return o;
    if (o.mode === 'schedule') { const m = /^(\S+)-(\S+)$/.exec(t[1] || ''); if (!m) throw new Error('schedule'); o.from = m[1]; o.to = m[2]; return o; }
    if (o.mode === 'follow') { o.target = t[1] || ''; o.invert = /^invert$/i.test(t[2] || ''); return o; }
    if (o.mode === 'level') {
      const m = /^(\S+)\s+on\s*(<=|>=)\s*(-?\d+(?:\.\d+)?)\s+off\s*(?:<=|>=)\s*(-?\d+(?:\.\d+)?)(?:\s+age\s+(\S+))?$/i.exec(t.slice(1).join(' '));
      if (!m) throw new Error('level');
      o.field = m[1]; o.dir = m[2]; o.on = m[3]; o.off = m[4]; o.age = m[5] || ''; return o;
    }
    if (o.mode === 'cycle') { const m = /^on\s+(\S+)\s+off\s+(\S+)$/i.exec(t.slice(1).join(' ')); if (!m) throw new Error('cycle'); o.onT = m[1]; o.offT = m[2]; return o; }
    throw new Error(`kiểu offline "${o.mode}"`);
  }
  function parse(text) {
    const mdl = { tz: '7', outs: [] }; const by = new Map();
    String(text || '').replace(/\r/g, '').split('\n').forEach((raw, idx) => {
      const s = raw.replace(/#.*/, '').trim(); if (!s) return;
      try {
        let m = /^tz\s+([+-]?\d+(?:\.\d+)?)$/i.exec(s);
        if (m) { mdl.tz = m[1]; return; }
        m = /^(do[1-8]|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\s*:\s*(.*)$/i.exec(s);
        if (!m) throw new Error('dòng không bắt đầu bằng doN: hoặc thiết bị.field:');
        const id = m[1].toLowerCase().startsWith('do') && /^do[1-8]$/i.test(m[1]) ? m[1].toLowerCase() : m[1];
        let o = by.get(id); if (!o) { o = { id, need: [], hold: false, block: '', maxon: '', timers: [], off: null, allow: '' }; by.set(id, o); mdl.outs.push(o); }
        for (const cr of m[2].split('|')) {
          const c = cr.trim(); if (!c) continue;
          const kw = c.split(/[\s:]/)[0].toLowerCase(); const rest = c.slice(kw.length).trim();
          if (kw === 'need') { for (const p of rest.split(',').map((x) => x.trim()).filter(Boolean)) { if (/^hold$/i.test(p)) o.hold = true; else o.need.push(parseCond(p)); } }
          else if (kw === 'block') o.block = [o.block, rest].filter(Boolean).join(', ');
          else if (kw === 'maxon') o.maxon = rest;
          else if (kw === 'timer') o.timers.push(parseTimer(rest));
          else if (kw === 'allow') o.allow = [o.allow, rest].filter(Boolean).join(', ');
          else if (kw === 'offline') o.off = parseOffline(rest);
          else throw new Error(`mệnh đề "${kw}"`);
        }
      } catch (e) { throw new Error(`dòng ${idx + 1}: ${e.message}`); }
    });
    return mdl;
  }

  /* ---------- model → text ---------- */
  const condText = (c) => (c.t === 'di' ? `di${c.n}=${c.is}` : `${c.field}${c.op}${c.val}${c.age ? ` age ${c.age}` : ''}`);
  const timerText = (t) => `${t.on && t.off ? `${t.on}-${t.off}` : t.on ? `on ${t.on}` : `off ${t.off}`}${t.date ? ` ${t.date}` : t.days ? ` ${t.days}` : ''}`;
  function offText(o) {
    if (!o || !o.mode || (o.mode === 'hold' && !o.wait)) return '';
    const w = o.wait ? ` ${o.wait}` : '';
    switch (o.mode) {
      case 'schedule': return `offline${w}: schedule ${o.from}-${o.to}`;
      case 'follow': return `offline${w}: follow ${o.target}${o.invert ? ' invert' : ''}`;
      case 'level': return `offline${w}: level ${o.field} on${o.dir}${o.on} off${o.dir === '<=' ? '>=' : '<='}${o.off}${o.age ? ` age ${o.age}` : ''}`;
      case 'cycle': return `offline${w}: cycle on ${o.onT} off ${o.offT}`;
      default: return `offline${w}: ${o.mode}`;
    }
  }
  function toText(mdl) {
    const lines = [`tz ${mdl.tz || '7'}`];
    for (const o of mdl.outs) {
      const cl = [];
      if (o.need.length || o.hold) cl.push(`need ${[...o.need.map(condText), ...(o.hold ? ['hold'] : [])].join(', ')}`);
      if (o.block.trim()) cl.push(`block ${o.block.trim()}`);
      if (o.maxon.trim()) cl.push(`maxon ${o.maxon.trim()}`);
      for (const t of o.timers) if (t.on || t.off) cl.push(`timer ${timerText(t)}`);
      const ot = offText(o.off); if (ot) cl.push(ot);
      if ((o.allow || '').trim()) cl.push(`allow ${o.allow.trim()}`);
      lines.push(`${o.id}: ${cl.join(' | ')}`.trimEnd());
    }
    return `${lines.join('\n')}\n`;
  }
  function push() { ta.value = toText(model); ta.dispatchEvent(new Event('input', { bubbles: true })); }

  /* ---------- hiển thị form ---------- */
  const fieldNames = () => Object.keys(names.f || {});
  const outIds = () => [...Object.keys(names.do || {}).map((c) => `do${c}`), ...Object.keys(names.out || {})];
  const lbl = (id) => (/^do\d$/.test(id) ? names.do?.[id.slice(2)] : names.out?.[id]) || '';
  const sel = (path, val, opts) => `<select data-p="${path}">${opts.map(([v, t]) => `<option value="${esc(v)}"${String(v) === String(val) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const inp = (path, val, ph, w, list) => `<input data-p="${path}" value="${esc(val)}" placeholder="${esc(ph || '')}" style="width:${w || 90}px"${list ? ` list="${list}"` : ''}>`;
  const pk = (path, mode) => `<button type="button" class="lg-pk" data-pick="${path}" data-mode="${mode}" title="Chọn từ danh sách thanh ghi / đầu ra của gateway">📂</button>`;
  const DI = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, `DI${n}${names.di?.[n] ? ` · ${names.di[n]}` : ''}`]);

  function condRow(c, oi, ci) {
    const p = `${oi}.need.${ci}`;
    const kind = sel(`${p}.t`, c.t, [['di', 'Đầu vào board'], ['f', 'Giá trị thiết bị']]);
    const body = c.t === 'di'
      ? `${sel(`${p}.n`, c.n, DI)} ${sel(`${p}.is`, c.is, [['1', '= 1 (đóng)'], ['0', '= 0 (hở)']])}`
      : `${inp(`${p}.field`, c.field, 'bon.muc', 130, 'lg-dl-f')}${pk(`${p}.field`, 'f')} ${sel(`${p}.op`, c.op, [['>=', '≥'], ['<=', '≤'], ['=', '=']])} ${inp(`${p}.val`, c.val, 'số', 60)} <span class="help">quá cũ</span> ${inp(`${p}.age`, c.age, '60s', 55)}`;
    return `<div class="lg-r">${kind} ${body} <button type="button" class="lg-x" data-del="${p}" title="Xoá">✕</button></div>`;
  }
  function timerRow(t, oi, ti) {
    const p = `${oi}.timers.${ti}`;
    return `<div class="lg-r">${inp(`${p}.on`, t.on, 'bật 06:00', 80)} → ${inp(`${p}.off`, t.off, 'tắt 06:30', 80)} ${inp(`${p}.days`, t.days, 'ngày t2-t6', 90)} ${inp(`${p}.date`, t.date, '1 lần 2026-12-31', 130)} <button type="button" class="lg-x" data-del="${p}" title="Xoá">✕</button></div>`;
  }
  function offForm(o, oi) {
    const p = `${oi}.off`; const x = o || { mode: 'hold', wait: '' };
    const modes = [['hold', 'Giữ nguyên trạng thái'], ['off', 'Tắt'], ['on', 'Bật'], ['schedule', 'Theo giờ'], ['follow', 'Theo đầu vào / thiết bị'], ['level', 'Theo mức (bơm bồn…)'], ['cycle', 'Chạy theo chu kỳ']];
    let extra = '';
    if (x.mode === 'schedule') extra = `bật ${inp(`${p}.from`, x.from, '18:00', 60)} tắt ${inp(`${p}.to`, x.to, '05:30', 60)}`;
    else if (x.mode === 'follow') extra = `${inp(`${p}.target`, x.target, 'di2 hoặc tb.field', 140, 'lg-dl-f')}${pk(`${p}.target`, 'any')} <label><input type="checkbox" data-p="${p}.invert"${x.invert ? ' checked' : ''}> đảo</label>`;
    else if (x.mode === 'level') extra = `${inp(`${p}.field`, x.field, 'bon.muc', 120, 'lg-dl-f')}${pk(`${p}.field`, 'f')} ${sel(`${p}.dir`, x.dir, [['<=', 'bật khi thấp (≤)'], ['>=', 'bật khi cao (≥)']])} bật ${inp(`${p}.on`, x.on, '20', 50)} tắt ${inp(`${p}.off`, x.off, '90', 50)} quá cũ ${inp(`${p}.age`, x.age, '30s', 50)}`;
    else if (x.mode === 'cycle') extra = `bật ${inp(`${p}.onT`, x.onT, '10m', 55)} tắt ${inp(`${p}.offT`, x.offT, '20m', 55)}`;
    return `<div class="lg-r"><span class="help">Sau</span> ${inp(`${p}.wait`, x.wait, '60s', 55)} <span class="help">mất mạng:</span> ${sel(`${p}.mode`, x.mode || 'hold', modes)} ${extra}</div>`;
  }
  function card(o, oi) {
    const ids = [...new Set([...outIds(), o.id])];
    return `<div class="lg-card"><div class="lg-ch"><b>Đầu ra</b> <input data-p="${oi}.id" value="${esc(o.id)}" list="lg-dl-o" style="width:150px"> <span class="help">${esc(lbl(o.id))}</span><span class="lg-sp"></span><button type="button" class="lg-x" data-del="${oi}" title="Xoá đầu ra">🗑</button></div>
      <div class="lg-sec"><b>Chỉ cho bật khi</b> <span class="help">(mọi điều kiện)</span>${o.need.map((c, ci) => condRow(c, oi, ci)).join('')}
        <div class="lg-r"><button type="button" data-addc="${oi}">＋ Điều kiện</button> <label><input type="checkbox" data-p="${oi}.hold"${o.hold ? ' checked' : ''}> đang bật mà mất điều kiện thì tự tắt</label></div></div>
      <div class="lg-sec"><b>Liên động</b> <span class="help">không bật khi đầu ra này đang bật:</span> ${inp(`${oi}.block`, o.block, ids.filter((x) => x !== o.id).slice(0, 2).join(', ') || 'do2', 200, 'lg-dl-o')}${pk(`${oi}.block`, 'out')}
        <b style="margin-left:10px">Tự tắt sau</b> ${inp(`${oi}.maxon`, o.maxon, '30m', 60)}</div>
      <div class="lg-sec"><b>Hẹn giờ</b>${o.timers.map((t, ti) => timerRow(t, oi, ti)).join('')}<div class="lg-r"><button type="button" data-addt="${oi}">＋ Mốc giờ</button></div></div>
      <div class="lg-sec"><b>Khi mất mạng</b>${offForm(o.off, oi)}</div>
      <div class="lg-sec"><b>Chủ trạm được tự đặt</b> ${inp(`${oi}.allow`, o.allow || '', 'level bon.muc 0..100, cycle', 280)} <span class="help">hẹn giờ và “tự tắt sau” luôn được</span></div></div>`;
  }
  function draw() {
    host.innerHTML = `<div class="lg-r"><b>Múi giờ</b> UTC+ ${inp('tz', model.tz, '7', 50)}<span class="lg-sp"></span><button type="button" id="lg-addo" class="fit">＋ Thêm đầu ra</button></div>
      <datalist id="lg-dl-f">${fieldNames().map((k) => `<option value="${esc(k)}">${esc(names.f[k])}</option>`).join('')}</datalist>
      <datalist id="lg-dl-o">${outIds().map((k) => `<option value="${esc(k)}">${esc(lbl(k))}</option>`).join('')}</datalist>
      ${tplPanel()}
      ${model.outs.map(card).join('') || '<p class="help">Chưa có đầu ra nào — bấm “＋ Thêm đầu ra”.</p>'}
      <p class="help">Form tự viết text ở tab Code (bỏ các chú thích #). Kiểm tra + bảng dịch cập nhật ngay.</p>`;
  }

  /* ---------- sửa model theo đường dẫn "oi.need.0.field" ---------- */
  function setPath(path, v) {
    const k = path.split('.');
    if (k[0] === 'tz') { model.tz = v; return; }
    let o = model.outs[Number(k[0])]; if (!o) return;
    for (let i = 1; i < k.length - 1; i++) { o = o[k[i]]; if (!o) return; }
    const last = k[k.length - 1];
    if (k[1] === 'need' && last === 't') { const c = o; const t = v; Object.keys(c).forEach((x) => delete c[x]); Object.assign(c, t === 'di' ? { t: 'di', n: '1', is: '1' } : { t: 'f', field: '', op: '>=', val: '', age: '' }); return; }
    if (k[1] === 'off' && last === 'mode') { const w = o.wait; Object.keys(o).forEach((x) => delete o[x]); Object.assign(o, { wait: w, mode: v, from: '', to: '', target: '', invert: false, field: '', dir: '<=', on: '', off: '', age: '', onT: '', offT: '' }); return; }
    o[last] = v;
  }
  host.addEventListener('input', (e) => {
    const t = e.target; const p = t.dataset?.p; if (!p) return;
    const v = t.type === 'checkbox' ? t.checked : t.value;
    // vừa nhập: ghi model + text, không vẽ lại (giữ con trỏ); ô chọn kiểu thì vẽ lại vì form đổi
    setPath(p, v); push();
    if (/\.(t|mode)$/.test(p)) draw();
  });
  host.addEventListener('change', (e) => { if (e.target.dataset?.p && e.target.type === 'checkbox') { setPath(e.target.dataset.p, e.target.checked); push(); } });
  host.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'lg-addo') {
      const used = new Set(model.outs.map((o) => o.id)); const free = outIds().find((x) => !used.has(x)) || (used.has('do1') ? 'do2' : 'do1');
      model.outs.push({ id: free, need: [], hold: false, block: '', maxon: '', timers: [], off: null }); push(); draw(); return;
    }
    if (b.dataset.addc !== undefined) { model.outs[b.dataset.addc].need.push({ t: 'di', n: '1', is: '1' }); push(); draw(); return; }
    if (b.dataset.addt !== undefined) { model.outs[b.dataset.addt].timers.push({ on: '06:00', off: '06:30', days: '', date: '' }); push(); draw(); return; }
    if (b.dataset.del !== undefined) {
      const k = b.dataset.del.split('.');
      if (k.length === 1) model.outs.splice(Number(k[0]), 1); else model.outs[Number(k[0])][k[1]].splice(Number(k[2]), 1);
      push(); draw();
    }
  });

  /* ---------- bộ chọn thanh ghi / đầu ra (cây thiết bị → field, có giá trị hiện tại) ---------- */
  let info = null;
  function pickItems(mode) {
    const v = info?.values || {}; const out = [];
    const val = (k) => { const [d, f] = k.split('.'); const x = v?.[d]?.[f]; return x == null ? '' : String(x); };
    if (mode === 'out') {
      for (const c of Object.keys(names.do || {})) out.push(['Đầu ra trên board', `do${c}`, names.do[c], '']);
      for (const k of Object.keys(names.out || {})) out.push([k.split('.')[0], k, names.out[k], val(k)]);
    } else {
      if (mode === 'any') for (let n = 1; n <= 8; n++) out.push(['Đầu vào trên board', `di${n}`, names.di?.[n] || '', '']);
      const seen = new Set();
      for (const k of [...Object.keys(names.f || {}), ...Object.keys(names.out || {})]) { if (seen.has(k)) continue; seen.add(k); out.push([k.split('.')[0], k, names.f?.[k] || names.out?.[k] || '', val(k)]); }
    }
    return out;
  }
  function openPicker(mode, cb) {
    const items = pickItems(mode);
    const ov = document.createElement('div'); ov.className = 'lg-pickov';
    ov.innerHTML = `<div class="lg-pick" role="dialog" aria-label="Chọn"><div class="lg-r"><input type="search" placeholder="Tìm theo tên / mã / thiết bị…" style="flex:1"><button type="button" data-x>Đóng</button></div><div class="lg-pl"></div></div>`;
    document.body.appendChild(ov);
    const q = ov.querySelector('input'); const list = ov.querySelector('.lg-pl');
    const render = () => {
      const f = q.value.trim().toLowerCase(); let g = ''; let html = '';
      for (const [grp, key, label, v] of items) {
        if (f && !`${grp} ${key} ${label}`.toLowerCase().includes(f)) continue;
        if (grp !== g) { g = grp; html += `<div class="lg-pg">${esc(grp)}</div>`; }
        html += `<button type="button" class="lg-pi" data-k="${esc(key)}"><b>${esc(key)}</b> <span>${esc(label)}</span>${v !== '' ? `<em>${esc(v)}</em>` : ''}</button>`;
      }
      list.innerHTML = html || '<p class="help">Gateway chưa báo danh sách tên (cần online ít nhất một lần). Có thể gõ tay.</p>';
    };
    render(); q.addEventListener('input', render); q.focus();
    const close = () => ov.remove();
    ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('[data-x]')) return close(); const b = e.target.closest('[data-k]'); if (b) { close(); cb(b.dataset.k); } });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }
  host.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]'); if (!b) return;
    const path = b.dataset.pick; const mode = b.dataset.mode;
    openPicker(mode, (k) => {
      let v = k;
      if (mode === 'out') { const k0 = path.split('.'); const cur = String(model.outs[Number(k0[0])]?.block || '').split(',').map((x) => x.trim()).filter(Boolean); if (!cur.includes(k)) cur.push(k); v = cur.join(', '); }
      setPath(path, v); push(); draw();
    });
  });

  /* ---------- mẫu dựng sẵn ---------- */
  const TPL = {
    level: { name: 'Bơm theo mức bồn (mất mạng vẫn chạy theo mức)', p: [['out', 'Đầu ra (bơm)', 'do1', 'out'], ['field', 'Mức bồn (thiết bị.field)', 'bon.muc', 'f'], ['low', 'Bật khi ≤', '20'], ['high', 'Tắt khi ≥', '90']],
      make: (a) => [{ id: a.out, need: [], hold: false, block: '', maxon: '', timers: [], off: { wait: '2m', mode: 'level', dir: '<=', field: a.field, on: a.low, off: a.high, age: '60s', from: '', to: '', target: '', invert: false, onT: '', offT: '' } }] },
    alt: { name: 'Luân phiên 2 bơm (liên động hai chiều)', p: [['a', 'Bơm A', 'do1', 'out'], ['b', 'Bơm B', 'do2', 'out']],
      make: (a) => [mk(a.a, { block: a.b }), mk(a.b, { block: a.a })] },
    dry: { name: 'Bảo vệ chạy khô (cần đủ mức mới chạy)', p: [['out', 'Đầu ra (bơm)', 'do1', 'out'], ['field', 'Mức nguồn nước', 'gieng.muc', 'f'], ['min', 'Tối thiểu ≥', '10']],
      make: (a) => [mk(a.out, { hold: true, need: [{ t: 'f', field: a.field, op: '>=', val: a.min, age: '60s' }] })] },
    fan: { name: 'Quạt theo nhiệt độ (mất mạng)', p: [['out', 'Đầu ra (quạt)', 'do3', 'out'], ['field', 'Nhiệt độ', 'chuong.nhiet', 'f'], ['on', 'Bật khi ≥', '32'], ['off', 'Tắt khi ≤', '29']],
      make: (a) => [mk(a.out, { off: { wait: '', mode: 'level', dir: '>=', field: a.field, on: a.on, off: a.off, age: '', from: '', to: '', target: '', invert: false, onT: '', offT: '' } })] },
    timer: { name: 'Chạy theo giờ + giới hạn thời gian', p: [['out', 'Đầu ra', 'do1', 'out'], ['on', 'Bật lúc', '06:00'], ['off', 'Tắt lúc', '06:30'], ['max', 'Tự tắt sau', '30m']],
      make: (a) => [mk(a.out, { maxon: a.max, timers: [{ on: a.on, off: a.off, days: '', date: '' }] })] },
    follow: { name: 'Mất mạng: theo đầu vào (công tắc / cảm biến)', p: [['out', 'Đầu ra', 'do1', 'out'], ['src', 'Theo (di2 hoặc thiết bị.field)', 'di2', 'any']],
      make: (a) => [mk(a.out, { off: { wait: '', mode: 'follow', target: a.src, invert: false, from: '', to: '', field: '', dir: '<=', on: '', off: '', age: '', onT: '', offT: '' } })] },
  };
  function mk(id, extra) { return { id, need: [], hold: false, block: '', maxon: '', timers: [], off: null, ...extra }; }
  function tplPanel() {
    return `<details class="lg-tpl"><summary>＋ Thêm từ mẫu dựng sẵn</summary><div class="lg-r"><select id="lg-tsel">${Object.entries(TPL).map(([k, t]) => `<option value="${k}">${esc(t.name)}</option>`).join('')}</select></div><div id="lg-tform"></div></details>`;
  }
  function tplForm() {
    const k = $('#lg-tsel')?.value; const t = TPL[k]; if (!t) return;
    $('#lg-tform').innerHTML = `<div class="lg-r">${t.p.map(([id, lab, def, kind]) => `<label class="lg-tp">${esc(lab)}<span><input data-t="${id}" value="${esc(def)}" style="width:130px">${kind ? `<button type="button" class="lg-pk" data-tpick="${id}" data-mode="${kind}">📂</button>` : ''}</span></label>`).join('')} <button type="button" id="lg-tadd" class="primary">Thêm vào chương trình</button></div>`;
  }
  host.addEventListener('change', (e) => { if (e.target.id === 'lg-tsel') tplForm(); });
  host.addEventListener('toggle', (e) => { if (e.target.classList?.contains('lg-tpl') && e.target.open) tplForm(); }, true);
  host.addEventListener('click', (e) => {
    const pb = e.target.closest('[data-tpick]');
    if (pb) { openPicker(pb.dataset.mode, (k) => { const i = host.querySelector(`[data-t="${pb.dataset.tpick}"]`); if (i) i.value = k; }); return; }
    if (!e.target.closest('#lg-tadd')) return;
    const a = {}; host.querySelectorAll('[data-t]').forEach((i) => { a[i.dataset.t] = i.value.trim(); });
    for (const o of TPL[$('#lg-tsel').value].make(a)) {
      const ex = model.outs.find((x) => x.id === o.id);
      if (!ex) model.outs.push(o);
      else { ex.need.push(...o.need); ex.hold ||= o.hold; ex.block = [ex.block, o.block].filter(Boolean).join(', '); ex.maxon ||= o.maxon; ex.timers.push(...o.timers); ex.off ||= o.off; }
    }
    push(); draw();
  });

  /* ---------- tab ---------- */
  const PANES = { map: () => $('#lg-map'), ui: () => host, code: () => $('#lg-ed'), sim: () => $('#lg-sim') };
  function show(t) {
    if (t !== 'code') {
      try { model = parse(ta.value); } catch (e) { $('#lg-state').textContent = `Form chưa hiểu text này (${e.message}) — sửa ở tab Code.`; $('#lg-state').className = 'help bad'; t = 'code'; }
    }
    tab = t;
    for (const [k, f] of Object.entries(PANES)) { const el = f(); if (el) el.hidden = k !== t; }
    $('#lg-snip').hidden = t !== 'code';
    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    if (t === 'ui') draw();
    document.dispatchEvent(new CustomEvent('lg-tab', { detail: t }));
  }
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
  document.addEventListener('lg-names', (e) => { names = e.detail || {}; if (tab === 'ui') draw(); });
  document.addEventListener('lg-info', (e) => { info = e.detail; });
  document.addEventListener('lg-text-set', () => show(tab));
  window.LG = { parse, toText, names: () => names, info: () => info, model: () => model, show, openPicker, tab: () => tab };
  show('ui');
})();
