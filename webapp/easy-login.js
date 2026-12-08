'use strict';
/**
 * Đăng nhập dễ trên trang đăng nhập: nút to cho Telegram (bot gửi mã), Google, Facebook (server: cloud/app/src/easyLogin.js).
 * Chạy cùng security/login.js (dùng finishLogin của trang). Cách đăng nhập bằng tên + mật khẩu vẫn ở bên dưới.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const MSG = {
    code_wrong: 'Mã chưa đúng. Xem lại mã bot vừa gửi rồi nhập lại.',
    easy_login_not_allowed: 'Tài khoản này phải đăng nhập bằng tên và mật khẩu.',
    oauth_expired: 'Phiên đăng nhập đã hết hạn. Bấm lại nút đăng nhập.',
    oauth_cancelled: 'Bạn đã huỷ đăng nhập.',
    oauth_failed: 'Không đăng nhập được. Thử lại.',
    registration_closed: 'Hiện chưa nhận tài khoản mới.',
    registration_busy: 'Đang có quá nhiều đăng ký mới. Thử lại sau.',
    rate_limited: 'Bạn thử quá nhiều lần. Đợi vài phút.',
    offline: 'Không kết nối được máy chủ. Kiểm tra mạng.',
    telegram_expired: 'Phiên đã hết hạn hoặc nhập sai quá nhiều lần. Bấm "Đăng nhập bằng Telegram" lần nữa.',
    telegram_not_started: 'Chưa thấy bạn bấm START trên Telegram. Bấm bước 1 trước.',
    telegram_login_disabled: 'Đăng nhập bằng Telegram đang tắt.',
    telegram_unreachable: 'Chưa kết nối được Telegram. Thử lại sau.',
    login_busy: 'Hệ thống đang bận. Thử lại sau.',
  };
  let box; let privacyVersion = '';

  async function call(path, body) {
    try { await window.SecurityDevice?.ready?.(); } catch { /* không có IndexedDB */ }
    try {
      const r = await fetch(location.origin + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Id': window.Security?.devId() || '' }, body: JSON.stringify(body) } : undefined);
      return { ok: r.ok, body: await r.json().catch(() => ({})) };
    } catch { return { ok: false, body: { error: 'offline' } }; }
  }
  const say = (text, good) => { const m = $('#ez-msg'); if (m) { m.textContent = text; m.className = good ? 'good' : ''; } };
  const fail = (code) => say(MSG[code] || window.Security?.errText?.(code) || `Có lỗi (${code}). Thử lại.`);
  const field = (id) => ($(id)?.value || '').trim();
  const consent = () => ($('#ez-consent')?.checked ? { consent: true, privacyVersion, fullName: field('#ez-name'), address: field('#ez-address') } : {});
  /** Lần đầu dùng: đưa ô đồng ý tới NGAY dưới nút vừa bấm và cuộn tới đó (để cuối khung thì khuất, người dùng tưởng nút không ăn); đánh dấu là đi tiếp. */
  function needConsent(after, retry) {
    const row = $('#ez-consent-row');
    const who = $('#ez-who');   // họ tên, địa chỉ đứng TRÊN ô đồng ý: đánh dấu là gửi ngay
    after?.after(who, row, $('#ez-msg'));
    who.hidden = false;
    row.hidden = false;
    say('Lần đầu dùng: nhập họ tên, địa chỉ (không bắt buộc) rồi đánh dấu ô đồng ý để tiếp tục.');
    $('#ez-consent').onchange = (e) => { if (e.target.checked) { say(''); retry(); } };
    who.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  async function enter(data) {
    say('Đăng nhập thành công, đang mở…', true);
    try { await window.finishLogin(data); } catch (e) { fail(e.message); }
  }

  /* ---------- Telegram ---------- */
  function telegramSteps(saved) {
    window.TelegramLogin.panel($('#ez-tg-row'), saved, submitTelegram);
  }
  async function startTelegram() {
    const btn = $('#ez-telegram'); btn.disabled = true; say('');
    const r = await window.TelegramLogin.begin((challenge) => call('/api/login/telegram/start', { challenge }), false);
    btn.disabled = false;
    return r.ok ? telegramSteps(r.saved) : fail(r.body.error);
  }
  async function submitTelegram(code, saved) {
    const T = window.TelegramLogin;
    const r = await T.verify(code, saved, consent());
    if (r.ok) {
      T.clear();
      if (r.body.linked) { $('#ez-tg-row').hidden = true; return say(T.linkedText(r.body), true); }
      return enter(r.body);
    }
    if (r.body.error === 'privacy_consent_required') return needConsent($('#ez-tg-ok'), () => submitTelegram(code, saved));
    if (r.body.error === 'telegram_expired') { T.clear(); $('#ez-tg-row').hidden = true; }
    return fail(r.body.error);
  }

  /* ---------- Google / Facebook ---------- */
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  async function startOauth(provider) {
    const secret = b64u(crypto.getRandomValues(new Uint8Array(32)));
    sessionStorage.setItem('oauth-secret', secret);
    const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)));
    location.href = `/api/login/oauth/${provider}/start?challenge=${challenge}`;
  }
  async function finishOauth(ticket) {
    const r = await call('/api/login/oauth/finish', { ticket, secret: sessionStorage.getItem('oauth-secret') || '', ...consent() });
    if (r.ok) { sessionStorage.removeItem('oauth-secret'); return enter(r.body); }
    if (r.body.error !== 'privacy_consent_required') return fail(r.body.error);
    needConsent($('#ez-facebook') || $('#ez-google'), () => finishOauth(ticket));
    return null;
  }

  function build(cfg) {
    const pane = $('#pane-login');
    if (!pane || !(cfg.telegram || cfg.google || cfg.facebook)) return;
    box = document.createElement('div');
    box.id = 'easy-login';
    box.innerHTML = `
      ${cfg.telegram ? '<button type="button" id="ez-telegram" class="ez-btn">✈️ Đăng nhập bằng <b>Telegram</b></button><div id="ez-tg-row" hidden></div>' : ''}
      ${cfg.google ? '<button type="button" id="ez-google" class="ez-btn">Đăng nhập bằng <b>Google</b></button>' : ''}
      ${cfg.facebook ? '<button type="button" id="ez-facebook" class="ez-btn">Đăng nhập bằng <b>Facebook</b></button>' : ''}
      <div id="ez-who" hidden><label class="ez-label">Họ tên<input id="ez-name" maxlength="80" autocomplete="name" placeholder="Không bắt buộc"></label>
      <label class="ez-label">Địa chỉ<input id="ez-address" maxlength="200" autocomplete="street-address" placeholder="Không bắt buộc"></label></div>
      <label id="ez-consent-row" class="privacy-consent" hidden><input id="ez-consent" type="checkbox"><span>Tôi đã đọc <a href="/privacy.html" target="_blank" rel="noopener">Thông báo bảo vệ dữ liệu cá nhân</a> và đồng ý.</span></label>
      <p id="ez-msg" role="status"></p>`;
    const slot = $('#alt-login');   // dưới Face ID, trên nút "Đăng nhập bằng tên đăng nhập"
    if (slot) slot.after(box); else pane.prepend(box);
    $('#ez-telegram')?.addEventListener('click', startTelegram);
    const waiting = cfg.telegram && window.TelegramLogin.saved();
    if (waiting) telegramSteps(waiting);
    $('#ez-google')?.addEventListener('click', () => startOauth('google'));
    $('#ez-facebook')?.addEventListener('click', () => startOauth('facebook'));
  }

  window.addEventListener('load', async () => {
    const hash = new URLSearchParams(location.hash.slice(1));
    const [cfg, auth] = await Promise.all([call('/api/login/easy/config'), call('/api/auth/config')]);
    if (!cfg.ok) return;
    privacyVersion = auth.body.privacyVersion || '';
    build(cfg.body);
    if (!box) return;
    // vừa bấm Liên kết rồi quay về khi app đã khoá: hoàn tất ở đây, người dùng đăng nhập sau đó
    const linked = await window.AccountLogin?.finishPending();
    if (linked) say(linked, true);
    if (hash.get('oauth') || hash.get('oauth_error')) history.replaceState(null, '', location.pathname);
    if (hash.get('oauth_error')) fail(hash.get('oauth_error'));
    else if (hash.get('oauth')) finishOauth(hash.get('oauth'));
  });
}());
