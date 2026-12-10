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
  let loaded = false;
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
    const alerts = items.map((i) => [i.at, `<article class="nt-item${i.id > fresh ? ' new' : ''}${i.state === 'open' ? ' open' : ''}">
      <b>${i.urgent ? '🔴' : '⚠'} ${esc(i.station || i.name)}</b><span>${esc(i.type)}</span>
      ${i.text ? `<p>${esc(i.text)}</p>` : ''}
      <small>${new Date(i.at).toLocaleString('vi-VN')} · ${esc(i.name)} · ${esc(i.cleared ? 'Đã tắt' : STATE[i.state] || i.state)}</small>
      ${i.canAck ? `<button type="button" class="primary" data-ack="${i.id}">Đã nhận</button>` : ''}
      ${i.key && i.key !== 'test' ? `<button type="button" data-go="${i.id}">📍 ${pointOf(i) ? 'Vào cảm biến báo lỗi' : 'Vào gateway'}</button>` : ''}</article>`]);
    // sự kiện hệ thống (cập nhật, cài đặt từ xa, logic…) trộn theo thời gian
    const events = systemEvents()
      .map((e) => [e.at, `<article class="nt-item"><b>${e.alert ? '🔴' : 'ℹ'} ${esc(e.name)}</b><span>${esc(e.label)}</span>
      ${e.text ? `<p>${esc(e.text)}</p>` : ''}<small>${new Date(e.at).toLocaleString('vi-VN')}</small></article>`]);
    const rows = [...alerts, ...events].sort((a, b) => b[0] - a[0]).map((x) => x[1]).join('');
    $('notif-list').innerHTML = rows || `<p class="muted">${failed ? 'Không tải được. Kiểm tra mạng rồi mở lại.' : 'Chưa có thông báo nào.'}</p>`;
  }
  /** Cảm biến mà cảnh báo nói tới: khoá "<thiết bị con>.<field>"; cảnh báo mất kết nối / bảo mật không gắn cảm biến. */
  function pointOf(i) {
    const at = String(i.key || '').indexOf('.');
    return i.source === 'gateway' && at > 0 && !i.key.startsWith('sec.') ? { child: i.key.slice(0, at), field: i.key.slice(at + 1) } : null;
  }
  /** Cảnh báo còn phải hiện dưới cảm biến: cái mới nhất của điểm đo, chưa ai tắt, chưa tự hết, trong 24 giờ (hoặc còn đang mở). */
  function warningFor(site, device, key) {
    const i = items.find((x) => x.site === site && x.device === device && x.key === key && x.state !== 'cancelled');   // items mới nhất đứng trước
    if (!i || i.cleared || i.reason === 'recovered') return null;
    return i.state === 'open' || Date.now() - i.at < 86_400_000 ? i : null;
  }
  window.AlertPoints = {
    html(dev, w) {
      if (!dev.gw || dev.widgets.find((x) => x.bind === w.bind)?.id !== w.id) return '';   // field có nhiều widget: chỉ hiện ở cái đầu
      const i = warningFor(dev.gw.site, dev.gw.device, `${dev.childId}.${w.bind}`);
      if (!i) return '';
      const what = i.level === 'low' ? 'Xuống dưới ngưỡng thấp' : 'Vượt ngưỡng cao';
      return `<div class="pt-warn" role="alert"><div><b>⚠ ${what}</b>${i.text ? `<span>${esc(i.text)}</span>` : ''}<small>${new Date(i.at).toLocaleString('vi-VN')}</small></div>
        ${i.canClear ? `<button type="button" data-pt-clear="${i.id}">Tắt cảnh báo này</button>` : ''}</div>`;
    },
  };
  /** Sự kiện hệ thống; cảnh báo bảo mật đã có trong danh sách cảnh báo thì không lặp lại. */
  const systemEvents = () => (window.SystemEvents?.list() || []).filter((e) => !(e.alert && items.some((i) => i.site === e.site && i.device === e.device && Math.abs(i.at - e.at) < 120_000)));
  const loadEvents = () => window.SystemEvents?.load().then((ok) => { if (ok && !$('notif-view').hidden) draw(false); }).catch(() => {});
  /** Cho tab Cảnh báo của giao diện (industry-engine.js): cảnh báo + sự kiện của một gateway, null = chưa tải được. */
  window.AlertHistory = {
    load: () => { load(); loadEvents(); },
    of: (site, device) => {
      if (!loaded) return null;
      const mine = (i) => i.site === site && i.device === device;
      return [
        ...items.filter(mine).map((i) => ({ ...i, status: i.cleared ? 'Đã tắt' : STATE[i.state] || i.state })),
        ...systemEvents().filter(mine).map((e) => ({ at: e.at, type: e.label, text: e.text ? `${e.label} — ${e.text}` : e.label, status: 'Sự kiện', state: '' })),
      ].sort((a, b) => b.at - a.at);
    },
  };
  const redraw = () => window.DevicesUi?.render?.();
  async function clear(id, button) {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    button.disabled = true;
    const r = await call('POST', `/api/alerts/${encodeURIComponent(i.site)}/${encodeURIComponent(i.device)}/clear`, { id });
    if (!r.ok) { button.disabled = false; button.textContent = 'Chưa gửi được, bấm lại'; return; }
    await load();
  }
  /** Đóng mục Thông báo, mở gateway có cảnh báo rồi cuộn tới cảm biến, nháy khung cho dễ thấy. */
  function go(id) {
    const i = items.find((x) => x.id === id);
    if (!i) return false;
    show(false);
    window.showTab?.('dash');
    const p = pointOf(i);
    const el = window.DevicesUi?.openPoint?.(`${i.site}/${i.device}`, p?.child, p?.field);
    if (!el) return false;
    setTimeout(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (el.id !== 'dev-grid') { el.classList.add('pt-flash'); setTimeout(() => el.classList.remove('pt-flash'), 4000); }
    }, 250);
    return true;
  }
  // app Android mở webapp với ?goto=<mã cảnh báo>: chờ đăng nhập, danh sách cảnh báo và thiết bị rồi nhảy tới, một lần
  let wanted = Number(new URLSearchParams(location.search).get('goto')) || 0;
  function follow(left = 40) {
    if (!wanted) return;
    if (items.some((x) => x.id === wanted) && window.DevicesUi?.getDashboard?.()?.devices?.length && go(wanted)) { wanted = 0; return; }
    if (left > 0) setTimeout(() => follow(left - 1), 500);
  }
  setTimeout(follow, 1500);
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-pt-clear]');
    if (b) clear(Number(b.dataset.ptClear), b);
  });

  async function load() {
    const r = await call('GET', '/api/alerts/history');
    if (r.ok && Array.isArray(r.body.items)) { items = r.body.items; loaded = true; $('notif-open').hidden = false; badge(); redraw(); }
    if (!$('notif-view').hidden) { draw(!r.ok); markRead(); }
  }
  function show(on) {
    $('notif-view').hidden = !on;
    if (!on) return;
    fresh = seen(); draw(false); markRead(); load();
    loadEvents();
  }

  $('notif-open').addEventListener('click', () => show(true));
  $('notif-close').addEventListener('click', () => show(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') show(false); });
  $('notif-list').addEventListener('click', async (e) => {
    const to = e.target.closest('[data-go]');
    if (to) { go(Number(to.dataset.go)); return; }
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
