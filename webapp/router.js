'use strict';
/*
 * Đường link tới mọi màn hình của trang chính (docs/DEEP-LINKS.md):
 *  - mở link / bấm thông báo đẩy → đi tới đúng màn (chờ đăng nhập và dữ liệu xong);
 *  - đang dùng → thanh địa chỉ luôn là link của màn đang xem (replaceState, không đụng lịch sử của nút Back).
 * Màn hình mới: thêm một nhánh ở go() và ở current().
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const SET_SECTIONS = {
    support: 'support-link', export: 'export-panel', account: 'acct', contact: 'ct-sec', google: 'li-sec', telegram: 'tg-sec', security: 'ctl-sec', site: 'site-sec',
    recovery: 'rc-sec', history: 'hist-sec', privacy: 'pv-sec', pc: 'pc-login-panel', alerts: 'alert-call-panel', color: 'color-panel', version: 'ver-panel', icons: 'ic-panel',
  };
  const GW_SECTIONS = { plan: 'plan-sec', members: 'gwal-sec', logic: 'gl-sec', firmware: 'sh-sec', remote: 'rs-sec', packets: 'pk-sec', lost: 'lost-sec' };   // info, data, remove: data-sec (devices.js)
  const nameOf = (map, id) => Object.keys(map).find((k) => map[k] === id) || '';

  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  const link = (...parts) => `#/${parts.filter(Boolean).map((p) => encodeURIComponent(p).replaceAll('%3A', ':')).join('/')}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let run = 0;          // link mới hơn thì việc đang chờ của link cũ bỏ
  let busy = true;      // đang đi tới đích: chưa ghi địa chỉ
  let point = null;     // cảm biến vừa nhảy tới: giữ trong địa chỉ tới khi đổi màn / gateway
  let section = '';     // mục vừa mở ở Cài đặt / cài đặt gateway
  let picked = false;   // người dùng đã tự bấm trong lúc chờ: không kéo họ đi nữa

  /** Chờ tới khi fn() trả giá trị; null = hết giờ hoặc đã có link khác. */
  async function until(my, fn, ms = 20_000) {
    for (const end = Date.now() + ms; my === run && !picked;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(250);
    }
    return null;
  }
  const gateways = () => window.DevicesUi?.getDashboard?.()?.gateways || [];
  const hasGw = (key) => gateways().some((g) => `${g.site}/${g.device}` === key);
  const shown = (el) => Boolean(el && el.getClientRects().length);
  const say = (t) => window.toast?.(t, true);

  /** Đóng cửa sổ nổi đang che trước khi sang màn khác. */
  function closeOverlays() {
    window.AlarmTab?.close();
    window.HistChart?.close();
    if (!$('#chat-view').hidden) $('#chat-close').click();
    window.BoardAdd?.close();
    window.QrScan?.close?.();
  }

  async function useGateway(my, site, device) {
    if (!site || !device) return true;
    const key = `${site}/${device}`;
    if (!await until(my, () => hasGw(key))) { if (my === run && !picked) say('Gateway trong đường link không có trong tài khoản này.'); return false; }
    window.DevicesUi.openPoint(key);
    return true;
  }

  async function reveal(my, find) {
    const el = await until(my, () => { const e = find(); if (e && !e.hidden) return e; return null; }, 8000);
    if (!el) return;
    if (el.tagName === 'DETAILS') el.open = true; else if (el.classList.contains('set-fold')) window.SettingsTabs?.expand(el.id);
    setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 300);
  }

  async function openMessage(my, mk) {
    window.AlertHistory?.load();
    const found = await until(my, () => window.AlertHistory?.find(mk), 15_000);
    if (my !== run || picked) return;
    window.showTab?.('alm');
    if (!found) { window.AlarmTab?.go('alerts'); say('Tin này không còn trong lịch sử cảnh báo.'); return; }
    if (!await useGateway(my, found.site, found.device)) return;
    window.AlarmTab?.open(mk);
  }

  async function go(route) {
    const my = ++run;
    busy = true; picked = false; point = null; section = '';
    const [name = 'dash', a, b, c, d] = route.replace(/^#\/?/, '').split('/').map(dec);
    try {
      if (!await until(my, () => window.AppShown, 60_000)) return;
      closeOverlays();
      if (name === 'msg') await openMessage(my, /^\d+$/.test(a) ? `a${a}` : a);
      else if (name === 'alert') {   // cảm biến của một cảnh báo
        window.AlertHistory?.load();
        if (!await until(my, () => window.AlertHistory?.go(Number(a)), 15_000) && my === run && !picked) { window.showTab?.('alm'); say('Cảnh báo này không còn trong lịch sử.'); }
      } else if (name === 'support') {
        if (a === 'upgrade') window.SupportChat?.open(); else window.SupportChat?.support();
      } else if (name === 'transfer') location.href = `gateway-login.html?transfer=${encodeURIComponent(a || '')}`;
      else if (name === 'chart') {   // biểu đồ lớn của một cảm biến: #/chart/<site>/<device>/<thiết bị con>/<field>
        if (await useGateway(my, a, b) && await until(my, () => window.HistChart?.has(`${a}/${b}/${c}/${d}`), 20_000)) window.HistChart.open(`${a}/${b}/${c}/${d}`);
      } else if (name === 'qr') window.QrScan?.open();
      else if (name === 'add') { if (await useGateway(my, a, b)) window.BoardAdd?.open(a && b ? `${a}/${b}` : '', c); }
      else if (name === 'set') {
        window.showTab?.('set');
        window.SettingsTabs?.show(a || 'acct');
        section = b || '';
        if (b && SET_SECTIONS[b]) await reveal(my, () => document.getElementById(SET_SECTIONS[b]));
      } else {
        const tab = $(`#nav button[data-tab="${CSS.escape(name)}"]`) || await until(my, () => $(`#nav button[data-tab="${CSS.escape(name)}"]`), 8000);   // tab riêng của giao diện giải pháp vẽ sau
        if (!tab || !await useGateway(my, a, b) || my !== run) return;
        ($(`#nav button[data-tab="${CSS.escape(name)}"]`) || tab).click();
        if (name === 'dash' && c) {
          point = { gw: `${a}/${b}`, child: c, field: d || '' };
          const el = await until(my, () => (window.DevicesUi.getDashboard()?.devices?.length ? window.DevicesUi.openPoint(`${a}/${b}`, c, d) : null));
          if (el) window.AlertHistory?.flash(el);
        } else if (name === 'alm' && c) window.AlarmTab?.go(c);
        else if (name === 'gwset' && c) {
          section = c;
          await reveal(my, () => (GW_SECTIONS[c] ? $(`#gwset-body #${GW_SECTIONS[c]}`) : $(`#gwset-body [data-sec="${CSS.escape(c)}"]`)));
        }
      }
    } finally {
      if (my === run) { busy = false; window.DeepLink.done(); sync(); }
    }
  }

  /* ---------- màn đang xem → địa chỉ ---------- */
  function current() {
    const chart = window.HistChart?.current?.();
    if (chart) return link('chart', ...chart.split('/'));
    if (!$('#chat-view').hidden) return link('support', $('.chat-tabs [data-ch="upgrade"]')?.classList.contains('on') ? 'upgrade' : '');
    const msg = window.AlarmTab?.shown?.();
    if (msg) return link('msg', msg);
    const key = window.DevicesUi?.activeKey?.() || '';
    const [site, device] = key.split('/');
    const tab = $('#nav button.on')?.dataset.tab || 'set';
    if (tab === 'set') return link('set', $('#tab-set .set-tabs button.on')?.dataset.sub || 'acct', section);
    if (tab === 'alm') return link('alm', site, device, window.AlarmTab?.sub?.());
    if (tab === 'gwset') return link('gwset', site, device, section);
    if (tab === 'dash' && point?.gw === key) return link('dash', site, device, point.child, point.field);
    return key ? link(tab, site, device) : link(tab);
  }
  function sync() {
    if (busy || document.hidden || (location.hash && !location.hash.startsWith('#/'))) return;   // #join= … của phần khác
    const next = current();
    if (next !== location.hash) history.replaceState({ ...history.state, dl: 1 }, '', location.pathname + location.search + next);
  }
  let queued = 0;
  const later = () => { if (!queued) queued = setTimeout(() => { queued = 0; sync(); }, 300); };
  new MutationObserver(later).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'open'] });

  // đổi tab / đổi gateway thì quên cảm biến và mục đang mở; mở một mục thì nhớ mục đó
  document.addEventListener('click', (e) => {
    if (e.isTrusted && busy) picked = true;
    if (e.target.closest?.('#nav button, #user-set-open, .set-tabs button, #gw-tabs button')) { point = null; section = ''; later(); }
    const head = e.target.closest?.('#tab-set .set-fold > h2:first-child');
    if (head) { section = nameOf(SET_SECTIONS, head.parentElement.id); later(); }
  });
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (busy || !d.closest?.('#tab-set, #tab-gwset')) return;
    const id = d.closest('#tab-set') ? nameOf(SET_SECTIONS, d.id) : d.dataset.sec || nameOf(GW_SECTIONS, d.id);
    if (!id) return;
    if (d.open && id !== 'info') section = id; else if (section === id) section = '';
    later();
  }, true);

  /* ---------- link mới trong lúc đang chạy ---------- */
  // Sửa địa chỉ / bấm <a href="#/…">: mục lịch sử mới chưa có state. Back / Forward của trình duyệt thì có (back-nav.js, sync) → không đi lại.
  window.addEventListener('hashchange', () => { if (location.hash.startsWith('#/') && !history.state) go(location.hash); });
  const open = (url) => { const route = window.DeepLink.routeOf(url); if (route) { window.DeepLink.save(route); go(route); } };
  /** Thông báo đẩy bấm lúc app đóng / chưa đăng nhập: sw.js để đích trong cache (iPhone có lúc mở app mà bỏ địa chỉ). */
  async function fromPush() {
    if (!window.caches) return false;
    try {
      const meta = await caches.open('plc-meta');
      const res = await meta.match('/pending-link');
      if (!res) return false;
      const j = await res.json();
      await meta.delete('/pending-link');
      if (Date.now() - j.t > 10 * 60_000) return false;
      open(j.url);
      return true;
    } catch { return false; }
  }
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type !== 'deep-link') return;
    window.caches?.open('plc-meta').then((c) => c.delete('/pending-link')).catch(() => {});
    open(e.data.url);
  });
  navigator.serviceWorker?.startMessages?.();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) fromPush(); });

  fromPush().then((done) => {
    if (done) return;
    const route = window.DeepLink.routeOf(location.href) || window.DeepLink.pending();
    if (route) go(route); else busy = false;
  });

  window.Router = { open, go, sync, point(gw, child, field) { point = child ? { gw, child, field } : null; later(); } };
}());
