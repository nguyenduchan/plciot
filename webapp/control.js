'use strict';
/*
 * Điều khiển PLC (RIÊNG của app này). Lệnh KHÔNG publish thẳng MQTT mà gửi tới POST /api/control/cmd; mọi xác thực
 * (Passkey / TOTP, banner bắt buộc bật yếu tố, thêm thiết bị…) do window.Security (packages/security) đảm nhiệm.
 * Lệnh nguy hiểm: server chờ nút nhấn vật lý tại xưởng (waitPhysical).
 */
(function () {
  const S = window.Security;
  const { api, unlock, modal, LS, renderBanner } = S;
  S.addErrors({
    forbidden: 'Tài khoản không có quyền điều khiển.',
    bad_command: 'Lệnh không hợp lệ.',
    mqtt_unavailable: 'Máy chủ chưa gửi được lệnh tới PLC.',
    value_out_of_range: 'Giá trị ngoài khoảng cho phép.',
    enroll_required: 'Điều khiển đang bị khoá: hãy bật vân tay / Face ID hoặc Authenticator trong tab Điều khiển.',
    confirm_expired: 'Hết thời gian chờ nút xác nhận tại xưởng.',
    toggle_too_fast: 'Bật/tắt quá nhanh: chờ đủ thời gian tối thiểu giữa hai lần đổi trạng thái.',
  });

  function waitPhysical(info) {
    const m = modal(`
      <h3>Xác nhận tại xưởng</h3>
      <p>Lệnh này cần <b>bấm nút vật lý</b> (ngõ vào X${info.bit}) tại xưởng trong <b class="ctl-left">${info.expiresIn}</b> giây.</p>
      <div class="row"><button class="fit ctl-cancel">Huỷ</button></div>`);
    return new Promise((resolve) => {
      let left = info.expiresIn; let stop = false;
      m.q('.ctl-cancel').onclick = () => { stop = true; m.close(); resolve({ error: 'cancelled' }); };
      (async function poll() {
        while (!stop && left > 0) {
          await new Promise((r) => setTimeout(r, 1000));
          if (stop) return;
          left--; const el = m.q('.ctl-left'); if (el) el.textContent = String(left);
          const r = await api('GET', `/api/control/confirm/${info.confirmId}`);
          if (r.body.sent) { m.close(); return resolve({ ok: true, id: info.id }); }
          if (!r.ok && r.body.error) { m.close(); return resolve({ error: r.body.error }); }
        }
        if (!stop) { m.close(); resolve({ error: 'confirm_expired' }); }
      }());
    });
  }

  S.addErrors({ server_unreachable: 'Điện thoại không liên lạc được máy chủ. Chưa chắc lệnh đã tới: xem trạng thái thiết bị rồi mới bấm lại.' });
  const SEND_TIMEOUT_MS = 12000;
  /** Gửi lệnh, không chờ vô hạn: quá SEND_TIMEOUT_MS coi như không liên lạc được máy chủ. */
  function post(command, headers) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 0, ok: false, body: { error: 'offline' } }), SEND_TIMEOUT_MS); });
    return Promise.race([api('POST', '/api/control/cmd', command, headers), late]).finally(() => clearTimeout(timer));
  }

  /** @returns {Promise<{ok:true}|{error:string}>} */
  async function send(cmd) {
    if (window.AppLock?.isLocked()) return { error: 'app_locked' };
    let command = { ...cmd, id: cmd.id || Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0')).join('') };
    let challenge = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await post(command, challenge ? { 'X-Command-Challenge': challenge } : undefined);
      // không tới được máy chủ (mất mạng, hết giờ, service worker trả "offline"): báo riêng và bảo app.js nối lại
      if (r.body.error === 'offline') { window.dispatchEvent(new Event('plc-unreachable')); return { error: 'server_unreachable' }; }
      if (r.status === 401 && r.body.error === 'step_up_required') {
        if (r.body.commandChallenge) {
          const { target, command: requested } = r.body;
          const confirmed = await new Promise((resolve) => {
            const m = modal(`<h3>Xác nhận lệnh PLC</h3><p>${S.escHtml(target.site)} / ${S.escHtml(target.device)}</p>
              <p>⚠ Lệnh nguy hiểm: ${requested.key ? `${S.escHtml(requested.child)}.${S.escHtml(requested.key)} = <b>${requested.v}</b>` : `Ghi D${requested.a} = <b>${requested.v}</b>`}</p>
              <div class="row"><button class="primary ctl-confirm">Xác nhận</button><button class="fit ctl-cancel">Huỷ</button></div>`);
            m.q('.ctl-confirm').onclick = () => { m.close(); resolve(true); };
            m.q('.ctl-cancel').onclick = () => { m.close(); resolve(false); };
          });
          if (!confirmed) return { error: 'cancelled' };
          challenge = r.body.commandChallenge;
          // gửi lại đúng lệnh server đưa xác nhận, GIỮ gateway đích (gw) của lệnh gốc (server cũ không trả gw → lệnh rơi về gateway chính)
          command = { ...r.body.command, ...(command.gw && !r.body.command.gw ? { gw: command.gw } : {}) };
        }
        LS.del('ctl');
        if (attempt < 2 && await unlock({ ...r.body, title: challenge ? 'Xác nhận lệnh PLC' : undefined })) continue;
        return { error: 'cancelled' };
      }
      if (r.status === 403 && r.body.error === 'enroll_required') {
        if (typeof window.showTab === 'function') window.showTab('ctrl');
        renderBanner();
        return { error: 'enroll_required' };
      }
      if (r.status === 202 && r.body.pending) return waitPhysical(r.body);
      if (r.status === 401) return { error: 'session_expired' };
      // subscription_denied kèm lý do (chưa kích hoạt gói, gói chỉ giám sát…) → mã riêng để báo đúng nguyên nhân
      // toggle_too_fast kèm waitMs: còn bao lâu nữa mới được đổi trạng thái (nút hiện đếm ngược)
      return r.ok ? { ok: true, id: r.body.id } : { error: (r.body.error === 'subscription_denied' && r.body.reason) ? `sub_${r.body.reason}` : (r.body.error || 'error'), status: r.status, waitMs: r.body.waitMs };
    }
    return { error: 'cancelled' };
  }


  // window.Ctl giữ nguyên tên cũ cho app.js / account.js / site.js / admin.js / login.js
  window.Ctl = { ...S, send };
}());
