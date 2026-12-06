'use strict';
/**
 * ĐIỆN THOẠI: xác nhận đăng nhập cho máy tính (QR hiện trên màn PC). Server: cloud/app/src/qrLogin.js, tài liệu docs/PC-QR-LOGIN.md.
 * Vào bằng 3 đường: quét QR trong app (devices.js gọi PcApprove.fromText), mở link qr.html từ camera máy (qr.html lưu mã rồi chuyển về app),
 * hoặc nút "Quét QR đăng nhập PC" ở Cài đặt. Người dùng phải GÕ 4 số đang hiện trên màn PC → không bị lừa quét QR do người khác dựng.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ID_RE = /^[A-Za-z0-9_-]{22}$/;
  const MSG = {
    qr_expired: 'Mã QR đã hết hạn. Nhìn lại màn hình máy tính, đợi mã mới rồi quét lại.',
    qr_taken: 'Mã này đang được người khác xác nhận.',
    qr_pin_wrong: 'Sai 4 số. Nhìn lại số đang hiện trên màn hình máy tính.',
    qr_pin_locked: 'Nhập sai quá nhiều lần. Hãy để máy tính tạo mã mới.',
    qr_login_not_allowed: 'Tài khoản này không đăng nhập máy tính bằng QR được.',
    qr_login_disabled: 'Máy chủ đang tắt đăng nhập bằng QR.',
    step_up_required: 'Cần mở khoá bằng vân tay / Authenticator trước (Cài đặt → Bảo mật).',
    unauthorized: 'Hãy đăng nhập lại trên điện thoại rồi quét lại.',
    offline: 'Không kết nối được máy chủ.',
  };
  const session = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };
  const ctl = () => { try { return JSON.parse(localStorage.getItem('ctl'))?.token || ''; } catch { return ''; } };

  async function api(method, path, body) {
    const s = session();
    if (!s?.token) return { ok: false, data: { error: 'unauthorized' } };
    try {
      const r = await fetch(`${s.apiBase || location.origin}${path}`, {
        method,
        headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json', 'X-Device-Id': window.Security?.devId?.() || '', ...(ctl() ? { 'X-Control-Token': ctl() } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
    } catch { return { ok: false, data: { error: 'offline' } }; }
  }

  /** Chuỗi QR → mã yêu cầu (22 ký tự) hoặc null. Nhận cả link qr.html#c=… lẫn mã thô. */
  function parse(text) {
    const s = String(text || '').trim();
    const m = /[#&?]c=([A-Za-z0-9_-]{22})(?:$|[&#\s])/.exec(s);
    if (m) return m[1];
    return /\/qr\.html/.test(s) ? null : (ID_RE.test(s) ? s : null);
  }

  let box;
  function close() { box?.remove(); box = null; }
  function frame(inner) {
    close();
    box = document.createElement('div');
    box.className = 'pca';
    box.innerHTML = `<style>
      .pca{position:fixed;inset:0;z-index:200;background:#000a;display:flex;align-items:flex-end;justify-content:center}
      .pca .sheet{background:var(--card,#fff);color:var(--fg,#000);width:min(520px,100%);border-radius:22px 22px 0 0;padding:22px 20px calc(22px + env(safe-area-inset-bottom));box-shadow:0 -10px 40px #0005}
      @media (min-width:700px){.pca{align-items:center}.pca .sheet{border-radius:22px}}
      .pca h3{margin:0 0 6px;font-size:20px}.pca p{margin:6px 0;color:var(--mut,#666);font-size:15px;line-height:1.4}
      .pca .pc-info{display:flex;gap:12px;align-items:center;background:var(--fill,#f2f2f7);border-radius:14px;padding:12px 14px;margin:12px 0}
      .pca .pc-info svg{flex:none;width:34px;height:34px}.pca .pc-info b{display:block;font-size:16px}.pca .pc-info span{font-size:13px;color:var(--mut,#666)}
      .pca input{width:100%;text-align:center;font-size:34px;letter-spacing:.35em;font-variant-numeric:tabular-nums;padding:10px 6px;border-radius:14px;border:1.5px solid var(--line,#8884);background:var(--fill,#f2f2f7);color:inherit;box-sizing:border-box}
      .pca .err{color:#ff3b30;font-weight:600;min-height:20px;margin:8px 0 0;font-size:14px}
      .pca .warn{font-size:13px;color:var(--mut,#666)}
      .pca .btns{display:flex;gap:10px;margin-top:14px}.pca .btns button{flex:1;min-height:50px;border-radius:14px;font-size:17px}
    </style><div class="sheet" role="dialog" aria-modal="true" aria-label="Đăng nhập máy tính">${inner}</div>`;
    document.body.appendChild(box);
    return box;
  }
  const monitor = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>';
  const fail = (code) => MSG[code] || `Có lỗi (${code || 'không rõ'}). Thử lại.`;

  async function open(id) {
    if (!ID_RE.test(String(id || ''))) return;
    frame(`<h3>Đăng nhập máy tính</h3><p>Đang kiểm tra mã…</p>`);
    const r = await api('POST', '/api/login/qr/lookup', { id });
    if (!r.ok) {
      const b = frame(`<h3>Không dùng được mã này</h3><p>${esc(fail(r.data.error))}</p><div class="btns"><button type="button" class="primary" data-x>Đóng</button></div>`);
      $('[data-x]', b).onclick = close;
      return;
    }
    const d = r.data;
    const b = frame(`<h3>Cho phép máy tính này đăng nhập?</h3>
      <div class="pc-info">${monitor}<div><b>${esc(d.agent || 'Máy tính')}</b><span>Địa chỉ mạng ${esc(d.ip || '?')} · ${new Date(d.createdAt).toLocaleTimeString('vi-VN')}</span></div></div>
      <p>Nhập <b>4 số đang hiện trên màn hình máy tính</b> để xác nhận bạn đang ngồi trước máy đó.</p>
      <input id="pca-pin" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="••••" aria-label="4 số trên màn hình máy tính">
      <p class="err" id="pca-err" role="alert"></p>
      <p class="warn">Chỉ bấm Cho phép nếu chính bạn vừa mở trang đăng nhập trên máy tính. Người đăng nhập sẽ xem và điều khiển được như bạn.</p>
      <div class="btns"><button type="button" data-no>Từ chối</button><button type="button" class="primary" data-ok disabled>Cho phép</button></div>`);
    const pin = $('#pca-pin', b); const ok = $('[data-ok]', b); const err = $('#pca-err', b);
    pin.focus();
    pin.oninput = () => { pin.value = pin.value.replace(/\D/g, '').slice(0, 4); ok.disabled = pin.value.length !== 4; };
    pin.onkeydown = (e) => { if (e.key === 'Enter' && !ok.disabled) ok.click(); };
    $('[data-no]', b).onclick = async () => { await api('POST', '/api/login/qr/approve', { id, approve: false }); close(); };
    ok.onclick = async () => {
      ok.disabled = true; err.textContent = '';
      const a = await api('POST', '/api/login/qr/approve', { id, pin: pin.value });
      if (a.ok) {
        frame(`<h3>✅ Đã cho phép</h3><p>Máy tính đang mở giao diện giám sát. Bạn có thể đăng xuất máy đó bất cứ lúc nào trong Cài đặt → Máy tính đã đăng nhập.</p><div class="btns"><button type="button" class="primary" data-x>Xong</button></div>`);
        $('[data-x]', box).onclick = () => { close(); window.dispatchEvent(new Event('pc-sessions-changed')); };
        return;
      }
      err.textContent = fail(a.data.error) + (a.data.left != null && a.data.error === 'qr_pin_wrong' ? ` Còn ${a.data.left} lần.` : '');
      pin.value = ''; ok.disabled = true; pin.focus();
      if (['qr_expired', 'qr_pin_locked'].includes(a.data.error)) $('[data-no]', b).textContent = 'Đóng';
    };
  }

  function fromText(text) {
    const id = parse(text);
    if (!id) return false;
    open(id);
    return true;
  }

  /** Danh sách máy tính đã đăng nhập bằng QR (Cài đặt) + đăng xuất từng máy. */
  async function renderSessions(el) {
    if (!el) return;
    const r = await api('GET', '/api/login/qr/sessions');
    const list = r.ok ? r.data.sessions || [] : [];
    el.innerHTML = list.length ? list.map((s) => `<div class="row" style="align-items:center;justify-content:space-between;gap:10px;margin:6px 0">
      <span>${esc(s.agent)}<br><small class="muted">${esc(s.ip)} · vào ${new Date(s.at).toLocaleString('vi-VN')}</small></span>
      <button type="button" data-rv="${esc(s.id)}">Đăng xuất</button></div>`).join('') : '<p class="muted">Chưa có máy tính nào.</p>';
    el.querySelectorAll('[data-rv]').forEach((b) => { b.onclick = async () => { b.disabled = true; await api('POST', '/api/login/qr/sessions/revoke', { id: b.dataset.rv }); renderSessions(el); }; });
  }
  window.addEventListener('pc-sessions-changed', () => renderSessions($('#pc-sessions')));

  function pending() {
    let id = null;
    try { id = parse(location.hash) ; } catch { /* không có */ }
    try { if (!id) { id = sessionStorage.getItem('qr-pending'); } sessionStorage.removeItem('qr-pending'); } catch { /* không có */ }
    if (id && ID_RE.test(id)) { history.replaceState(null, '', location.pathname + location.search); if (session()?.token) open(id); }
  }

  window.PcApprove = { open, fromText, parse, renderSessions };
  window.addEventListener('load', () => {
    pending();
    const sc = $('#pc-scan'); if (sc) sc.onclick = () => $('#dev-add')?.click();
    renderSessions($('#pc-sessions'));
  });
})();
