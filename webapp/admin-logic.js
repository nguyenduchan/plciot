'use strict';
/**
 * Trang quản trị: soạn logic offline cho gateway / board Waveshare bằng text (thay 📝 Logic của GatewayAdmin).
 * Server: cloud/app/src/gatewayLogic.js (/api/v1/radmin/logic/*, vào bằng phiên admin web) — docs/ADMIN-WEB-LOGIC.md.
 * Đề xuất → chủ trạm duyệt (webapp hoặc GatewayApp) → server gửi xuống board qua rpc. Trang này KHÔNG áp trực tiếp.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '');
  const ERR = {
    gateway_not_found: 'Không tìm thấy gateway.', logic_syntax: 'Cú pháp chưa đúng', forbidden: 'Chỉ tài khoản quản trị dùng được trang này.',
    step_up_required: 'Cần xác nhận lại (vân tay / Authenticator) rồi gửi lại.', rate_limited: 'Thao tác quá nhanh, chờ một chút.',
    unauthorized: 'Phiên hết hạn, đăng nhập lại.', session_revoked: 'Phiên đã bị thu hồi, đăng nhập lại.',
  };
  const STATUS = { pending: ['chờ chủ trạm duyệt', ''], applied: ['đã áp dụng', 'ok'], rejected: ['bị từ chối', 'bad'], superseded: ['bị thay thế', ''], failed: ['board từ chối', 'bad'] };
  let gws = []; let cur = null; let current = null; let checkT = null; let seq = 0; let okText = '';

  const msg = (t, cls) => { const m = $('#msg'); m.textContent = t || ''; m.className = cls || ''; };
  async function api(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && ['unauthorized', 'session_revoked', 'app_locked'].includes(j.error)) { try { localStorage.removeItem('session'); } catch { /* không có */ } location.replace('admin-login.html'); }
    if (!r.ok) { const e = new Error(`${ERR[j.error] || j.error || `Lỗi ${r.status}`}${j.message ? `: ${j.message}` : ''}`); e.code = j.error; throw e; }
    return j;
  }

  /* ---------- danh sách gateway ---------- */
  const keyOf = (g) => `${g.site}/${g.device}`;
  function drawList() {
    const q = $('#lg-find').value.trim().toLowerCase();
    $('#lg-list').innerHTML = gws.filter((g) => !q || `${keyOf(g)} ${g.owner || ''}`.toLowerCase().includes(q)).map((g) => `
      <button type="button" class="lg-gw${cur && keyOf(cur) === keyOf(g) ? ' on' : ''}" data-k="${esc(keyOf(g))}">
        <b>${esc(g.owner || '(chưa có chủ)')}</b> <span class="tag">${g.kind === 'mcu' ? 'Waveshare' : 'PC'}</span>
        <small>${esc(keyOf(g))}${g.version ? ` · ${esc(g.version)}` : ''}${g.lastSeen ? ` · ${esc(when(g.lastSeen))}` : ''}</small></button>`).join('') || '<p class="help">Không có gateway.</p>';
  }
  $('#lg-list').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) pick(gws.find((g) => keyOf(g) === b.dataset.k)); });
  $('#lg-find').addEventListener('input', drawList);

  /* ---------- chọn gateway ---------- */
  async function pick(g) {
    if (!g) return;
    cur = g; drawList(); msg('');
    $('#lg-main').hidden = false; $('#lg-side').hidden = false;
    $('#lg-title').textContent = keyOf(g);
    $('#lg-tags').innerHTML = `<span class="tag ${g.allowed ? 'ok' : ''}">${g.kind === 'mcu' ? 'Waveshare' : 'Gateway PC'}</span>`;
    await load(true);
  }
  async function load(fresh) {
    try {
      const j = await api(`/api/v1/radmin/logic?site=${encodeURIComponent(cur.site)}&device=${encodeURIComponent(cur.device)}`);
      current = j.current;
      if (fresh || !$('#lg-text').value.trim() || confirm('Bỏ nội dung đang soạn và nạp bản đang chạy?')) $('#lg-text').value = current?.text || 'tz 7\n';
      drawNames(current?.names); drawProps(j.proposals || []);
      if (current) drawRows(current.rows, []);
      okText = ''; $('#lg-send').disabled = true; state('Đã nạp bản đang chạy' + (current ? ` (rev ${current.rev}, ${when(current.updatedAt)})` : ' (gateway chưa báo chương trình)') + '.');
    } catch (e) { msg(e.message, 'err'); }
  }
  $('#lg-load').addEventListener('click', () => load(false));

  /* ---------- hiển thị ---------- */
  const state = (t, cls) => { const s = $('#lg-state'); s.textContent = t; s.className = `help ${cls || ''}`; $('#lg-text').classList.toggle('bad', cls === 'bad'); };
  function drawRows(rows, changed) {
    const ch = new Set((changed || []).map(String));
    $('#lg-rows').innerHTML = rows?.length ? `<table class="lg-rows">${rows.map((r) => `<tr class="${ch.has(String(r.ch ?? r.id ?? r.name)) || r.changed ? 'chg' : ''}"><td><b>${esc(r.name || r.title || r.ch || '')}</b>${(r.user || []).length ? `<ul>${r.user.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${r.timer?.length ? `<ul>${r.timer.map((x) => `<li>⏰ ${esc(x)}</li>`).join('')}</ul>` : ''}${r.offline ? `<div class="help">Mất mạng: ${esc(r.offline)}</div>` : ''}</td></tr>`).join('')}</table>` : 'Chưa có dòng nào.';
  }
  function drawNames(n) {
    const items = [];
    for (const [c, v] of Object.entries(n?.do || {})) items.push([`do${c}`, v]);
    for (const [c, v] of Object.entries(n?.di || {})) items.push([`di${c}`, v]);
    for (const [k, v] of Object.entries(n?.out || {})) items.push([k, v]);
    for (const [k, v] of Object.entries(n?.f || {})) items.push([k, v]);
    $('#lg-names').innerHTML = items.length ? items.map(([k, v]) => `<button type="button" data-ins="${esc(k)}" title="${esc(v)}">${esc(k)}</button>`).join('') : 'Gateway chưa báo danh sách tên (cần online ít nhất một lần).';
  }
  function drawProps(list) {
    $('#lg-props').innerHTML = list.length ? list.map((p) => `<div class="lg-prop"><span class="tag ${STATUS[p.status]?.[1] || ''}">${esc(STATUS[p.status]?.[0] || p.status)}</span> #${p.id} · ${esc(p.by)} · ${esc(when(p.createdAt))}${p.note ? `<br>${esc(p.note)}` : ''}${p.result ? `<br><small>${esc(p.result)}</small>` : ''}</div>`).join('') : 'Chưa có đề xuất.';
  }

  /* ---------- chèn nhanh ---------- */
  const SNIP = [
    ['need', ' | need di1=1, hold'], ['block', ' | block do2'], ['maxon', ' | maxon 30m'], ['timer', ' | timer 06:00-06:30 t2-t6'],
    ['mất mạng: tắt', ' | offline 2m: off'], ['level', ' | offline 2m: level tb.field on<=20 off>=90 age 60s'], ['theo giờ', ' | offline: schedule 18:00-05:30'],
    ['follow', ' | offline: follow di2'], ['chu kỳ', ' | offline: cycle on 10m off 20m'],
  ];
  $('#lg-snip').innerHTML = SNIP.map(([t, v], i) => `<button type="button" data-s="${i}">${esc(t)}</button>`).join('');
  function insert(text) {
    const ta = $('#lg-text'); const a = ta.selectionStart; const b = ta.selectionEnd;
    ta.setRangeText(text, a, b, 'end'); ta.focus(); schedule();
  }
  $('#lg-snip').addEventListener('click', (e) => { const b = e.target.closest('[data-s]'); if (b) insert(SNIP[b.dataset.s][1]); });
  $('#lg-names').addEventListener('click', (e) => { const b = e.target.closest('[data-ins]'); if (b) insert(b.dataset.ins); });
  $('#lg-text').addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); insert('  '); } });

  /* ---------- kiểm tra + gửi ---------- */
  function schedule() { okText = ''; $('#lg-send').disabled = true; clearTimeout(checkT); checkT = setTimeout(check, 700); }
  $('#lg-text').addEventListener('input', schedule);
  async function check() {
    if (!cur) return;
    const text = $('#lg-text').value; const my = ++seq;
    try {
      const j = await api('/api/v1/radmin/logic/check', 'POST', { site: cur.site, device: cur.device, text });
      if (my !== seq) return;
      drawRows(j.rows, j.changed);
      okText = text;
      const n = (j.changed || []).length;
      state(n ? `✔ Hợp lệ. ${n} đầu ra thay đổi (tô màu bên phải).` : '✔ Hợp lệ, không khác bản đang chạy.', 'good');
      $('#lg-send').disabled = false;
    } catch (e) { if (my === seq) { state(`✖ ${e.message}`, 'bad'); $('#lg-send').disabled = true; } }
  }
  $('#lg-check').addEventListener('click', () => { clearTimeout(checkT); check(); });
  $('#lg-send').addEventListener('click', async () => {
    if (!cur || okText !== $('#lg-text').value) return check();
    if (!confirm(`Gửi đề xuất logic cho chủ trạm của ${keyOf(cur)} duyệt?`)) return;
    $('#lg-send').disabled = true;
    try {
      const j = await api('/api/v1/radmin/logic/propose', 'POST', { site: cur.site, device: cur.device, text: okText, note: $('#lg-note').value });
      msg(`Đã gửi đề xuất #${j.id}. Chủ trạm sẽ nhận thông báo để duyệt.`, 'ok'); $('#lg-note').value = '';
      const p = await api(`/api/v1/radmin/logic?site=${encodeURIComponent(cur.site)}&device=${encodeURIComponent(cur.device)}`); drawProps(p.proposals || []);
    } catch (e) { msg(e.message, 'err'); $('#lg-send').disabled = false; }
  });

  (async () => {
    try { gws = (await api('/api/v1/radmin/gateways')).gateways || []; drawList(); const k = new URLSearchParams(location.search).get('gw'); if (k) pick(gws.find((g) => keyOf(g) === k)); } catch (e) { msg(e.message, 'err'); }
  })();
})();
