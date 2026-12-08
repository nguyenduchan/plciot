'use strict';
/* Trang Hệ thống: gom các phần vận hành cả hệ thống, mỗi tab là một trang sẵn có nhúng vào (giữ trạng thái khi đổi tab). */
(function () {
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }
  const bar = document.querySelector('.sys-tabs');
  const host = document.getElementById('sys-frames');
  const frames = {};
  let cur = '';
  function show(t) {
    const btn = bar.querySelector(`[data-t="${t}"]`) || bar.querySelector('button');
    cur = btn.dataset.t;
    bar.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
    if (!frames[cur]) { const f = document.createElement('iframe'); f.src = btn.dataset.src; f.title = btn.textContent.trim(); host.appendChild(f); frames[cur] = f; }
    for (const [k, f] of Object.entries(frames)) f.hidden = k !== cur;
    try { localStorage.setItem('sysTab', cur); } catch { /* không lưu được */ }
  }
  bar.addEventListener('click', (e) => { const b = e.target.closest('button[data-t]'); if (b) show(b.dataset.t); });
  window.__admFold = () => frames[cur]?.contentWindow?.__admFold?.() || '⊟ Thu gọn';   // nút Thu gọn tác động lên tab đang xem

  /* số việc an ninh đang chờ: báo mất chưa duyệt + nghi gateway bị chép */
  const get = (path) => fetch(path, { headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  async function badge() {
    const [rp, dup] = await Promise.all([get('/api/admin/hw-reports'), get('/api/admin/duplicate-suspects')]);
    const n = (rp.reports || []).filter((x) => x.status === 'pending').length + (dup.items || []).length;
    const b = document.getElementById('sec-n'); b.hidden = !n; b.textContent = n;
  }
  badge();
  setInterval(() => { if (!document.hidden) badge(); }, 60000);

  let saved = 'monitor';
  try { saved = localStorage.getItem('sysTab') || saved; } catch { /* mặc định */ }
  show(saved);
}());
