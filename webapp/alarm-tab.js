'use strict';
/*
 * Mục "Thông báo" (thanh dưới) của gateway đang chọn — có ở MỌI gateway, chia tab theo loại nội dung:
 *   Cảnh báo (đang vượt giới hạn + lịch sử máy chủ đã gửi) · Sự kiện (cài đặt từ xa, duyệt logic…) · Cập nhật firmware (việc chờ duyệt).
 * Số đỏ = tin chưa đọc CHỈ của gateway đang mở (khớp tổng hai tab); chỉ chạm vào tin (mở cửa sổ chi tiết) hoặc "Đã đọc hết" mới giảm.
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
    #nav button{position:relative}#nav button.al-dot::after{right:auto;left:calc(50% - 20px)}
    #tab-alm .al-it[data-msg]{cursor:pointer}#tab-alm .al-it.unread{border-color:#007aff}#tab-alm .al-it.unread b{font-weight:700}
    #tab-alm .al-it:not(.unread) b{font-weight:400}#tab-alm .al-it.unread b::before{content:'';display:inline-block;width:9px;height:9px;margin-right:6px;border-radius:50%;background:#dc2626}
    #tab-alm .al-top{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}#tab-alm .al-top:empty{display:none}
    #tab-alm .al-top button{width:auto;flex:none}#tab-alm .seg .ind-badge{margin-left:5px}
    #msg-body{flex:1;overflow-y:auto;padding:16px 14px calc(16px + env(safe-area-inset-bottom,0px));display:flex;flex-direction:column;gap:12px}
    #msg-body p{margin:0;font-size:17px;white-space:pre-wrap;overflow-wrap:anywhere}#msg-body dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0}
    #msg-body dt{color:var(--mut)}#msg-body dd{margin:0;overflow-wrap:anywhere}
    .al-it{display:flex;flex-direction:column;gap:4px;border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:8px}
    .al-it.open{border-color:#dc2626}.al-it small{opacity:.7}
    #tab-alm .al-sub{margin:12px 0 6px;font-size:13px;opacity:.7}`;
  document.head.appendChild(css);

  const put = (el, html) => { if (el && el.__h !== html) { el.__h = html; el.innerHTML = html; } };
  const visible = () => !tab.hidden;
  const gateway = () => {
    const base = window.DevicesUi?.activeBase?.() || '';
    return gateways().find((g) => g.base === base) || null;
  };
  const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
  const num = (n) => (n > 99 ? '99+' : String(n));
  const row = (i, urgent) => `<article class="al-it${i.state === 'open' ? ' open' : ''}${i.unread ? ' unread' : ''}" data-msg="${esc(i.mk)}" role="button" tabindex="0">
    <b>${urgent} ${esc(i.text || cap(i.type))}</b>
    <small>${esc(new Date(i.at).toLocaleString('vi-VN'))}${i.kind === 'event' ? '' : ` · ${esc(i.status)}`}</small></article>`;
  // key dùng để loại gateway đang xem khỏi nút "gateway khác" và để openPoint chuyển sang đúng gateway
  const gateways = () => (window.DevicesUi?.getDashboard?.()?.gateways || []).map((g) => ({ ...g, key: `${g.site}/${g.device}` }));
  const unread = (g) => window.AlertHistory?.unread(g.site, g.device) || 0;

  /** Số trên nút ở thanh dưới: tin chưa đọc của riêng gateway đang mở. */
  function badge() {
    const g = gateway();
    const n = g ? unread(g) : 0;
    let el = btn.querySelector('.ind-badge');
    if (!n) { el?.remove(); return; }
    if (!el) { el = document.createElement('i'); el.className = 'ind-badge'; btn.appendChild(el); }
    if (el.textContent !== num(n)) { el.textContent = num(n); el.setAttribute('aria-label', `${n} tin chưa đọc`); }
  }

  /* ---------- cửa sổ chi tiết một tin ---------- */
  let shown = '';
  function detail(mk) {
    const g = gateway();
    const i = g && window.AlertHistory?.of(g.site, g.device)?.find((x) => x.mk === mk);
    if (!i) return;
    sub = i.kind === 'event' ? 'events' : 'alerts';
    shown = mk;
    const facts = [['Gateway', g.name || g.device], ['Trạm', i.station], ['Lúc', new Date(i.at).toLocaleString('vi-VN')], ['Trạng thái', i.status]]
      .filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    const text = i.kind === 'event' ? i.detail : i.text;
    $('msg-title').textContent = cap(i.type);
    $('msg-body').innerHTML = `${text ? `<p>${esc(text)}</p>` : ''}<dl>${facts}</dl>
      ${i.canAck ? `<button type="button" class="primary" data-ack="${i.id}">Đã nhận</button>` : ''}
      ${i.kind !== 'event' && i.key && i.key !== 'test' ? `<button type="button" data-go="${i.id}">📍 ${window.AlertHistory.hasSensor(i) ? 'Vào cảm biến báo lỗi' : 'Vào gateway'}</button>` : ''}`;
    $('msg-view').hidden = false;
    window.AlertHistory.markRead(mk);
  }
  const closeDetail = () => { shown = ''; $('msg-view').hidden = true; };
  $('msg-close').addEventListener('click', closeDetail);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
  $('msg-body').addEventListener('click', async (e) => {
    const to = e.target.closest('[data-go]');
    if (to) { closeDetail(); window.AlertHistory.go(Number(to.dataset.go)); return; }
    const ack = e.target.closest('[data-ack]');
    if (!ack) return;
    await window.AlertHistory.ack(Number(ack.dataset.ack), ack);
    if (shown && ack.isConnected && ack.textContent === 'Đã nhận') detail(shown);   // gửi được: vẽ lại trạng thái mới
  });

  let sub = 'alerts';
  let was = false;
  let installing = false;   // đang cài firmware: mở mục là thấy ngay thanh tiến độ
  function draw() {
    badge();
    const on = visible();
    if (on && !was) {   // vừa mở mục: lấy lịch sử mới
      window.AlertHistory?.load();
      if (installing) sub = 'upd';
    }
    was = on;
    if (!on) return;
    const g = gateway();
    put($('alm-gw'), esc(g ? g.name || g.device : ''));
    tab.querySelectorAll('[data-alm]').forEach((b) => b.classList.toggle('sel', b.dataset.alm === sub));
    tab.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== sub; });
    const items = g ? window.AlertHistory?.of(g.site, g.device) : null;   // null = chưa tải được
    const waiting = '<p class="muted">Đang tải…</p>';
    const alerts = items?.filter((i) => i.kind !== 'event');
    const events = items?.filter((i) => i.kind === 'event');
    // gateway khác còn tin chưa đọc: chạm để chuyển sang, kẻo số đỏ còn mà không thấy tin
    const others = gateways().filter((x) => (!g || x.key !== g.key) && unread(x));
    put($('alm-top'), (g && unread(g) ? '<button type="button" data-readall>✓ Đã đọc hết</button>' : '')
      + others.map((x) => `<button type="button" data-other="${esc(x.key)}">${esc(x.name || x.device)} · ${num(unread(x))} chưa đọc</button>`).join(''));
    const count = (list) => { const n = (list || []).filter((i) => i.unread).length; return n ? `<i class="ind-badge">${num(n)}</i>` : ''; };
    put(tab.querySelector('[data-alm="alerts"]'), `Cảnh báo${count(alerts)}`);
    put(tab.querySelector('[data-alm="events"]'), `Sự kiện${count(events)}`);
    put($('alm-act'), window.IndAlarms?.activeHtml() || '');
    const none = '<p class="muted">Chưa có gateway nào.</p>';
    put($('alm-list'), !g ? none : !alerts ? waiting : alerts.length ? alerts.map((i) => row(i, i.urgent ? '🔴' : '⚠')).join('') : '<p class="muted">Chưa có cảnh báo nào của gateway này.</p>');
    const log = window.IndAlarms?.sessionHtml() || '';
    $('alm-session').hidden = !log;
    put($('alm-log'), log);
    put($('alm-events'), !g ? none : !events ? waiting : events.length ? events.map((i) => row(i, 'ℹ')).join('') : '<p class="muted">Chưa có sự kiện nào của gateway này.</p>');
  }

  /** pending-updates.js báo số việc chờ của gateway đang chọn: chấm vàng ở mục Thông báo và tab Cập nhật firmware. */
  function updates(n, running) {
    if (running && !installing) sub = 'upd';
    installing = running;
    btn.classList.toggle('al-dot', n > 0);
    tab.querySelector('[data-alm="upd"]').classList.toggle('al-dot', n > 0);
    $('alm-upd-empty').hidden = n > 0;
  }

  tab.addEventListener('click', (e) => {
    const msg = e.target.closest('[data-msg]');
    if (msg) { detail(msg.dataset.msg); draw(); return; }
    if (e.target.closest('[data-readall]')) { const g = gateway(); if (g) window.AlertHistory?.readAll(g.site, g.device); draw(); return; }
    const other = e.target.closest('[data-other]');
    if (other) { window.DevicesUi?.openPoint(other.dataset.other); draw(); return; }
    const b = e.target.closest('[data-alm]');
    if (b) { sub = b.dataset.alm; draw(); }
  });
  tab.addEventListener('keydown', (e) => {
    const msg = (e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-msg]');
    if (msg) { e.preventDefault(); detail(msg.dataset.msg); draw(); }
  });
  document.addEventListener('plc-unread', draw);
  $('alm-set').addEventListener('click', () => window.AlertSettings?.open());
  document.addEventListener('click', (e) => { if (e.target.closest?.('#nav button')) draw(); });   // chạy sau showTab (gắn thẳng trên nút)
  document.addEventListener('gw-active-changed', draw);
  setInterval(() => { if (!document.hidden) draw(); }, 1500);

  window.AlarmTab = {
    draw, visible, updates, close: closeDetail,
    /** Đường link (router.js): mở cửa sổ chi tiết một tin / một tab con; đang xem gì. */
    open(mk) { detail(mk); draw(); },
    go(name) { if (['alerts', 'events', 'upd'].includes(name)) { sub = name; draw(); } },
    shown: () => shown,
    sub: () => sub,
  };
})();
