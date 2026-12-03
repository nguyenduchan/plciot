'use strict';
/**
 * Cài đặt → Thông tin tài khoản → "Đăng nhập bằng Google": liên kết Google (và SMS / Facebook nếu server bật) vào tài khoản đang
 * dùng, hoặc gỡ (server: cloud/app/src/easyLogin.js). Cũng hoàn tất liên kết khi vừa quay về — trên index.html hoặc, nếu app đã
 * khoá trong lúc ở trang Google, trên login.html.
 */
(function () {
  const NAME = { google: 'Google', facebook: 'Facebook', phone: 'Số điện thoại' };
  const MSG = {
    identity_taken: 'Tài khoản này đã gắn với một tài khoản khác đang có dữ liệu. Đăng nhập tài khoản đó để gỡ liên kết trước.',
    easy_login_not_allowed: 'Tài khoản quản trị không dùng được cách đăng nhập này.',
    last_login_method: 'Đây là cách đăng nhập duy nhất, không gỡ được.',
    oauth_expired: 'Phiên liên kết đã hết hạn. Bấm Liên kết lại.',
    oauth_cancelled: 'Bạn đã huỷ.',
    oauth_failed: 'Không liên kết được. Thử lại.',
  };
  const $ = (s) => document.querySelector(s);
  const text = (code) => MSG[code] || window.Security?.errText?.(code) || `Có lỗi (${code}). Thử lại.`;
  const say = (t) => { const m = $('#li-msg'); if (m) m.textContent = t; };
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  /** Vé liên kết do oauth-return.js cất; trả '' khi không có, ngược lại câu báo kết quả (chỉ chạy một lần). */
  async function finishPending() {
    let hash = '';
    try { hash = sessionStorage.getItem('oauth-return') || ''; sessionStorage.removeItem('oauth-return'); } catch { /* */ }
    if (!hash) return '';
    const p = new URLSearchParams(hash);
    if (p.get('oauth_error')) return text(p.get('oauth_error'));
    const secret = sessionStorage.getItem('oauth-secret') || '';
    sessionStorage.removeItem('oauth-secret');
    try {
      const res = await fetch('/api/login/oauth/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: p.get('oauth'), secret }) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return text(r.error);
      return `Đã liên kết ${NAME[r.linked] || r.linked} với tài khoản ${r.username || ''}.${r.replacedEmpty ? ' Tài khoản trống tạo ra khi đăng nhập trước đó đã được khoá.' : ''}`;
    } catch { return 'Không kết nối được máy chủ. Bấm Liên kết lại.'; }
  }

  async function link(provider) {
    say('');
    if (provider === 'phone') {
      const phone = await window.IosUI.prompt('Nhập số di động để nhận mã đăng nhập:', '', { inputType: 'tel', autocomplete: 'tel', ok: 'Gửi mã' });
      if (!phone) return;
      let r = await window.withReauth('POST', '/api/account/identities/phone/send', { phone });
      if (!r.ok) return say(text(r.body.error));
      const code = await window.IosUI.prompt('Nhập mã 6 số vừa nhận qua tin nhắn:', '', { inputMode: 'numeric', autocomplete: 'one-time-code' });
      if (!code) return;
      r = await window.Security.api('POST', '/api/account/identities/phone/verify', { phone, code });
      if (!r.ok) return say(text(r.body.error));
      return load();
    }
    const secret = b64u(crypto.getRandomValues(new Uint8Array(32)));
    sessionStorage.setItem('oauth-secret', secret);
    const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)));
    const r = await window.withReauth('POST', '/api/account/identities/oauth/start', { provider, challenge });
    if (!r.ok) return say(text(r.body.error));
    location.href = r.body.url;
  }

  async function unlink(provider) {
    if (!await window.IosUI.confirm(`Gỡ liên kết ${NAME[provider]}? Sau đó không đăng nhập bằng ${NAME[provider]} vào tài khoản này được nữa.`)) return;
    const r = await window.withReauth('POST', '/api/account/identities/remove', { provider });
    if (!r.ok) return say(text(r.body.error));
    say(`Đã gỡ liên kết ${NAME[provider]}.`);
    return load();
  }

  async function load() {
    const box = $('#li-sec'); const list = $('#li-list');
    if (!box || !list || !window.Security) return;
    try {
      const cfg = await (await fetch('/api/login/easy/config')).json();
      const mine = await window.Security.api('GET', '/api/account/identities');
      if (!mine.ok) return;
      const have = new Map((mine.body.identities || []).map((i) => [i.provider, i]));
      const ways = ['google', 'facebook', 'phone'].filter((p) => (p === 'phone' ? cfg.sms : cfg[p]) || have.has(p));
      box.hidden = !ways.length;
      list.replaceChildren(...ways.map((p) => {
        const i = have.get(p);
        const row = document.createElement('div'); row.className = 'row'; row.style.alignItems = 'center';
        const info = document.createElement('span'); info.style.flex = '1';
        info.textContent = `${NAME[p]}: ${i ? `đã liên kết${i.hint ? ` (…${i.hint})` : ''} từ ${new Date(i.at).toLocaleDateString('vi-VN')}` : 'chưa liên kết'}`;
        const b = document.createElement('button'); b.type = 'button'; b.className = i ? 'fit' : 'fit primary';
        b.dataset.provider = p; b.textContent = i ? 'Gỡ' : `Liên kết ${NAME[p]}`;
        b.onclick = () => (i ? unlink(p) : link(p));
        row.append(info, b);
        return row;
      }));
    } catch { /* mất mạng: giữ nguyên */ }
  }

  window.AccountLogin = { finishPending, load };
  if (!$('#li-sec')) return;   // login.html: easy-login.js gọi finishPending()
  window.addEventListener('load', async () => {
    if (window.AppLock?.isLocked?.()) return;
    const done = await finishPending();
    await load();
    if (done) {
      window.SettingsTabs?.show('acct'); window.SettingsTabs?.expand('acct');
      const sec = $('#li-sec'); if (sec) sec.open = true;
      say(done); await window.IosUI.alert(done);
    }
  });
  document.querySelector('#nav, nav')?.addEventListener('click', (e) => { if (e.target.closest('button[data-tab="set"]')) load(); });
}());
