'use strict';
/**
 * Cài đặt → Thông tin tài khoản → "Cảnh báo": thông báo app, app Android, Bark (iPhone), Telegram.
 *  - SỐ CỦA TÔI: mỗi tài khoản chỉ khai số của chính mình, xác nhận bằng Telegram (chia sẻ số cho bot). Số chỉ dùng để liên kết Telegram.
 *  - Lời mời: tài khoản đã xác nhận đúng số được mời thấy thông báo, tự đồng ý / từ chối / chặn (sau đó thôi nhận / bỏ chặn).
 *  - Gateway của tôi (người quản lý): THÀNH VIÊN — đặt quyền, tạo mã mời (QR / link), đồng ý người xin vào. KHÔNG mời theo số điện thoại.
 *  - Trong app Android (inapp.js): cài đặt chuông và quyền làm ở màn của app (plciot://setup), ẩn phần dành cho iPhone.
 * Server: cloud/app/src/alertWeb.js + alertPeople.js.
 */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ERR = {
    alerting_disabled: 'Máy chủ chưa bật cảnh báo.', forbidden: 'Chỉ chủ gateway đổi được.', not_open: 'Cảnh báo này đã đóng.', gateway_unclaimed: 'Gateway chưa có chủ.',
    phone_invalid: 'Đây không phải số di động Việt Nam.', consent_required: 'Hãy tích ô đồng ý rồi lưu lại.', phone_missing: 'Lưu số của bạn trước.',
    android_disabled: 'Máy chủ chưa bật app Android.', android_not_linked: 'Chưa liên kết app Android.', android_unreachable: 'Chưa gửi được tới điện thoại, thử lại sau.',
    bark_disabled: 'Máy chủ chưa bật Bark.', bark_key_invalid: 'Đường dẫn / khoá Bark không đúng. Mở app Bark, sao chép lại đường dẫn thử.', bark_other_server: 'Đường dẫn này thuộc máy chủ Bark khác, chưa hỗ trợ.', bark_unreachable: 'Chưa gửi được tới Bark, thử lại sau.', bark_not_linked: 'Chưa liên kết Bark.',
    link_invalid: 'Mã mời không còn dùng được (đã dùng, đã huỷ hoặc quá 24 giờ). Nhờ chủ gateway tạo mã mới.', link_own_gateway: 'Đây là gateway của chính bạn.', link_already_member: 'Bạn đã là thành viên của gateway này.', invite_limit: 'Đã gửi quá nhiều lời mời hôm nay.', telegram_disabled: 'Máy chủ chưa bật Telegram.', telegram_unreachable: 'Máy chủ chưa kết nối được Telegram, thử lại sau.', too_many: 'Đã đủ số thành viên theo gói của gateway này.', no_recipient: 'Chưa có ai nhận. Liên kết app Android, Bark hoặc Telegram trước.', not_found: 'Mục này không còn nữa.',
  };
  const WHY = { recovered: 'đã về bình thường', unconfirmed: 'KHÔNG AI XÁC NHẬN', snoozed: 'đang tạm tắt', stale: 'tin cũ', push_only: 'mức nhẹ: chỉ thông báo app', no_recipient: 'chưa có người nhận', no_channel: 'chưa ai liên kết kênh nhận', send_failed: 'gửi thất bại', back_online: 'đã có mạng lại', app: 'bấm trên app' };
  // đổi lời xác nhận thì tăng ALERT_CONSENT_VERSION (cloud/app/src/alertPeople.js)
  const CONSENT_PHONE = 'Đây là số của chính tôi. Tôi đồng ý để số được lưu mã hoá trên máy chủ để đối chiếu với số tôi chia sẻ cho bot Telegram khi xác nhận.';
  const CONSENT_TELEGRAM = 'Tôi đồng ý chia sẻ số điện thoại với bot Telegram để xác nhận số, và để nội dung cảnh báo được gửi qua Telegram (máy chủ đặt ngoài Việt Nam).';
  const CONSENT_BARK = 'Tôi đồng ý lưu khoá Bark (mã hoá) và để nội dung cảnh báo được gửi qua máy chủ Bark của bên thứ ba và Apple (máy chủ đặt ngoài Việt Nam).';
  const CONSENT_ANDROID = 'Tôi đồng ý để nội dung cảnh báo được gửi tới app qua dịch vụ đẩy của Google (máy chủ đặt ngoài Việt Nam).';
  let droidAgree = false;
  let droidLink = null;
  const linkShown = {};   // "site/device" → { url, expiresAt }: giữ qua các lần vẽ lại
  const rights = (m) => [m.control ? 'giám sát + điều khiển' : 'giám sát', m.alert === false ? '' : 'nhận cảnh báo', m.alert !== false && m.ack ? 'bấm "Đã nhận"' : '', m.alert !== false && m.snooze ? 'tạm tắt' : ''].filter(Boolean).join(', ');
  let data = [];
  let me = null;
  let barkAgree = false;   // giữ ô đồng ý khi người dùng sang Bark rồi quay lại (bảng được tải lại)
  let tgLink = null;   // { url, until }: giữ qua các lần vẽ lại (quay lại tab là tải lại bảng)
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
    render();
    const pendingToken = window.JoinLink?.get();
    if (pendingToken) join(pendingToken);
    notice();
    if (wanted && me) { wanted = false; openPanel(); }
  }

  function openPanel() {
    window.showTab?.('set'); window.SettingsTabs?.show('acct');
    setTimeout(() => { window.SettingsTabs?.expand('alert-call-panel'); host()?.scrollIntoView({ behavior: 'smooth' }); }, 300);
  }
  /** Mã mời vừa quét / mở từ link (join.js giữ lại qua bước đăng nhập): cho xem quyền rồi mới xin vào. */
  let joining = false;
  async function join(token) {
    if (joining) return;
    joining = true;
    try {
      const look = await call('POST', '/api/alerts/me/link/preview', { token });
      if (look.body.error === 'offline' || look.status === 401) return;   // chưa đăng nhập: giữ mã, thử lại sau
      window.JoinLink?.clear();
      if (!look.ok) { await window.IosUI.alert(ERR[look.body.error] || look.body.error); return; }
      const i = look.body;
      if (!await window.IosUI.confirm(`Xin vào gateway "${i.name}" của ${i.owner}?\nQuyền: ${rights(i)}. Chủ gateway đồng ý thì gateway hiện trong tài khoản bạn.`)) return;
      const r = await call('POST', '/api/alerts/me/link/claim', { token });
      await window.IosUI.alert(r.ok ? `Đã gửi. Chờ ${i.owner} đồng ý.` : ERR[r.body.error] || r.body.error);
      load();
    } finally { joining = false; }
  }
  window.AlertSettings = { open: () => { load(); openPanel(); }, join };
  // app Android mở webapp với ?panel=alerts (nút "Mở cài đặt cảnh báo trên web"): vào thẳng khung này, một lần
  let wanted = new URLSearchParams(location.search).get('panel') === 'alerts';

  /** Thanh báo trên đầu app khi có lời mời đang chờ (ngoài thông báo đẩy). */
  function notice() {
    const n = data.reduce((sum, g) => sum + (g.requests?.length || 0), 0);
    let bar = document.getElementById('alert-invite-bar');
    if (!n) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement('button');
      bar.type = 'button'; bar.id = 'alert-invite-bar';
      bar.addEventListener('click', () => { bar.remove(); window.showTab?.('set'); setTimeout(() => { const sec = document.getElementById('gwal-sec'); if (sec) { sec.open = true; sec.scrollIntoView({ behavior: 'smooth' }); } }, 400); });
      document.body.appendChild(bar);
    }
    bar.textContent = `🔔 Có ${n} người xin vào ${data.filter((g) => g.requests?.length).map((g) => g.name || g.device).join(', ')} — bấm để xem (Cài đặt → Thành viên)`;
  }

  function phoneBox() {
    const p = me.phone;
    const verify = p && !p.verified ? `<p class="muted">${me.telegram ? 'Xác nhận số ở mục <b>Telegram</b> (phần Tài khoản &amp; bảo mật).' : 'Máy chủ chưa bật Telegram nên chưa xác nhận được số.'}</p>` : '';
    return `<div class="al-gw" data-box="me"><b>Số của tôi</b>
      <small style="display:block">${p ? `${esc(p.masked)} — ${p.verified ? '✅ đã xác nhận' : '⚠ CHƯA xác nhận'}` : 'Chưa khai số. Chỉ cần khi muốn nhận cảnh báo qua Telegram.'}</small>
      ${verify}
      <details><summary>${p ? 'Đổi số' : 'Thêm số'}</summary>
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
    if (!b || window.IN_ANDROID_APP) return '';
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
      <p class="muted">Chỉ chạy trên iPhone. Máy Android dùng app Android của hệ thống.</p>
      <p class="muted" data-msg></p></div>`;
  }

  /** App Android riêng: chuông báo thức kiểu cuộc gọi. Chỉ hiện khi máy chủ có khoá Firebase. */
  function androidBox() {
    const a = me.android;
    if (!a) return '';
    const fresh = droidLink && droidLink.until > Date.now();
    const here = Boolean(window.IN_ANDROID_APP);
    const setup = here ? '<a class="al-go" href="plciot://setup">⚙ Cài đặt chuông và cấp quyền</a>' : '';
    const body = a.linked ? `<small style="display:block">✅ Đã liên kết: <b>${esc(a.device)}</b>. Cảnh báo <b>Khẩn</b> đổ chuông trên máy đó đến khi bấm <b>Đã nhận</b>.</small>
      ${setup}
      ${here ? '<a class="al-go" href="plciot://messages">📋 Xem tin cảnh báo trên máy</a>' : '<p class="muted">Chỉnh chuông và quyền: mở app trên điện thoại đó.</p>'}
      <div class="row"><button type="button" class="primary" data-act="android-test">Thử chuông khẩn</button><button type="button" data-act="android-unlink">Bỏ liên kết</button></div>`
      : `<small style="display:block">${here ? 'Liên kết để máy này đổ chuông khi có cảnh báo khẩn.' : 'Dùng trên điện thoại Android đã cài app của hệ thống.'}</small>
      ${setup}
      ${fresh ? `<a class="al-go" href="${esc(droidLink.url)}">Bước 2: Chạm để liên kết app trên máy này</a><div class="row"><button type="button" data-act="reload">Tôi đã liên kết xong</button></div>`
    : `<label class="al-check"><input type="checkbox" data-f="androidconsent" ${droidAgree ? 'checked' : ''}> <span>${CONSENT_ANDROID}</span></label>
      <div class="row"><button type="button" class="primary" data-act="android-code">Bước 1: Tạo liên kết</button></div>`}`;
    return `<div class="al-gw" data-box="android"><b>📱 ${here ? 'Chuông cảnh báo trên máy này' : 'App Android'}</b>
      ${body}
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

  /** Gateway của người khác: mình đang là thành viên, hoặc đã xin vào và chờ chủ đồng ý. */
  function inviteBox() {
    const waiting = me.waiting || [];
    if (!me.invites.length && !waiting.length) return '';
    const rows = me.invites.map((i, n) => `<div class="al-who" data-i="${n}"><span>${esc(i.name)} (chủ: ${esc(i.owner)}) — ${esc(rights(i))}</span><span class="row"><button type="button" data-act="answer" data-do="leave">Rời</button></span></div>`).join('');
    const pend = waiting.map((w) => `<div class="al-who"><span>${esc(w.name)} (chủ: ${esc(w.owner)}) — chờ chủ đồng ý</span></div>`).join('');
    return `<div class="al-gw" data-box="invites"><b>Gateway bạn là thành viên</b>${rows}${pend}<p class="muted" data-msg></p></div>`;
  }

  const ACCESS = (control) => [['0', 'Chỉ giám sát'], ['1', 'Giám sát + điều khiển']].map(([v, t]) => `<option value="${v}"${(v === '1') === Boolean(control) ? ' selected' : ''}>${t}</option>`).join('');
  const askControl = () => window.askRisky ? window.askRisky('Cho người này điều khiển thiết bị của gateway?') : Promise.resolve(true);
  const check = (name, text, on) => `<label class="al-check"><input type="checkbox" data-f="${name}" ${on ? 'checked' : ''}> <span>${text}</span></label>`;

  const SERVICE = { telegram: 'Telegram', bark: 'Bark (iPhone)', android: 'App Android' };
  function serviceBox(services) {
    const row = (s) => `<label class="al-check"><input type="checkbox" data-svc="${s.id}" ${s.on ? 'checked' : ''}> <span>${SERVICE[s.id]}</span></label>`;
    return `<p class="muted">Kênh gửi cảnh báo (dùng chung cho mọi gateway):</p>
      <label class="al-check"><input type="checkbox" checked disabled> <span>Thông báo app (web push), luôn bật</span></label>
      ${services.list.filter((s) => SERVICE[s.id] && s.available).map(row).join('')}`;
  }

  const linkKey = (g) => `${g.site}/${g.device}`;
  /** Mã vừa tạo (chỉ giữ trong trang đang mở: server không trả lại mã gốc). */
  function linkBox(g) {
    const l = linkShown[linkKey(g)];
    if (!g.link) { delete linkShown[linkKey(g)]; return ''; }
    if (!l || l.expiresAt < Date.now()) return `<p class="muted">Đang có một mã mời còn hạn. Không còn mã trên tay thì tạo mã mới. <button type="button" data-act="link-cancel">Huỷ mã</button></p>`;
    return `<div class="al-link" style="text-align:center"><canvas data-qr="${esc(l.url)}" style="width:220px!important;height:220px!important;max-width:100%;background:#fff;border-radius:12px"></canvas>
      <p class="muted">Người được mời quét bằng nút QR trên thanh trên cùng của app (hoặc camera điện thoại), rồi bạn đồng ý ở đây. Mã dùng một lần, hết hạn sau 24 giờ.</p>
      <div class="row"><button type="button" class="primary" data-act="link-share">Gửi link</button><button type="button" data-act="link-cancel">Huỷ mã</button></div></div>`;
  }
  function peopleBox(g) {
    const who = (m) => (m.self ? 'Tôi' : m.username);
    const toggle = (m, key, text) => `<label class="al-check"><input type="checkbox" data-perm="${key}" data-u="${m.userId}" ${m[key] ? 'checked' : ''}> <span>${text}</span></label>`;
    const perms = (m) => `<span class="al-perms" data-m="${m.userId}" style="display:block;width:100%">
      <select data-perm="control" data-u="${m.userId}" aria-label="Quyền của ${esc(who(m))}">${ACCESS(m.control)}</select>
      ${toggle(m, 'alert', 'Nhận cảnh báo')}${m.alert ? toggle(m, 'ack', 'Được bấm "Đã nhận"') + toggle(m, 'snooze', 'Được tạm tắt cảnh báo') : ''}</span>`;
    const members = g.people.map((m, i) => `<div class="al-who" style="flex-wrap:wrap"><span>${i + 1}. ${esc(who(m))}</span>
      <span class="row"><button type="button" data-act="remove" data-u="${m.userId}">Bỏ</button></span>${m.self ? '' : perms(m)}</div>`).join('');
    const asking = (g.requests || []).map((r) => `<div class="al-who" style="flex-wrap:wrap"><span><b>${esc(r.username)}</b> xin vào (${esc(rights(r))})</span>
      <span class="row"><button type="button" class="primary" data-act="link-ok" data-u="${r.id}">Đồng ý</button><button type="button" data-act="link-no" data-u="${r.id}">Từ chối</button></span></div>`).join('');
    const max = g.memberLimit;   // theo gói của gateway, null = không giới hạn
    const full = max !== null && g.people.filter((m) => !m.self).length >= max;
    const limitText = max === null ? 'Gói này không giới hạn số thành viên.' : max === 0 ? 'Gói Miễn phí chỉ mình bạn dùng. Nâng gói gateway để mời thành viên.' : `Gói của gateway này mời được tối đa ${max} thành viên${full ? ' (đã đủ)' : ''}.`;
    return `<p class="muted">${limitText} Thành viên xem được số liệu; chỉ điều khiển được khi bạn cho. Cài đặt gateway chỉ mình bạn đổi.</p>${asking}${members}${members || asking ? '' : '<p class="muted">Chưa có thành viên.</p>'}
      ${full ? '' : `${linkBox(g)}<details><summary>＋ Thêm thành viên</summary>
      <label>Quyền</label><select data-f="invcontrol">${ACCESS(false)}</select>
      ${check('invalert', 'Nhận cảnh báo', true)}${check('invack', 'Được bấm "Đã nhận"', true)}${check('invsnooze', 'Được tạm tắt cảnh báo', false)}
      <div class="row"><button type="button" class="primary" data-act="link">Tạo mã mời</button></div></details>`}`;
  }

  function gatewayBox(g, idx) {
    const s = g.settings;
    const snoozed = g.snoozeUntil > Date.now();
    const open = g.events.filter((e) => e.state === 'open' && e.key !== 'test');
    const config = !g.owner ? '' : `
      ${peopleBox(g)}
      <p class="muted">Ngưỡng cảnh báo: tab <b>Thiết bị</b> → ⚙ Sửa thiết bị; mất kết nối: nút 🔔 cạnh tên gateway.</p>`;
    const snooze = !g.can.snooze ? '' : `<p class="muted" style="margin:10px 0 4px">Tạm tắt cảnh báo của gateway này:</p><div class="row">${snoozed ? `<span class="muted">Đang tạm tắt đến ${new Date(g.snoozeUntil).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span><button type="button" data-act="snooze" data-min="0">Bật lại</button>` : '<button type="button" data-act="snooze" data-min="60">1 giờ</button><button type="button" data-act="snooze" data-min="480">8 giờ</button>'}</div>`;
    const on = ['thông báo app', g.telegram && 'Telegram', g.bark && 'Bark', g.android && 'App Android'].filter(Boolean).join(', ');
    const status = `${g.owner ? '' : 'Bạn là thành viên. '}Cảnh báo gửi qua: ${on}.`;
    return `<div class="al-gw" data-g="${idx}"><b>${esc(g.name || g.device)}</b>
      <small style="display:block">${status}</small>
      <div data-push></div>
      ${config}
      ${open.map((e) => `<div class="al-open"><span>⚠ ${esc(e.text)}</span>${g.can.ack ? `<button type="button" class="primary" data-act="ack" data-id="${e.id}">Đã nhận</button>` : ''}</div>`).join('')}
      ${snooze}
      <p class="muted" data-msg></p></div>`;
  }

  function render() {
    const h = host();
    h.hidden = !me;
    h.innerHTML = me ? `<h2>Cảnh báo</h2><p class="muted">Thành viên của từng gateway: tab <b>Cài đặt</b> → chọn gateway → <b>Thành viên</b>.</p><div class="al-gw" data-box="ch">${serviceBox(me.services)}<p class="muted" data-msg></p></div>${androidBox()}${barkBox()}${phoneBox()}${inviteBox()}<div class="row"><button type="button" data-act="reload">↻ Tải lại</button></div>` : '';
    renderGateway();
    renderTelegram();
  }
  /** Liên kết nhận cảnh báo qua Telegram nằm CHUNG mục "Telegram" với liên kết đăng nhập (một chỗ cho mọi thứ Telegram). */
  function renderTelegram() {
    const sec = document.getElementById('tg-sec'); const body = document.getElementById('tg-alert');
    if (!sec || !body) return;
    if (!me?.telegram) { body.innerHTML = ''; return; }
    sec.hidden = false;
    body.innerHTML = `<div class="al-gw" data-box="tg"><p class="muted"><b>Nhận cảnh báo</b>: tin cảnh báo gửi tới Telegram.</p>${
      me.phone ? telegramBox(me.phone) : '<p class="muted">Lưu số của bạn ở mục <b>Cảnh báo → Số của tôi</b> trước, rồi liên kết tại đây.</p>'}
      <div class="row"><button type="button" data-act="reload">↻ Tải lại</button></div><p class="muted" data-msg></p></div>`;
  }
  /** Phần cảnh báo của gateway đang mở trong Cài đặt gateway (devices.js chuyển khung #gwal-sec vào trang, đặt window.GwScope). */
  function renderGateway() {
    const sec = document.getElementById('gwal-sec'); const body = document.getElementById('gwal-body');
    if (!sec || !body) return;
    const html = me && window.GwScope ? data.map((g, i) => (window.inScope(g) ? gatewayBox(g, i) : '')).join('') : '';
    sec.hidden = !html;
    body.innerHTML = html;
    window.PushNotify?.mount(body.querySelector('[data-push]'));
    body.querySelectorAll('canvas[data-qr]').forEach((cv) => window.QRCode?.toCanvas(cv, cv.dataset.qr, { width: 220, margin: 2, errorCorrectionLevel: 'M' }));
  }
  setInterval(() => {   // đang đưa mã cho người khác quét: thấy ngay khi họ xin vào
    const sec = document.getElementById('gwal-sec');
    if (Object.keys(linkShown).length && sec?.open && sec.offsetParent && !document.hidden) load();
  }, 5000);

  /** Danh sách gateway của tài khoản vừa đổi: tải lại thiết bị và quyền MQTT rồi nối lại. */
  function refreshGateways() {
    window.DevicesUi?.load?.()?.catch?.(() => {});
    window.applySiteFromDevices?.()?.catch?.(() => {});
  }

  /** → [url, body, lời báo khi xong] | null = người dùng bỏ qua */
  async function request(b, box) {
    const act = b.dataset.act;
    const f = (n) => box.querySelector(`[data-f="${n}"]`);
    if (act === 'phone') return ['/api/alerts/me/phone', { phone: f('myphone').value.trim(), consent: f('myconsent').checked }, 'Đã lưu số. Liên kết Telegram để xác nhận.'];
    if (act === 'phone-remove') return await window.IosUI.confirm('Xoá số của bạn? Người khác sẽ không mời được bạn nhận cảnh báo.') ? ['/api/alerts/me/phone', { phone: '' }, 'Đã xoá số.'] : null;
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
    if (act === 'android-code') {
      if (!f('androidconsent').checked) { say(box, 'Hãy bật ô đồng ý ở ngay trên rồi bấm lại.'); return null; }
      return ['/api/alerts/me/android/code', { consent: true }, ''];
    }
    if (act === 'android-test') return ['/api/alerts/me/android/test', {}, 'Đã gửi chuông khẩn tới điện thoại.'];
    if (act === 'android-unlink') return await window.IosUI.confirm('Bỏ liên kết app Android?') ? ['/api/alerts/me/android/unlink', {}, 'Đã bỏ liên kết.'] : null;
    if (act === 'bark-test') return ['/api/alerts/me/bark/test', {}, 'Đã gửi chuông khẩn. Nếu iPhone hỏi quyền cảnh báo khẩn, hãy cho phép rồi thử lại.'];
    if (act === 'bark-unlink') return await window.IosUI.confirm('Thôi nhận cảnh báo qua Bark?') ? ['/api/alerts/me/bark/unlink', {}, 'Đã bỏ liên kết.'] : null;
    if (act === 'answer') {
      const i = me.invites[Number(b.closest('[data-i]').dataset.i)];
      if (!await window.IosUI.confirm('Rời gateway này? Gateway bị gỡ khỏi tài khoản và bạn thôi nhận cảnh báo của nó.')) return null;
      return [`/api/alerts/me/gateways/${path(i)}`, { action: 'leave' }, 'Đã rời.'];
    }
    const g = data[Number(box.dataset.g)];
    const base = `/api/alerts/${path(g)}`;
    const perms = () => ({ control: f('invcontrol').value === '1', alert: f('invalert').checked, ack: f('invack').checked, snooze: f('invsnooze').checked });
    if (act === 'link') {
      if (perms().control && !await askControl()) return null;
      const r = await call('POST', `${base}/link`, perms());
      if (r.ok) linkShown[linkKey(g)] = { url: `${location.origin}/#join=${r.body.token}`, expiresAt: r.body.expiresAt };
      await load();
      if (!r.ok) say(document.querySelector(`#gwal-body .al-gw[data-g="${box.dataset.g}"]`), ERR[r.body.error] || r.body.error);
      else document.querySelector('#gwal-body .al-link')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return null;
    }
    if (act === 'link-share') {
      const url = linkShown[linkKey(g)]?.url;
      if (!url) return null;
      try {
        if (navigator.share) await navigator.share({ title: 'Mời vào gateway', url });
        else { await navigator.clipboard.writeText(url); say(box, 'Đã sao chép link.'); }
      } catch { /* người dùng đóng bảng chia sẻ */ }
      return null;
    }
    if (act === 'link-cancel') { delete linkShown[linkKey(g)]; return [`${base}/link/cancel`, {}, 'Đã huỷ mã.']; }
    if (act === 'link-ok' || act === 'link-no') { delete linkShown[linkKey(g)]; return [`${base}/link/answer`, { id: Number(b.dataset.u), accept: act === 'link-ok' }, act === 'link-ok' ? 'Đã thêm thành viên.' : 'Đã từ chối.']; }
    if (act === 'remove') return await window.IosUI.confirm('Bỏ thành viên này? Gateway biến mất khỏi tài khoản của họ ngay.') ? [`${base}/members/remove`, { userId: Number(b.dataset.u) }, 'Đã bỏ.'] : null;
    if (act === 'snooze') return [`${base}/snooze`, { minutes: Number(b.dataset.min) }, 'Đã cập nhật.'];
    if (act === 'ack') return [`${base}/ack`, { id: Number(b.dataset.id) }, 'Đã ghi nhận.'];
    return null;
  }

  document.addEventListener('plc-gw-scope', () => { if (me) renderGateway(); else load(); });

  document.addEventListener('change', (e) => {
    const al = e.target.closest?.('.al-root [data-f="invalert"]');
    if (al) al.closest('details').querySelectorAll('[data-f="invack"], [data-f="invsnooze"]').forEach((x) => { x.closest('label').hidden = !al.checked; });
    const c = e.target.closest?.('#alert-call-panel [data-f="barkconsent"]');
    if (c) barkAgree = c.checked;
    const d = e.target.closest?.('#alert-call-panel [data-f="androidconsent"]');
    if (d) droidAgree = d.checked;
  });

  // đổi quyền của người đã nhận: lưu ngay
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('.al-root [data-perm]');
    if (!c) return;
    const box = c.closest('.al-gw'); const g = data[Number(box.dataset.g)];
    const m = g.people.find((x) => x.userId === Number(c.dataset.u));
    const next = { ...m, [c.dataset.perm]: c.dataset.perm === 'control' ? c.value === '1' : c.checked };
    if (c.dataset.perm === 'control' && next.control && !await askControl()) { c.value = '0'; return; }
    const r = await call('POST', `/api/alerts/${path(g)}/members`, { userId: m.userId, ack: next.ack, snooze: next.snooze, control: next.control, alert: next.alert });
    await load();
    say(document.querySelector(`#gwal-body .al-gw[data-g="${box.dataset.g}"]`), r.ok ? 'Đã đổi quyền.' : ERR[r.body.error] || r.body.error);
  });

  // bật / tắt kênh gửi (chung cho mọi gateway): lưu ngay
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('.al-root [data-svc]');
    if (!c) return;
    const r = await call('POST', '/api/alerts/me/services', { [c.dataset.svc]: c.checked });
    await load();
    say(host().querySelector('[data-box="ch"]'), r.ok ? 'Đã lưu.' : ERR[r.body.error] || r.body.error);
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest?.('.al-root [data-act]');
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
    if (act === 'test') { say(box, r.body.state === 'open' ? 'Đang gửi thử…' : `Không gửi: ${WHY[r.body.reason] || r.body.reason || r.body.state}`); return; }
    if (act === 'tg-link') {   // người dùng tự bấm đường liên kết (trình duyệt chặn mở cửa sổ sau khi chờ mạng)
      tgLink = { url: r.body.url, until: Date.now() + r.body.ttlSec * 1000 };
      render(); return;
    }
    if (act === 'android-code') {   // người dùng tự chạm đường liên kết mở app
      droidLink = { url: r.body.link, until: Date.now() + r.body.ttlSec * 1000 };
      droidAgree = false;
      render(); return;
    }
    if (act === 'bark-link') barkAgree = false;
    if (act === 'answer') { refreshGateways(); setTimeout(() => location.reload(), 1200); }   // rời gateway: nạp lại để không còn số liệu cũ trên màn hình
    await load();
    say(document.querySelector(`.al-root .al-gw${where}`) || host().querySelector('.al-gw'), req[2]);
  });

  // tải ngay khi mở app (để hiện thanh báo lời mời), tải lại khi khung cảnh báo hiện ra
  window.addEventListener('load', () => {
    setTimeout(load, 1500);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
    const anchor = document.getElementById('tab-set');
    if (!anchor || !('IntersectionObserver' in window)) return;
    new IntersectionObserver((list) => { if (list.some((x) => x.isIntersecting) && !me) load(); }).observe(anchor);
  });
}());
