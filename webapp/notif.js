'use strict';
/**
 * MỤC THÔNG BÁO trên đỉnh app: nút chuông + số tin chưa đọc → danh sách cảnh báo cũ (GET /api/alerts/history).
 * "Đã đọc" chỉ nhớ trên máy này (mã cảnh báo lớn nhất đã xem).
 */
(function () {
  const KEY = 'notifSeen';
  const STATE = { open: 'Đang xử lý', acked: 'Đã có người nhận', done: 'Đã xong', cancelled: 'Đã huỷ', suppressed: 'Chỉ ghi lại' };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const seen = () => { try { return Number(localStorage.getItem(KEY)) || 0; } catch { return 0; } };
  let items = [];
  let fresh = 0;   // mốc "mới" của lần mở này: tin mới vẫn tô đậm cho tới khi đóng

  async function call(method, url, body) {
    if (!window.Security?.api) return { ok: false, body: {} };
    try { return await window.Security.api(method, url, body); } catch { return { ok: false, body: {} }; }
  }
  function badge() {
    const n = items.filter((i) => i.id > seen()).length;
    $('notif-badge').hidden = !n;
    $('notif-badge').textContent = n > 99 ? '99+' : String(n);
  }
  function markRead() {
    if (items.length) { try { localStorage.setItem(KEY, String(Math.max(seen(), items[0].id))); } catch { /* chế độ riêng tư */ } }
    badge();
  }
  function draw(failed) {
    const rows = items.map((i) => `<article class="nt-item${i.id > fresh ? ' new' : ''}${i.state === 'open' ? ' open' : ''}">
      <b>${i.urgent ? '🔴' : '⚠'} ${esc(i.station || i.name)}</b><span>${esc(i.type)}</span>
      ${i.text ? `<p>${esc(i.text)}</p>` : ''}
      <small>${new Date(i.at).toLocaleString('vi-VN')} · ${esc(i.name)} · ${esc(STATE[i.state] || i.state)}</small>
      ${i.canAck ? `<button type="button" class="primary" data-ack="${i.id}">Đã nhận</button>` : ''}</article>`).join('');
    $('notif-list').innerHTML = rows || `<p class="muted">${failed ? 'Không tải được. Kiểm tra mạng rồi mở lại.' : 'Chưa có cảnh báo nào.'}</p>`;
  }
  async function load() {
    const r = await call('GET', '/api/alerts/history');
    if (r.ok && Array.isArray(r.body.items)) { items = r.body.items; $('notif-open').hidden = false; badge(); }
    if (!$('notif-view').hidden) { draw(!r.ok); markRead(); }
  }
  function show(on) {
    $('notif-view').hidden = !on;
    if (!on) return;
    fresh = seen(); draw(false); markRead(); load();
  }

  $('notif-open').addEventListener('click', () => show(true));
  $('notif-close').addEventListener('click', () => show(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') show(false); });
  $('notif-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ack]');
    if (!b) return;
    const i = items.find((x) => x.id === Number(b.dataset.ack));
    b.disabled = true;
    const r = await call('POST', `/api/alerts/${encodeURIComponent(i.site)}/${encodeURIComponent(i.device)}/ack`, { id: i.id });
    if (!r.ok) { b.disabled = false; b.textContent = 'Chưa gửi được, bấm lại'; return; }
    load();
  });
  setInterval(() => { if (!document.hidden) load(); }, 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  // chờ đăng nhập xong rồi mới hiện nút
  let tries = 0;
  const first = setInterval(() => { tries += 1; if (!$('notif-open').hidden || tries > 20) clearInterval(first); else load(); }, 3000);
  setTimeout(load, 1000);
}());
