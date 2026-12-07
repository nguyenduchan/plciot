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
  let total = 0; let matched = 0;
  function drawList() {
    const q = $('#lg-find').value.trim();
    const hint = !q ? `<p class="help">Có <b>${total}</b> gateway. Gõ tên chủ, ID, tên hiển thị hoặc phiên bản để tìm — danh sách không liệt kê hết.</p>` : '';
    const more = q && matched > gws.length ? `<p class="help">Hiện ${gws.length}/${matched} kết quả — gõ thêm để thu hẹp.</p>` : '';
    $('#lg-list').innerHTML = hint + gws.map((g) => `
      <button type="button" class="lg-gw${cur && keyOf(cur) === keyOf(g) ? ' on' : ''}" data-k="${esc(keyOf(g))}">
        <b>${esc(g.name || g.owner || '(chưa có chủ)')}</b> <span class="tag">${g.kind === 'mcu' ? 'Waveshare' : 'PC'}</span>
        <small>${esc(keyOf(g))}${g.owner ? ` · ${esc(g.owner)}` : ''}${g.version ? ` · ${esc(g.version)}` : ''}${g.lastSeen ? ` · ${esc(when(g.lastSeen))}` : ''}</small></button>`).join('')
      + (q && !gws.length ? '<p class="help">Không có gateway khớp.</p>' : '') + more;
  }
  let findSeq = 0;
  async function search(extra) {
    const q = $('#lg-find').value.trim(); const my = ++findSeq;
    const j = await api(`/api/v1/radmin/gateways?limit=30&q=${encodeURIComponent(q)}${extra || ''}`);
    if (my !== findSeq) return;
    gws = j.gateways || []; total = j.total ?? gws.length; matched = j.matched ?? gws.length; drawList();
  }
  $('#lg-list').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) pick(gws.find((g) => keyOf(g) === b.dataset.k)); });
  let findT = null;
  $('#lg-find').addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(() => search().catch((e) => msg(e.message, 'err')), 300); });

  /* ---------- chọn gateway ---------- */
  async function pick(g) {
    if (!g) return;
    cur = g; drawList(); msg('');
    $('#lg-main').hidden = false; $('#lg-side').hidden = false;
    $('#lg-title').textContent = keyOf(g);
    $('#lg-tags').innerHTML = `<span class="tag ${g.allowed ? 'ok' : ''}">${g.kind === 'mcu' ? 'Waveshare' : 'Gateway PC'}</span>`;
    $('#lg-main').scrollIntoView({ block: 'start' });
    loadInfo(g);
    await load(true);
  }
  async function load(fresh) {
    try {
      const j = await api(`/api/v1/radmin/logic?site=${encodeURIComponent(cur.site)}&device=${encodeURIComponent(cur.device)}`);
      current = j.current;
      if (fresh || !$('#lg-text').value.trim() || confirm('Bỏ nội dung đang soạn và nạp bản đang chạy?')) $('#lg-text').value = current?.text || 'tz 7\n';
      drawProps(j.proposals || []);
      document.dispatchEvent(new CustomEvent('lg-owner', { detail: current?.owner || [] }));
      document.dispatchEvent(new CustomEvent('lg-names', { detail: current?.names || {} })); document.dispatchEvent(new Event('lg-text-set'));
      if (current) drawRows(current.rows, []);
      okText = ''; $('#lg-send').disabled = true; state('Đã nạp bản đang chạy' + (current ? ` (rev ${current.rev}, ${when(current.updatedAt)})` : ' (gateway chưa báo chương trình)') + '.');
    } catch (e) { msg(e.message, 'err'); }
  }
  $('#lg-load').addEventListener('click', () => load(false));

  /* ---------- thông tin gateway ---------- */
  const ago = (t) => { if (!t) return '—'; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 90 ? `${s} giây trước` : s < 5400 ? `${Math.round(s / 60)} phút trước` : s < 129600 ? `${Math.round(s / 3600)} giờ trước` : `${Math.round(s / 86400)} ngày trước`; };
  async function loadInfo(g) {
    const box = $('#lg-info'); box.innerHTML = '<p class="help">Đang tải thông tin gateway…</p>';
    try {
      const i = await api(`/api/v1/radmin/logic/info?site=${encodeURIComponent(g.site)}&device=${encodeURIComponent(g.device)}`);
      if (cur !== g) return;
      document.dispatchEvent(new CustomEvent('lg-info', { detail: i }));
      const online = i.telemetryAt && Date.now() - i.telemetryAt < 300000;
      const kv = [
        ['Tên hiển thị', i.name || '(chưa đặt)'], ['ID', `${i.site}/${i.device}`], ['Loại', i.kind === 'mcu' ? 'Board Waveshare' : 'Gateway PC'], ['Phiên bản', `${i.version || '—'}${i.apiLevel != null ? ` · api ${i.apiLevel}` : ''}`],
        ['Chủ', i.owners.join(', ') || '(chưa có chủ)'], ['Chia sẻ cho', i.sharedWith.join(', ') || '—'],
        ['Trạng thái', `${online ? '🟢 Trực tuyến' : '⚪ Không có số liệu mới'}${i.status ? ` · ${i.status}` : ''}`], ['Số liệu mới nhất', ago(i.telemetryAt)], ['Kết nối gần nhất', ago(i.lastSeen)],
        ['Hỗ trợ từ xa', i.remoteSupport ? '✔ Chủ đã cho phép' : '✖ Chủ chưa bật (chỉ soạn + gửi đề xuất)'], ['Logic đang chạy', i.logicRev != null ? `rev ${i.logicRev} · ${ago(i.logicAt)}` : 'chưa báo'],
        ['Địa chỉ LAN', (() => { try { const l = JSON.parse(i.lan); return [l.wifi && `Wi-Fi ${l.wifi}`, l.eth && `Ethernet ${l.eth}`].filter(Boolean).join(' · ') || '—'; } catch { return i.lan || '—'; } })()], ['Sao lưu', i.lastBackupAt ? ago(i.lastBackupAt * 1000) : '—'], ['Đăng ký lần đầu', when(i.firstSeen)],
      ];
      const vals = Object.entries(i.values || {}).map(([dv, f]) => `<div><b>${esc(dv)}</b> ${Object.entries(f || {}).map(([k, v]) => `<span class="lg-chip" title="${esc(dv)}.${esc(k)}">${esc(k)}=${esc(v)}</span>`).join('')}</div>`).join('');
      const n = i.names || {};
      const nm = [['DO', n.do, 'do'], ['DI', n.di, 'di']].map(([t, o, p]) => Object.entries(o || {}).map(([c, v]) => `<span class="lg-chip">${p}${esc(c)} · ${esc(v)}</span>`).join('')).join('')
        + Object.entries(n.out || {}).map(([k, v]) => `<span class="lg-chip">${esc(k)} · ${esc(v)}</span>`).join('');
      box.innerHTML = `<details><summary><b>Thông tin gateway</b> <span class="help">${online ? '🟢 trực tuyến' : '⚪ không có số liệu mới'} · ${esc(i.version || '—')} · ${esc(i.owners.join(', ') || 'chưa có chủ')}</span></summary><div class="lg-kv">${kv.map(([k, v]) => `<div><small>${esc(k)}</small>${esc(v)}</div>`).join('')}</div>
        <div class="lg-vals"><small>Giá trị hiện tại</small>${vals || '<span class="help">Chưa có số liệu.</span>'}</div>
        <div class="lg-vals"><small>Tên đầu vào / đầu ra</small>${nm || '<span class="help">Chưa báo.</span>'}</div></details>`;
    } catch (e) { box.innerHTML = `<p class="help">Không tải được thông tin gateway: ${esc(e.message)}</p>`; }
  }

  /* ---------- hiển thị ---------- */
  const state = (t, cls) => { const s = $('#lg-state'); s.textContent = t; s.className = `help ${cls || ''}`; };
  function drawRows(rows, changed) {
    const ch = new Set((changed || []).map(String));
    $('#lg-rows').innerHTML = rows?.length ? `<table class="lg-rows">${rows.map((r) => `<tr class="${ch.has(String(r.ch ?? r.id ?? r.name)) || r.changed ? 'chg' : ''}"><td><b>${esc(r.name || r.title || r.ch || '')}</b>${(r.user || []).length || r.timer?.length ? `<ul>${(r.user || []).map((x) => `<li>${esc(x)}</li>`).join('')}${(r.timer || []).map((x) => `<li>⏰ ${esc(x)}</li>`).join('')}</ul>` : ''}${r.offline ? `<div class="help">Mất mạng: ${esc(String(r.offline))}</div>` : ''}</td></tr>`).join('')}</table>` : 'Chưa có dòng nào.';
  }
  function drawProps(list) {
    const one = (p) => `<div class="lg-prop"><span class="tag ${STATUS[p.status]?.[1] || ''}">${esc(STATUS[p.status]?.[0] || p.status)}</span> #${p.id} · ${esc(p.by)} · ${esc(when(p.createdAt))}${p.note ? `<br>${esc(p.note)}` : ''}${p.result ? `<br><small>${esc(p.result)}</small>` : ''}</div>`;
    const rest = list.slice(3);
    $('#lg-props').innerHTML = list.length ? list.slice(0, 3).map(one).join('') + (rest.length ? `<details><summary>Xem thêm ${rest.length} đề xuất cũ</summary>${rest.map(one).join('')}</details>` : '') : 'Chưa có đề xuất.';
  }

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
      const warn = (j.warnings || []).map((w) => ` ⚠ ${w}`).join('');
      state((n ? `✔ Hợp lệ. ${n} đầu ra thay đổi (tô màu bên phải).` : '✔ Hợp lệ, không khác bản đang chạy.') + warn, 'good');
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
    try {
      const k = new URLSearchParams(location.search).get('gw');
      if (k) { await search(`&gw=${encodeURIComponent(k)}`); pick(gws.find((g) => keyOf(g) === k)); } else await search();
    } catch (e) { msg(e.message, 'err'); }
  })();
})();
