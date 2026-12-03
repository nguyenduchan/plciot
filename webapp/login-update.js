'use strict';
/**
 * Lên bản webapp mới NGAY Ở MÀN ĐĂNG NHẬP (chưa đăng nhập nên không dùng /api/me như security/boot.js):
 * tải lại login.html từ server, so mã băm `?v=` của các script / CSS với trang đang mở.
 * Tự tải lại khi vừa mở trang hoặc vừa quay lại app mà chưa nhập gì; đang thao tác thì hiện thanh "Có bản mới" + nút Cập nhật.
 * Dưới khung đăng nhập có nút "Kiểm tra cập nhật".
 */
(function () {
  const TRIED = 'login-update-tried';
  const FRESH_MS = 8000;
  const AWAY_MS = 3000;
  let current = null, pending = '', hiddenAt = 0, checking = false;
  let touched = false, typed = location.hash.startsWith('#oauth');   // đang hoàn tất đăng nhập Google/Facebook: không tự tải lại

  const assets = (doc) => [...doc.querySelectorAll('script[src], link[rel="stylesheet"][href]')]
    .map((e) => e.getAttribute('src') || e.getAttribute('href')).filter((u) => u.includes('?v='));
  const busy = () => typed || !!document.querySelector('#progress.on, .ios-alert-back, .ctl-modal:not([hidden]), #step-recover:not([hidden])');
  const say = (text) => { const m = document.querySelector('#login-ver p'); if (m) m.textContent = text; };

  async function apply() {
    try { sessionStorage.setItem(TRIED, pending); } catch { /* chế độ riêng tư */ }
    try { await (await navigator.serviceWorker?.getRegistration())?.update(); } catch { /* không có service worker */ }
    location.reload();
  }

  function banner() {
    say('');
    if (document.getElementById('update-bar')) return;
    const box = document.createElement('div');
    box.id = 'update-bar';
    box.setAttribute('role', 'status');
    box.innerHTML = '<span><b>Có bản mới</b><small>Bấm để dùng ngay, mất vài giây.</small></span><button type="button" class="go">Cập nhật</button><button type="button" class="later" aria-label="Để sau">✕</button>';
    box.querySelector('.go').addEventListener('click', apply);
    box.querySelector('.later').addEventListener('click', () => box.remove());
    document.body.appendChild(box);
  }

  /** Trả 'new' | 'latest' | 'fail'. auto = được phép tự tải lại ngay. */
  async function check(auto) {
    if (checking || !current) return 'fail';
    if (!navigator.onLine) return 'fail';
    checking = true;
    try {
      const r = await fetch(`login.html?check=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) return 'fail';
      const next = assets(new DOMParser().parseFromString(await r.text(), 'text/html'));
      if (!next.some((u) => u.startsWith('security/login.js'))) return 'fail';   // trang lỗi / trang chặn của mạng
      if (next.every((u) => current.has(u))) return 'latest';
      pending = next.join('|');
      let tried = ''; try { tried = sessionStorage.getItem(TRIED) || ''; } catch { /* */ }
      if (auto && !busy() && tried !== pending) { await apply(); return 'new'; }   // đã thử mà vẫn lệch: không tải lại vòng vòng
      banner();
      return 'new';
    } catch {
      return 'fail';
    } finally {
      checking = false;
    }
  }

  function build() {
    const wrap = document.querySelector('.login-wrap');
    if (!wrap) return;
    const box = document.createElement('div');
    box.id = 'login-ver';
    box.innerHTML = '<button type="button">Kiểm tra cập nhật</button><p role="status"></p>';
    wrap.appendChild(box);
    const btn = box.querySelector('button');
    btn.addEventListener('click', async () => {
      if (pending) { apply(); return; }
      btn.disabled = true; say('Đang kiểm tra…');
      const r = await check(false);
      btn.disabled = false;
      if (r === 'new') { say('Đang cập nhật…'); apply(); return; }
      say(r === 'latest' ? 'Bạn đang dùng bản mới nhất.' : 'Chưa kiểm tra được. Xem lại mạng rồi thử lại.');
    });
  }

  document.addEventListener('pointerdown', () => { touched = true; }, { capture: true, passive: true });
  document.addEventListener('input', () => { typed = true; }, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const away = hiddenAt && Date.now() - hiddenAt >= AWAY_MS;
    hiddenAt = 0;
    check(Boolean(away));
  });
  window.addEventListener('online', () => check(false));
  window.addEventListener('pageshow', (e) => { if (e.persisted) check(true); });
  setInterval(() => { if (!document.hidden) check(false); }, 60_000);
  window.addEventListener('load', () => {
    current = new Set(assets(document));
    build();
    check(!touched && performance.now() < FRESH_MS);
  });
}());
