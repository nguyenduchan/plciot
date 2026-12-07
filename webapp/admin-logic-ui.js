'use strict';
/**
 * Trang soạn logic: chương trình firmware được giữ dạng text DSL trong #lg-text (ẩn), cú pháp cloud/app/src/logicDsl.js.
 * File này đọc / ghi text <-> model và chuyển tab; phần hiển thị các hàng logic ở admin-logic-rows.js.
 * Dòng nào không đọc được → báo lỗi, chỉ cho nạp lại hoặc soạn lại từ đầu. Lưu ý: ghi lại text sẽ bỏ các chú thích "#".
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const ta = $('#lg-text'); const host = $('#lg-ui');
  if (!ta || !host) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FIELD = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  let names = {}; let info = null; let model = { tz: '7', outs: [] }; let tab = 'ui';
  const MODE_VN = { hold: 'giữ nguyên', off: 'tắt', on: 'bật', schedule: 'theo giờ', follow: 'theo nguồn', level: 'theo mức', cycle: 'chu kỳ' };
  let pushed = null; // text do chính form viết ra: không đọc ngược lại (ô đang điền dở không làm hỏng form)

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
  function push() { ta.value = toText(model); pushed = ta.value; ta.dispatchEvent(new Event('input', { bubbles: true })); }

  /* ---------- tab ---------- */
  const PANES = { ui: () => host, script: () => $('#lg-script') };
  let broken = ''; // chương trình có dòng form không hiểu: không vẽ form (tránh ghi đè bằng bản cũ trong bộ nhớ)
  function drawBroken() {
    host.innerHTML = `<div class="lg-w bad">Giao diện chưa đọc được chương trình này (${esc(broken)}).</div>
      <div class="lg-r"><button type="button" id="lg-reset">Soạn lại từ đầu</button></div>`;
  }
  function show(t) {
    if (t !== 'script' && ta.value !== pushed) { try { model = parse(ta.value); broken = ''; } catch (e) { broken = e.message; } }
    tab = t;
    document.body.dataset.lgtab = t; // CSS: ẩn cột phải ở các tab xem trước
    for (const [k, f] of Object.entries(PANES)) { const el = f(); if (el) el.hidden = k !== t; }
    // phần gửi đề xuất chỉ đi với tab Giao diện; Berry script có phần gửi riêng
    for (const id of ['#lg-dslfoot', '#lg-owner']) $(id).hidden = t !== 'ui';
    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    if (t === 'ui') { if (broken) drawBroken(); else document.dispatchEvent(new Event('lg-draw')); }
    document.dispatchEvent(new CustomEvent('lg-tab', { detail: t }));
  }
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
  document.addEventListener('lg-names', (e) => { names = e.detail || {}; });
  document.addEventListener('lg-info', (e) => { info = e.detail; });
  host.addEventListener('click', (e) => { if (e.target.closest('#lg-reset')) { ta.value = 'tz 7\n'; ta.dispatchEvent(new Event('input', { bubbles: true })); show('ui'); } });
  document.addEventListener('lg-text-set', () => show(tab));
  window.LG = { parse, toText, push, MODE_VN, names: () => names, info: () => info, model: () => model, show, tab: () => tab, broken: () => broken };
  show('ui');
})();
