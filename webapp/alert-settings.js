'use strict';
/**
 * Cài đặt → Thông tin tài khoản → "Cảnh báo bằng cuộc gọi / SMS": người nhận, điểm nào được gọi, mất kết nối, tạm tắt, lịch sử
 * và nút "Đã nhận". Dùng được cho mọi gateway. Server: cloud/app/src/alertWeb.js.
 */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ERR = {
    alerting_disabled: 'Máy chủ chưa bật gọi / SMS.', gateway_not_enabled: 'Gateway này chưa được bật gọi / SMS.', bad_recipients: 'Kiểm tra lại số điện thoại (số di động Việt Nam) và chọn Gọi hoặc SMS.',
    consent_required: 'Hãy tích ô xác nhận người nhận đã đồng ý rồi lưu lại.', forbidden: 'Chỉ chủ gateway đổi được.', not_open: 'Cảnh báo này đã đóng.', gateway_unclaimed: 'Gateway chưa có chủ.',
  };
  const STATE = { open: 'đang xử lý', acked: 'đã có người nhận', done: 'đã xong', cancelled: 'đã huỷ', suppressed: 'không gửi' };
  const WHY = { recovered: 'đã về bình thường', unconfirmed: 'KHÔNG AI XÁC NHẬN', snoozed: 'đang tạm tắt', stale: 'tin cũ', push_only: 'mức nhẹ: chỉ thông báo app', send_failed: 'TIN NHẮN GỬI THẤT BẠI, đã hoàn điểm', back_online: 'đã có mạng lại', key: 'bấm phím', app: 'bấm trên app' };
  const CONSENT = 'Tôi xác nhận những người có số trên đã đồng ý nhận cuộc gọi / tin nhắn cảnh báo, và biết số của họ được lưu mã hoá trên máy chủ, chuyển cho nhà cung cấp eSMS để gọi / nhắn.';
  let data = [];
  const LEVELS = [['urgent', '🔴 Khẩn: gọi + SMS'], ['normal', '⚠ Thường: SMS'], ['light', 'ℹ Nhẹ: thông báo app']];
  const host = () => document.getElementById('alert-call-panel');
  const say = (box, t) => { const m = box.querySelector('[data-msg]'); if (m) m.textContent = t; };

  async function call(method, path, body) {
    if (!window.Security?.api) return { ok: false, body: { error: 'offline' } };
    try { return await window.Security.api(method, path, body); } catch { return { ok: false, body: { error: 'offline' } }; }
  }
  async function load() {
    const h = host();
    if (!h) return;
    const r = await call('GET', '/api/alerts/settings');
    if (!r.ok) return;
    data = r.body.gateways || [];
    render();
  }

  function recipientRow(r, i) {
    return `<div class="al-row" data-i="${i}"><input data-f="name" placeholder="Tên người ${i + 1}" maxlength="30" value="${esc(r?.name || '')}">
      <input data-f="phone" type="tel" inputmode="tel" placeholder="${r?.masked ? `${esc(r.masked)} (giữ nguyên)` : 'Số di động'}" ${r?.masked ? `data-keep="${i}"` : ''}>
      <label><input type="checkbox" data-f="voice" ${!r || r.voice ? 'checked' : ''}> Gọi</label><label><input type="checkbox" data-f="sms" ${!r || r.voice || r.sms ? 'checked' : ''} ${!r || r.voice ? 'disabled' : ''}> SMS</label>
      ${r?.masked ? '<label><input type="checkbox" data-f="remove"> Xoá</label>' : ''}</div>`;
  }

  function gatewayBox(g, idx) {
    const s = g.settings;
    const snoozed = g.snoozeUntil > Date.now();
    const open = g.events.filter((e) => e.state === 'open' && e.key !== 'test');
    const events = g.events.slice(0, 6).map((e) => `<small style="display:block">${new Date(e.at).toLocaleString('vi-VN')} · ${esc(e.text)} — ${esc(STATE[e.state] || e.state)}${e.reason ? ` (${esc(WHY[e.reason] || e.reason)})` : ''}</small>`).join('');
    // chưa từng phân loại → mọi cảnh báo là khẩn (giống máy chủ)
    const levelSelect = (attr, value) => `<select class="al-level" ${attr} aria-label="Mức cảnh báo">${LEVELS.map(([v, t]) => `<option value="${v}" ${v === (value || 'urgent') ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
    const config = !g.owner ? '<p class="muted">Chỉ chủ gateway cài người nhận.</p>' : `
      <details ${s ? '' : 'open'}><summary>${s ? `Người nhận: ${s.recipients.length}` : 'Chưa cài người nhận'}</summary>
        ${[0, 1, 2].map((i) => recipientRow(s?.recipients[i], i)).join('')}
        <label>Tên nơi lắp (đọc trong cuộc gọi)<input data-f="station" maxlength="40" value="${esc(s?.station || g.name || '')}"></label>
        <p class="muted">Báo khi: (Khẩn = gọi điện kèm SMS · Thường = chỉ SMS · Nhẹ = chỉ thông báo trên app, miễn phí)</p>
        ${g.points.map((p) => `<label class="al-check"><input type="checkbox" data-key="${esc(p.key)}" ${s?.keys.includes(p.key) ? 'checked' : ''}> <span>${esc(p.label)}${p.low != null ? ` thấp hơn ${p.low}` : ''}${p.high != null ? ` cao hơn ${p.high}` : ''} ${esc(p.unit)}</span></label>${levelSelect(`data-level="${esc(p.key)}"`, s?.levels ? s.levels[p.key] : s?.keys.includes(p.key) ? 'urgent' : 'normal')}`).join('') || '<p class="muted">Chưa có điểm nào đặt ngưỡng cao / thấp trên gateway.</p>'}
        <label class="al-check"><input type="checkbox" data-f="offline" ${s ? (s.offline ? 'checked' : '') : 'checked'}> <span>Gateway mất kết nối (mất điện, mất mạng)</span></label>${levelSelect('data-f="offlineLevel"', s?.offlineLevel)}
        <label>Mất kết nối quá (phút)<input data-f="delay" type="number" min="1" max="60" value="${s?.offlineDelayMin || 5}"></label>
        <label class="al-check"><input type="checkbox" data-f="security" ${s?.security ? 'checked' : ''}> <span>Cảnh báo bảo mật</span></label>${levelSelect('data-f="securityLevel"', s?.securityLevel)}
        <label class="al-check"><input type="checkbox" data-f="consent" ${s?.consented ? 'checked' : ''}> <span>${CONSENT}</span></label>
        <p class="muted"><a href="/privacy.html" target="_blank" rel="noopener">Thông báo bảo vệ dữ liệu cá nhân</a></p>
        <div class="row"><button type="button" class="primary" data-act="save">Lưu</button>${s && g.enabled ? '<button type="button" data-act="test">Gọi thử</button>' : ''}</div>
        <p class="muted">Cảnh báo ngưỡng chờ khoảng 1 phút rồi mới gọi. Người nghe bấm phím 1 để xác nhận. Lưu số điện thoại này vào danh bạ để không bỏ lỡ.</p>
      </details>`;
    return `<div class="al-gw" data-g="${idx}"><b>${esc(g.name || g.device)}</b>
      <small style="display:block">${g.enabled ? `Còn ${g.balance} điểm${g.balance < 1 ? ' — hết điểm thì không gọi được' : ''}` : 'Máy chủ chưa bật gọi / SMS: lưu số trước được, chưa gọi / nhắn.'}</small>
      ${open.map((e) => `<div class="al-open"><span>⚠ ${esc(e.text)}</span><button type="button" class="primary" data-act="ack" data-id="${e.id}">Đã nhận</button></div>`).join('')}
      <div class="row">${snoozed ? `<span class="muted">Đang tạm tắt đến ${new Date(g.snoozeUntil).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span><button type="button" data-act="snooze" data-min="0">Bật lại</button>` : '<button type="button" data-act="snooze" data-min="60">Tạm tắt 1 giờ</button><button type="button" data-act="snooze" data-min="480">Tạm tắt 8 giờ</button>'}</div>
      ${config}
      ${events ? `<details><summary>Gần đây</summary>${events}</details>` : ''}
      <p class="muted" data-msg></p></div>`;
  }

  function render() {
    const h = host();
    h.hidden = !data.length;
    h.innerHTML = `<h2>Cảnh báo bằng cuộc gọi / SMS</h2>${data.map(gatewayBox).join('')}<div class="row"><button type="button" data-act="reload">↻ Tải lại</button></div>`;
  }

  function readForm(box) {
    const recipients = [...box.querySelectorAll('.al-row')].map((row) => {
      const f = (n) => row.querySelector(`[data-f="${n}"]`);
      const phone = f('phone').value.trim();
      const keep = f('phone').dataset.keep;
      if (f('remove')?.checked || (!phone && keep === undefined)) return null;
      return { name: f('name').value.trim(), phone, ...(phone ? {} : { keep: Number(keep) }), voice: f('voice').checked, sms: f('sms').checked };
    }).filter(Boolean);
    return {
      recipients, station: box.querySelector('[data-f="station"]').value, keys: [...box.querySelectorAll('[data-key]:checked')].map((c) => c.dataset.key),
      levels: Object.fromEntries([...box.querySelectorAll('[data-level]')].map((c) => [c.dataset.level, c.value])),
      consent: box.querySelector('[data-f="consent"]').checked,
      offlineLevel: box.querySelector('[data-f="offlineLevel"]').value, securityLevel: box.querySelector('[data-f="securityLevel"]').value,
      offline: box.querySelector('[data-f="offline"]').checked, offlineDelayMin: Number(box.querySelector('[data-f="delay"]').value), security: box.querySelector('[data-f="security"]').checked,
    };
  }

  // nhập số mới → phải tự tích lại ô đồng ý
  document.addEventListener('input', (e) => {
    const phone = e.target.closest?.('#alert-call-panel [data-f="phone"]');
    const consent = phone?.closest('.al-gw').querySelector('[data-f="consent"]');
    if (consent) consent.checked = false;
  });

  // đã chọn Gọi thì bắt buộc kèm SMS
  document.addEventListener('change', (e) => {
    const voice = e.target.closest?.('#alert-call-panel [data-f="voice"]');
    if (!voice) return;
    const sms = voice.closest('.al-row').querySelector('[data-f="sms"]');
    if (voice.checked) sms.checked = true;
    sms.disabled = voice.checked;
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest?.('#alert-call-panel [data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'reload') { load(); return; }
    const box = b.closest('.al-gw'); const g = data[Number(box.dataset.g)];
    const base = `/api/alerts/${encodeURIComponent(g.site)}/${encodeURIComponent(g.device)}`;
    if (act === 'test' && !await window.IosUI.confirm('Gọi / nhắn thử tới danh sách đã lưu? Mỗi lượt trừ 1 điểm.')) return;
    b.disabled = true;
    const body = act === 'save' ? readForm(box) : act === 'snooze' ? { minutes: Number(b.dataset.min) } : act === 'ack' ? { id: Number(b.dataset.id) } : {};
    const r = await call('POST', `${base}/${act === 'save' ? 'settings' : act}`, body);
    b.disabled = false;
    if (!r.ok) { say(box, ERR[r.body.error] || `Không thực hiện được (${r.body.error}).`); return; }
    if (act === 'test') { say(box, r.body.state === 'open' ? 'Đang gọi / nhắn thử…' : `Không gửi: ${WHY[r.body.reason] || r.body.reason || r.body.state}`); return; }
    await load();
    const fresh = host().querySelector(`.al-gw[data-g="${box.dataset.g}"]`);
    if (fresh) say(fresh, act === 'save' ? (r.body.sending === false ? 'Đã lưu số. Máy chủ chưa bật gọi / SMS nên chưa gửi.' : 'Đã lưu.') : act === 'ack' ? 'Đã ghi nhận.' : 'Đã cập nhật.');
  });

  // tải khi khung cảnh báo lần đầu hiện ra (mở Cài đặt, kể cả từ thông báo đẩy)
  window.addEventListener('load', () => {
    const anchor = document.getElementById('push-panel');
    if (!anchor || !('IntersectionObserver' in window)) { load(); return; }
    new IntersectionObserver((list) => { if (list.some((x) => x.isIntersecting) && !data.length) load(); }).observe(anchor);
  });
}());
