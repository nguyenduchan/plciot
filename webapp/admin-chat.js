'use strict';
/* Hộp thư hỗ trợ của admin. Chỉ văn bản thuần (textContent). Mẫu tin nhắn chỉ điền sẵn vào ô soạn — không tự gửi,
   không sinh mã đơn/QR/số tiền. Xem docs/CHAT-COMPLIANCE.md. */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch {}
  if (!session?.token) { location.replace('admin-login.html'); return; }

  // Mẫu gõ sẵn: chữ <...> là chỗ admin tự điền. KHÔNG chèn số tài khoản/số tiền tự động.
  const TEMPLATES = [
    ['Chào và hỏi nhu cầu', 'Xin chào, mình là quản trị viên hệ thống. Bạn cần gói cước cho gateway nào (tên, nơi lắp) và khoảng bao nhiêu điểm cảm biến cần theo dõi? Bạn cho mình biết để mình tư vấn nhé.'],
    ['Hướng dẫn chuyển khoản thủ công', 'Bạn vui lòng tự mở ứng dụng ngân hàng của mình và chuyển khoản theo thông tin sau:\n- Ngân hàng: <tên ngân hàng>\n- Số tài khoản: <số tài khoản>\n- Chủ tài khoản: <tên chủ tài khoản>\n- Số tiền: <số tiền đã thỏa thuận>\n- Nội dung chuyển khoản: <tên đăng nhập của bạn> + <tên gói> (chỉ cần tên đăng nhập và gói, không cần họ tên hay số điện thoại)\nChuyển xong bạn nhắn lại ở đây (ngày giờ, số tiền) để mình đối soát và nâng gói cho tài khoản.'],
    ['Đã nhận tiền, đã nâng gói', 'Mình đã nhận được khoản chuyển khoản và đã nâng gói <tên gói> cho tài khoản của bạn. Bạn tải lại ứng dụng là dùng được ngay, không cần đăng nhập lại. Cảm ơn bạn!'],
    ['Hóa đơn (chỉ khi người mua yêu cầu)', 'Nếu bạn cần hóa đơn, hãy nhắn giúp mình thông tin xuất hóa đơn mà bạn muốn ghi (tên người/đơn vị mua, mã số thuế nếu có). Nếu không cần thì bạn không phải cung cấp thêm gì ngoài tên đăng nhập.'],
    ['Hỗ trợ kỹ thuật: xin thông tin', 'Để kiểm tra giúp bạn, bạn cho mình biết: (1) tên gateway/thiết bị gặp lỗi, (2) lỗi xảy ra lúc mấy giờ, (3) bạn chụp màn hình lỗi và gửi ảnh (nút 📷) ở đây nhé.'],
    ['Chưa thấy tiền về', 'Hiện mình chưa thấy khoản chuyển khoản của bạn trong tài khoản. Bạn kiểm tra lại giúp mình ngày giờ, số tiền và nội dung chuyển khoản nhé.'],
  ];

  const ERR = { empty_message: 'Hãy nhập nội dung.', user_not_found: 'Không tìm thấy người dùng.', rate_limited: 'Gửi quá nhanh, chờ một chút.', gateway_not_found: 'Không tìm thấy gateway của người dùng này.', quota_exceeded: 'Vượt hạn mức dung lượng.', busy: 'Hệ thống đang quá tải, thử lại sau.',
    payment_example: 'Đang dùng thông tin ngân hàng VÍ DỤ: thay PAYMENT_* trong cloud/.env của máy chủ bằng tài khoản thật rồi triển khai lại thì mới gửi được cho khách.',
    payment_not_configured: 'Chưa cấu hình tài khoản ngân hàng: đặt PAYMENT_BANK_NAME, PAYMENT_ACCOUNT_NO, PAYMENT_ACCOUNT_NAME trong cloud/.env của máy chủ rồi triển khai lại.', unknown_plan: 'Gói không hợp lệ.', bad_store: 'Nhịp lưu không hợp lệ cho gói này.',
    admin_session_required: 'Đăng nhập lại.', unauthorized: 'Phiên hết hạn, đăng nhập lại.', session_revoked: 'Phiên đã bị thu hồi, đăng nhập lại.' };
  // Thông báo hiện NGAY trong khung hội thoại khi đang mở một cuộc trò chuyện (ở ngoài danh sách thì dùng dòng trên cùng)
  let noteT = null;
  const msg = (t, bad) => {
    const inConv = Boolean(current);
    const m = $('#msg'); m.textContent = inConv ? '' : (t || ''); m.className = bad ? 'err' : '';
    const n = $('#conv-note'); clearTimeout(noteT);
    n.textContent = inConv ? (t || '') : ''; n.className = `conv-note${bad ? ' err' : ''}${inConv && t ? '' : ' hidden'}`;
    if (inConv && t && !bad) noteT = setTimeout(() => n.classList.add('hidden'), 8000);
  };
  const when = (t) => new Date(t).toLocaleString('vi-VN');
  let current = null; let lastId = 0; let timer = null;

  async function api(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && ['unauthorized', 'session_revoked', 'admin_session_required', 'app_locked'].includes(j.error)) {
      try { localStorage.removeItem('session'); } catch {}
      location.replace('admin-login.html');
    }
    if (!r.ok) { const e = new Error(ERR[j.error] || j.error || `Lỗi ${r.status}`); e.code = j.error; throw e; }
    return j;
  }

  const tpl = $('#tpl');
  TEMPLATES.forEach(([t], i) => { const o = document.createElement('option'); o.value = String(i); o.textContent = t; tpl.appendChild(o); });
  tpl.addEventListener('change', () => {
    if (tpl.value === '') return;
    $('#input').value = TEMPLATES[Number(tpl.value)][1];
    tpl.value = ''; $('#input').focus();
  });

  function rowOf(m) {
    const row = document.createElement('div'); row.className = `sup-msg ${m.from}`; row.dataset.id = m.id;
    const who = document.createElement('small'); who.textContent = `${m.from === 'admin' ? 'Quản trị viên' : (current?.username || 'Người dùng')} · ${when(m.ts)}`;
    const txt = document.createElement('div'); txt.className = 'sup-text'; txt.textContent = m.body;
    row.append(who);
    if (m.image) { row.classList.add('has-img'); window.ChatImage.attach(row, `/api/admin/support/images/${m.image}`, session.token); }
    if (m.body) row.append(txt);
    return row;
  }
  /* Hai tab kênh như webapp: Hỗ trợ kỹ thuật (chat thường) / Nâng cấp gói (duyệt + trả lời nhanh tự động). */
  let activeTab = 'support';
  const oldest = { support: 0, upgrade: 0 }; const unseen = { support: 0, upgrade: 0 };
  const logOf = (ch) => (ch === 'upgrade' ? $('#log-up') : $('#log'));
  const PH = { support: 'Nhập tin nhắn kỹ thuật…', upgrade: 'Nhắn về gói cước…' };
  function badges() { for (const ch of ['support', 'upgrade']) { const b = $(`#tb-${ch}`); b.hidden = !unseen[ch]; b.textContent = unseen[ch] ? `${unseen[ch]} mới` : ''; } }
  function resetLogs() { lastId = 0; oldest.support = oldest.upgrade = 0; unseen.support = unseen.upgrade = 0; $('#log').textContent = ''; $('#log-up').textContent = ''; badges(); }
  function setTab(ch) {
    activeTab = ch === 'upgrade' ? 'upgrade' : 'support';
    document.querySelectorAll('.conv-tabs button').forEach((b) => { const on = b.dataset.ch === activeTab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    $('#pane-support').hidden = activeTab !== 'support'; $('#pane-upgrade').hidden = activeTab !== 'upgrade';
    $('#reply-ch').value = activeTab;
    if (!staged) $('#input').placeholder = PH[activeTab];
    unseen[activeTab] = 0; badges(); syncPend();
    const lg = logOf(activeTab); lg.scrollTop = lg.scrollHeight;
  }
  document.querySelector('.conv-tabs')?.addEventListener('click', (e) => { const b = e.target.closest('button[data-ch]'); if (b) setTab(b.dataset.ch); });
  function addMessages(list, initial) {
    const touched = new Set();
    for (const m of list) {
      const ch = m.channel === 'upgrade' ? 'upgrade' : 'support';
      lastId = Math.max(lastId, m.id);
      if (!oldest[ch] || m.id < oldest[ch]) oldest[ch] = m.id;
      logOf(ch).appendChild(rowOf(m)); touched.add(ch);
      if (!initial && m.from === 'user' && ch !== activeTab) unseen[ch]++;
    }
    for (const ch of touched) { const lg = logOf(ch); lg.scrollTop = lg.scrollHeight; }
    badges();
  }
  /** Tải tin cũ hơn (kể cả kho lưu trữ) của kênh đang xem và chèn lên đầu. */
  async function loadOlder() {
    if (!current) return;
    const ch = activeTab;
    $('#older').disabled = true;
    try {
      const j = await api(`/api/admin/support/threads/${current.userId}/history?before=${oldest[ch] || ''}&limit=50&channel=${ch}`);
      const log = logOf(ch); const h = log.scrollHeight;
      for (const m of [...j.messages].reverse()) { log.prepend(rowOf(m)); oldest[ch] = Math.min(oldest[ch] || m.id, m.id); }
      log.scrollTop = log.scrollHeight - h;
      $('#older').disabled = !j.more;
      if (!j.messages.length) msg('Không còn tin cũ hơn.');
    } catch (e) { msg(e.message, true); $('#older').disabled = false; }
  }
  $('#older').addEventListener('click', loadOlder);
  $('#export').addEventListener('click', async () => {
    if (!current) return;
    try {
      const r = await fetch(`/api/admin/support/threads/${current.userId}/export`, { headers: { Authorization: `Bearer ${session.token}` } });
      if (!r.ok) throw new Error('Không xuất được.');
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = `chat-${current.username}.txt`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { msg(e.message, true); }
  });

  /* Danh sách hội thoại: tải theo trang (40/trang, tối đa 100 trong một lần xem), lọc/tìm phía máy chủ, không dựng lại cả nghìn dòng. */
  const TH_PAGE = 40; const TH_MAX = 100;
  let thLoaded = TH_PAGE; let thTimer = null;
  function threadEl(t) {
    const el = document.createElement('div'); el.className = `th${current?.userId === t.userId ? ' on' : ''}`;
    const b = document.createElement('b'); b.textContent = t.username;
    if (t.pendingPlan) { const q = document.createElement('span'); q.className = 'tag'; q.textContent = 'chờ xử lý'; b.append(' ', q); }
    if (t.unreadSupport) { const n = document.createElement('span'); n.className = 'tag new'; n.textContent = `🛠 ${t.unreadSupport}`; b.append(' ', n); }
    if (t.unreadUpgrade) { const n = document.createElement('span'); n.className = 'tag new'; n.textContent = `⭐ ${t.unreadUpgrade}`; b.append(' ', n); }
    const s = document.createElement('small'); s.textContent = `${t.lastFromAdmin ? 'Bạn: ' : ''}${t.lastBody}`;
    el.append(b, s); el.addEventListener('click', () => open(t.userId, t.username));
    return el;
  }
  async function loadThreads() {
    const q = ($('#th-q')?.value || '').trim(); const f = $('#th-filter')?.value || '';
    const j = await api(`/api/admin/support/threads?limit=${Math.min(TH_MAX, thLoaded)}&offset=0&q=${encodeURIComponent(q)}&filter=${encodeURIComponent(f)}`);
    const box = $('#threads'); box.textContent = '';
    if (!j.threads.length) { box.textContent = q || f ? 'Không có cuộc trò chuyện phù hợp.' : 'Chưa có cuộc trò chuyện.'; box.className = 'help'; }
    else { box.className = ''; const frag = document.createDocumentFragment(); for (const t of j.threads) frag.appendChild(threadEl(t)); box.appendChild(frag); }
    $('#th-count').textContent = j.total ? `Hiện ${j.threads.length} / ${j.total} cuộc trò chuyện${j.unread ? ` · ${j.unread} tin chưa đọc` : ''}${j.pending ? ` · ${j.pending} yêu cầu gói đang chờ` : ''}` : '';
    const more = $('#th-more');
    more.classList.toggle('hidden', !(j.total > j.threads.length && j.threads.length < TH_MAX));
    if (j.total > TH_MAX && j.threads.length >= TH_MAX) $('#th-count').textContent += ' · dùng ô tìm kiếm để thu hẹp';
    return j;
  }
  $('#th-more')?.addEventListener('click', () => { thLoaded = Math.min(TH_MAX, thLoaded + TH_PAGE); loadThreads().catch((e) => msg(e.message, true)); });
  $('#th-filter')?.addEventListener('change', () => { thLoaded = TH_PAGE; loadThreads().catch((e) => msg(e.message, true)); });
  $('#th-q')?.addEventListener('input', () => { clearTimeout(thTimer); thTimer = setTimeout(() => { thLoaded = TH_PAGE; loadThreads().catch((e) => msg(e.message, true)); }, 300); });

  async function open(userId, username) {
    window.DeepLink?.params({ uid: userId, q: username });
    current = { userId, username }; resetLogs(); setTab('support'); $('#gws').textContent = '';
    document.body.classList.add('no-conv');   // chưa tải được thông tin người dùng thì không có ô soạn / nút xử lý
    document.body.classList.add('in-conv'); $('#info').classList.add('hidden'); $('#info-btn').classList.remove('on');
    $('#older').disabled = false; $('#export').disabled = false;
    $('#who').textContent = `${username} (#${userId})`;
    $('#input').disabled = false; $('#send').disabled = false;
    await poll(true);
    if (current?.userId === userId && !document.body.classList.contains('no-conv')) toggleInfo(true);
    clearInterval(timer); timer = setInterval(() => { poll(false); }, 10000);
    loadThreads().catch(() => {});
  }

  async function poll(first) {
    if (!current) return;
    try {
      const j = await api(`/api/admin/support/threads/${current.userId}?after=${lastId}`);
      if (first) { renderProfile(j.profile); renderGateways(j.gateways); renderUpgrade(j); pendBar(j); if (j.userId === current.userId) document.body.classList.remove('no-conv'); }
      addMessages(j.messages, first);
      if (first) { const lu = [...(j.messages || [])].reverse().find((m) => m.from === 'user'); setTab(lu?.channel === 'upgrade' || j.requestedPlan ? 'upgrade' : 'support'); }
    } catch (e) { msg(e.message, true); }
  }

  /* ---------- Bố cục kiểu ứng dụng nhắn tin: khung chat chiếm hết chỗ, thông tin/xử lý gói nằm trong ngăn ℹ ---------- */
  let pendOn = false;
  const syncPend = () => $('#pend-bar').classList.toggle('hidden', !pendOn || activeTab === 'upgrade');
  function pendBar(j) {
    const bar = $('#pend-bar'); const lbl = (j.plans || []).find((p) => p.id === j.requestedPlan)?.label || j.requestedPlan;
    pendOn = Boolean(j.requestedPlan); syncPend();
    $('#pend-text').textContent = j.requestedPlan ? `${j.username} đang xin tư vấn gói: ${lbl}` : '';
  }
  const toggleInfo = (open) => { const i = $('#info'); const on = open ?? i.classList.contains('hidden'); i.classList.toggle('hidden', !on); $('#info-btn').classList.toggle('on', on); if (on) i.scrollTop = 0; };
  $('#info-btn').addEventListener('click', () => { if (current) toggleInfo(); });
  $('#pend-open').addEventListener('click', () => { setTab('upgrade'); $('#upg-panel').scrollTop = 0; });
  $('#back-btn').addEventListener('click', () => { document.body.classList.remove('in-conv'); });
  { const inp = $('#input'); inp.addEventListener('input', () => { inp.style.height = 'auto'; inp.style.height = `${Math.min(140, inp.scrollHeight)}px`; }); }

  /* ---------- Thông tin cơ bản của người dùng (DB) + cập nhật nhanh ---------- */
  const dmy = (t) => (t ? new Date(t).toLocaleDateString('vi-VN') : '—');
  const dt = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '—');
  const ago = (t) => { if (!t) return '—'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'vừa xong' : m < 90 ? `${m} phút trước` : m < 2880 ? `${Math.round(m / 60)} giờ trước` : `${Math.round(m / 1440)} ngày trước`; };
  function renderProfile(pr) {
    const box = $('#prof'); if (!pr) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const rows = [
      ['Tài khoản', `${pr.username} (#${pr.id})`], ['Vai trò', pr.role + (pr.disabled ? ' · ĐÃ KHOÁ' : '')],
      ['Widget', pr.widgets == null ? '—' : `${pr.widgets}${pr.widgetLimit != null ? ` / ${pr.widgetLimit}` : ''}`],
      ['Điều khiển từ xa', pr.remoteControl == null ? '—' : pr.remoteControl ? 'bật' : 'tắt'],
      ['Nhà máy / thiết bị', `${pr.site || '—'} / ${pr.device || '—'}`],
      ['Đăng nhập gần nhất', pr.lastLoginAt ? `${ago(pr.lastLoginAt)}${pr.lastLoginIp ? ` · ${pr.lastLoginIp}` : ''}` : '—'],
      ['Dữ liệu gần nhất', ago(pr.lastTelemetryAt)],
      ['Bảo mật', `${pr.passkeys ? `Face ID ${pr.passkeys}` : 'chưa Face ID'} · ${pr.totpEnabled ? 'Authenticator' : 'chưa Authenticator'}${pr.setupComplete ? '' : ' · chưa hoàn tất thiết lập'}`],
      ['Tạo lúc', `${dmy(pr.createdAt)}${pr.createdBy ? ` bởi ${pr.createdBy}` : ''}`], ['Đồng ý quyền riêng tư', pr.privacyConsentAt ? dmy(pr.privacyConsentAt) : '—'],
      ['Tin nhắn chat', String(pr.chatMessages)],
    ];
    const g = $('#prof-grid'); g.textContent = '';
    for (const [k, v] of rows) { const d = document.createElement('div'); const a = document.createElement('small'); a.style.display = 'block'; a.style.opacity = '.7'; a.textContent = k; const b = document.createElement('b'); b.style.fontWeight = '600'; b.textContent = v; d.append(a, b); g.appendChild(d); }
    if (pr.note) { const d = document.createElement('div'); d.style.gridColumn = '1 / -1'; const a = document.createElement('small'); a.style.cssText = 'display:block;opacity:.7'; a.textContent = 'Ghi chú admin'; const b = document.createElement('span'); b.textContent = pr.note; d.append(a, b); g.appendChild(d); }
    $('#pf-rc').checked = pr.remoteControl === true; $('#pf-note').value = pr.note || '';
    box.dataset.rc = pr.remoteControl === true ? '1' : '0'; box.dataset.note = pr.note || '';
    box.dataset.uid = pr.id; box.dataset.username = pr.username;
  }
  $('#pf-save')?.addEventListener('click', async () => {
    if (!current) return;
    const box = $('#prof'); const body = {};
    if (($('#pf-rc').checked ? '1' : '0') !== box.dataset.rc) body.remoteControl = $('#pf-rc').checked;
    if ($('#pf-note').value !== box.dataset.note) body.note = $('#pf-note').value;
    if (!Object.keys(body).length) return msg('Chưa có gì thay đổi.');
    try { await api(`/api/admin/support/threads/${current.userId}/profile`, 'POST', body); await poll(true); msg('Đã cập nhật.'); } catch (e) { msg(e.message, true); }
  });

  /* ---------- Danh sách gateway của người đang chat: tên, chức năng, địa chỉ để khỏi nhầm trạm ---------- */
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  function renderGateways(list) {
    if (!list) return;   // không phải lần mở đầu: giữ danh sách đang hiện
    const box = $('#gws'); box.textContent = '';
    box.appendChild(el('h3', list.length ? `Gateway (${list.length})` : 'Người dùng chưa có gateway'));
    for (const g of list) {
      const card = el('div', null, 'gwc');
      const online = g.lastTelemetryAt && Date.now() - g.lastTelemetryAt < 300000;
      card.append(
        el('b', `${online ? '🟢' : '⚪'} ${g.name || '(chưa đặt tên)'}`),
        el('span', g.purpose ? `Chức năng: ${g.purpose}` : 'Chức năng: chưa khai', g.purpose ? '' : 'miss'),
        el('span', g.address ? `📍 ${g.address}` : '📍 Chưa có địa chỉ', g.address ? '' : 'miss'),
        el('small', `ID ${g.device} · ${g.site}${g.shared ? ' · thành viên' : ''} · ${online ? 'đang trực tuyến' : 'ngoại tuyến'} · dữ liệu gần nhất: ${ago(g.lastTelemetryAt)}`),
        el('small', g.devices.length ? `Thiết bị: ${g.devices.join(', ')}` : 'Chưa có thiết bị'),
      );
      const acts = el('div', null, 'gwc-acts');
      acts.appendChild(openGateway(g.site, g.device));
      if (!g.shared) {
        const edit = el('button', '✎ Sửa'); edit.type = 'button';
        edit.addEventListener('click', () => { edit.hidden = true; card.appendChild(gatewayForm(g, () => { edit.hidden = false; })); });
        acts.appendChild(edit);
      }
      card.appendChild(acts);
      opensOnClick(card, () => goGateway(g.site, g.device));
      box.appendChild(card);
    }
  }
  /** Sang mục khác của trang quản trị và mở đúng thẻ ở đó (admin-find.js đọc ?gw= / ?uid=&q=). */
  const go = (item, url) => { if (window.__admGo) window.__admGo(item, url); else location.href = url; };
  const goGateway = (site, device) => go('admin.html?view=gateways', `admin.html?view=gateways&gw=${encodeURIComponent(`${site}/${device}`)}`);
  /** Bấm vào chỗ bất kỳ của khối là mở; trừ nút / ô nhập / biểu mẫu bên trong và lúc đang bôi đen chữ để chép. */
  function opensOnClick(node, run) {
    node.classList.add('go');
    node.addEventListener('click', (e) => { if (!e.target.closest('button,input,select,textarea,label,form,a,summary') && !String(window.getSelection())) run(); });
  }
  function openGateway(site, device) {
    const b = el('button', 'Mở trang Gateway ▸', 'gw-open'); b.type = 'button'; b.title = `Mở gateway ${site}/${device} ở mục Gateway`;
    b.addEventListener('click', () => goGateway(site, device));
    return b;
  }
  const goUser = () => { const { uid, username } = $('#prof').dataset; if (uid) go('admin.html', `admin.html?uid=${uid}&q=${encodeURIComponent(username)}`); };
  opensOnClick($('#prof-grid'), goUser);
  $('#prof-open').addEventListener('click', goUser);
  function gatewayForm(g, onCancel) {
    const form = document.createElement('form');
    for (const [name, label, max] of [['name', 'Tên đầy đủ', 80], ['purpose', 'Chức năng', 200], ['address', 'Địa chỉ nơi lắp', 200]]) {
      const l = el('label', label); const i = el('input'); i.name = name; i.maxLength = max; i.value = g[name] || ''; i.autocomplete = 'off'; l.appendChild(i); form.appendChild(l);
    }
    const row = el('div', null, 'row'); const save = el('button', 'Lưu', 'primary fit'); save.type = 'submit'; const x = el('button', 'Huỷ', 'fit'); x.type = 'button';
    x.addEventListener('click', () => { form.remove(); onCancel(); });
    row.append(save, x); form.appendChild(row);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!current) return;
      save.disabled = true;
      try {
        const r = await api(`/api/admin/support/threads/${current.userId}/gateway`, 'POST', { site: g.site, device: g.device, ...Object.fromEntries(new FormData(form)) });
        renderGateways(r.gateways); msg('Đã lưu thông tin gateway.');
      } catch (err) { msg(err.message, true); save.disabled = false; }
    });
    return form;
  }

  /* ---------- Gói cước: chọn ĐÚNG gateway của người đang chat → cấp gói theo tag (admin-plan.js); không đơn hàng, không thanh toán ---------- */
  function renderUpgrade(j) {
    const asked = (j.plans || []).find((p) => p.id === j.requestedPlan)?.label || j.requestedPlan;
    $('#apr-asked').textContent = j.requestedPlan ? `Người dùng đang xin tư vấn gói: ${asked}.` : '';
    $('#apr-no').hidden = !j.requestedPlan; $('#apr-reason').hidden = !j.requestedPlan; $('#apr-confirm').classList.add('hidden');
    $('#apr').classList.remove('hidden');
    if (!j.gateways) return;   // lần hỏi tin định kỳ: giữ gateway đang chọn
    const own = j.gateways.filter((g) => !g.shared);
    // dựng danh sách mới cho mỗi người dùng (pickList gắn sự kiện vào đúng phần tử này)
    const list = el('div'); list.id = 'upg-gws'; $('#upg-gws').replaceWith(list);
    list.appendChild(el('p', own.length ? 'Bấm đúng gateway cần cấp gói:' : 'Người dùng chưa có gateway nào của mình: chưa cấp gói được.', 'help'));
    for (const g of own) {
      const row = el('div', null, 'gwc'); row.dataset.pick = ''; row.dataset.whoGw = `${g.site}/${g.device}`;
      row.append(el('b', g.name || '(chưa đặt tên)'), el('small', `ID ${g.device} · ${g.site}${g.address ? ` · ${g.address}` : ''}`), el('span', 'Bấm để chọn ▸', 'who-hint'), el('div', null, 'who-acts'));
      list.appendChild(row);
    }
    window.AdminWho.pickList(list, (row) => planForm(row));
  }
  function planForm(row) {
    const uid = current?.userId; const [site, device] = row.dataset.whoGw.split('/');
    const acts = row.querySelector('.who-acts');
    const shown = window.AdminPlan.form(acts, {
      site, device, who: () => row.who, notify: msg,
      pay: async (ch) => {
        if (current?.userId !== uid) return;
        msg('');
        try {
          const { label: _label, note: _note, ...pick } = ch;
          const q = new URLSearchParams({ site, device, ...pick });
          const g = await api(`/api/admin/support/threads/${uid}/payment-guide?${q}`);
          if (!g.configured) {
            // Chưa có thông tin ngân hàng thật (hoặc đang là ví dụ): KHÔNG gửi, soạn sẵn vào ô tin nhắn để admin sửa rồi tự bấm Gửi
            const inp = $('#input'); inp.value = inp.value.trim() ? `${inp.value.trim()}\n\n${g.text}` : g.text;
            inp.dispatchEvent(new Event('input')); inp.focus(); inp.scrollTop = 0;
            return msg(g.isExample ? 'Đang dùng thông tin ngân hàng VÍ DỤ nên chưa tự gửi. Đã soạn vào ô tin nhắn: sửa lại tài khoản thật rồi bấm Gửi.' : 'Chưa cấu hình tài khoản ngân hàng nên chưa tự gửi. Đã soạn vào ô tin nhắn: điền chỗ [ ] rồi bấm Gửi.', true);
          }
          if (!await window.IosUI.confirm(`Gửi hướng dẫn thanh toán gói "${ch.label}" cho ${current.username} vào chat?\n\n${window.AdminWho.line(row.who)}`)) return;
          await api(`/api/admin/support/threads/${uid}/payment-guide`, 'POST', { site, device, ...pick });
          await poll(false); loadThreads().catch(() => {});
          msg('Đã gửi hướng dẫn thanh toán cho khách.');
        } catch (e) { msg(e.message, true); }
      },
      onGranted: async (r) => {
        if (current?.userId !== uid) return;
        const name = row.who?.name ? `“${row.who.name}” (${device})` : device;
        const body = r.ended ? `Gói cước của gateway ${name} đã được chuyển về Miễn phí.`
          : `Quản trị viên đã cấp gói "${r.plan.label}" cho gateway ${name}, dùng vĩnh viễn theo gateway. Bạn tải lại ứng dụng là dùng được ngay. Cần hỗ trợ thêm, bạn cứ nhắn tại đây.`;
        try { await api(`/api/admin/support/threads/${uid}`, 'POST', { body, channel: 'upgrade', resolveRequest: true }); resetLogs(); await poll(true); setTab('upgrade'); loadThreads().catch(() => {}); } catch (e) { msg(`Đã cấp gói nhưng chưa nhắn được cho khách: ${e.message}`, true); }
      },
    });
    shown.then(() => { if (acts.isConnected) acts.appendChild(openGateway(site, device)); });
  }
  $('#apr-no').addEventListener('click', () => {
    if (!current) return;
    $('#apr-confirm-text').textContent = `Từ chối yêu cầu của ${current.username} và gửi tin nhắn báo?`;
    $('#apr-confirm').classList.remove('hidden');
  });
  $('#apr-cancel').addEventListener('click', () => $('#apr-confirm').classList.add('hidden'));
  $('#apr-ok').addEventListener('click', async () => {
    if (!current) return;
    msg(''); $('#apr-ok').disabled = true;
    try {
      await api(`/api/admin/support/threads/${current.userId}/decline`, 'POST', { reason: $('#apr-reason').value.trim() });
      $('#apr-reason').value = '';
      resetLogs(); await poll(true); loadThreads().catch(() => {});
    } catch (e) { msg(e.message, true); } finally { $('#apr-ok').disabled = false; }
  });

  /* Nút trả lời nhanh trong tab Nâng cấp: bấm là gửi NGAY tin soạn sẵn cho khách (kênh Nâng cấp). Admin vẫn chat thêm bình thường. */
  const QUICK = [
    ['Đã nhận yêu cầu', 'Mình đã nhận yêu cầu nâng cấp gói của bạn và đang kiểm tra. Mình sẽ phản hồi bạn trong ít phút.'],
    ['Cần thêm thông tin', 'Để báo đúng gói, bạn cho mình biết thêm: gateway nào (tên, nơi lắp) và khoảng bao nhiêu điểm cảm biến cần theo dõi nhé.'],
    ['Nhắc chuyển khoản', 'Hiện mình chưa thấy khoản chuyển khoản của bạn. Nếu bạn đã chuyển, hãy gửi giúp mình ảnh biên lai tại đây (nút 📷) để mình đối soát nhé.'],
    ['Đã nhận tiền, đang kích hoạt', 'Mình đã nhận được thanh toán của bạn và đang kích hoạt gói. Bạn chờ một chút rồi tải lại ứng dụng nhé. Cảm ơn bạn!'],
  ];
  for (const [label, text] of QUICK) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.title = text;
    b.addEventListener('click', async () => {
      if (!current) return;
      msg(''); b.disabled = true;
      try { await api(`/api/admin/support/threads/${current.userId}`, 'POST', { body: text, channel: 'upgrade' }); await poll(false); loadThreads().catch(() => {}); msg(`Đã gửi: “${label}”.`); }
      catch (e) { msg(e.message, true); } finally { b.disabled = false; }
    });
    $('#qr').appendChild(b);
  }

  $('#input').addEventListener('input', syncComposer);
  $('#send').addEventListener('click', async () => {
    if (staged) return sendImage();
    const body = $('#input').value.trim();
    if (!current || !body) return;
    msg(''); $('#send').disabled = true;
    try { await api(`/api/admin/support/threads/${current.userId}`, 'POST', { body, channel: $('#reply-ch').value }); $('#input').value = ''; $('#input').style.height = 'auto'; syncComposer(); await poll(false); loadThreads().catch(() => {}); }
    catch (e) { msg(e.message, true); } finally { $('#send').disabled = false; }
  });

  /* Ảnh đính kèm kiểu ứng dụng nhắn tin: chọn/dán → ảnh nhỏ trong ô soạn, gõ chú thích, bấm Gửi mới gửi. */
  let staged = null;
  function syncComposer() {
    const chip = $('#chip');
    $('#attach').hidden = Boolean($('#input').value.trim()) || Boolean(staged);
    if (staged && !chip.hasChildNodes()) {
      const img = document.createElement('img'); img.src = staged.url; img.alt = 'Ảnh đính kèm';
      const sm = document.createElement('small'); sm.textContent = 'Ảnh đính kèm';
      const x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.className = 'fit'; x.setAttribute('aria-label', 'Bỏ ảnh'); x.onclick = unstage;
      chip.append(img, sm, x);
    }
    chip.hidden = !staged;
  }
  function unstage() { if (staged) URL.revokeObjectURL(staged.url); staged = null; $('#chip').textContent = ''; $('#file').value = ''; syncComposer(); }
  async function stageImage(file) {
    if (!current || !file) return;
    try { const blob = await window.ChatImage.prepare(file); unstage(); staged = { blob, url: URL.createObjectURL(blob) }; syncComposer(); $('#input').placeholder = 'Thêm chú thích (tuỳ chọn)…'; $('#input').focus(); }
    catch (e) { msg(e.message || 'Không đọc được ảnh này.', true); }
  }
  async function sendImage() {
    if (!current || !staged) return;
    msg(''); $('#send').disabled = true;
    const caption = $('#input').value.trim();
    const pend = document.createElement('div'); pend.className = 'sup-msg admin has-img pending';
    const pw = document.createElement('small'); pw.textContent = 'Quản trị viên · đang gửi…'; pend.append(pw);
    const pobj = URL.createObjectURL(staged.blob); window.ChatImage.preview(pend, pobj);
    if (caption) { const pt = document.createElement('div'); pt.className = 'sup-text'; pt.textContent = caption; pend.append(pt); }
    const lg = logOf(activeTab); lg.appendChild(pend); lg.scrollTop = lg.scrollHeight;
    try {
      const r = await fetch(`/api/admin/support/threads/${current.userId}/image?channel=${$('#reply-ch').value}${caption ? `&caption=${encodeURIComponent(caption)}` : ''}`, {
        method: 'POST', headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'image/jpeg' }, body: staged.blob,
      });
      pend.remove();
      if (!r.ok) throw new Error('Không gửi được ảnh.');
      $('#input').value = ''; unstage(); $('#input').placeholder = PH[activeTab];
      await poll(false); loadThreads().catch(() => {});
    } catch (e) { pend.remove(); msg(e.message || 'Không gửi được ảnh.', true); } finally { URL.revokeObjectURL(pobj); $('#send').disabled = false; syncComposer(); }
  }
  $('#attach').addEventListener('click', () => { if (current) $('#file').click(); });
  $('#file').addEventListener('change', (e) => stageImage(e.target.files?.[0]));
  $('#input').addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => /^image\//.test(x.type));
    if (f) { e.preventDefault(); stageImage(f); }
  });

  let ft = null;
  $('#find').addEventListener('input', () => {
    clearTimeout(ft);
    ft = setTimeout(async () => {
      const q = $('#find').value.trim(); const box = $('#found'); box.textContent = '';
      if (q.length < 2) return;
      try {
        const j = await api(`/api/admin/support/users?q=${encodeURIComponent(q)}`);
        for (const u of j.users) {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'fit'; b.textContent = u.username;
          b.addEventListener('click', () => { box.textContent = ''; $('#find').value = ''; open(u.userId, u.username); }); box.appendChild(b);
        }
      } catch (e) { msg(e.message, true); }
    }, 300);
  });

  loadThreads().catch((e) => msg(e.message, true));
  const linked = new URLSearchParams(location.search);   // đường link tới đúng cuộc trò chuyện
  if (Number(linked.get('uid')) > 0) open(Number(linked.get('uid')), linked.get('q') || '').catch((e) => msg(e.message, true));
  setInterval(() => { if (!document.hidden) loadThreads().catch(() => {}); }, 30000);
})();
