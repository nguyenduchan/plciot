'use strict';
/**
 * Cảnh báo cũ (GET /api/alerts/history): số liệu cho mục Thông báo (alarm-tab.js), dòng cảnh báo dưới cảm biến,
 * và nhảy tới cảm biến của một cảnh báo (đường link: router.js).
 */
(function () {
  const STATE = { open: 'Đang xử lý', acked: 'Đã có người nhận', done: 'Đã xong', cancelled: 'Đã huỷ', suppressed: 'Chỉ ghi lại' };
  const $ = (id) => document.getElementById(id);
  let items = [];
  let loaded = false;

  /* ---------- đã đọc / chưa đọc (nhớ trên máy này): chỉ tính đã đọc khi mở cửa sổ chi tiết, hoặc bấm "Đã đọc hết" ---------- */
  const READ_KEY = 'msgRead';
  let read = { until: 0, ids: [] };
  try { read = { ...read, ...JSON.parse(localStorage.getItem(READ_KEY) || '{}') }; } catch { /* chế độ riêng tư */ }
  const keyOfAlert = (i) => `a${i.id}`;
  const keyOfEvent = (e) => `e${e.site}/${e.device}/${e.at}/${e.label}`;
  // read.gw["site/device"] = mốc "Đã đọc hết" của riêng gateway đó (read.until là mốc chung của bản cũ, giữ để tin cũ không đỏ lại)
  // read.un = tin người dùng tự đánh dấu CHƯA đọc (thắng mọi mốc đã đọc)
  const isUnread = (mk, at, gw) => Boolean(read.un?.includes(mk)) || (at > Math.max(read.until, read.gw?.[gw] || 0) && !read.ids.includes(mk));
  const changed = () => document.dispatchEvent(new Event('plc-unread'));
  function saveRead() {
    try { localStorage.setItem(READ_KEY, JSON.stringify(read)); } catch { /* */ }
    changed();
  }
  function markRead(mk) { mark([mk], true); }
  /** Đánh dấu nhiều tin một lượt: đã đọc (true) hoặc chưa đọc (false). */
  function mark(keys, isRead) {
    const drop = new Set(keys);
    const ids = read.ids.filter((k) => !drop.has(k));
    const un = (read.un || []).filter((k) => !drop.has(k));
    (isRead ? ids : un).push(...keys);
    read.ids = ids.slice(-2000); read.un = un.slice(-2000);
    saveRead();
  }
  /** "Đã đọc hết": mọi tin đang có của MỘT gateway (gateway đang mở); gateway khác giữ nguyên. */
  function readAll(site, device) {
    const list = of(site, device);
    if (!list?.length) return;
    read.gw = { ...read.gw, [`${site}/${device}`]: Math.max(...list.map((i) => i.at)) };
    const mine = new Set(list.map((i) => i.mk));
    read.un = (read.un || []).filter((k) => !mine.has(k));
    saveRead();
  }

  async function call(method, url, body) {
    if (!window.Security?.api) return { ok: false, body: {} };
    try { return await window.Security.api(method, url, body); } catch { return { ok: false, body: {} }; }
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
  const loadEvents = () => window.SystemEvents?.load().then((ok) => { if (ok) changed(); }).catch(() => {});
  /** Người dùng bấm "Đã nhận": cảnh báo khẩn thôi nhắc lại. */
  async function ack(id, button) {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    button.disabled = true;
    const r = await call('POST', `/api/alerts/${encodeURIComponent(i.site)}/${encodeURIComponent(i.device)}/ack`, { id });
    if (!r.ok) { button.disabled = false; button.textContent = 'Chưa gửi được, bấm lại'; return; }
    await load();
  }
  /** Cho mục Thông báo (alarm-tab.js): cảnh báo + sự kiện của một gateway, null = chưa tải được. */
  function of(site, device) {
    if (!loaded) return null;
    const mine = (i) => i.site === site && i.device === device;
    return [
      ...items.filter(mine).map((i) => ({ ...i, status: i.cleared ? 'Đã tắt' : STATE[i.state] || i.state, mk: keyOfAlert(i), unread: isUnread(keyOfAlert(i), i.at, `${site}/${device}`) })),
      ...systemEvents().filter(mine).map((e) => ({ at: e.at, name: e.name, type: e.label, text: e.text ? `${e.label} — ${e.text}` : e.label, detail: e.text, status: 'Sự kiện', state: '', kind: 'event', alert: e.alert, mk: keyOfEvent(e), unread: isUnread(keyOfEvent(e), e.at, `${site}/${device}`) })),
    ].sort((a, b) => b.at - a.at);
  }
  /** Tin theo mã (a<mã cảnh báo> hoặc e<sự kiện>) ở bất kỳ gateway nào — cho đường link. */
  function find(mk) {
    if (!loaded) return null;
    const a = items.find((i) => keyOfAlert(i) === mk);
    if (a) return { site: a.site, device: a.device };
    const e = systemEvents().find((x) => keyOfEvent(x) === mk);
    return e ? { site: e.site, device: e.device } : null;
  }
  const flash = (el) => setTimeout(() => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (el.classList.contains('dw') || el.classList.contains('dev-card')) { el.classList.add('pt-flash'); setTimeout(() => el.classList.remove('pt-flash'), 4000); }
  }, 250);
  window.AlertHistory = {
    ack, of, markRead, mark, readAll, find, flash,
    go: (id) => go(id),
    hasSensor: (i) => Boolean(pointOf(i)),
    load: () => { load(); loadEvents(); },
    unread: (site, device) => (of(site, device) || []).filter((i) => i.unread).length,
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
  /** Mở gateway có cảnh báo rồi cuộn tới cảm biến, nháy khung cho dễ thấy. */
  function go(id) {
    const i = items.find((x) => x.id === id);
    if (!i) return false;
    window.showTab?.('dash');
    const p = pointOf(i);
    const el = window.DevicesUi?.openPoint?.(`${i.site}/${i.device}`, p?.child, p?.field);
    if (!el) return false;
    window.Router?.point(`${i.site}/${i.device}`, p?.child, p?.field);
    flash(el);
    return true;
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-pt-clear]');
    if (b) clear(Number(b.dataset.ptClear), b);
  });

  async function load() {
    const r = await call('GET', '/api/alerts/history');
    if (r.ok && Array.isArray(r.body.items)) { items = r.body.items; loaded = true; redraw(); changed(); }
  }
  setInterval(() => { if (!document.hidden) load(); }, 60_000);
  setInterval(() => { if (!document.hidden) loadEvents(); }, 300_000);   // sự kiện: nhiều lời gọi hơn nên hỏi thưa
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { load(); loadEvents(); } });
  // chờ đăng nhập xong rồi mới tải được
  let tries = 0;
  const first = setInterval(() => { tries += 1; if (loaded) { clearInterval(first); loadEvents(); } else if (tries > 20) clearInterval(first); else load(); }, 3000);
  setTimeout(load, 1000);
}());
