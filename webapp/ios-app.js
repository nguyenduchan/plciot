'use strict';
/** Gợi ý một lần trên Safari iPhone: đưa ứng dụng ra màn hình chính để mở toàn màn hình như ứng dụng cài từ App Store. */
(function () {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const KEY = 'a2hs-dismissed';
  const seen = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  if (!ios || standalone || seen()) return;
  window.addEventListener('load', () => {
    if (document.querySelector('.login-wrap')) return;   // trang đăng nhập: khung nằm đè lên nút Face ID → chỉ hiện sau khi đã vào app
    const box = document.createElement('div');
    box.id = 'a2hs';
    box.innerHTML = '<span>Dùng như ứng dụng: bấm nút <b>Chia sẻ</b> rồi chọn <b>Thêm vào MH chính</b>.</span><button type="button">Đã hiểu</button>';
    box.querySelector('button').addEventListener('click', () => { try { localStorage.setItem(KEY, '1'); } catch { /* chế độ riêng tư */ } box.remove(); document.body.classList.remove('has-a2hs'); });
    document.body.appendChild(box);
    document.body.classList.add('has-a2hs');
  });
}());

/* Danh sách dài (hàng trăm thẻ / dòng): chỉ dựng phần đầu, cuộn gần tới cuối mới dựng thêm — điện thoại mở tab nhanh. */
(function () {
  if (typeof IntersectionObserver !== 'function') return;
  const io = new IntersectionObserver((list) => {
    for (const e of list) {
      if (!e.isIntersecting || e.target.hidden) continue;
      io.unobserve(e.target);
      requestAnimationFrame(() => { e.target.__more?.(); if (e.target.isConnected && !e.target.hidden) io.observe(e.target); });
    }
  }, { rootMargin: '0px 0px 900px 0px' });
  /** el: mốc 1px đặt cuối danh sách; fn dựng thêm một đợt, hết thì đặt el.hidden = true. */
  window.MoreOnScroll = (el, fn) => { const fresh = !el.__more; el.__more = fn; if (fresh) io.observe(el); };
}());

/* Chuyển động kiểu iPhone: hướng trượt khi đổi tab, miếng nền trượt trong thanh chọn phân đoạn, :active trên Safari iOS. */
(function () {
  document.addEventListener('touchstart', () => {}, { passive: true });   // Safari iOS chỉ áp :active khi có trình nghe chạm
  const order = (list, el) => [...list].indexOf(el);
  document.addEventListener('click', (e) => {
    for (const [sel, attr] of [['#nav button[data-tab]', 'dir'], ['.set-tabs button[data-sub]', 'sdir']]) {
      const to = e.target.closest?.(sel);
      if (!to) continue;
      const all = to.parentElement.querySelectorAll(sel.split(' ').pop());
      const from = to.parentElement.querySelector('.on');
      if (from && from !== to) document.body.dataset[attr] = order(all, to) > order(all, from) ? 'fwd' : 'back';
    }
  }, true);
  function thumb(bar) {
    const t = document.createElement('i');
    t.className = 'seg-thumb'; t.setAttribute('aria-hidden', 'true');
    bar.prepend(t); bar.classList.add('has-thumb');
    const place = () => {
      const on = bar.querySelector(':scope > button.on') || bar.querySelector(':scope > button[aria-selected="true"]');
      if (!on || !on.offsetWidth) return;
      t.style.width = `${on.offsetWidth}px`; t.style.height = `${on.offsetHeight}px`;
      t.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
    };
    new MutationObserver(place).observe(bar, { subtree: true, attributes: true, attributeFilter: ['class', 'aria-selected'] });
    if (window.ResizeObserver) new ResizeObserver(place).observe(bar);   // thanh đang ẩn → đo lại khi hiện
    place();
  }
  window.addEventListener('load', () => { if (document.body.classList.contains('ui-simple')) document.querySelectorAll('.set-tabs, .auth-tabs').forEach(thumb); });
}());

/* Tiêu đề lớn thu gọn thành tiêu đề giữa khi cuộn (UINavigationBar). */
(function () {
  let pending = false;
  const apply = () => {
    pending = false;
    const y = window.scrollY || document.documentElement.scrollTop || document.querySelector('.content')?.scrollTop || 0;
    // hai ngưỡng khác nhau để không nhấp nháy khi thanh đổi chiều cao
    const on = document.body.classList.contains('scrolled') ? y > 8 : y > 40;
    document.body.classList.toggle('scrolled', on);
  };
  document.addEventListener('scroll', () => { if (!pending) { pending = true; requestAnimationFrame(apply); } }, { passive: true, capture: true });
}());
