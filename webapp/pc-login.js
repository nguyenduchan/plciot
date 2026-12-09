'use strict';
/**
 * TRANG ĐĂNG NHẬP trên PC ngang: hiện mã QR, người dùng quét bằng app trên điện thoại (đã đăng nhập) rồi nhập 4 số hiện ở đây để cho phép.
 * `secret` chỉ nằm trong bộ nhớ trang này; QR chỉ chứa mã yêu cầu. Server: cloud/app/src/qrLogin.js — docs/PC-QR-LOGIN.md.
 * Trên điện thoại / màn dọc: không làm gì (giữ nguyên cách đăng nhập hiện có). ?pc=0 tắt.
 */
(function () {
  const mq = matchMedia('(min-width:900px) and (orientation:landscape) and (hover:hover) and (pointer:fine)');
  if (!mq.matches || new URLSearchParams(location.search).get('pc') === '0') return;
  const $ = (s) => document.querySelector(s);
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const POLL_MS = 2000;
  const MAX_CODES = 6;   // 6 mã × 2 phút: bỏ máy ở trang đăng nhập thì thôi tự làm mới (nhẹ cho server)
  let secret = ''; let id = ''; let expires = 0; let timer = null; let tick = null; let made = 0; let busy = false; let box;

  const MSG = {
    denied: 'Điện thoại đã từ chối. Tạo mã mới để thử lại.',
    qr_login_not_allowed: 'Tài khoản quản trị không đăng nhập bằng QR.',
    rate_limited: 'Bạn thử quá nhiều lần, đợi vài phút.',
    login_busy: 'Hệ thống đang bận, thử lại sau.',
    qr_login_disabled: 'Đăng nhập bằng QR đang tắt.',
    offline: 'Không kết nối được máy chủ.',
  };
  async function call(path, body) {
    try { await window.SecurityDevice?.ready?.(); } catch { /* không có IndexedDB */ }
    try {
      const r = await fetch(location.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Id': window.Security?.devId() || '' }, body: JSON.stringify(body) });
      return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
    } catch { return { ok: false, status: 0, body: { error: 'offline' } }; }
  }
  const say = (t, cls) => { const m = $('#pcq-msg'); if (m) { m.textContent = t; m.className = cls || ''; } };
  function stop() { clearTimeout(timer); clearInterval(tick); timer = null; tick = null; }

  async function fresh() {
    stop();
    if (busy) return;
    busy = true;
    if (made >= MAX_CODES) { busy = false; paint(false); say('Mã đã hết hạn.', 'warn'); return; }
    secret = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)));
    const r = await call('/api/login/qr/start', { challenge });
    busy = false;
    if (!r.ok) { paint(false); return say(MSG[r.body.error] || 'Chưa tạo được mã QR. Thử lại.', 'warn'); }
    made += 1; id = r.body.id; expires = Date.now() + r.body.ttlSec * 1000;
    paint(true, r.body.pin);
    say('Chờ bạn quét mã…');
    tick = setInterval(countdown, 1000);
    timer = setTimeout(poll, POLL_MS);
  }

  function paint(live, pin) {
    const c = $('#pcq-canvas'); const p = $('#pcq-pin');
    box.classList.toggle('dead', !live);
    $('#pcq-new').hidden = live;
    if (!live) { p.textContent = '••••'; return; }
    window.QRCode.toCanvas(c, `${location.origin}/qr.html#c=${id}`, { width: 240, margin: 2, errorCorrectionLevel: 'M' });
    p.textContent = pin;
  }
  function countdown() {
    const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
    const e = $('#pcq-left'); if (e) e.textContent = `Mã còn ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (s <= 0 && !box.classList.contains('dead')) fresh();
  }

  async function poll() {
    if (document.hidden) { timer = setTimeout(poll, POLL_MS * 2); return; }
    const r = await call('/api/login/qr/poll', { id, secret });
    const b = r.body;
    if (r.ok && b.token) {
      stop(); say('Đã được cho phép, đang mở…', 'good');
      try { await window.finishLogin(b); } catch (e) { say(window.Security?.errText?.(e.message) || 'Không vào được, thử lại.', 'warn'); fresh(); }
      return;
    }
    if (r.ok && b.status === 'denied') { stop(); paint(false); return say(MSG.denied, 'warn'); }
    if (!r.ok && b.error !== 'offline') { if (b.error === 'qr_expired') return fresh(); stop(); paint(false); return say(MSG[b.error] || 'Có lỗi. Tạo mã mới.', 'warn'); }
    if (r.ok && b.status === 'scanned') say('Đã quét. Nhập 4 số bên dưới trên điện thoại rồi bấm "Cho phép".', 'good');
    timer = setTimeout(poll, POLL_MS);
  }

  function build() {
    const wrap = $('.login-wrap'); const form = $('.login-wrap .panel.form');
    if (!wrap || !form || !window.QRCode?.toCanvas) return;
    document.body.classList.add('pc-login');
    box = document.createElement('section');
    box.id = 'pc-qr'; box.className = 'panel pc-qr'; box.setAttribute('aria-label', 'Đăng nhập bằng điện thoại');
    box.innerHTML = `<h2>Đăng nhập bằng điện thoại</h2>
      <div class="pcq-body">
        <div class="pcq-code"><canvas id="pcq-canvas" width="240" height="240" role="img" aria-label="Mã QR đăng nhập"></canvas><small id="pcq-left"></small></div>
        <div class="pcq-how">
          <ol>
            <li>Mở ứng dụng trên điện thoại, đã đăng nhập.</li>
            <li>Quét mã QR này bằng <b>camera điện thoại</b> (mở liên kết), hoặc vào <b>biểu tượng người dùng → Máy tính đã đăng nhập</b>.</li>
            <li>Nhập <b>4 số</b> dưới đây vào điện thoại rồi bấm <b>Cho phép</b>.</li>
          </ol>
          <div class="pcq-pin">Số xác nhận <b id="pcq-pin">••••</b></div>
          <p id="pcq-msg" role="status"></p>
          <button type="button" id="pcq-new" class="fit" hidden>Tạo mã mới</button>
        </div>
      </div>
      <p class="pcq-foot">Chưa có tài khoản hoặc chưa có điện thoại? Dùng ô đăng nhập bên phải.</p>`;
    form.before(box);
    $('#pcq-new').onclick = () => { made = 0; fresh(); };
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !box.classList.contains('dead') && expires < Date.now()) fresh(); });
    fresh();
  }

  window.addEventListener('load', async () => {
    try { const c = await fetch('/api/login/qr/config').then((r) => r.json()); if (!c.enabled) return; } catch { return; }
    build();
  });
})();
