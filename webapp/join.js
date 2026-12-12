'use strict';
/**
 * Mã mời vào gateway mở từ link / camera điện thoại: …/#join=<mã>. Chạy sớm nhất: cất mã vào máy rồi xoá khỏi địa chỉ, để còn đó sau
 * khi người chưa đăng nhập bị chuyển sang trang đăng nhập. Hỏi và xin vào: alert-settings.js (join).
 */
(function () {
  const KEY = 'plc_join';
  const clear = () => { try { localStorage.removeItem(KEY); } catch { /* trình duyệt chặn bộ nhớ */ } };
  const take = () => {
    const m = /^#join=([A-Za-z0-9_-]{22})$/.exec(location.hash);
    if (!m) return;
    try { localStorage.setItem(KEY, JSON.stringify({ t: m[1], at: Date.now() })); } catch { return; }
    history.replaceState(history.state, '', location.pathname + location.search);
  };
  take();
  window.addEventListener('hashchange', () => { take(); const t = window.JoinLink.get(); if (t) window.AlertSettings?.join(t); });
  window.JoinLink = {
    get() {
      try {
        const v = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (v && Date.now() - v.at < 86_400_000) return v.t;
      } catch { /* dữ liệu hỏng */ }
      clear();
      return '';
    },
    clear,
  };
}());
