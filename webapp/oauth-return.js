'use strict';
/* Nạp TRƯỚC security/session.js trên index.html: quay về từ Google / Facebook sau khi bấm Liên kết, cất vé lại ngay — nếu đi lâu
 * quá 60 giây thì app khoá và chuyển sang trang đăng nhập (mất #oauth), trang đó vẫn lấy vé ở đây để hoàn tất liên kết. */
(function () {
  const hash = location.hash.slice(1);
  if (!/^oauth(_error)?=/.test(hash)) return;
  try { sessionStorage.setItem('oauth-return', hash); } catch { /* chế độ riêng tư */ }
  history.replaceState(null, '', location.pathname + location.search);
}());
