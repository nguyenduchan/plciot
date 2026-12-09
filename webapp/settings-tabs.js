'use strict';
/* Cài đặt chia 4 tab: Thông tin tài khoản · Gateway (đổi tên, gỡ, logic, cập nhật, hỗ trợ từ xa, báo mất) · Giao diện · Gói dịch vụ. Nhớ tab đang xem trên máy này. */
(function () {
  const bar = document.querySelector('.set-tabs');
  if (!bar) return;
  const KEY = 'setTab';
  const names = ['acct', 'gw', 'net', 'ui', 'plan'];
  function show(name, { remember = true } = {}) {
    if (!names.includes(name)) name = 'acct';
    bar.querySelectorAll('button[data-sub]').forEach((b) => { const on = b.dataset.sub === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    document.querySelectorAll('.set-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (remember) { try { localStorage.setItem(KEY, name); } catch { /* */ } }
    if (name === 'net') document.dispatchEvent(new Event('plc-net-tab'));
  }
  bar.addEventListener('click', (e) => { const b = e.target.closest('button[data-sub]'); if (b) show(b.dataset.sub); });
  let saved = 'acct'; try { saved = localStorage.getItem(KEY) || 'acct'; } catch { /* */ }
  show(saved, { remember: false });
  document.getElementById('support-open')?.addEventListener('click', () => window.SupportChat?.support?.());

  /* Mỗi mục (khung có tiêu đề h2) là một hàng thu gọn / mở rộng để trang Cài đặt không dài; nhớ mục đang mở trên máy này.
     Khung <details> vốn đã thu gọn. Tab "Gói dịch vụ" chỉ có một mục nên mở sẵn. */
  const OPEN_KEY = 'setOpen';
  const tab = document.getElementById('tab-set');
  let opened = {}; try { opened = JSON.parse(localStorage.getItem(OPEN_KEY) || '{}') || {}; } catch { /* */ }
  const head = (p) => { const h = p.firstElementChild; return h && h.tagName === 'H2' ? h : null; };
  function setOpen(p, on, { remember = true, animate = false } = {}) {
    const set = (v) => { p.classList.toggle('open', v); head(p)?.setAttribute('aria-expanded', v ? 'true' : 'false'); };
    if (animate && window.IosUI) window.IosUI.morph(p, set, on); else set(on);
    if (remember && p.id) { opened[p.id] = on; try { localStorage.setItem(OPEN_KEY, JSON.stringify(opened)); } catch { /* */ } }
  }
  function decorate() {
    tab?.querySelectorAll('.set-pane > .panel:not(details)').forEach((p) => {
      const h = head(p);
      if (!h) return;
      if (!p.classList.contains('set-fold')) {
        p.classList.add('set-fold');
        setOpen(p, isPc() || (opened[p.id] ?? p.parentElement.dataset.pane === 'plan'), { remember: false });
      }
      if (!h.hasAttribute('aria-expanded')) {   // tiêu đề mới (khung được vẽ lại)
        h.tabIndex = 0; h.setAttribute('role', 'button'); h.setAttribute('aria-expanded', p.classList.contains('open') ? 'true' : 'false');
      }
    });
  }
  const foldOf = (t) => { const h = t.closest?.('.set-fold > h2:first-child'); return h ? h.parentElement : null; };
  /* Giao diện PC: mọi khung mở sẵn (bố cục nhiều cột, pc.css); về điện thoại thì trả lại trạng thái đã nhớ. */
  const isPc = () => document.documentElement.classList.contains('pc');
  function syncPc() {
    tab?.querySelectorAll('.set-pane > .panel.set-fold').forEach((p) => {
      setOpen(p, isPc() ? true : (opened[p.id] ?? p.parentElement.dataset.pane === 'plan'), { remember: false });
    });
  }
  new MutationObserver(syncPc).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  const flip = (p) => isPc() || setOpen(p, p.classList.contains('ios-closing') || !p.classList.contains('open'), { animate: true });
  tab?.addEventListener('click', (e) => { const p = foldOf(e.target); if (p) flip(p); });
  tab?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const p = foldOf(e.target); if (p) { e.preventDefault(); flip(p); }
  });
  decorate(); syncPc();
  if (tab) new MutationObserver(decorate).observe(tab, { childList: true, subtree: true });   // alert-settings.js vẽ nội dung sau
  /** Mở sẵn một mục khi nơi khác dẫn người dùng tới đó. */
  const expand = (id) => { const p = document.getElementById(id); if (p?.classList.contains('set-fold')) setOpen(p, true, { remember: false }); };
  window.SettingsTabs = { show, expand };
}());
