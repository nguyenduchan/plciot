'use strict';
/*
 * Đường link tới mọi màn hình — phần nạp SỚM (trước session.js / boot.js, vốn có thể chuyển sang trang đăng nhập và làm mất địa chỉ).
 * Chỉ nhớ đích đến; việc mở màn hình là của router.js (trang chính) và admin-nav.js (quản trị).
 *   Người dùng: index.html#/<màn>/…   ·  Quản trị: admin.html#<trang>?…   (docs/DEEP-LINKS.md)
 */
(function () {
  const KEY = 'deepLink', ADMIN_KEY = 'adminLink', TTL = 15 * 60_000;
  const ADMIN_PAGE = /^(admin(-[\w-]+)?|console)\.html([?#].*)?$/;
  const put = (key, url) => { try { localStorage.setItem(key, JSON.stringify({ url, t: Date.now() })); } catch { /* chế độ riêng tư */ } };
  const get = (key) => {
    try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && Date.now() - v.t < TTL ? String(v.url) : ''; } catch { return ''; }
  };
  const drop = (key) => { try { localStorage.removeItem(key); } catch { /* */ } };

  /** Địa chỉ bất kỳ (kể cả dạng cũ #set, ?goto=, ?panel=alerts) → '#/…', không phải link vào app thì ''. */
  function routeOf(url) {
    let u; try { u = new URL(url, location.href); } catch { return ''; }
    if (u.hash.startsWith('#/')) return u.hash;
    if (u.hash === '#set') return '#/set';
    const goto = Number(u.searchParams.get('goto'));
    if (goto > 0) return `#/alert/${goto}`;
    return u.searchParams.get('panel') === 'alerts' ? '#/set/acct/alerts' : '';
  }

  const page = location.pathname.split('/').pop() || '';
  if (ADMIN_PAGE.test(page) && page !== 'admin-login.html') {
    if (window.top === window && (location.search || location.hash)) put(ADMIN_KEY, page + location.search + location.hash);
  } else if (page !== 'admin-login.html') {
    const route = routeOf(location.href);
    if (route) put(KEY, route);
    // trang đăng nhập: bỏ phần #/… để phiên "giữ đăng nhập" vẫn tự vào app (đích đến đã nhớ ở trên)
    if (route && page === 'login.html') history.replaceState(history.state, '', location.pathname + location.search);
  }

  window.DeepLink = {
    routeOf,
    save: (route) => put(KEY, route),
    pending: () => get(KEY),
    done: () => drop(KEY),
    /** Trang đăng nhập quản trị: về đúng trang đã mở bằng link. */
    takeAdmin() { const url = get(ADMIN_KEY); drop(ADMIN_KEY); return ADMIN_PAGE.test(url) && !url.startsWith('admin-login') ? url : ''; },
    /** Trang quản trị ghi đối tượng đang xem vào địa chỉ của chính nó (chép link / tải lại là về đúng chỗ); null = bỏ. */
    params(changes) {
      const u = new URL(location.href);
      for (const [k, v] of Object.entries(changes)) { if (v == null || v === '') u.searchParams.delete(k); else u.searchParams.set(k, v); }
      if (u.href !== location.href) history.replaceState(history.state, '', u.pathname + u.search.replaceAll('%2F', '/') + u.hash);
    },
  };
}());
