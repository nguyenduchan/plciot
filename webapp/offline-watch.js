'use strict';
/**
 * MẤT KẾT NỐI khi webapp đang mở: không liên lạc được máy chủ quá 15 phút thì hiện thông báo, nhắc lại mỗi 30 phút.
 * Trình duyệt không chạy việc định kỳ khi trang đã đóng: lúc đó dựa vào app Android và máy chủ (docs/ALERTS.md §Mất mạng).
 */
(function () {
  const EVERY = 60_000;
  const AFTER = 15 * 60_000;
  const REPEAT = 30 * 60_000;
  let okAt = Date.now();
  let warnedAt = 0;

  async function reachable() {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 10_000);
    try { return (await fetch('/api/health', { cache: 'no-store', signal: stop.signal })).ok; } catch { return false; } finally { clearTimeout(timer); }
  }

  async function warn(minutes) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body: `Đã ${minutes} phút không liên lạc được máy chủ: sẽ không thấy cảnh báo mới. Kiểm tra mạng hoặc kiểm tra trạm tại chỗ.`, tag: 'offline-watch', renotify: true };
    try { await (await navigator.serviceWorker.ready).showNotification('⚠ Mất kết nối', options); } catch { /* trình duyệt không cho */ }
  }

  async function check() {
    if (await reachable()) { okAt = Date.now(); warnedAt = 0; return; }
    const now = Date.now();
    if (now - okAt < AFTER || now - warnedAt < REPEAT) return;
    warnedAt = now;
    await warn(Math.round((now - okAt) / 60_000));
  }

  setInterval(check, EVERY);
  // vừa mở lại từ nền: đồng hồ đã bị trình duyệt dừng, kiểm tra ngay
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
})();
