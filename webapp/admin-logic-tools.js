'use strict';
/**
 * Cảnh báo giới hạn / xung đột cho trang soạn logic offline.
 * Dựa trên window.LG do admin-logic-ui.js cung cấp (parse text → model, model → text). Chỉ chạy trên trình duyệt;
 * server + board vẫn là chuẩn.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const ta = $('#lg-text');
  if (!ta || !window.LG) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const currentModel = () => { try { return window.LG.parse(ta.value); } catch { return null; } };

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

  // ---------- liên kết sự kiện ----------
  let wt = null;
  const later = () => { clearTimeout(wt); wt = setTimeout(drawWarn, 200); };
  ta.addEventListener('input', later);
  document.addEventListener('lg-text-set', later);
  document.addEventListener('lg-names', later);
  document.addEventListener('lg-tab', drawWarn);
  drawWarn();
})();
