'use strict';
/**
 * Cài đặt → Thông tin tài khoản → "Cảnh báo bằng cuộc gọi / SMS":
 *  - SỐ CỦA TÔI: mỗi tài khoản chỉ khai số của chính mình, xác nhận bằng mã (ngay hoặc để sau). Chưa xác nhận thì không được gọi.
 *  - Lời mời: tài khoản đã xác nhận đúng số được mời thấy thông báo, tự đồng ý / từ chối / chặn (sau đó thôi nhận / bỏ chặn).
 *  - Gateway của tôi (người quản lý): chọn báo cái gì, nhập SỐ + đặt quyền rồi gửi lời mời; chỉ người đồng ý mới được gọi.
 * Server: cloud/app/src/alertWeb.js + alertPeople.js.
 */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ERR = {
    alerting_disabled: 'Máy chủ chưa bật gọi / SMS.', gateway_not_enabled: 'Gateway này chưa được bật gọi / SMS.', forbidden: 'Chỉ chủ gateway đổi được.', not_open: 'Cảnh báo này đã đóng.', gateway_unclaimed: 'Gateway chưa có chủ.',
    phone_invalid: 'Đây không phải số di động Việt Nam.', consent_required: 'Hãy tích ô đồng ý rồi lưu lại.', phone_missing: 'Lưu số của bạn trước.', already_verified: 'Số này đã xác nhận rồi.',
    otp_unavailable: 'Máy chủ chưa gửi được mã. Bạn có thể xác nhận sau.', otp_failed: 'Không gửi được mã tới số này.', otp_busy: 'Hệ thống đang bận, thử lại sau.', code_wait: 'Chờ 1 phút rồi xin mã mới.', code_limit: 'Đã xin mã quá nhiều lần, thử lại sau.', code_wrong: 'Mã chưa đúng.', code_expired: 'Mã đã hết hạn, hãy xin mã mới.',
    bark_disabled: 'Máy chủ chưa bật Bark.', bark_key_invalid: 'Đường dẫn / khoá Bark không đúng. Mở app Bark, sao chép lại đường dẫn thử.', bark_other_server: 'Đường dẫn này thuộc máy chủ Bark khác, chưa hỗ trợ.', bark_unreachable: 'Chưa gửi được tới Bark, thử lại sau.', bark_not_linked: 'Chưa liên kết Bark.',
    invite_limit: 'Đã gửi quá nhiều lời mời hôm nay.', telegram_disabled: 'Máy chủ chưa bật Telegram.', vip_required: 'Dịch vụ này thuộc gói VIP.', telegram_unreachable: 'Máy chủ chưa kết nối được Telegram, thử lại sau.', too_many: 'Tối đa 3 người (kể cả lời mời đang chờ).', no_channel: 'Chọn Gọi hoặc SMS.', no_recipient: 'Chưa có ai đồng ý nhận và đã xác nhận số.', not_found: 'Mục này không còn nữa.',
  };
  const STATE = { open: 'đang xử lý', acked: 'đã có người nhận', done: 'đã xong', cancelled: 'đã huỷ', suppressed: 'không gửi' };
  const WHY = { recovered: 'đã về bình thường', unconfirmed: 'KHÔNG AI XÁC NHẬN', snoozed: 'đang tạm tắt', stale: 'tin cũ', push_only: 'mức nhẹ: chỉ thông báo app', no_recipient: 'chưa có người nhận đã xác nhận số', send_failed: 'TIN NHẮN GỬI THẤT BẠI, đã hoàn điểm', back_online: 'đã có mạng lại', key: 'bấm phím', app: 'bấm trên app' };
  // đổi lời xác nhận thì tăng ALERT_CONSENT_VERSION (cloud/app/src/alertPeople.js)
  const CONSENT_PHONE = 'Đây là số của chính tôi. Tôi đồng ý để số được lưu mã hoá trên máy chủ và chuyển cho nhà cung cấp gọi / tin nhắn trong nước (eSMS, Stringee, SpeedSMS; Zalo nếu tin gửi qua Zalo) để gửi mã xác nhận, gọi / nhắn cảnh báo.';
  const CONSENT_JOIN = 'Đồng ý? Gateway này được thêm vào tài khoản của bạn: xem số liệu (không điều khiển được) và nhận cảnh báo, kể cả cuộc gọi / tin nhắn. Bạn có thể thôi nhận hoặc chặn bất cứ lúc nào.';
  const CONSENT_TELEGRAM = 'Tôi đồng ý chia sẻ số điện thoại với bot Telegram để xác nhận số, và để nội dung cảnh báo được gửi qua Telegram (máy chủ đặt ngoài Việt Nam).';
  const CONSENT_BARK = 'Tôi đồng ý lưu khoá Bark (mã hoá) và để nội dung cảnh báo được gửi qua máy chủ Bark của bên thứ ba và Apple (máy chủ đặt ngoài Việt Nam).';
  const rights = (m) => [m.voice ? 'gọi + SMS' : 'SMS', m.ack ? 'bấm "Đã nhận"' : '', m.snooze ? 'tạm tắt' : ''].filter(Boolean).join(', ');
  let data = [];
  let me = null;
  let max = 3;
  let barkAgree = false;   // giữ ô đồng ý khi người dùng sang Bark rồi quay lại (bảng được tải lại)
  let tgLink = null;   // { url, until }: giữ qua các lần vẽ lại (quay lại tab là tải lại bảng)
  const LEVELS = [['urgent', '🔴 Khẩn: gọi + SMS'], ['normal', '⚠ Thường: SMS'], ['light', 'ℹ Nhẹ: thông báo app']];
  const host = () => document.getElementById('alert-call-panel');
  const say = (box, t) => { const m = box?.querySelector('[data-msg]'); if (m) m.textContent = t; };
  const path = (g) => `${encodeURIComponent(g.site)}/${encodeURIComponent(g.device)}`;

  async function call(method, url, body) {
    if (!window.Security?.api) return { ok: false, body: { error: 'offline' } };
    try { return await window.Security.api(method, url, body); } catch { return { ok: false, body: { error: 'offline' } }; }
  }
  async function load() {
    const h = host();
    if (!h) return;
    const r = await call('GET', '/api/alerts/settings');
    if (!r.ok) return;
    data = r.body.gateways || [];
    me = r.body.me || null;
    max = r.body.maxRecipients || 3;
    render();
    notice();
  }

  /** Thanh báo trên đầu app khi có lời mời đang chờ (ngoài thông báo đẩy). */
  function notice() {
    const n = me?.invites.filter((i) => i.state === 'pending').length || 0;
    let bar = document.getElementById('alert-invite-bar');
    if (!n) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement('button');
      bar.type = 'button'; bar.id = 'alert-invite-bar';
      bar.addEventListener('click', () => { bar.remove(); window.showTab?.('set'); window.SettingsTabs?.show('acct'); setTimeout(() => { window.SettingsTabs?.expand('alert-call-panel'); host()?.scrollIntoView({ behavior: 'smooth' }); }, 300); });
      document.body.appendChild(bar);
    }
    bar.textContent = `🔔 Bạn có ${n} lời mời nhận cảnh báo — bấm để xem`;
  }

  function phoneBox() {
    const p = me.phone;
    const verify = p && !p.verified ? (me.otp ? `
      <div class="row"><button type="button" data-act="code">${{ voice: 'Gọi đọc mã cho tôi', zalo: 'Gửi mã qua Zalo' }[me.otp] || 'Gửi mã qua SMS'}</button></div>
      <label>Mã xác nhận<input data-f="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 chữ số"></label>
      <div class="row"><button type="button" class="primary" data-act="verify">Xác nhận</button></div>`
      : `<p class="muted">${me.telegram ? 'Xác nhận số bằng cách liên kết Telegram bên dưới.' : 'Máy chủ chưa gửi được mã. Số đã lưu, bạn xác nhận sau.'}</p>`) : '';
    return `<div class="al-gw" data-box="me"><b>Số của tôi</b>
      <small style="display:block">${p ? `${esc(p.masked)} — ${p.verified ? '✅ đã xác nhận' : '⚠ CHƯA xác nhận: chưa được gọi / nhắn cảnh báo'}` : 'Chưa khai số.'}</small>
      ${verify}
      ${telegramBox(p)}
      <details ${p ? '' : 'open'}><summary>${p ? 'Đổi số' : 'Thêm số'}</summary>
        <label>Số di động của bạn<input data-f="myphone" type="tel" inputmode="tel" autocomplete="tel"></label>
        <label class="al-check"><input type="checkbox" data-f="myconsent"> <span>${CONSENT_PHONE}</span></label>
        <p class="muted"><a href="/privacy.html" target="_blank" rel="noopener">Thông báo bảo vệ dữ liệu cá nhân</a></p>
        <div class="row"><button type="button" class="primary" data-act="phone">Lưu số</button>${p ? '<button type="button" data-act="phone-remove">Xoá số</button>' : ''}</div>
      </details>
      <p class="muted" data-msg></p></div>`;
  }

  function telegramBox(p) {
    const t = me.telegram;
    if (!t || !p) return '';
    if (t.linked) tgLink = null;
    if (t.linked) return '<small style="display:block">✈ Telegram: đã liên kết, cảnh báo gửi thêm qua Telegram (miễn phí).</small><p class="muted">Cảnh báo khẩn được nhắc mỗi phút (tối đa 15 tin) đến khi bấm <b>Đã nhận</b>. Để đánh thức ban đêm: đặt âm báo to, dài cho chat của bot, cho phép chat này trong chế độ Ngủ / Không làm phiền, iPhone để chuông bật, Android tắt tối ưu pin cho Telegram.</p><div class="row"><button type="button" data-act="tg-unlink">Bỏ liên kết Telegram</button></div>';
    if (tgLink && tgLink.until > Date.now()) {
      return `<a class="al-go" href="${esc(tgLink.url)}" target="_blank" rel="noopener">✈ Bước 2: Mở Telegram</a>
        <p class="muted">Trong Telegram bấm <b>Start</b> rồi <b>Chia sẻ số điện thoại của tôi</b>. Đường dẫn hiệu lực 10 phút. Xong thì quay lại đây bấm ↻ Tải lại.</p>`;
    }
    return `<label class="al-check"><input type="checkbox" data-f="tgconsent"> <span>${CONSENT_TELEGRAM}</span></label>
      <div class="row"><button type="button" class="primary" data-act="tg-link">✈ Bước 1: Liên kết Telegram (miễn phí)</button></div>
      <p class="al-warn" data-tg role="alert" hidden></p>`;
  }

  /** Đánh thức ban đêm bằng Bark (iPhone): khung riêng ở đầu bảng, các bước giống Telegram. Không cần số điện thoại. */
  function barkBox() {
    const b = me.bark;
    if (!b) return '';
    const body = b.linked ? `<small style="display:block">✅ Bark: đã liên kết. Cảnh báo <b>Khẩn</b> đổ chuông mỗi phút, kể cả khi gạt im lặng, đến khi bấm <b>Đã nhận</b>.</small>
      <div class="row"><button type="button" class="primary" data-act="bark-test">Thử chuông khẩn</button><button type="button" data-act="bark-unlink">Bỏ liên kết Bark</button></div>`
      : `<small style="display:block">Dùng để <b>đánh thức bạn khi có cảnh báo khẩn lúc đang ngủ</b>: iPhone đổ chuông kể cả khi gạt im lặng hoặc bật Không làm phiền. Miễn phí.</small>
      <a class="al-go" href="https://apps.apple.com/app/bark/id1403753865" target="_blank" rel="noopener">⏰ Bước 1: Cài / mở app Bark</a>
      <p class="muted">Trong Bark cho phép thông báo, bấm sao chép đường dẫn thử, rồi quay lại đây.</p>
      <label class="al-check"><input type="checkbox" data-f="barkconsent" ${barkAgree ? 'checked' : ''}> <span>${CONSENT_BARK}</span></label>
      <label>Đường dẫn Bark (dán cả đường dẫn, hoặc chỉ khoá)<input data-f="barkkey" type="text" inputmode="url" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="https://api.day.app/…"></label>
      <p class="muted">Để trống rồi bấm nút dưới: app tự lấy đường dẫn bạn vừa sao chép.</p>
      <div class="row"><button type="button" class="primary" data-act="bark-link">⏰ Bước 2: Dán và liên kết Bark</button></div>
      <p class="al-warn" data-bk role="alert" hidden></p>`;
    return `<div class="al-gw" data-box="bark"><b>⏰ Đánh thức ban đêm (iPhone)</b>
      ${body}
      <p class="muted">Chỉ chạy trên iPhone. Máy Android dùng Telegram.</p>
      <p class="muted" data-msg></p></div>`;
  }

  /** Lỗi liên kết Bark hiện ngay dưới nút. */
  function warnBark(box, text) {
    const w = box.querySelector('[data-bk]');
    if (!w) { say(box, text); return; }
    w.textContent = text; w.hidden = false;
  }

  /** Ô nhập, không có thì lấy bộ nhớ tạm (iPhone hỏi "Dán"). Phải gọi ngay trong lúc người dùng bấm. */
  async function barkInput(box) {
    const typed = box.querySelector('[data-f="barkkey"]').value.trim();
    if (typed) return typed;
    try { return (await navigator.clipboard.readText()).trim(); } catch { return ''; }
  }

  /** Lỗi liên kết Telegram hiện ngay dưới nút (dòng thông báo chung ở cuối khung dễ bị bỏ sót). */
  function warnTelegram(box, text) {
    const w = box.querySelector('[data-tg]');
    w.textContent = text; w.hidden = false;
  }

  function inviteBox() {
    if (!me.invites.length) return '';
    const rows = me.invites.map((i, n) => {
      const buttons = i.state === 'pending' ? '<button type="button" class="primary" data-act="answer" data-do="accept">Đồng ý</button><button type="button" data-act="answer" data-do="decline">Từ chối</button><button type="button" data-act="answer" data-do="block">Chặn</button>'
        : i.state === 'accepted' ? '<button type="button" data-act="answer" data-do="leave">Thôi nhận</button><button type="button" data-act="answer" data-do="block">Chặn</button>'
          : '<button type="button" data-act="answer" data-do="unblock">Bỏ chặn</button>';
      const label = { pending: `mời bạn nhận cảnh báo (${rights(i)})`, accepted: `bạn đang nhận (${rights(i)})`, blocked: 'đã chặn' }[i.state];
      return `<div class="al-who" data-i="${n}"><span>${esc(i.name)}${i.owner ? ` (chủ: ${esc(i.owner)})` : ''} — ${esc(label)}</span><span class="row">${buttons}</span></div>`;
    }).join('');
    return `<div class="al-gw" data-box="invites"><b>Lời mời nhận cảnh báo</b>${rows}<p class="muted" data-msg></p></div>`;
  }

  const check = (name, text, on) => `<label class="al-check"><input type="checkbox" data-f="${name}" ${on ? 'checked' : ''}> <span>${text}</span></label>`;

  const SERVICE = { telegram: 'Telegram', bark: 'Bark (iPhone)', zalo: 'Zalo', voice: 'Gọi tự động', sms: 'SMS' };
  function serviceBox(g) {
    const v = g.services;
    const row = (s) => `<label class="al-check"><input type="checkbox" data-svc="${s.id}" ${s.on && (!s.vip || v.vip.active) ? 'checked' : ''} ${s.vip && !v.vip.active ? 'disabled' : ''}> <span>${SERVICE[s.id]} — ${s.vip ? 'VIP' : 'miễn phí'}${s.available ? '' : ' (máy chủ chưa phục vụ)'}</span></label>`;
    return `<p class="muted">Dịch vụ gửi cảnh báo:</p>
      <label class="al-check"><input type="checkbox" checked disabled> <span>Thông báo app (web push) — miễn phí, luôn bật</span></label>
      ${v.list.filter((s) => !s.vip).map(row).join('')}
      <p class="muted">${v.vip.active ? `Gói VIP đến ${new Date(v.vip.until).toLocaleDateString('vi-VN')} · tài khoản viễn thông còn ${g.balance} điểm (mỗi cuộc gọi / tin 1 điểm)${g.balance < 1 ? ' — hết điểm thì không gọi / nhắn' : ''}.` : 'Zalo, gọi tự động, SMS thuộc gói VIP, dùng tài khoản viễn thông nạp riêng. Chat với quản trị để đăng ký.'}</p>
      ${v.list.filter((s) => s.vip).map(row).join('')}`;
  }

  function peopleBox(g) {
    const status = (m) => (m.state === 'declined' ? 'đã từ chối' : m.state === 'blocked' ? 'đã chặn' : m.verified ? '✅ sẵn sàng' : '⚠ chưa xác nhận số');
    const who = (m) => (m.self ? 'Tôi' : `${m.username}${m.tail ? ` (…${m.tail})` : ''}`);
    const toggle = (m, key, text) => `<label><input type="checkbox" data-perm="${key}" data-u="${m.userId}" ${m[key] ? 'checked' : ''}> ${text}</label>`;
    const members = g.people.map((m, i) => `<div class="al-who"><span>${i + 1}. ${esc(who(m))} · ${status(m)}</span>
      <span class="row">${i ? `<button type="button" data-act="up" data-u="${m.userId}" aria-label="Gọi trước">↑</button>` : ''}${m.state === 'blocked' ? '' : `<button type="button" data-act="remove" data-u="${m.userId}">Bỏ</button>`}</span>
      ${m.state === 'accepted' ? `<span class="al-perms" data-m="${m.userId}">${toggle(m, 'voice', 'Gọi')}${m.self ? '' : toggle(m, 'ack', 'Đã nhận') + toggle(m, 'snooze', 'Tạm tắt')}</span>` : ''}</div>`).join('');
    const waiting = g.sent.map((i) => `<div class="al-who"><span>Số …${esc(i.tail)} · đã gửi lời mời, chờ xác nhận (${esc(rights(i))})</span><span class="row"><button type="button" data-act="cancel" data-u="${i.id}">Huỷ</button></span></div>`).join('');
    const full = g.people.filter((m) => m.state === 'accepted').length + g.sent.length >= max;
    const self = g.people.some((m) => m.self);
    return `<p class="muted">Người nhận (tối đa ${max}, gọi lần lượt từ trên xuống):</p>${members}${waiting}${members || waiting ? '' : '<p class="muted">Chưa có ai.</p>'}
      ${full || self ? '' : '<div class="row"><button type="button" class="primary" data-act="addme">＋ Thêm tôi nhận cảnh báo</button></div>'}
      ${full ? '' : `<details><summary>Mời thêm người</summary>
      <label>Số điện thoại người được mời<input data-f="invite" type="tel" inputmode="tel" autocomplete="off"></label>
      <p class="muted">Quyền:</p>${check('invvoice', 'Gọi điện (kèm SMS). Bỏ tích = chỉ SMS', true)}${check('invack', 'Được bấm "Đã nhận"', true)}${check('invsnooze', 'Được tạm tắt cảnh báo', false)}
      <div class="row"><button type="button" class="primary" data-act="invite">Gửi lời mời</button></div>
      <p class="muted">Người đó thấy lời mời khi đã xác nhận đúng số này trên tài khoản của họ. Đồng ý thì gateway hiện trong tài khoản họ (chỉ xem) và họ nhận cảnh báo; bạn bỏ là biến mất ngay.</p></details>`}`;
  }

  function gatewayBox(g, idx) {
    const s = g.settings;
    const snoozed = g.snoozeUntil > Date.now();
    const open = g.events.filter((e) => e.state === 'open' && e.key !== 'test');
    const events = g.events.slice(0, 6).map((e) => `<small style="display:block">${new Date(e.at).toLocaleString('vi-VN')} · ${esc(e.text)} — ${esc(STATE[e.state] || e.state)}${e.reason ? ` (${esc(WHY[e.reason] || e.reason)})` : ''}</small>`).join('');
    // chưa từng phân loại → mọi cảnh báo là khẩn (giống máy chủ)
    const levelSelect = (attr, value) => `<select class="al-level" ${attr} aria-label="Mức cảnh báo">${LEVELS.map(([v, t]) => `<option value="${v}" ${v === (value || 'urgent') ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
    const config = !g.owner ? '' : `
      <p class="muted">Ai có gateway này trong tài khoản đều nhận mọi cảnh báo qua thông báo app, Telegram và Bark (nếu đã liên kết). Mục "Báo khi nào" chọn cảnh báo được gọi / nhắn Zalo, SMS.</p>
      ${serviceBox(g)}
      ${peopleBox(g)}
      <details ${s ? '' : 'open'}><summary>${s ? 'Báo khi nào' : 'Chưa chọn cảnh báo'}</summary>
        <label>Tên nơi lắp (đọc trong cuộc gọi)<input data-f="station" maxlength="40" value="${esc(s?.station || g.name || '')}"></label>
        <p class="muted">Báo khi: (Khẩn = gọi điện kèm SMS · Thường = chỉ SMS · Nhẹ = chỉ thông báo trên app, miễn phí)</p>
        ${g.points.map((p) => `<label class="al-check"><input type="checkbox" data-key="${esc(p.key)}" ${s?.keys.includes(p.key) ? 'checked' : ''}> <span>${esc(p.label)}${p.low != null ? ` thấp hơn ${p.low}` : ''}${p.high != null ? ` cao hơn ${p.high}` : ''} ${esc(p.unit)}</span></label>${levelSelect(`data-level="${esc(p.key)}"`, s?.levels ? s.levels[p.key] : s?.keys.includes(p.key) ? 'urgent' : 'normal')}`).join('') || '<p class="muted">Chưa có điểm nào đặt ngưỡng cao / thấp trên gateway.</p>'}
        <label class="al-check"><input type="checkbox" data-f="offline" ${s ? (s.offline ? 'checked' : '') : 'checked'}> <span>Gateway mất kết nối (mất điện, mất mạng)</span></label>${levelSelect('data-f="offlineLevel"', s?.offlineLevel)}
        <label>Mất kết nối quá (phút)<input data-f="delay" type="number" min="1" max="60" value="${s?.offlineDelayMin || 5}"></label>
        <label class="al-check"><input type="checkbox" data-f="security" ${s?.security ? 'checked' : ''}> <span>Cảnh báo bảo mật</span></label>${levelSelect('data-f="securityLevel"', s?.securityLevel)}
        <div class="row"><button type="button" class="primary" data-act="save">Lưu</button>${s && g.enabled ? '<button type="button" data-act="test">Gọi thử</button>' : ''}</div>
        <p class="muted">Cảnh báo ngưỡng chờ khoảng 1 phút rồi mới gọi. Người nghe bấm phím 1 để xác nhận.</p>
      </details>`;
    const snooze = !g.can.snooze ? '' : `<div class="row">${snoozed ? `<span class="muted">Đang tạm tắt đến ${new Date(g.snoozeUntil).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span><button type="button" data-act="snooze" data-min="0">Bật lại</button>` : '<button type="button" data-act="snooze" data-min="60">Tạm tắt 1 giờ</button><button type="button" data-act="snooze" data-min="480">Tạm tắt 8 giờ</button>'}</div>`;
    const on = ['thông báo app', g.telegram && 'Telegram', g.bark && 'Bark', g.zalo && 'Zalo', g.voice && 'gọi tự động', g.sms && !g.zalo && 'SMS'].filter(Boolean).join(', ');
    const status = `${g.owner ? '' : 'Bạn là người nhận cảnh báo. '}Đang gửi qua: ${on}.`;
    return `<div class="al-gw" data-g="${idx}"><b>${esc(g.name || g.device)}</b>
      <small style="display:block">${status}</small>
      ${g.zalo ? '<small style="display:block">Tin nhắn cảnh báo gửi qua Zalo (số cần có Zalo).</small>' : ''}
      ${open.map((e) => `<div class="al-open"><span>⚠ ${esc(e.text)}</span>${g.can.ack ? `<button type="button" class="primary" data-act="ack" data-id="${e.id}">Đã nhận</button>` : ''}</div>`).join('')}
      ${snooze}
      ${config}
      ${events ? `<details><summary>Gần đây</summary>${events}</details>` : ''}
      <p class="muted" data-msg></p></div>`;
  }

  function render() {
    const h = host();
    h.hidden = !me;
    h.innerHTML = me ? `<h2>Cảnh báo: Telegram, Bark, Zalo, cuộc gọi, SMS</h2>${barkBox()}${phoneBox()}${inviteBox()}${data.map(gatewayBox).join('')}<div class="row"><button type="button" data-act="reload">↻ Tải lại</button></div>` : '';
  }

  function readSettings(box) {
    const f = (n) => box.querySelector(`[data-f="${n}"]`);
    return {
      station: f('station').value, keys: [...box.querySelectorAll('[data-key]:checked')].map((c) => c.dataset.key),
      levels: Object.fromEntries([...box.querySelectorAll('[data-level]')].map((c) => [c.dataset.level, c.value])),
      offlineLevel: f('offlineLevel').value, securityLevel: f('securityLevel').value,
      offline: f('offline').checked, offlineDelayMin: Number(f('delay').value), security: f('security').checked,
    };
  }

  /** Danh sách gateway của tài khoản vừa đổi: tải lại thiết bị và quyền MQTT rồi nối lại. */
  function refreshGateways() {
    window.DevicesUi?.load?.()?.catch?.(() => {});
    window.applySiteFromDevices?.()?.catch?.(() => {});
  }

  /** → [url, body, lời báo khi xong] | null = người dùng bỏ qua */
  async function request(b, box) {
    const act = b.dataset.act;
    const f = (n) => box.querySelector(`[data-f="${n}"]`);
    if (act === 'phone') return ['/api/alerts/me/phone', { phone: f('myphone').value.trim(), consent: f('myconsent').checked }, 'Đã lưu số. Xác nhận bằng mã để được gọi.'];
    if (act === 'phone-remove') return await window.IosUI.confirm('Xoá số của bạn? Bạn sẽ không còn được gọi / nhắn cảnh báo.') ? ['/api/alerts/me/phone', { phone: '' }, 'Đã xoá số.'] : null;
    if (act === 'code') return ['/api/alerts/me/phone/code', {}, 'Đã gửi mã, hiệu lực 5 phút.'];
    if (act === 'tg-link') {
      if (!f('tgconsent').checked) { warnTelegram(box, 'Hãy bật ô đồng ý ở ngay trên rồi bấm lại.'); return null; }
      return ['/api/alerts/me/telegram/link', { consent: true }, ''];
    }
    if (act === 'tg-unlink') return await window.IosUI.confirm('Thôi nhận cảnh báo qua Telegram?') ? ['/api/alerts/me/telegram/unlink', {}, 'Đã bỏ liên kết.'] : null;
    if (act === 'bark-link') {
      if (!f('barkconsent').checked) { warnBark(box, 'Hãy bật ô đồng ý ở ngay trên rồi bấm lại.'); return null; }
      const key = await barkInput(box);
      if (!key) { warnBark(box, 'Chưa lấy được đường dẫn. Hãy sao chép trong app Bark, hoặc dán vào ô ở trên rồi bấm lại.'); return null; }
      return ['/api/alerts/me/bark/link', { key, consent: true }, 'Đã liên kết Bark. Bấm "Thử chuông khẩn" để nghe thử.'];
    }
    if (act === 'bark-test') return ['/api/alerts/me/bark/test', {}, 'Đã gửi chuông khẩn. Nếu iPhone hỏi quyền cảnh báo khẩn, hãy cho phép rồi thử lại.'];
    if (act === 'bark-unlink') return await window.IosUI.confirm('Thôi nhận cảnh báo qua Bark?') ? ['/api/alerts/me/bark/unlink', {}, 'Đã bỏ liên kết.'] : null;
    if (act === 'verify') return ['/api/alerts/me/phone/verify', { code: f('code').value }, 'Đã xác nhận số.'];
    if (act === 'answer') {
      const i = me.invites[Number(b.closest('[data-i]').dataset.i)];
      const action = b.dataset.do;
      const ask = { accept: CONSENT_JOIN, block: 'Chặn gateway này? Chủ gateway sẽ không mời lại được cho tới khi bạn bỏ chặn.', leave: 'Thôi nhận cảnh báo của gateway này? Gateway được chia sẻ cũng bị gỡ khỏi tài khoản.' }[action];
      if (ask && !await window.IosUI.confirm(ask)) return null;
      return [`/api/alerts/me/gateways/${path(i)}`, { action }, 'Đã cập nhật.'];
    }
    const g = data[Number(box.dataset.g)];
    const base = `/api/alerts/${path(g)}`;
    const perms = () => ({ voice: f('invvoice').checked, sms: true, ack: f('invack').checked, snooze: f('invsnooze').checked });
    if (act === 'invite') {
      const phone = f('invite').value.trim();
      return phone ? [`${base}/members`, { phone, ...perms() }, 'Đã gửi lời mời. Người đó thấy khi đã xác nhận đúng số này.'] : null;
    }
    if (act === 'addme') return [`${base}/members`, { self: true, ...perms() }, me.phone?.verified ? 'Đã thêm bạn.' : 'Đã thêm bạn. Xác nhận số của bạn để được gọi.'];
    if (act === 'cancel') return [`${base}/members/cancel`, { inviteId: Number(b.dataset.u) }, 'Đã huỷ lời mời.'];
    if (act === 'remove') return await window.IosUI.confirm('Bỏ người này? Họ thôi nhận cảnh báo và gateway biến mất khỏi tài khoản của họ ngay.') ? [`${base}/members/remove`, { userId: Number(b.dataset.u) }, 'Đã bỏ.'] : null;
    if (act === 'up') return [`${base}/members/up`, { userId: Number(b.dataset.u) }, 'Đã đổi thứ tự.'];
    if (act === 'save') return [`${base}/settings`, readSettings(box), 'Đã lưu.'];
    if (act === 'test') return await window.IosUI.confirm('Gửi thử tới những người đã sẵn sàng qua các dịch vụ đang bật? Telegram, Bark miễn phí; mỗi cuộc gọi / tin Zalo / SMS trừ 1 điểm.') ? [`${base}/test`, {}, ''] : null;
    if (act === 'snooze') return [`${base}/snooze`, { minutes: Number(b.dataset.min) }, 'Đã cập nhật.'];
    if (act === 'ack') return [`${base}/ack`, { id: Number(b.dataset.id) }, 'Đã ghi nhận.'];
    return null;
  }

  document.addEventListener('change', (e) => {
    const c = e.target.closest?.('#alert-call-panel [data-f="barkconsent"]');
    if (c) barkAgree = c.checked;
  });

  // đổi quyền của người đã nhận: lưu ngay
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('#alert-call-panel [data-perm]');
    if (!c) return;
    const box = c.closest('.al-gw'); const g = data[Number(box.dataset.g)];
    const m = g.people.find((x) => x.userId === Number(c.dataset.u));
    const next = { ...m, [c.dataset.perm]: c.checked };
    const r = await call('POST', `/api/alerts/${path(g)}/members`, { userId: m.userId, voice: next.voice, sms: true, ack: next.ack, snooze: next.snooze });
    await load();
    say(host().querySelector(`.al-gw[data-g="${box.dataset.g}"]`), r.ok ? 'Đã đổi quyền.' : ERR[r.body.error] || r.body.error);
  });

  // bật / tắt dịch vụ của gateway: lưu ngay
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('#alert-call-panel [data-svc]');
    if (!c) return;
    const box = c.closest('.al-gw'); const g = data[Number(box.dataset.g)];
    const r = await call('POST', `/api/alerts/${path(g)}/services`, { [c.dataset.svc]: c.checked });
    await load();
    say(host().querySelector(`.al-gw[data-g="${box.dataset.g}"]`), r.ok ? 'Đã lưu.' : ERR[r.body.error] || r.body.error);
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest?.('#alert-call-panel [data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'reload') { load(); return; }
    const box = b.closest('.al-gw');
    const where = box.dataset.box ? `[data-box="${box.dataset.box}"]` : `[data-g="${box.dataset.g}"]`;
    b.disabled = true;
    const req = await request(b, box);
    if (!req) { b.disabled = false; return; }
    const r = await call('POST', req[0], req[1]);
    b.disabled = false;
    if (!r.ok) { (act === 'tg-link' ? warnTelegram : act === 'bark-link' ? warnBark : say)(box, ERR[r.body.error] || `Không thực hiện được (${r.body.error}).`); return; }
    if (act === 'test') { say(box, r.body.state === 'open' ? 'Đang gọi / nhắn thử…' : `Không gửi: ${WHY[r.body.reason] || r.body.reason || r.body.state}`); return; }
    if (act === 'code') { say(box, req[2]); return; }   // giữ ô nhập mã đang mở
    if (act === 'tg-link') {   // người dùng tự bấm đường liên kết (trình duyệt chặn mở cửa sổ sau khi chờ mạng)
      tgLink = { url: r.body.url, until: Date.now() + r.body.ttlSec * 1000 };
      render(); return;
    }
    if (act === 'bark-link') barkAgree = false;
    if (act === 'answer') refreshGateways();   // gateway vừa được thêm / gỡ khỏi tài khoản
    await load();
    say(host().querySelector(`.al-gw${where}`) || host().querySelector('.al-gw'), req[2]);
  });

  // tải ngay khi mở app (để hiện thanh báo lời mời), tải lại khi khung cảnh báo hiện ra
  window.addEventListener('load', () => {
    setTimeout(load, 1500);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
    const anchor = document.getElementById('push-panel');
    if (!anchor || !('IntersectionObserver' in window)) return;
    new IntersectionObserver((list) => { if (list.some((x) => x.isIntersecting) && !me) load(); }).observe(anchor);
  });
}());
