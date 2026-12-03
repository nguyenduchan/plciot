'use strict';
/** Gợi ý một lần trên Safari iPhone: đưa ứng dụng ra màn hình chính để mở toàn màn hình như ứng dụng cài từ App Store. */
(function () {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const KEY = 'a2hs-dismissed';
  const seen = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  if (!ios || standalone || seen()) return;
  window.addEventListener('load', () => {
    const box = document.createElement('div');
    box.id = 'a2hs';
    box.innerHTML = '<span>Dùng như ứng dụng: bấm nút <b>Chia sẻ</b> rồi chọn <b>Thêm vào MH chính</b>.</span><button type="button">Đã hiểu</button>';
    box.querySelector('button').addEventListener('click', () => { try { localStorage.setItem(KEY, '1'); } catch { /* chế độ riêng tư */ } box.remove(); });
    document.body.appendChild(box);
  });
}());
