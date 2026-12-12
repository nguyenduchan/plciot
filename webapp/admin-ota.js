'use strict';
/** Admin: tổng quan OTA firmware + nguồn giờ board; loại / khôi phục phiên bản firmware lỗi. Tài liệu: docs/ADMIN-WEB-LOGIC.md, docs/OTA-APPROVAL.md. */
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
    if (r.status === 401 && ['unauthorized', 'session_revoked', 'app_locked'].includes(j.error)) { try { localStorage.removeItem('session'); } catch { /* không có */ } location.replace('admin-login.html'); }
    if (!r.ok) throw new Error(j.error === 'reauth_required' ? 'Hãy đăng xuất rồi đăng nhập lại trước khi thao tác quản trị.' : j.error || `Lỗi ${r.status}`);
    return j;
  }
  const hideBtn = (v, hidden) => (one ? '' : `<button type="button" class="fit" data-fw="${esc(v)}" data-hide="${hidden ? '' : '1'}">${hidden ? 'Khôi phục' : 'Loại bản lỗi này'}</button>`);
  const ltsBtn = (v, lts) => (one ? '' : `<button type="button" class="fit" data-lts="${esc(v)}" data-on="${lts ? '' : '1'}">${lts ? 'Bỏ LTS' : 'Đánh dấu LTS'}</button> `);
  const logOf = (r) => {
    const part = (t, a) => (a?.length ? `<br><small><b>${t}:</b> ${a.map(esc).join(' · ')}</small>` : '');
    return part('Tính năng mới', r.added) + part('Đã sửa', r.fixed) || (r.notes ? `<br><small>${esc(r.notes)}</small>` : '');
  };
  async function setLts(btn) {
    const version = btn.dataset.lts; const lts = Boolean(btn.dataset.on);
    btn.disabled = true;
    try {
      await web('/api/v1/radmin/ota/lts', 'POST', { version, lts });
      $('#msg').textContent = lts ? `Đã đánh dấu ${version} là LTS: chủ trạm chọn cài được.` : `Đã bỏ LTS của ${version}.`;
      $('#msg').className = '';
      await load();
    } catch (e) { btn.disabled = false; $('#msg').textContent = e.message; $('#msg').className = 'err'; }
  }
  const verRow = (r) => `<p><b>${esc(r.version)}</b> · ${(r.size / 1024).toFixed(0)} KB · ${r.signed ? 'đã ký' : '⚠ chưa ký'} · ${esc(when(r.builtAt))}${r.offered ? ' <span class="tag ok">đang đưa cho người dùng</span>' : ''}${r.lts ? ' <span class="tag ok">LTS</span>' : ''}${r.hidden ? ' <span class="tag bad">ĐÃ LOẠI — người dùng không thấy</span>' : ''}${logOf(r)}<br>${r.hidden ? '' : ltsBtn(r.version, r.lts)}${hideBtn(r.version, r.hidden)}</p>`;
  /** Mọi phiên bản server còn giữ của một kênh; 3 bản đầu hiện sẵn, còn lại gập. */
  const relBox = (n, list) => (list.length
    ? `<h3>${n} · ${list.length} phiên bản</h3>${list.slice(0, 3).map(verRow).join('')}${list.length > 3 ? `<details><summary>${list.length - 3} phiên bản cũ hơn</summary>${list.slice(3).map(verRow).join('')}</details>` : ''}`
    : `<p><b>${n}</b>: <span class="help">chưa có bản phát hành</span></p>`);
  const hiddenBox = (list) => (list.length ? `<h3>Đã loại, không còn file trên server</h3>${list.map((h) => `<p><b>${esc(h.version)}</b> <small>${esc(when(h.at))} · ${esc(h.by)}${h.reason ? ` · ${esc(h.reason)}` : ''}</small> ${hideBtn(h.version, true)}</p>`).join('')}` : '');
  async function setHidden(btn) {
    const version = btn.dataset.fw; const hidden = Boolean(btn.dataset.hide);
    if (!window.confirm(hidden
      ? `Loại firmware ${version}?\n\nNgười dùng không thấy và không cài được bản này; nếu nó đang phát hành thì bản tốt trước đó được đưa ra thay. Board đang tải dở được bảo dừng; board đã cài rồi vẫn chạy bản đó.`
      : `Khôi phục firmware ${version}? Người dùng cài được trở lại.`)) return;
    const reason = hidden ? window.prompt(`Lý do loại ${version} (không bắt buộc):`, '') : '';
    if (reason === null) return;
    btn.disabled = true;
    try {
      const j = await web('/api/v1/radmin/ota/hide', 'POST', { version, hidden, reason });
      $('#msg').textContent = hidden ? `Đã loại ${version}${j.stopped ? ` · dừng cập nhật của ${j.stopped} board` : ''}.` : `Đã khôi phục ${version}.`;
      $('#msg').className = '';
      await load();
    } catch (e) { btn.disabled = false; $('#msg').textContent = e.message; $('#msg').className = 'err'; }
  }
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
      const kept = new Set([...j.versions.stable, ...j.versions.dev].map((r) => r.version));
      $('#rel').innerHTML = `<h2>Kho firmware trên server</h2>${relBox('Chính thức', j.versions.stable)}${relBox('Dev', j.versions.dev)}${hiddenBox((j.hidden || []).filter((h) => !kept.has(h.version)))}`;
      $('#rel').querySelectorAll('[data-fw]').forEach((b) => b.addEventListener('click', () => setHidden(b)));
      $('#rel').querySelectorAll('[data-lts]').forEach((b) => b.addEventListener('click', () => setLts(b)));
      const sum = `<p class="help">Có <b>${j.total ?? j.boards.length}</b> board${j.updatable != null ? ` · <b>${j.updatable}</b> board có bản mới` : ''}.${q ? '' : ' Gõ ID, site hoặc phiên bản để tìm — danh sách không liệt kê hết.'}${q && j.matched > j.boards.length ? ` Hiện ${j.boards.length}/${j.matched}.` : ''}</p>`;
      if (one) { j.boards = j.boards.filter((b) => `${b.site}/${b.device}` === one); document.getElementById('ota-q').hidden = true; }
      $('#list').innerHTML = (one ? '' : sum) + j.boards.map((b, i) => `<div class="lg-gw" data-i="${i}" data-pick data-who-gw="${esc(`${b.site}/${b.device}`)}"><b>${esc(b.site)}/${esc(b.device)}</b>
        <span class="tag">${esc(b.version)}</span> ${b.updateAvailable ? `<span class="tag bad">có bản mới ${esc(b.latest)}</span>` : b.latestHidden ? '<span class="tag">không còn bản tốt để cập nhật</span>' : '<span class="tag ok">mới nhất</span>'}${b.runningHidden ? ' <span class="tag bad">đang chạy bản lỗi đã loại</span>' : ''}
        ${b.approval ? `<span class="tag ok">chủ (${esc(b.approval.by)}) đã duyệt đến ${esc(when(b.approval.until))}</span>` : b.updateAvailable ? '<span class="tag">chờ chủ duyệt</span>' : ''}
        <small>thấy lần cuối ${esc(when(b.lastSeen))} · Nguồn giờ: <span class="ts">…</span></small></div>`).join('') + (q && !j.boards.length ? `<p class="help">${one ? 'Server chưa ghi nhận board này (chưa báo phiên bản).' : 'Không có board khớp.'}</p>` : '');
      window.AdminWho.pickList($('#list'));
      j.boards.forEach(async (b, i) => { const el = document.querySelector(`[data-i="${i}"] .ts`); if (el) el.innerHTML = await timeOf(b); });
    } catch (e) { $('#msg').textContent = e.message; $('#msg').className = 'err'; }
  }
  document.getElementById('ota-q')?.addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(load, 300); });
  load();
})();
