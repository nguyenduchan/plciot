/* GENERATED từ packages/security/client/session.js bằng "npm run sync-client". KHÔNG sửa ở đây. */
'use strict';
/*
 * Token đăng nhập ngắn hạn (72 giờ) nhưng gia hạn trượt: khi đang dùng, server gửi token mới trong header
 * X-Renewed-Token và file này cập nhật localStorage. Nạp TRƯỚC mọi script khác.
 */
(function () {
  const orig = window.fetch;
  const readSession = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };
  const isApp = location.pathname.endsWith('/index.html') || location.pathname === '/';
  // PHASE TEST: server báo appLockDisabled=true -> không khoá lại khi tải trang / ở nền / idle (đăng nhập vẫn bắt buộc). PRODUCTION: để false.
  let lockOff = false;
  try { const x = new XMLHttpRequest(); x.open("GET", "/api/health", false); x.send(); lockOff = JSON.parse(x.responseText).appLockDisabled === true; } catch {}
  let locked = false;
  let navigating = false;
  let lastActivity = Date.now();
  let hiddenAt = 0;
  let lastPing = 0;
  let hiddenTimer = null, bgTimer = null, bgSent = false;

  function post(path, session, token) {
    return orig.call(window, location.origin + path, {
      method: 'POST', keepalive: true,
      headers: {
        Authorization: `Bearer ${session?.token || ''}`,
        'X-Control-Token': token || '',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
  }

  function lock(notify = true) {
    const session = readSession();
    if (lockOff || locked || !isApp) return;
    locked = true;
    document.documentElement.style.visibility = 'hidden';
    let token = '';
    try { token = JSON.parse(localStorage.getItem('ctl'))?.token || ''; } catch {}
    try {
      if (session) localStorage.setItem('session', JSON.stringify({ ...session, locked: true }));
      localStorage.removeItem('ctl');
      const cfg = JSON.parse(localStorage.getItem('cfg'));
      if (cfg) { delete cfg.user; delete cfg.pass; localStorage.setItem('cfg', JSON.stringify(cfg)); }
    } catch {}
    document.dispatchEvent(new Event('app-locked'));
    if (notify && session?.token) post('/api/login/lock', session, token).catch(() => {});
    location.replace('login.html?locked=1');
  }

  window.AppLock = {
    isLocked: () => locked,
    lock,
    allowNavigation() {
      navigating = true;
      try { sessionStorage.setItem('app-entry', readSession()?.token || ''); } catch {}
    },
  };

  window.fetch = async function renewingFetch(...args) {
    const before = readSession();
    const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
    const api = url.origin === location.origin && url.pathname.startsWith('/api/');
    if (locked && api) return new Response(JSON.stringify({ error: 'app_locked' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    const res = await orig.apply(this, args);
    try {
      const t = res.headers.get('X-Renewed-Token');
      if (t) {
        const s = readSession();
        if (s  && s.token === before?.token) { s.token = t; localStorage.setItem('session', JSON.stringify(s)); }
      }
      if (isApp && api && res.status === 401) {
        const body = await res.clone().json().catch(() => ({}));
        if (['app_locked', 'unauthorized', 'session_revoked', 'login_step_up_required'].includes(body.error)) lock(false);
      }
    } catch {}
    return res;
  };

  if (!isApp || lockOff) return;
  // Phiên GIỮ ĐĂNG NHẬP (Telegram / Google / Facebook): không khoá khi ở nền hay mở lại; server vẫn thu hồi được (401 → lock ở trên).
  if (readSession()?.keep === true && !readSession()?.locked) {
    window.addEventListener('pagehide', () => { try { localStorage.removeItem('ctl'); } catch {} });   // quyền điều khiển tạm không giữ lại
    return;
  }
  let entry = null;
  try { entry = sessionStorage.getItem('app-entry'); sessionStorage.removeItem('app-entry'); } catch {}
  // Tải lại trang (F5 / kéo để làm mới) trong CÙNG tab: không khoá. Dấu `app-alive` nằm trong sessionStorage nên mất khi đóng tab;
  // quá 60 giây (đúng luật "ở nền 60 giây" của server) cũng không còn hiệu lực. Server vẫn là nơi quyết định: phiên đã bị khoá thì
  // lần gọi /api/login/activity bên dưới trả 401 và trang khoá lại ngay.
  let reloaded = false;
  try {
    const [at, tok] = String(sessionStorage.getItem('app-alive') || '').split('|');
    sessionStorage.removeItem('app-alive');
    reloaded = Boolean(tok) && tok === readSession()?.token && !readSession()?.locked && Date.now() - Number(at) < 60_000;
  } catch {}
  if (!reloaded && (!entry || entry !== readSession()?.token)) { lock(); return; }
  if (reloaded) post('/api/login/activity', readSession()).then((res) => { if (res.status === 401) lock(false); }).catch(() => {});

  function activity() {
    if (locked || document.hidden) return;
    lastActivity = Date.now();
    if (lastActivity - lastPing < 30_000) return;
    lastPing = lastActivity;
    post('/api/login/activity', readSession()).then((res) => { if (res.status === 401) lock(false); }).catch(() => {});
  }
  for (const event of ['pointerdown', 'keydown', 'touchstart', 'scroll']) document.addEventListener(event, activity, { passive: true });
  setInterval(() => { if (Date.now() - lastActivity >= 300_000) lock(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    clearTimeout(hiddenTimer);
    clearTimeout(bgTimer);
    if (document.hidden) {
      hiddenAt = Date.now();
      // Báo "ở nền" sau 3 giây vẫn còn ẩn: tab chớp ẩn/hiện liên tục không tạo cơn bão request (429) lên server.
      bgTimer = setTimeout(() => { bgSent = true; post('/api/login/background', readSession()).catch(() => {}); }, 3000);
      hiddenTimer = setTimeout(() => lock(), 60_000);
    } else {
      if (hiddenAt && Date.now() - hiddenAt >= 60_000) return lock();
      hiddenAt = 0;
      if (bgSent) {   // chỉ báo "đã quay lại" khi trước đó đã báo "ở nền"
        bgSent = false;
        post('/api/login/activity', readSession()).then((res) => { if (res.status === 401) lock(false); }).catch(() => {});
      }
    }
  });
  window.addEventListener('pagehide', () => {
    if (navigating || locked) return;
    // Rời trang: KHÔNG khoá ngay (để tải lại trang không phải đăng nhập lại) nhưng bỏ quyền điều khiển tạm (ctl) và báo server tính 60 giây ở nền.
    try { sessionStorage.setItem('app-alive', `${Date.now()}|${readSession()?.token || ''}`); localStorage.removeItem('ctl'); } catch {}
    post('/api/login/background', readSession()).catch(() => {});
  });
  window.addEventListener('pageshow', (event) => { if (event.persisted) lock(); });
  window.addEventListener('storage', (event) => {
    if (event.key === 'session' && (!readSession() || readSession().locked)) lock(false);
  });
}());
