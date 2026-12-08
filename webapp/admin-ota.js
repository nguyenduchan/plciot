'use strict';
/** Admin: tổng quan OTA firmware + nguồn giờ board (chỉ đọc). Tài liệu: docs/ADMIN-WEB-LOGIC.md, docs/OTA-APPROVAL.md. */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '—');
  const SRC = { ntp: 'NTP (đáng tin)', pc: 'giờ PC/server (đáng tin)', rtc: 'RTC (đáng tin)', none: 'chưa có giờ — hẹn giờ tạm dừng' };
  async function web(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { try { localStorage.removeItem('session'); } catch { /* không có */ } location.replace('admin-login.html'); }
    if (!r.ok) throw new Error(j.error || `Lỗi ${r.status}`);
    return j;
  }
  const relBox = (n, r) => (r ? `<p><b>${n}</b>: ${esc(r.version)} · ${(r.size / 1024).toFixed(0)} KB · ${r.signed ? 'đã ký' : '⚠ chưa ký'} · ${esc(when(r.builtAt))}${r.notes ? `<br><small>${esc(r.notes)}</small>` : ''}</p>` : `<p><b>${n}</b>: <span class="help">chưa có bản phát hành</span></p>`);
  async function timeOf(b) {
    try {
      const j = await web('/api/v1/radmin/rpc', 'POST', { site: b.site, device: b.device, method: 'GET', path: '/api/state' });
      const s = JSON.parse(j.body || '{}');
      return SRC[s.TimeSource] || (s.TimeSource ? esc(s.TimeSource) : '—');
    } catch (e) { return `<span class="help">${esc(e.message === 'radmin_not_allowed' ? 'chủ chưa bật hỗ trợ từ xa' : e.message)}</span>`; }
  }
  const one = new URLSearchParams(location.search).get('gw');   // nhúng trong thẻ một gateway
  let findT = null;
  async function load() {
    try {
      const q = one ? one.split('/')[1] : (document.getElementById('ota-q')?.value || '').trim();
      const j = await web(`/api/v1/radmin/ota?limit=30&q=${encodeURIComponent(q)}`);
      $('#rel').innerHTML = `<h2>Bản phát hành trên server</h2>${relBox('Chính thức', j.releases.stable)}${relBox('Dev', j.releases.dev)}`;
      const sum = `<p class="help">Có <b>${j.total ?? j.boards.length}</b> board${j.updatable != null ? ` · <b>${j.updatable}</b> board có bản mới` : ''}.${q ? '' : ' Gõ ID, site hoặc phiên bản để tìm — danh sách không liệt kê hết.'}${q && j.matched > j.boards.length ? ` Hiện ${j.boards.length}/${j.matched}.` : ''}</p>`;
      if (one) { j.boards = j.boards.filter((b) => `${b.site}/${b.device}` === one); document.getElementById('ota-q').hidden = true; }
      $('#list').innerHTML = (one ? '' : sum) + j.boards.map((b, i) => `<div class="lg-gw" data-i="${i}" data-pick data-who-gw="${esc(`${b.site}/${b.device}`)}"><b>${esc(b.site)}/${esc(b.device)}</b>
        <span class="tag">${esc(b.version)}</span> ${b.updateAvailable ? `<span class="tag bad">có bản mới ${esc(b.latest)}</span>` : '<span class="tag ok">mới nhất</span>'}
        ${b.approval ? `<span class="tag ok">chủ (${esc(b.approval.by)}) đã duyệt đến ${esc(when(b.approval.until))}</span>` : b.updateAvailable ? '<span class="tag">chờ chủ duyệt</span>' : ''}
        <small>thấy lần cuối ${esc(when(b.lastSeen))} · Nguồn giờ: <span class="ts">…</span></small></div>`).join('') + (q && !j.boards.length ? `<p class="help">${one ? 'Server chưa ghi nhận board này (chưa báo phiên bản).' : 'Không có board khớp.'}</p>` : '');
      window.AdminWho.pickList($('#list'));
      j.boards.forEach(async (b, i) => { const el = document.querySelector(`[data-i="${i}"] .ts`); if (el) el.innerHTML = await timeOf(b); });
    } catch (e) { $('#msg').textContent = e.message; $('#msg').className = 'err'; }
  }
  document.getElementById('ota-q')?.addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(load, 300); });
  load();
})();
