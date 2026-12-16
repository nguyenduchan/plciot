/* Per-user cache-first shell. Active bundle name lives in cache "plc-meta". */
const META = 'plc-meta';
const AUTH_SHELL = new Set(['/login.html', '/auth-app.js', '/security/login.js', '/security/login.css', '/security/account.js', '/security/boot.js', '/security/device-proof.js', '/security/security-client.js', '/security/session.js', '/security/debug-trace.js', '/style.css', '/ios-app.css', '/ios-app.js', '/login-update.js', '/ios-ui.js', '/ios-ui.css', '/theme.js', '/easy-login.js', '/account-login.js', '/easy-login.css', '/pc-login.js', '/pc-login.css', '/vendor/qrcode-generator.js', '/vendor/qr-canvas.js', '/errors.js', '/no-zoom.js', '/join.js', '/deep-link.js']);

async function activeCacheName() {
  try {
    const c = await caches.open(META);
    const r = await c.match('/active');
    if (!r) return null;
    const j = await r.json();
    return j.cacheName || null;
  } catch {
    return null;
  }
}

self.addEventListener('install', (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Địa chỉ gốc luôn đi qua trang đăng nhập (login.js tự vào trang chính nếu phiên còn hợp lệ).
  // Không để cache của bundle trả index.html cho '/', nếu không trình duyệt cũ bỏ qua bước đăng nhập.
  if (req.mode === 'navigate' && url.pathname === '/') {
    e.respondWith(Response.redirect('/login.html' + url.search, 302));
    return;
  }

  // API always hits the network (auth, version check, bundle download).
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(fetch(req).catch(() => new Response(JSON.stringify({ error: 'offline' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })));
    return;
  }

  e.respondWith((async () => {
    if (AUTH_SHELL.has(url.pathname)) {
      try {
        const fresh = await fetch(req, { cache: 'no-cache' });
        if (fresh.ok) return fresh;
      } catch {}
    }
    const name = await activeCacheName();
    if (name) {
      const cache = await caches.open(name);
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      // SPA-ish: directory / → index.html
      if (url.pathname === '/' || url.pathname.endsWith('/')) {
        const idx = await cache.match(new URL('index.html', self.location.origin).href);
        if (idx) return idx;
      }
    }

    // Login shell / first visit: network, then any matching cache.
    try {
      const net = await fetch(req);
      return net;
    } catch {
      const all = await caches.keys();
      for (const k of all) {
        if (k === META) continue;
        const hit = await caches.open(k).then((c) => c.match(req, { ignoreSearch: true }));
        if (hit) return hit;
      }
      // Offline login page fallback
      if (url.pathname.endsWith('login.html') || url.pathname === '/') {
        for (const k of all) {
          if (k === META) continue;
          const idx = await caches.open(k).then((c) => c.match(new URL('index.html', self.location.origin)));
          if (idx) return idx;
        }
      }
      return new Response('Không có kết nối mạng', { status: 503, statusText: 'Offline' });
    }
  })());
});

// ---- Web Push: cảnh báo nguy hiểm (nội dung mã hoá đầu cuối, không có thông tin cá nhân)
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { b: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.t || 'Cảnh báo', {
    body: d.b || '', tag: d.tag || 'plciot-alert', renotify: true, requireInteraction: true,
    icon: 'icon-192.png', badge: 'icon-192.png', data: { url: d.url || '/' },
  }));
});

/* Bấm thông báo: mở ĐÚNG màn trong payload (đường link — docs/DEEP-LINKS.md). App đang mở thì nhắn cho nó đi tới, không tải lại. */
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin);
  const app = url.pathname === '/' || url.pathname === '/index.html';
  const path = (c) => new URL(c.url).pathname;
  e.waitUntil((async () => {
    // để đích lại trong cache: app đóng / chưa đăng nhập / iPhone mở app mà bỏ địa chỉ thì router.js đọc từ đây
    if (app && url.hash) {
      try { await (await caches.open(META)).put('/pending-link', new Response(JSON.stringify({ url: url.href, t: Date.now() }))); } catch {}
    }
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = app
      ? cs.find((c) => path(c) === '/' || path(c) === '/index.html') || cs.find((c) => path(c) === '/login.html')
      : cs.find((c) => path(c) === url.pathname);
    if (!open) return self.clients.openWindow(url.href);
    open.postMessage({ type: 'deep-link', url: url.href });
    return open.focus();
  })());
});
