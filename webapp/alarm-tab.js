'use strict';
/*
 * Mục "Cảnh báo" (thanh dưới) của gateway đang chọn — có ở MỌI gateway, chia tab theo loại nội dung:
 *   Cảnh báo (đang vượt giới hạn + lịch sử máy chủ đã gửi) · Sự kiện (cài đặt từ xa, duyệt logic…) · Cập nhật firmware (việc chờ duyệt).
 * Số liệu: notif.js (window.AlertHistory); giới hạn của giao diện giải pháp: industry-engine.js (window.IndAlarms);
 * hàng chờ duyệt firmware / logic / script do pending-updates.js vẽ vào #alm-upd.
 */
(function () {
  const tab = document.getElementById('tab-alm');
  const btn = document.querySelector('#nav button[data-tab="alm"]');
  if (!tab || !btn) return;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const css = document.createElement('style');
  css.textContent = `
    #tab-alm h2 small{font-weight:400;opacity:.7;font-size:14px;margin-left:8px}
    #tab-alm .seg button{position:relative;background:transparent;color:var(--fg)}
    #tab-alm .seg button.sel{background:var(--card);color:var(--fg);font-weight:600;box-shadow:0 2px 8px #0003}
    @media (prefers-color-scheme:dark){#tab-alm .seg button.sel{background:#636366}}
    .al-dot::after{content:'';position:absolute;top:4px;right:8px;width:9px;height:9px;border-radius:50%;background:#fbbf24}
    #nav button.al-dot{position:relative}#nav button.al-dot::after{right:calc(50% - 18px)}
    .al-it{display:flex;flex-direction:column;gap:4px;border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:8px}
    .al-it.open{border-color:#dc2626}.al-it small{opacity:.7}
    #tab-alm .al-sub{margin:12px 0 6px;font-size:13px;opacity:.7}`;
  document.head.appendChild(css);

  const put = (el, html) => { if (el && el.__h !== html) { el.__h = html; el.innerHTML = html; } };
  const visible = () => !tab.hidden;
  const gateway = () => {
    const base = window.DevicesUi?.activeBase?.() || '';
    return (window.DevicesUi?.getDashboard?.()?.gateways || []).find((g) => g.base === base) || null;
  };
  const row = (i, urgent) => `<article class="al-it${i.state === 'open' ? ' open' : ''}"><b>${urgent} ${esc(i.text || i.type.charAt(0).toUpperCase() + i.type.slice(1))}</b>
    <small>${esc(new Date(i.at).toLocaleString('vi-VN'))}${i.kind === 'event' ? '' : ` · ${esc(i.status)}`}</small></article>`;

  let sub = 'alerts';
  let was = false;
  let installing = false;   // đang cài firmware: mở mục là thấy ngay thanh tiến độ
  function draw() {
    const on = visible();
    if (on && !was) {   // vừa mở mục: lấy lịch sử mới
      window.AlertHistory?.load();
      if (installing) sub = 'upd';
    }
    was = on;
    if (!on) return;
    window.IndAlarms?.seen();
    const g = gateway();
    put($('alm-gw'), esc(g ? g.name || g.device : ''));
    tab.querySelectorAll('[data-alm]').forEach((b) => b.classList.toggle('sel', b.dataset.alm === sub));
    tab.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== sub; });
    const items = g ? window.AlertHistory?.of(g.site, g.device) : null;   // null = chưa tải được
    const waiting = '<p class="muted">Đang tải…</p>';
    const alerts = items?.filter((i) => i.kind !== 'event');
    const events = items?.filter((i) => i.kind === 'event');
    put($('alm-act'), window.IndAlarms?.activeHtml() || '');
    put($('alm-list'), !alerts ? waiting : alerts.length ? alerts.map((i) => row(i, i.urgent ? '🔴' : '⚠')).join('') : '<p class="muted">Chưa có cảnh báo nào của gateway này.</p>');
    const log = window.IndAlarms?.sessionHtml() || '';
    $('alm-session').hidden = !log;
    put($('alm-log'), log);
    put($('alm-events'), !events ? waiting : events.length ? events.map((i) => row(i, 'ℹ')).join('') : '<p class="muted">Chưa có sự kiện nào của gateway này.</p>');
  }

  /** pending-updates.js báo số việc chờ của gateway đang chọn: chấm vàng ở mục Cảnh báo và tab Cập nhật firmware. */
  function updates(n, running) {
    if (running && !installing) sub = 'upd';
    installing = running;
    btn.classList.toggle('al-dot', n > 0);
    tab.querySelector('[data-alm="upd"]').classList.toggle('al-dot', n > 0);
    $('alm-upd-empty').hidden = n > 0;
  }

  tab.addEventListener('click', (e) => {
    const b = e.target.closest('[data-alm]');
    if (b) { sub = b.dataset.alm; draw(); }
  });
  $('alm-set').addEventListener('click', () => window.AlertSettings?.open());
  document.addEventListener('click', (e) => { if (e.target.closest?.('#nav button')) draw(); });   // chạy sau showTab (gắn thẳng trên nút)
  document.addEventListener('gw-active-changed', draw);
  setInterval(() => { if (!document.hidden) draw(); }, 1500);

  window.AlarmTab = { draw, visible, updates };
})();
