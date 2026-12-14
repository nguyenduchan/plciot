'use strict';
/*
 * "Cho phép hỗ trợ từ xa" (server: remoteAdmin.js). Chủ gateway bật thì quản trị viên hệ thống cài đặt được gateway TỪ XA
 * bằng app GatewayAdmin (cấu hình thiết bị, logic khi mất mạng…) — như kỹ thuật viên ngồi tại chỗ. Mặc định TẮT; tắt có hiệu lực ngay.
 * Webapp KHÔNG có phần cài đặt logic: chỉ công tắc đồng ý này.
 * MÃ GHÉP gateway tự hiện ngay dưới công tắc khi đang cho phép (server: gatewayLogin.js connect-code, reuse). Chưa có gateway nào
 * thì devices.js gọi window.PairCode.show() ở trang Cài đặt gateway.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api } = S;
  const sec = document.getElementById('rs-sec'); const body = document.getElementById('rs-body'); const msgEl = document.getElementById('rs-msg');
  if (!sec || !body) return;
  S.addErrors({ not_owner: 'Gateway này không thuộc tài khoản của bạn.' });
  const esc = (t) => S.escHtml(String(t ?? ''));
  const msg = (t, bad) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = bad ? 'var(--bad,#c33)' : ''; } };

  // ------------------------------------------------------------------ mã ghép (cần Face ID / Authenticator như trước)
  let asking = null;   // đang xin mã: hai lần vẽ cùng lúc chỉ hỏi (và mở hộp xác thực) một lần
  async function requestCode() {
    const post = () => api('POST', '/api/v1/gateway/connect-code', { reuse: true });
    let r = await post();
    if (r.status === 401 && r.body.error === 'otp_required') {
      const m = (await api('GET', '/api/control/status')).body?.methods || {};
      if (!m.totp && !m.passkey) return { error: 'Cần bật Authenticator (OTP) hoặc Face ID trong Cài đặt tài khoản thì mã ghép mới hiện.' };
      if (await S.unlock({ methods: { passkey: !!m.passkey, totp: !!m.totp, password: false, enrolled: true }, title: 'Xác thực để xem mã ghép gateway' }) !== true) {
        return { error: 'Chưa xác thực nên chưa hiện mã ghép. Đóng rồi mở lại mục này để thử lại.' };
      }
      r = await post();
    }
    if (!r.ok) return { error: r.body.error === 'too_many_codes' ? 'Đang có quá nhiều mã chưa dùng, đợi vài phút.' : S.errText(r.body.error) };
    return r.body;
  }

  const timers = new WeakMap();
  /** Vẽ mã ghép vào host; hết hạn mà khung còn đang hiện thì tự lấy mã mới. */
  async function showCode(host) {
    clearTimeout(timers.get(host));
    host.innerHTML = '<span class="muted">Đang lấy mã ghép…</span>';
    asking ||= requestCode().catch(() => ({ error: 'Không kết nối được máy chủ.' })).finally(() => { asking = null; });
    const r = await asking;
    if (r.error) { host.innerHTML = `<span class="muted">${esc(r.error)}</span>`; return; }
    const until = new Date(Date.now() + r.expiresIn * 1000).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    host.innerHTML = `<div class="muted">Mã ghép gateway</div>
      <div style="font-size:30px;font-weight:700;letter-spacing:4px;user-select:all">${esc(r.code)}</div>
      <div class="muted">Dùng một lần, đến ${until}. Nhấn BOOT trên board → tab <b>Tài khoản</b> → nhập mã.</div>`;
    timers.set(host, setTimeout(() => { if (host.isConnected && host.getClientRects().length) showCode(host); }, r.expiresIn * 1000 + 1000));
  }
  /** THÊM BỘ ĐIỀU KHIỂN mới mua: mã kích hoạt 24 giờ (không cần Face ID — chỉ nhận được board chưa thuộc ai), hoặc quét ảnh QR của board bằng nút trên cùng (qr-scan.js). */
  async function showActivate(host) {
    host.innerHTML = '<span class="muted">Đang lấy mã…</span>';
    const r = await api('POST', '/api/v1/gateway/connect-code', { claimOnly: true, reuse: true }).catch(() => null);
    const code = r?.ok
      ? `<div class="muted">Mã kích hoạt</div><div style="font-size:30px;font-weight:700;letter-spacing:4px;user-select:all">${esc(r.body.code)}</div>
         <div class="muted">Dùng một lần, trong 24 giờ. Cấp điện cho bộ điều khiển → nối Wi-Fi <b>PLCIOT-…</b> → tab <b>Tài khoản</b> → nhập mã này.</div>`
      : `<div class="muted">${esc(r ? S.errText(r.body.error) : 'Không kết nối được máy chủ.')}</div>`;
    host.innerHTML = `${code}<div class="muted" style="margin-top:10px">Đã lưu ảnh QR hoặc link của bộ điều khiển? Bấm biểu tượng <b>quét QR</b> ở thanh trên cùng.</div>`;
  }
  window.PairCode = { show: showCode, activate: showActivate };

  /** Không bao giờ để khung kẹt ở "Đang tải…": quá 15 giây hoặc có lỗi thì hiện rõ nguyên nhân + nút Thử lại. */
  async function load() {
    body.innerHTML = '<span class="muted">Đang tải…</span>';
    let giveUp = null;
    try {
      await Promise.race([draw(), new Promise((_, rej) => { giveUp = setTimeout(() => rej(new Error('quá 15 giây không có phản hồi')), 15000); })]);
    } catch (e) {
      body.innerHTML = `<span class="muted">Không tải được: ${esc(e?.message || e)}.</span> <button type="button" class="fit" id="rs-retry">Thử lại</button>`;
      body.querySelector('#rs-retry')?.addEventListener('click', load);
    } finally { clearTimeout(giveUp); }
  }

  async function draw() {
    const r = await api('GET', '/api/v1/remote-support');
    if (!r.ok) { body.textContent = ''; return msg(S.errText(r.body.error), true); }
    const gws = (r.body.gateways || []).filter(inScope);
    if (!gws.length) { body.innerHTML = '<span class="muted">Chưa có gateway nào.</span>'; return; }
    body.innerHTML = gws.map((g) => `<label class="row" style="justify-content:space-between;gap:8px;border-top:1px solid var(--line,#333);padding:8px 0;cursor:pointer">
        <span><b>${esc(g.name || g.device)}</b><span class="muted" style="display:block">ID ${esc(g.device)} · ${g.allowed ? 'Đang cho phép hỗ trợ từ xa' : 'Không cho phép'}</span></span>
        <input type="checkbox" data-gw="${esc(`${g.site}/${g.device}`)}" ${g.allowed ? 'checked' : ''}>
      </label>${g.allowed ? `<label class="row" style="justify-content:space-between;gap:8px;padding:0 0 8px 14px;cursor:pointer">
        <span>Debug phần cứng<span class="muted" style="display:block">${g.debugUntil ? 'Đang bật · không tự tắt, bạn sẽ được nhắc mỗi giờ — xong việc nhớ tắt' : 'Tắt · bật khi nhờ quản trị dò / sửa thiết bị'}</span></span>
        <input type="checkbox" data-dbg="${esc(`${g.site}/${g.device}`)}" ${g.debugUntil ? 'checked' : ''}>
      </label>` : ''}`).join('') + (gws.some((g) => g.allowed) ? '<div id="rs-code" style="border-top:1px solid var(--line,#333);padding:10px 0"></div>' : '');
    const code = body.querySelector('#rs-code');
    if (code) showCode(code);
    body.querySelectorAll('[data-dbg]').forEach((cb) => cb.addEventListener('change', async () => {
      const [site, device] = cb.dataset.dbg.split('/');
      if (cb.checked && !await window.IosUI.confirm(`Bật debug phần cứng cho ${cb.dataset.dbg} ?\n\nDebug KHÔNG tự tắt — bạn sẽ nhận nhắc nhở mỗi giờ và tự tắt khi xong. Quản trị viên sẽ đọc và GỬI LỆNH THÔ được tới mọi thiết bị nối với bộ điều khiển (RS485, module trong mạng), kể cả lệnh làm thiết bị đó hoạt động. Chỉ bật khi đang nhờ hỗ trợ.`)) { cb.checked = false; return; }
      cb.disabled = true;
      const p = await api('PUT', '/api/v1/remote-debug', { site, device, on: cb.checked });
      cb.disabled = false;
      if (!p.ok) { cb.checked = !cb.checked; return msg(S.errText(p.body.error), true); }
      msg(cb.checked ? 'Đã bật debug (không tự tắt, sẽ nhắc mỗi giờ).' : 'Đã tắt debug.');
      load();
    }));
    body.querySelectorAll('[data-gw]').forEach((cb) => cb.addEventListener('change', async () => {
      const [site, device] = cb.dataset.gw.split('/');
      if (cb.checked && !await window.IosUI.confirm(`Cho phép quản trị viên cài đặt gateway ${cb.dataset.gw} từ xa?\n\nQuản trị viên sẽ xem và sửa được cấu hình gateway (thiết bị, logic khi mất mạng…) như kỹ thuật viên tại chỗ. Bạn tắt lại lúc nào cũng được, có hiệu lực ngay.`)) { cb.checked = false; return; }
      cb.disabled = true;
      const p = await api('PUT', '/api/v1/remote-support', { site, device, allowed: cb.checked });
      cb.disabled = false;
      if (!p.ok) { cb.checked = !cb.checked; return msg(S.errText(p.body.error), true); }
      msg(p.body.allowed ? `Đã cho phép hỗ trợ từ xa cho ${cb.dataset.gw}.` : `Đã tắt hỗ trợ từ xa cho ${cb.dataset.gw}.`);
      load();
    }));
  }
  sec.addEventListener('toggle', () => { if (sec.open) load(); });
  document.addEventListener('plc-gw-scope', () => { if (sec.open) load(); });
})();
