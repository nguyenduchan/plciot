'use strict';
/**
 * Đăng nhập dễ trên trang đăng nhập: nút to cho Telegram (bot gửi mã), SỐ ĐIỆN THOẠI (mã SMS), Google, Facebook (server: cloud/app/src/easyLogin.js).
 * Chạy cùng security/login.js (dùng finishLogin của trang). Cách đăng nhập bằng tên + mật khẩu vẫn ở bên dưới.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const MSG = {
    phone_invalid: 'Số điện thoại chưa đúng. Nhập số di động, ví dụ 0912345678.',
    code_wait: 'Đã gửi mã rồi. Chờ 1 phút rồi hãy bấm gửi lại.',
    code_limit: 'Số này đã xin mã quá nhiều lần. Thử lại sau, hoặc nhờ người thân gọi hỗ trợ.',
    code_wrong: 'Mã chưa đúng. Xem lại tin nhắn rồi nhập lại.',
    code_expired: 'Mã đã hết hạn. Bấm "Gửi mã" để lấy mã mới.',
    sms_busy: 'Hệ thống đang bận. Thử lại sau.',
    sms_failed: 'Không gửi được tin nhắn. Thử lại sau hoặc dùng cách khác.',
    sms_login_disabled: 'Đăng nhập bằng tin nhắn đang tắt.',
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
  const consent = () => ($('#ez-consent')?.checked ? { consent: true, privacyVersion } : {});
  /** Lần đầu dùng: đưa ô đồng ý tới NGAY dưới nút vừa bấm và cuộn tới đó (để cuối khung thì khuất, người dùng tưởng nút không ăn); đánh dấu là đi tiếp. */
  function needConsent(after, retry) {
    const row = $('#ez-consent-row');
    after?.after(row, $('#ez-msg'));
    row.hidden = false;
    say('Lần đầu dùng: đánh dấu ô đồng ý ở trên để tiếp tục.');
    $('#ez-consent').onchange = (e) => { if (e.target.checked) { say(''); retry(); } };
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  async function enter(data) {
    say('Đăng nhập thành công, đang mở…', true);
    try { await window.finishLogin(data); } catch (e) { fail(e.message); }
  }

  /* ---------- mã SMS ---------- */
  async function sendCode() {
    const btn = $('#ez-send'); btn.disabled = true;
    const r = await call('/api/login/otp/send', { phone: $('#ez-phone').value });
    btn.disabled = false;
    if (!r.ok) return fail(r.body.error);
    $('#ez-code-row').hidden = false; $('#ez-code').focus(); btn.textContent = 'Gửi lại mã';
    return say('Đã gửi tin nhắn có 6 chữ số. Nhập vào ô bên dưới.', true);
  }
  async function verify() {
    const r = await call('/api/login/otp/verify', { phone: $('#ez-phone').value, code: $('#ez-code').value, ...consent() });
    if (r.ok) return enter(r.body);
    return r.body.error === 'privacy_consent_required' ? needConsent($('#ez-verify'), verify) : fail(r.body.error);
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
    if (!pane || !(cfg.telegram || cfg.sms || cfg.google || cfg.facebook)) return;
    box = document.createElement('div');
    box.id = 'easy-login';
    box.innerHTML = `
      ${cfg.telegram ? '<button type="button" id="ez-telegram" class="ez-btn">✈️ Đăng nhập bằng <b>Telegram</b></button><div id="ez-tg-row" hidden></div>' : ''}
      ${cfg.sms ? `<label class="ez-label">Số điện thoại<input id="ez-phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="0912 345 678"></label>
      <button type="button" id="ez-send" class="ez-btn primary">📩 Gửi mã qua ${cfg.zalo ? 'Zalo' : 'tin nhắn'}</button>
      <div id="ez-code-row" hidden><label class="ez-label">Mã 6 số trong tin nhắn<input id="ez-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••"></label>
      <button type="button" id="ez-verify" class="ez-btn primary">Đăng nhập</button></div>` : ''}
      ${cfg.google ? '<button type="button" id="ez-google" class="ez-btn">Đăng nhập bằng <b>Google</b></button>' : ''}
      ${cfg.facebook ? '<button type="button" id="ez-facebook" class="ez-btn">Đăng nhập bằng <b>Facebook</b></button>' : ''}
      <label id="ez-consent-row" class="privacy-consent" hidden><input id="ez-consent" type="checkbox"><span>Tôi đã đọc <a href="/privacy.html" target="_blank" rel="noopener">Thông báo bảo vệ dữ liệu cá nhân</a> và đồng ý.</span></label>
      <p id="ez-msg" role="status"></p>`;
    const slot = $('#alt-login');   // dưới Face ID, trên nút "Đăng nhập bằng tên đăng nhập"
    if (slot) slot.after(box); else pane.prepend(box);
    $('#ez-telegram')?.addEventListener('click', startTelegram);
    const waiting = cfg.telegram && window.TelegramLogin.saved();
    if (waiting) telegramSteps(waiting);
    $('#ez-send')?.addEventListener('click', sendCode);
    $('#ez-verify')?.addEventListener('click', verify);
    $('#ez-code')?.addEventListener('input', (e) => { if (e.target.value.replace(/\D/g, '').length === 6) verify(); });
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
