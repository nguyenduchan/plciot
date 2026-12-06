'use strict';
/**
 * Công cụ cho trang soạn logic offline (tab Bản đồ I/O, Mô phỏng, cảnh báo, và trình soạn Code nâng cao).
 * Dựa trên window.LG do admin-logic-ui.js cung cấp (parse text → model, model → text). Chỉ chạy trên trình duyệt;
 * server + board vẫn là chuẩn (mô phỏng chỉ để xem trước, gần đúng).
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const ta = $('#lg-text');
  if (!ta || !window.LG) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DAY = ['t2', 't3', 't4', 't5', 't6', 't7', 'cn'];
  const dur = (s, d = 0) => { const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i.exec(String(s || '').trim()); return m ? Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()]) : d; };
  const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const dayset = (txt) => {
    if (!txt) return null; const out = new Set();
    for (const part of String(txt).toLowerCase().split(',').filter(Boolean)) { const [a, b] = part.split('-'); const ia = DAY.indexOf(a); const ib = b === undefined ? ia : DAY.indexOf(b); if (ia < 0 || ib < 0) return null; for (let i = ia; ; i = (i + 1) % 7) { out.add(i); if (i === ib) break; } }
    return out;
  };
  const inWin = (a, b, now) => (a < b ? now >= a && now < b : now >= a || now < b);
  const currentModel = () => { try { return window.LG.parse(ta.value); } catch { return null; } };
  const fieldsOf = (mdl) => {
    const s = new Set();
    for (const o of mdl.outs) {
      for (const c of o.need) if (c.t === 'f') s.add(c.field);
      if (o.off?.mode === 'level' && o.off.field) s.add(o.off.field);
      if (o.off?.mode === 'follow' && o.off.target && !/^di[1-8]$/i.test(o.off.target)) s.add(o.off.target);
    }
    return [...s].filter(Boolean);
  };

  /* ======================= CẢNH BÁO (luôn hiện dưới trình soạn) ======================= */
  function warnings(mdl) {
    const W = []; const names = window.LG.names(); const known = new Set([...Object.keys(names.f || {}), ...Object.keys(names.out || {})]);
    const ids = new Set(mdl.outs.map((o) => o.id));
    const add = (lvl, msg) => W.push({ lvl, msg });
    if (mdl.outs.length > 32) add('bad', `Có ${mdl.outs.length} đầu ra — tối đa 32.`);
    const fo = mdl.outs.filter((o) => o.id.includes('.')).length; if (fo > 8) add('bad', `Có ${fo} đầu ra là thiết bị RS485/TCP — board chỉ hỗ trợ tối đa 8.`);
    for (const o of mdl.outs) {
      const t = o.id;
      if (o.need.length > 4) add('bad', `${t}: ${o.need.length}/4 điều kiện — vượt giới hạn. Gộp bớt hoặc tách sang đầu ra trung gian.`);
      else if (o.need.length === 4) add('warn', `${t}: đã dùng 4/4 điều kiện (hết chỗ thêm).`);
      if (o.timers.length > 4) add('bad', `${t}: ${o.timers.length}/4 mốc hẹn giờ.`);
      if (o.hold && !o.need.length) add('bad', `${t}: bật “tự tắt khi mất điều kiện” nhưng chưa có điều kiện nào.`);
      const names0 = Object.keys(names.do || {}).map((c) => `do${c}`);
      if (/^do\d$/.test(t) && names0.length && !names0.includes(t)) add('warn', `${t}: gateway không báo đầu ra này.`);
      if (!/^do\d$/.test(t) && known.size && !known.has(t)) add('warn', `${t}: không thấy trong danh sách đầu ra ghi được của gateway.`);
      const blk = String(o.block || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (blk.includes(t)) add('bad', `${t}: liên động với chính nó.`);
      for (const b of blk) if (!ids.has(b)) add('info', `${t}: liên động với ${b} nhưng ${b} chưa có luật ở đây (vẫn có tác dụng nếu ${b} bật thật).`);
      for (const c of o.need) {
        if (c.t === 'f') { if (known.size && !Object.keys(names.f || {}).includes(c.field)) add('warn', `${t}: thanh ghi “${c.field}” không có trong danh sách của gateway.`); }
        if (c.t === 'f' && c.val === '') add('bad', `${t}: điều kiện ${c.field} chưa nhập số.`);
      }
      for (const x of o.timers) { if (x.on && x.off && x.on === x.off) add('bad', `${t}: mốc giờ bật = tắt (${x.on}).`); if (!x.on && !x.off) add('warn', `${t}: có mốc hẹn giờ trống.`); }
      const f = o.off;
      if (f?.mode === 'level') {
        const on = Number(f.on); const off = Number(f.off);
        if (Number.isNaN(on) || Number.isNaN(off)) add('bad', `${t}: mất mạng/theo mức — chưa nhập ngưỡng.`);
        else if (f.dir === '<=' ? on >= off : on <= off) add('bad', `${t}: ngưỡng theo mức mâu thuẫn (cần khoảng trễ giữa bật và tắt).`);
        if (!f.field) add('bad', `${t}: theo mức nhưng chưa chọn thanh ghi.`);
      }
      if (f?.mode === 'follow' && !f.target) add('bad', `${t}: theo đầu vào nhưng chưa chọn nguồn.`);
      if (f?.mode === 'follow' && ids.has(f.target)) add('info', `${t}: theo đầu ra ${f.target} khi mất mạng.`);
      if (!o.need.length && !o.timers.length && !o.off && !o.maxon && !blk.length) add('info', `${t}: chưa có luật nào (bật/tắt tự do).`);
    }
    // vòng follow giữa các đầu ra
    const fol = new Map(mdl.outs.filter((o) => o.off?.mode === 'follow').map((o) => [o.id, o.off.target]));
    for (const id of fol.keys()) { let c = id; const seen = new Set(); while (fol.has(c) && !seen.has(c)) { seen.add(c); c = fol.get(c); if (c === id) { add('bad', `${id}: vòng “theo” (${[...seen].join(' → ')} → ${id}).`); break; } } }
    return W;
  }
  function drawWarn() {
    const box = $('#lg-warn'); if (!box) return; const mdl = currentModel();
    if (!mdl) { box.innerHTML = ''; return; }
    const W = warnings(mdl); const ic = { bad: '✖', warn: '⚠', info: 'ℹ' };
    box.innerHTML = W.length ? W.map((w) => `<div class="lg-w ${w.lvl}">${ic[w.lvl]} ${esc(w.msg)}</div>`).join('') : '<div class="lg-w ok">✔ Không có cảnh báo về giới hạn hay xung đột.</div>';
  }

  /* ======================= MÔ PHỎNG ======================= */
  let simIn = null;
  function simDefaults(mdl) {
    const vals = window.LG.info()?.values || {}; const f = {};
    for (const k of fieldsOf(mdl)) { const [d, n] = k.split('.'); const v = vals?.[d]?.[n]; f[k] = { v: v == null ? '' : String(v), stale: false }; }
    const st = {}; for (const o of mdl.outs) st[o.id] = { on: false, run: 0, req: 'none' };
    const d = new Date();
    return { di: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 }, f, st, day: (d.getDay() + 6) % 7, time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, offline: false, offMin: 5 };
  }
  function evalSim(mdl, inp) {
    const now = hm(inp.time) ?? 0; const res = {}; const nm = window.LG.names();
    const blocksOf = (o) => String(o.block || '').split(',').map((x) => x.trim()).filter(Boolean);
    const valOf = (k) => { const x = inp.f[k]; if (!x || x.stale || x.v === '' || Number.isNaN(Number(x.v))) return null; return Number(x.v); };
    const cond = (c) => {
      if (c.t === 'di') return { ok: inp.di[c.n] === Number(c.is), txt: `DI${c.n}${nm.di?.[c.n] ? ` (${nm.di[c.n]})` : ''} = ${inp.di[c.n]}, cần ${c.is}` };
      const v = valOf(c.field); if (v == null) return { ok: false, txt: `${c.field}: mất số liệu` };
      const n = Number(c.val); const ok = c.op === '>=' ? v >= n : c.op === '<=' ? v <= n : v === n;
      return { ok, txt: `${c.field} = ${v}, cần ${c.op === '=' ? '=' : c.op === '>=' ? '≥' : '≤'} ${n}` };
    };
    const timerNow = (o) => o.timers.some((t) => { const a = hm(t.on); const b = hm(t.off); if (a == null || b == null) return false; const ds = dayset(t.days); return (!ds || ds.has(inp.day)) && inWin(a, b, now); });
    const onOf = (id) => (res[id] ? res[id].on : Boolean(inp.st[id]?.on));
    for (const o of mdl.outs) {
      const st = inp.st[o.id] || { on: false, run: 0, req: 'none' }; const why = []; let on = false;
      const w = dur(o.off?.wait, 60);
      const offline = inp.offline && inp.offMin * 60 >= w;
      if (inp.offline && !offline) why.push(`Mất mạng ${inp.offMin} phút < thời gian chờ ${Math.round(w / 60 * 10) / 10} phút → vẫn chạy như bình thường.`);
      if (offline) {
        const f = o.off || { mode: 'hold' }; why.push(`Đã mất mạng quá ${Math.round(w / 60 * 10) / 10} phút → chế độ “${f.mode}”.`);
        if (f.mode === 'on') on = true;
        else if (f.mode === 'off') on = false;
        else if (f.mode === 'hold') { on = st.on; why.push('Giữ nguyên trạng thái trước đó.'); }
        else if (f.mode === 'schedule') { const a = hm(f.from); const b = hm(f.to); on = a != null && b != null && inWin(a, b, now); why.push(`Giờ ${inp.time} ${on ? 'trong' : 'ngoài'} khoảng ${f.from}–${f.to}.`); }
        else if (f.mode === 'follow') {
          let v; if (/^di[1-8]$/i.test(f.target)) v = inp.di[Number(f.target.slice(2))]; else { const x = valOf(f.target); v = x == null ? null : x; }
          if (v == null) { on = false; why.push(`${f.target}: mất số liệu → tắt.`); } else { on = (v !== 0) !== Boolean(f.invert); why.push(`${f.target} = ${v}${f.invert ? ' (đảo)' : ''} → ${on ? 'bật' : 'tắt'}.`); }
        } else if (f.mode === 'level') {
          const v = valOf(f.field); const A = Number(f.on); const B = Number(f.off);
          if (v == null) { on = false; why.push(`${f.field}: mất số liệu → tắt.`); } else {
            const upOn = f.dir === '<=' ? v <= A : v >= A; const upOff = f.dir === '<=' ? v >= B : v <= B;
            on = st.on ? !upOff : upOn; why.push(`${f.field} = ${v}; bật khi ${f.dir === '<=' ? '≤' : '≥'} ${A}, tắt khi ${f.dir === '<=' ? '≥' : '≤'} ${B}; đang ${st.on ? 'bật' : 'tắt'} → ${on ? 'bật' : 'tắt'}.`);
          }
        } else if (f.mode === 'cycle') { const on_ = dur(f.onT); const off_ = dur(f.offT); const t = inp.offMin * 60 - w; on = on_ + off_ > 0 && (t % (on_ + off_)) < on_; why.push(`Chu kỳ bật ${f.onT} / tắt ${f.offT}, đã chạy ${Math.round(t / 60)} phút → ${on ? 'đang bật' : 'đang tắt'}.`); }
        res[o.id] = { on, why }; continue;
      }
      const checks = o.need.map(cond); const ok = checks.every((c) => c.ok);
      for (const c of checks) why.push(`${c.ok ? '✔' : '✖'} ${c.txt}`);
      const tn = timerNow(o); if (o.timers.length) why.push(`Hẹn giờ: ${tn ? 'đang trong khoảng bật' : 'ngoài khoảng bật'} (${inp.time}).`);
      const blockers = []; for (const b of blocksOf(o)) if (onOf(b)) blockers.push(b);
      for (const o2 of mdl.outs) if (o2.id !== o.id && blocksOf(o2).includes(o.id) && onOf(o2.id)) blockers.push(o2.id);
      if (st.req === 'off') { on = false; why.push('Người dùng yêu cầu TẮT.'); }
      else if (st.on) {
        on = true;
        if (o.maxon && st.run * 60 >= dur(o.maxon)) { on = false; why.push(`Đã chạy ${st.run} phút ≥ giới hạn ${o.maxon} → tự tắt.`); }
        else if (o.hold && o.need.length && !ok) { on = false; why.push('Mất điều kiện và đang bật “hold” → tự tắt.'); }
        else if (o.timers.length && !tn && st.req !== 'on') why.push('Giữ trạng thái bật (hẹn giờ chỉ kích hoạt theo sự kiện).');
      } else if (st.req === 'on' || tn) {
        if (!ok) why.push('Không đủ điều kiện nên không bật.');
        else if (blockers.length) why.push(`Bị liên động bởi ${blockers.join(', ')} đang bật → không bật.`);
        else { on = true; why.push(st.req === 'on' ? 'Người dùng yêu cầu BẬT và đủ điều kiện → bật.' : 'Đến giờ hẹn và đủ điều kiện → bật.'); }
      } else why.push('Không có yêu cầu bật → giữ tắt.');
      res[o.id] = { on, why };
    }
    return res;
  }
  function simBuild() {
    const box = $('#lg-sim'); const mdl = currentModel();
    if (!mdl) { box.innerHTML = '<p class="help">Sửa lỗi cú pháp ở tab Code trước.</p>'; return; }
    const nm = window.LG.names(); simIn = simDefaults(mdl);
    const flds = fieldsOf(mdl);
    box.innerHTML = `<p class="help">Xem trước gần đúng bằng cách đặt tình huống giả; board vẫn là chuẩn khi chạy thật.</p>
      <div class="lg-sg"><label>Thứ <select data-s="day">${DAY.map((d, i) => `<option value="${i}"${i === simIn.day ? ' selected' : ''}>${d}</option>`).join('')}</select></label>
        <label>Giờ <input data-s="time" value="${esc(simIn.time)}" style="width:70px"></label>
        <label><input type="checkbox" data-s="offline"> Mất mạng</label><label>đã mất <input data-s="offMin" type="number" min="0" value="5" style="width:70px"> phút</label></div>
      <div class="lg-sg"><b>Đầu vào</b>${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<label title="${esc(nm.di?.[n] || '')}"><input type="checkbox" data-di="${n}"> DI${n}</label>`).join('')}</div>
      ${flds.length ? `<div class="lg-sg"><b>Thanh ghi</b>${flds.map((k) => `<label>${esc(k)} <input data-f="${esc(k)}" value="${esc(simIn.f[k].v)}" style="width:80px"></label><label><input type="checkbox" data-fs="${esc(k)}"> mất số liệu</label>`).join('')}</div>` : ''}
      <table class="lg-simt"><thead><tr><th>Đầu ra</th><th>Đang</th><th>Yêu cầu</th><th>Đã bật (phút)</th><th>Kết quả</th></tr></thead><tbody>${mdl.outs.map((o) => `<tr data-o="${esc(o.id)}"><td><b>${esc(o.id)}</b></td>
        <td><select data-os="on"><option value="0">Tắt</option><option value="1">Bật</option></select></td>
        <td><select data-os="req"><option value="none">—</option><option value="on">Bật</option><option value="off">Tắt</option></select></td>
        <td><input data-os="run" type="number" min="0" value="0" style="width:70px"></td><td class="lg-res"></td></tr>`).join('')}</tbody></table>`;
    simRun();
  }
  function simRun() {
    const box = $('#lg-sim'); const mdl = currentModel(); if (!mdl || !simIn) return;
    for (const e of box.querySelectorAll('[data-s]')) { const k = e.dataset.s; simIn[k] = e.type === 'checkbox' ? e.checked : k === 'day' || k === 'offMin' ? Number(e.value) : e.value; }
    for (const e of box.querySelectorAll('[data-di]')) simIn.di[e.dataset.di] = e.checked ? 1 : 0;
    for (const e of box.querySelectorAll('[data-f]')) if (simIn.f[e.dataset.f]) simIn.f[e.dataset.f].v = e.value;
    for (const e of box.querySelectorAll('[data-fs]')) if (simIn.f[e.dataset.fs]) simIn.f[e.dataset.fs].stale = e.checked;
    for (const tr of box.querySelectorAll('tr[data-o]')) { const s = simIn.st[tr.dataset.o]; if (!s) continue; s.on = tr.querySelector('[data-os=on]').value === '1'; s.req = tr.querySelector('[data-os=req]').value; s.run = Number(tr.querySelector('[data-os=run]').value) || 0; }
    const r = evalSim(mdl, simIn);
    for (const tr of box.querySelectorAll('tr[data-o]')) { const x = r[tr.dataset.o]; tr.querySelector('.lg-res').innerHTML = x ? `<span class="lg-pill ${x.on ? 'on' : ''}">${x.on ? 'BẬT' : 'TẮT'}</span><ul>${x.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''; }
  }
  $('#lg-sim')?.addEventListener('input', simRun);
  $('#lg-sim')?.addEventListener('change', simRun);

  /* ======================= BẢN ĐỒ I/O ======================= */
  function mapBuild() {
    const box = $('#lg-map'); const mdl = currentModel();
    if (!mdl) { box.innerHTML = '<p class="help">Sửa lỗi cú pháp ở tab Code trước.</p>'; return; }
    const nm = window.LG.names(); const vals = window.LG.info()?.values || {};
    const val = (k) => { const [d, f] = k.split('.'); const v = vals?.[d]?.[f]; return v == null ? '' : ` = ${v}`; };
    const src = new Map(); const edges = [];
    const srcNode = (key, label) => { if (!src.has(key)) src.set(key, label); return key; };
    const diLabel = (n) => `DI${n}${nm.di?.[n] ? ` · ${nm.di[n]}` : ''}`;
    for (const o of mdl.outs) {
      for (const c of o.need) edges.push([c.t === 'di' ? srcNode(`di${c.n}`, diLabel(c.n)) : srcNode(c.field, `${c.field}${val(c.field)}`), o.id, 'need', c.t === 'di' ? `= ${c.is}` : `${c.op}${c.val}`]);
      const f = o.off;
      if (f?.mode === 'level' && f.field) edges.push([srcNode(f.field, `${f.field}${val(f.field)}`), o.id, 'level', `mất mạng ${f.dir}${f.on}/${f.dir === '<=' ? '≥' : '≤'}${f.off}`]);
      if (f?.mode === 'follow' && f.target) { const m = /^di([1-8])$/i.exec(f.target); edges.push([m ? srcNode(`di${m[1]}`, diLabel(m[1])) : srcNode(f.target, `${f.target}${val(f.target)}`), o.id, 'follow', 'mất mạng: theo']); }
    }
    const ids = [...mdl.outs.map((o) => o.id)];
    for (const c of Object.keys(nm.do || {})) if (!ids.includes(`do${c}`)) ids.push(`do${c}`);
    for (const k of Object.keys(nm.out || {})) if (!ids.includes(k)) ids.push(k);
    const outLabel = (id) => (/^do\d$/.test(id) ? nm.do?.[id.slice(2)] : nm.out?.[id]) || '';
    const blocks = []; for (const o of mdl.outs) for (const b of String(o.block || '').split(',').map((x) => x.trim()).filter(Boolean)) if (!blocks.some(([x, y]) => (x === b && y === o.id))) blocks.push([o.id, b]);
    for (const [, b] of blocks) if (!ids.includes(b)) ids.push(b);
    const unusedDi = [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => !src.has(`di${n}`));
    box.innerHTML = `<div class="lg-mapw"><svg class="lg-edges"></svg>
      <div class="lg-mc"><h3>Nguồn đọc</h3>${[...src].map(([k, l]) => `<div class="lg-n lg-s" data-n="${esc(k)}">${esc(l)}</div>`).join('') || '<p class="help">Chưa có điều kiện / theo nguồn nào.</p>'}
        ${unusedDi.length ? `<p class="help">DI chưa dùng: ${unusedDi.map((n) => `DI${n}`).join(', ')}</p>` : ''}</div>
      <div class="lg-mc"><h3>Đầu ra</h3>${ids.map((id) => { const o = mdl.outs.find((x) => x.id === id); const tags = o ? [o.need.length && `${o.need.length} đk`, o.hold && 'hold', o.maxon && `maxon ${o.maxon}`, o.timers.length && `${o.timers.length} giờ`, o.off && o.off.mode !== 'hold' && `mất mạng:${o.off.mode}`].filter(Boolean).join(' · ') : 'chưa có luật'; return `<div class="lg-n lg-o${o ? '' : ' none'}" data-n="${esc(id)}"><b>${esc(id)}</b> ${esc(outLabel(id))}<small>${esc(tags)}</small></div>`; }).join('')}</div></div>
      <p class="help"><span class="lg-k need"></span> điều kiện bật &nbsp; <span class="lg-k follow"></span> theo (mất mạng) &nbsp; <span class="lg-k level"></span> theo mức (mất mạng) &nbsp; <span class="lg-k block"></span> liên động. Bấm một ô để làm nổi bật quan hệ.</p>`;
    requestAnimationFrame(() => drawEdges(box, edges, blocks));
    box.onclick = (e) => { const n = e.target.closest('[data-n]'); box._sel = n && box._sel !== n.dataset.n ? n.dataset.n : null; drawEdges(box, edges, blocks); };
  }
  function drawEdges(box, edges, blocks) {
    const wrap = box.querySelector('.lg-mapw'); const svg = box.querySelector('.lg-edges'); if (!wrap || !svg) return;
    const W = wrap.getBoundingClientRect(); svg.setAttribute('width', W.width); svg.setAttribute('height', W.height);
    const pos = (id, side) => { const el = [...wrap.querySelectorAll('[data-n]')].find((x) => x.dataset.n === id); if (!el) return null; const r = el.getBoundingClientRect(); return { x: (side === 'r' ? r.right : r.left) - W.left, y: r.top + r.height / 2 - W.top }; };
    const sel = box._sel; const col = { need: '#2563eb', follow: '#16a34a', level: '#d97706', block: '#dc2626' };
    let html = '';
    const hot = (a, b) => !sel || a === sel || b === sel;
    for (const [s, o, k, txt] of edges) { const a = pos(s, 'r'); const b = pos(o, 'l'); if (!a || !b) continue; const mx = (a.x + b.x) / 2; html += `<path d="M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}" fill="none" stroke="${col[k]}" stroke-width="2"${k !== 'need' ? ' stroke-dasharray="6 4"' : ''} opacity="${hot(s, o) ? 0.9 : 0.12}"><title>${esc(`${s} → ${o}: ${txt}`)}</title></path>`; }
    for (const [x, y] of blocks) { const a = pos(x, 'r'); const b = pos(y, 'r'); if (!a || !b) continue; const bx = Math.max(a.x, b.x) + 26; html += `<path d="M${a.x},${a.y} C${bx},${a.y} ${bx},${b.y} ${b.x},${b.y}" fill="none" stroke="${col.block}" stroke-width="2" opacity="${hot(x, y) ? 0.9 : 0.12}"><title>${esc(`${x} ⟷ ${y}: liên động`)}</title></path>`; }
    svg.innerHTML = html;
    wrap.querySelectorAll('[data-n]').forEach((el) => el.classList.toggle('sel', el.dataset.n === sel));
  }

  /* ======================= TRÌNH SOẠN CODE NÂNG CAO ======================= */
  const hl = $('#lg-hl'); const ed = $('#lg-ed');
  const KW = ['need', 'block', 'maxon', 'timer', 'offline', 'hold', 'invert', 'age', 'schedule', 'follow', 'level', 'cycle', 'on', 'off', 'tz'];
  let errLine = 0;
  function highlight() {
    if (!hl) return;
    const lines = ta.value.split('\n');
    hl.innerHTML = `${lines.map((ln, i) => {
      const ci = ln.indexOf('#'); const code = ci < 0 ? ln : ln.slice(0, ci); const com = ci < 0 ? '' : ln.slice(ci);
      let h = esc(code)
        .replace(/^(\s*)(do[1-8]|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\s*:)/, '$1<span class="h-id">$2</span>$3')
        .replace(/\b(need|block|maxon|timer|offline|hold|invert|age|schedule|follow|level|cycle|tz)\b/g, '<span class="h-kw">$1</span>')
        .replace(/\b(di[1-8])\b/g, '<span class="h-di">$1</span>')
        .replace(/(\d{1,2}:\d{2}|\b\d+(?:\.\d+)?[smhd]?\b)/g, (m, x, off, str) => (/<[^>]*$/.test(str.slice(0, off)) ? m : `<span class="h-num">${m}</span>`))
        .replace(/(\||,)/g, '<span class="h-p">$1</span>');
      if (com) h += `<span class="h-c">${esc(com)}</span>`;
      return `<span class="h-l${i + 1 === errLine ? ' h-err' : ''}">${h || ' '}</span>`;
    }).join('\n')}\n`;
    hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft;
  }
  ta.addEventListener('input', highlight);
  ta.addEventListener('scroll', () => { if (hl) { hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; } });
  const st = $('#lg-state');
  if (st) new MutationObserver(() => { const m = /Dòng (\d+)/.exec(st.textContent); const n = st.classList.contains('bad') && m ? Number(m[1]) : 0; if (n !== errLine) { errLine = n; highlight(); } }).observe(st, { childList: true, characterData: true, attributes: true, subtree: true });

  // gợi ý tự hoàn thành
  const pop = document.createElement('div'); pop.className = 'lg-ac'; pop.hidden = true; ed?.appendChild(pop);
  let acItems = []; let acSel = 0; let acStart = 0;
  const candidates = () => {
    const n = window.LG.names(); const out = [...KW.map((k) => [k, 'từ khoá'])];
    for (const c of Object.keys(n.do || {})) out.push([`do${c}`, n.do[c]]);
    for (const c of Object.keys(n.di || {})) out.push([`di${c}`, n.di[c]]);
    for (const k of Object.keys(n.out || {})) out.push([k, n.out[k]]);
    for (const k of Object.keys(n.f || {})) out.push([k, n.f[k]]);
    return out;
  };
  function acUpdate() {
    const pos = ta.selectionStart; const before = ta.value.slice(0, pos); const m = /[A-Za-z0-9_.\-]+$/.exec(before);
    if (!m || ta.selectionEnd !== pos || /#[^\n]*$/.test(before)) { pop.hidden = true; return; }
    const w = m[0].toLowerCase(); acStart = pos - m[0].length;
    acItems = candidates().filter(([k]) => k.toLowerCase().startsWith(w) && k.toLowerCase() !== w).slice(0, 8);
    if (!acItems.length) { pop.hidden = true; return; }
    acSel = 0; renderAc();
    const lines = before.split('\n'); const lh = 21; const cw = 8.43;
    pop.style.top = `${12 + lines.length * lh - ta.scrollTop}px`; pop.style.left = `${Math.min(12 + acStart * 0 + (lines[lines.length - 1].length - m[0].length) * cw, Math.max(0, ta.clientWidth - 240))}px`; pop.hidden = false;
  }
  const renderAc = () => { pop.innerHTML = acItems.map(([k, l], i) => `<div class="${i === acSel ? 'on' : ''}" data-i="${i}"><b>${esc(k)}</b> <small>${esc(l)}</small></div>`).join(''); };
  function acAccept(i) {
    const it = acItems[i]; if (!it) return; ta.setRangeText(it[0], acStart, ta.selectionStart, 'end'); pop.hidden = true; ta.focus(); ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.addEventListener('input', acUpdate);
  ta.addEventListener('blur', () => setTimeout(() => { pop.hidden = true; }, 150));
  pop.addEventListener('mousedown', (e) => { e.preventDefault(); const d = e.target.closest('[data-i]'); if (d) acAccept(Number(d.dataset.i)); });
  ed?.addEventListener('keydown', (e) => {
    if (pop.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); acSel = (acSel + (e.key === 'ArrowDown' ? 1 : acItems.length - 1)) % acItems.length; renderAc(); }
    else if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); acAccept(acSel); }
    else if (e.key === 'Escape') { e.stopPropagation(); pop.hidden = true; }
  }, true);

  // ---------- liên kết sự kiện ----------
  let wt = null;
  const later = () => { clearTimeout(wt); wt = setTimeout(() => { highlight(); drawWarn(); }, 200); };
  ta.addEventListener('input', later);
  document.addEventListener('lg-text-set', later);
  document.addEventListener('lg-names', later);
  document.addEventListener('lg-tab', (e) => { highlight(); drawWarn(); if (e.detail === 'sim') simBuild(); if (e.detail === 'map') mapBuild(); });
  window.addEventListener('resize', () => { if (window.LG.tab() === 'map') mapBuild(); });
  highlight(); drawWarn();
})();
