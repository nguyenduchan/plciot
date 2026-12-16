'use strict';
/* Admin → trang Khách hàng (?view=users) và Gateway (?view=gateways): tìm, bấm một thẻ → toàn bộ thông tin rồi mới thao tác.
 * Thẻ gateway có tab: Thông tin & sửa · Gói cước · Cài đặt board · Logic · Firmware · Khoá.
 * KHÔNG hiện / không cho sửa thông tin đăng nhập (tên đăng nhập, mật khẩu, passkey, TOTP, mã khôi phục, phiên đăng nhập).
 * Dùng lại các API sẵn có: PATCH /api/admin/users/:id, POST /api/admin/ops/users/:id/plan, PATCH /api/admin/hardware/:site/:device. */
(() => {
  const core = () => window.AdminCore;
  const $ = (s, r = document) => r.querySelector(s);
  const E = (v) => core().esc(v);
  let data = null, seq = 0;

  const SCOPE_LABEL = { telemetry: 'Số liệu', status: 'Trạng thái', ack: 'Phản hồi lệnh', history: 'Lịch sử giờ' };
  const params = new URLSearchParams(location.search);
  const isGwView = params.get('view') === 'gateways';
  let wanted = params.get('gw');   // mở thẳng một gateway (bấm từ thẻ khách hàng, chat hỗ trợ)
  let wantedTab = params.get('tab');   // tab của thẻ gateway trong đường link
  let wantedUser = params.get('uid');   // mở thẳng một khách hàng (bấm từ chat hỗ trợ, kèm q = tên đăng nhập để tìm)
  const opts = (list, sel, valueOf = (x) => x.id ?? x, textOf = (x) => x.title ?? x.label ?? x, blank) => (blank != null ? `<option value="">${E(blank)}</option>` : '')
    + list.map((x) => `<option value="${E(valueOf(x))}"${String(valueOf(x)) === String(sel) ? ' selected' : ''}>${E(textOf(x))}</option>`).join('');
  const solVal = (id) => (id === 'basic' ? '' : id);
  const solOpts = (list, sel) => list.map((x) => `<option value="${E(solVal(x.id))}"${solVal(x.id) === (sel || '') ? ' selected' : ''}>${E(x.title)}</option>`).join('');

  function userCard(u, o) {
    const gws = u.gateways.length ? u.gateways.map((g) => `<a class="fd-chip fd-go" title="Mở ở trang Gateway: ${E(`${g.site}/${g.device}`)}${g.address ? ` · ${E(g.address)}` : ''}" href="admin.html?view=gateways&gw=${encodeURIComponent(`${g.site}/${g.device}`)}" data-go="${E(`${g.site}/${g.device}`)}">${E(g.name || g.label || `${g.site}/${g.device}`)} ▸</a>`).join('') : '<span class="muted">chưa gắn gateway</span>';
    return `<article class="fd-card${u.disabled ? ' dis' : ''}" data-kind="user" data-id="${u.id}">
      <header class="fd-sum" tabindex="0" role="button" aria-expanded="false"><span class="fd-caret">▸</span><b>${E(u.fullName || u.username)}</b> <span class="tag ${E(u.role)}">${E(u.role)}</span>${u.disabled ? ' <span class="tag viewer">đã khoá</span>' : ''}
        <small>${u.fullName ? `${E(u.username)} · ` : ''}${u.address ? `📍 ${E(u.address)} · ` : ''}${u.gateways.length} gateway · ${u.widgets} widget</small></header>
      <div class="fd-body wait" hidden><div class="fd-who"></div>
      <p class="fd-meta">#${u.id} · tạo ${E(core().fmtTs(u.createdAt))} · tenant ${E(u.tenantId)}</p>
      <div class="fd-grid">
        <label>Họ tên<input data-f="fullName" value="${E(u.fullName)}" maxlength="80" autocomplete="off" placeholder="vd. Nguyễn Văn An"></label>
        <label>Địa chỉ<input data-f="address" value="${E(u.address)}" maxlength="200" autocomplete="off" placeholder="ấp / số nhà, xã, tỉnh"></label>
        <label>Vai trò<select data-f="role">${opts(o.roles, u.role)}</select></label>
        <label>Site<input data-f="site" value="${E(u.site)}" autocapitalize="off" autocomplete="off"></label>
        <label>Thiết bị (gateway chính)<input data-f="device" value="${E(u.device)}" autocapitalize="off" autocomplete="off"></label>
        <label class="fd-chk"><input data-f="remote" type="checkbox"${u.plan.remoteControl ? ' checked' : ''}> Cho điều khiển từ xa</label>
        <label class="fd-chk"><input data-f="disabled" type="checkbox"${u.disabled ? ' checked' : ''}> Khoá tài khoản</label>
      </div>
      <div class="fd-scopes"><span class="muted">Phạm vi xem:</span> ${o.scopes.map((sc) => `<label class="fd-chk"><input data-sc="${E(sc)}" type="checkbox"${u.scopes.includes(sc) ? ' checked' : ''}> ${E(SCOPE_LABEL[sc] || sc)}</label>`).join('')}</div>
      <div class="fd-gws"><span class="muted">Gateway đã gắn:</span> ${gws}</div>
      <footer><button data-act="save" class="primary fit">Lưu thay đổi</button>
        <details class="fd-menu"><summary title="Thao tác khác">⋯</summary><div class="fd-mi"><button data-act="logout">Đăng xuất mọi máy</button><button data-act="udel" class="danger">Xoá tài khoản…</button></div></details>
        <span class="fd-st" role="status"></span></footer>
      </div>
    </article>`;
  }

  function gwCard(g) {
    const kids = g.children.length ? g.children.map((c) => `<span class="fd-chip" title="${c.fields} field">${E(c.name || c.id)}</span>`).join('') : '<span class="muted">chưa có setting</span>';
    return `<article class="fd-card" data-kind="gw" data-site="${E(g.site)}" data-device="${E(g.device)}">
      <header class="fd-sum" tabindex="0" role="button" aria-expanded="false"><span class="fd-caret">▸</span><b>${E(g.name || g.label || `${g.site}/${g.device}`)}</b> ${g.claimed ? '<span class="tag">đã gắn</span>' : '<span class="tag viewer">chưa gắn</span>'}${g.activated ? ' <span class="tag">đã kích hoạt</span>' : ''}
        <small>${g.address ? `📍 ${E(g.address)} · ` : ''}${g.ownerFullName ? `${E(g.ownerFullName)} · ` : ''}<code>${E(g.site)}/${E(g.device)}</code>${g.claimedUsername ? ` · ${E(g.claimedUsername)}` : ''} · ${E(g.solutionTitle || 'Cơ bản')}</small></header>
      <div class="fd-body wait" hidden><div class="fd-who"></div>
      <p class="fd-meta">tạo ${E(core().fmtTs(g.createdAt))}</p>
      <div class="fd-grid">
        <label>Tên trên tem<input data-f="label" value="${E(g.label)}" maxlength="80" autocomplete="off"></label>
        <label>Ghi chú<input data-f="note" value="${E(g.note)}" maxlength="200" autocomplete="off"></label>
        <label>Profile<input data-f="profile" value="${E(g.profile)}" list="fd-profiles" autocapitalize="off" autocomplete="off"></label>
      </div>
      <div class="fd-sol"></div>
      <div class="fd-ro"><span class="muted">ID máy</span> ${g.activatedHw ? `<code>${E(g.activatedHw)}</code>` : '—'} · <span class="muted">ID MQTT</span> ${g.mqttId ? `<code>${E(g.mqttId)}</code>${g.mqttStatus && g.mqttStatus !== 'active' ? ` (${E(g.mqttStatus)})` : ''}` : '—'}
        · <span class="muted">Setting</span> ${g.config ? `rev ${g.config.rev}: ${g.config.devices} thiết bị, ${g.config.fields} field` : 'chưa có'}</div>
      <div class="fd-gws"><span class="muted">Thiết bị con:</span> ${kids}</div>
      <footer><button data-act="save" class="primary fit">Lưu thay đổi</button><button data-act="qr" class="fit">Xem / in QR</button>
        <details class="fd-menu"><summary title="Thao tác khác">⋯</summary><div class="fd-mi">
          ${g.activated ? '<button data-act="unbind">Gỡ máy đã gắn</button>' : ''}
          ${g.claimed ? '<button data-act="revoke" class="danger">Thu hồi &amp; cấp QR mới…</button>' : '<button data-act="reissue">Phát hành lại tem…</button>'}
          <button data-act="gdel" class="danger">Xoá đăng ký…</button></div></details>
        <span class="fd-st" role="status"></span></footer>
      </div>
    </article>`;
  }

  function render() {
    const d = data; if (!d) return;
    const dl = $('#fd-profiles'); if (dl) dl.innerHTML = d.options.profiles.map((p) => `<option value="${E(p)}">`).join('');
    const [found, all, what] = isGwView ? [d.gateways.length + d.moreGateways, d.totals.gateways, 'gateway'] : [d.users.length + d.moreUsers, d.totals.users, 'khách hàng'];
    $('#fd-sum').textContent = `${found} ${what} khớp${d.q ? ` “${d.q}”` : ' (mới nhất)'} — tổng ${all}`;
    $('#fd-users').innerHTML = d.users.map((u) => userCard(u, d.options)).join('') || '<p class="help">Không có người dùng nào khớp.</p>';
    $('#fd-gws').innerHTML = d.gateways.map((g) => gwCard(g, d.options)).join('') || '<p class="help">Không có gateway nào khớp.</p>';
    $('#fd-more-u').textContent = d.moreUsers ? `… còn ${d.moreUsers} người dùng nữa, thu hẹp từ khoá để xem.` : '';
    $('#fd-more-g').textContent = d.moreGateways ? `… còn ${d.moreGateways} gateway nữa, thu hẹp từ khoá để xem.` : '';
  }

  async function search() {
    const my = ++seq;
    const q = $('#fd-q').value.trim();
    if (!q) {   // số lượng rất lớn: chưa gõ từ khoá thì không liệt kê
      data = { ...(data || {}), users: [], gateways: [], moreUsers: 0, moreGateways: 0 };
      $('#fd-users').innerHTML = ''; $('#fd-gws').innerHTML = ''; $('#fd-more-u').textContent = ''; $('#fd-more-g').textContent = '';
      $('#fd-sum').textContent = `Gõ từ khoá để tìm ${isGwView ? 'gateway' : 'khách hàng'} — danh sách không liệt kê hết.`;
      return;
    }
    const r = await core().api(`/api/admin/search?limit=30&q=${encodeURIComponent(q)}`);
    if (my !== seq) return;   // đã có lần tìm mới hơn
    data = r; render();
    if (wanted) {
      const [site, device] = wanted.split('/'); wanted = null;
      const card = document.querySelector(`.fd-card[data-kind="gw"][data-site="${CSS.escape(site)}"][data-device="${CSS.escape(device || '')}"]`);
      if (card) toggle(card, true);
    }
    if (wantedUser) {
      const card = document.querySelector(`.fd-card[data-kind="user"][data-id="${CSS.escape(wantedUser)}"]`); wantedUser = null;
      if (card) toggle(card, true);
    }
  }
  const debounce = (fn, ms = 300) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };

  const status = (card, text, bad) => { const el = $('.fd-st', card); if (el) { el.textContent = text; el.style.color = bad ? 'var(--bad,#c4262e)' : 'var(--ok,#1f8a4c)'; } };
  const val = (card, f) => { const el = card.querySelector(`[data-f="${f}"]`); return el ? (el.type === 'checkbox' ? el.checked : el.value.trim()) : undefined; };

  async function saveUser(card) {
    const u = data.users.find((x) => String(x.id) === card.dataset.id); if (!u) return;
    const patch = {};
    for (const f of ['role', 'site', 'device']) { const v = val(card, f); if (v !== u[f]) patch[f] = v; }
    if (val(card, 'disabled') !== u.disabled) patch.disabled = val(card, 'disabled');
    const scopes = [...card.querySelectorAll('[data-sc]')].filter((c) => c.checked).map((c) => c.dataset.sc);
    if (scopes.length !== u.scopes.length || scopes.some((x) => !u.scopes.includes(x))) patch.scopes = scopes;
    const remote = val(card, 'remote');
    const remoteChanged = remote !== Boolean(u.plan.remoteControl);
    const contact = {};
    for (const f of ['fullName', 'address']) { const v = val(card, f); if (v !== (u[f] || '')) contact[f] = v; }
    const contactChanged = Object.keys(contact).length > 0;
    if (!Object.keys(patch).length && !remoteChanged && !contactChanged) return status(card, 'Không có thay đổi.');
    if (contactChanged) await core().api(`/api/admin/users/${u.id}/contact`, 'PUT', contact);
    if (Object.keys(patch).length) await core().api(`/api/admin/users/${u.id}`, 'PATCH', patch);
    if (remoteChanged) await core().api(`/api/admin/ops/users/${u.id}/plan`, 'POST', { remoteControl: remote });
  }

  async function saveGw(card) {
    const g = data.gateways.find((x) => x.site === card.dataset.site && x.device === card.dataset.device); if (!g) return;
    const patch = {};
    for (const f of ['label', 'note', 'profile']) { const v = val(card, f); if (v !== (g[f] || '')) patch[f] = v; }
    if (!Object.keys(patch).length) return status(card, 'Không có thay đổi.');
    await core().api(`/api/admin/hardware/${encodeURIComponent(g.site)}/${encodeURIComponent(g.device)}`, 'PATCH', patch);
  }

  const gw = (card) => ({ site: card.dataset.site, device: card.dataset.device });
  const gwUrl = (card, tail = '') => `/api/admin/hardware/${encodeURIComponent(card.dataset.site)}/${encodeURIComponent(card.dataset.device)}${tail}`;
  const gwOf = (card) => data.gateways.find((x) => x.site === card.dataset.site && x.device === card.dataset.device);
  async function act(card, name) {
    const id0 = window.AdminWho.line(card.who);   // nhắc lại đúng đối tượng trong mọi hộp xác nhận
    const ui = { ...window.IosUI, confirm: (t) => window.IosUI.confirm(`${t}\n\n${id0}`) };
    if (name === 'save') { await (card.dataset.kind === 'user' ? saveUser(card) : saveGw(card)); return 'saved'; }
    if (name === 'qr') { await core().showQr(await core().api(gwUrl(card, '/qr'))); return 'keep'; }
    if (card.dataset.kind === 'user') {
      const u = data.users.find((x) => String(x.id) === card.dataset.id);
      if (name === 'logout') { if (!await ui.confirm(`Đăng xuất ${u.username} khỏi mọi thiết bị?`)) return 'keep'; await core().api(`/api/admin/users/${u.id}`, 'PATCH', { revokeSessions: true }); return 'Đã đăng xuất mọi máy.'; }
      if (name === 'udel') { if (!await ui.confirm(`Xoá vĩnh viễn ${u.username}? Không thể hoàn tác (nên dùng "Khoá tài khoản" nếu chỉ tạm dừng).`)) return 'keep'; await core().api(`/api/admin/users/${u.id}`, 'DELETE'); return 'refresh:Đã xoá tài khoản.'; }
    } else {
      const g = gwOf(card); const id = `${g.site}/${g.device}`;
      if (name === 'unbind') { if (!await ui.confirm(`Gỡ ràng buộc máy của ${id}?\n\nTem và tài khoản MQTT giữ nguyên; máy mới gắn được lần kế tiếp.`)) return 'keep'; await core().api(gwUrl(card, '/unbind'), 'POST', {}); return 'refresh:Đã gỡ ràng buộc máy.'; }
      if (name === 'reissue') { if (!await ui.confirm('Tem cũ sẽ hết hiệu lực. Tiếp tục?')) return 'keep'; await core().showQr(await core().api(gwUrl(card, '/reissue'), 'POST', {})); return 'refresh:Đã phát hành tem mới.'; }
      if (name === 'revoke') { if (!await ui.confirm(`Thu hồi ${id}?\n\n• Gỡ thiết bị khỏi tài khoản ${g.claimedUsername || 'đang dùng'} (mất quyền xem/điều khiển).\n• QR cũ và kit gateway cũ hết hiệu lực.\n• Tạo QR mới để thêm lại.`)) return 'keep'; await core().showQr(await core().api(gwUrl(card, '/revoke'), 'POST', {})); return 'refresh:Đã thu hồi; QR mới đang hiện.'; }
      if (name === 'gdel') { if (!await ui.confirm(`Xoá đăng ký ${id}? Người dùng sẽ không claim được tem cũ.`)) return 'keep'; await core().api(gwUrl(card) + (g.claimed ? '?force=1' : ''), 'DELETE'); return 'refresh:Đã xoá thiết bị.'; }
    }
    return 'keep';
  }
  const reopen = async (card, text) => {
    const key = card.dataset.kind === 'user' ? `[data-id="${card.dataset.id}"]` : `[data-site="${card.dataset.site}"][data-device="${card.dataset.device}"]`;
    await search(); const again = document.querySelector(`.fd-card[data-kind="${card.dataset.kind}"]${key}`);
    if (again) { toggle(again, true); status(again, text); }
  };
  function toggle(card, open) {
    const body = card.querySelector('.fd-body'); const head = card.querySelector('.fd-sum'); if (!body) return;
    if (open) document.querySelectorAll('.fd-card.open').forEach((c) => { if (c !== card) toggle(c, false); });   // chỉ một thẻ mở
    body.hidden = !open; card.classList.toggle('open', open); head.setAttribute('aria-expanded', String(open)); head.querySelector('.fd-caret').textContent = open ? '▾' : '▸';
    identify(card, open);
  }
  /* Mở thẻ: hiện toàn bộ thông tin đối tượng trước; chưa tải được thì không có ô sửa / nút xử lý. */
  async function identify(card, open) {
    const host = card.querySelector('.fd-who'); const body = card.querySelector('.fd-body');
    body.classList.add('wait'); body.classList.remove('alt'); card.who = null;
    body.querySelectorAll(':scope > .fd-tabs, :scope > .fd-pane').forEach((n) => n.remove());
    const d0 = card.dataset;   // thẻ đang mở nằm trong địa chỉ: chép link / tải lại là về đúng đối tượng
    if (!open) { if (!document.querySelector('.fd-card.open')) window.DeepLink?.params({ gw: null, uid: null, q: null, tab: null }); }
    else if (d0.kind === 'gw') window.DeepLink?.params({ gw: `${d0.site}/${d0.device}`, uid: null, q: null, tab: null });
    else window.DeepLink?.params({ uid: d0.id, q: $('#fd-q')?.value.trim(), gw: null, tab: null });
    if (!open) return window.AdminWho.clear(host);
    const d = card.dataset;
    const who = d.kind === 'user' ? await window.AdminWho.user(host, { id: d.id }) : await window.AdminWho.gateway(host, { site: d.site, device: d.device });
    if (who && card.classList.contains('open')) { card.who = who; body.classList.remove('wait'); if (d.kind === 'gw') gwTabs(card); }
    return undefined;
  }
  /* ---------- giao diện mẫu + gắn thiết bị: CÙNG màn với webapp của chủ gateway (sol-bind.js SolPanel); quản trị phải gõ lại tên chủ khi ghi ---------- */
  function solPanel(card) {
    const g = gwOf(card); const who = g.claimedUsername || g.label || `${g.site}/${g.device}`;
    const ask = (what) => window.IosUI.prompt(`${what}\n\n  Tài khoản: ${who}\n  Gateway: ${g.site}/${g.device}\n\n${window.AdminWho.line(card.who)}\n\nChỉ đổi cách hiển thị (không điều khiển được thiết bị). Chủ gateway sẽ được báo.\n\nGõ lại "${who}" để xác nhận:`);
    window.SolPanel.mount(card.querySelector('.fd-sol'), {
      get: () => core().api(gwUrl(card, '/binds')),
      setSolution: async (solution, d) => {
        const title = d.solutions.find((x) => x.id === solution)?.title || 'Cơ bản';
        const bound = Object.keys(d.binds).length;
        const typed = await ask(`ĐẶT KIỂU GIAO DIỆN "${title}"${bound ? ` (bỏ ${bound} mục đã gắn)` : ''}`);
        if (typed === null) return false;
        await core().api(gwUrl(card), 'PATCH', { solution, confirm: typed });
        status(card, 'Đã đổi kiểu giao diện.');
        return true;
      },
      setBinds: async (binds, base) => {
        const typed = await ask('GẮN THIẾT BỊ vào giao diện');
        if (typed === null) return false;
        await core().api(gwUrl(card, '/binds'), 'PUT', { binds, base, confirm: typed });
        status(card, 'Đã lưu gắn thiết bị.');
        return true;
      },
    });
  }

  /* ---------- tab của một gateway (chỉ dựng sau khi đã hiện thẻ nhận diện) ---------- */
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  const frame = (src, title) => { const f = el('iframe'); f.src = src; f.title = title; f.className = 'fd-frame'; return f; };
  function gwTabs(card) {
    const body = card.querySelector('.fd-body'); const host = card.querySelector('.fd-who');
    const { site, device } = card.dataset; const key = encodeURIComponent(`${site}/${device}`);
    const mcu = card.who.kind === 'mcu';
    const tabs = [['info', 'Thông tin & sửa'], ['plan', 'Gói cước'], mcu && ['board', 'Cài đặt board'], ['logic', 'Logic'], mcu && ['fw', 'Firmware'], ['net', 'Kết nối'], ['lock', card.who.locked ? 'Mở khoá' : 'Khoá']].filter(Boolean);
    const bar = el('div', null, 'fd-tabs'); bar.setAttribute('role', 'tablist');
    const panes = el('div', null, 'fd-pane');
    const made = {};
    const refresh = async () => { const d = await window.AdminWho.gateway(host, { site, device }); if (d) card.who = d; return d; };
    const build = {
      plan(box) {
        const note = el('p', null, 'fd-note'); const form = el('div'); box.append(form, note);
        window.AdminPlan.form(form, { site, device, who: () => card.who, notify: (t, bad) => { note.textContent = t; note.classList.toggle('bad', Boolean(bad)); }, onGranted: refresh });
      },
      board(box) { box.appendChild(frame(`admin-board.html?embed=1&gw=${key}`, 'Cài đặt board')); },
      logic(box) { box.appendChild(frame(`admin-logic.html?embed=1&gw=${key}`, 'Logic offline')); },
      net(box) { healthPane(box, site, device); dropsPane(box, site, device); },
      fw(box) { box.appendChild(frame(`admin-ota.html?embed=1&gw=${key}`, 'Firmware')); },
      lock(box) { lockPane(box, card, async () => { const d = await refresh(); if (d) { box.textContent = ''; build.lock(box); bar.querySelector('[data-t="lock"]').textContent = d.locked ? 'Mở khoá' : 'Khoá'; } }); },
    };
    const show = (t) => {
      bar.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
      body.classList.toggle('alt', t !== 'info');
      if (t !== 'info' && !made[t]) { made[t] = el('div'); panes.appendChild(made[t]); build[t](made[t]); }
      for (const [k, n] of Object.entries(made)) n.hidden = k !== t;
      window.DeepLink?.params({ tab: t === 'info' ? null : t });
    };
    for (const [t, label] of tabs) { const b = el('button', label); b.type = 'button'; b.dataset.t = t; b.setAttribute('role', 'tab'); b.addEventListener('click', () => { show(t); bar.scrollIntoView({ block: 'nearest' }); }); bar.appendChild(b); }
    host.after(bar, panes);
    const first = tabs.some(([t]) => t === wantedTab) ? wantedTab : 'info';
    wantedTab = null;
    show(first);
    solPanel(card);
  }

  /** Hiện log chi tiết của MỘT lần lỗi (board tự gửi kèm, kể cả khi lỗi xảy ra lúc offline): nhận định → task → heap → sự kiện → lỗi → console. */
  async function renderDump(out, site, device, ref, fmt) {
    out.textContent = 'Đang tải log…';
    const pre = (t) => { const p = el('pre', t); p.style.cssText = 'white-space:pre-wrap;max-height:240px;overflow:auto;font-size:12px;margin:4px 0'; return p; };
    let j; try { j = await core().api(`/api/admin/gateway-health-dump?site=${encodeURIComponent(site)}&device=${encodeURIComponent(device)}&ref=${encodeURIComponent(ref)}`); } catch (e) { out.textContent = e.message; return; }
    out.textContent = '';
    const ul = el('ul'); for (const f of j.findings) ul.appendChild(el('li', `${f.level === 'crit' ? '🔴' : f.level === 'warn' ? '🟠' : 'ℹ️'} ${f.text}`)); out.appendChild(ul);
    const d = j.dump || {};
    const tasks = Object.entries(d.wd?.Tasks || {}).map(([n, t]) => `${n}: stack dư ${fmt(t.StackFree, 'B')} · im tối đa ${t.MaxGapMs} ms / hạn ${t.LimitMs} ms`).join('\n');
    const mem = (k) => (d.mem?.[k]?.Buckets || []).map((b) => `≤${b.Max} B: ${b.Count} khối · ${fmt(b.Bytes, 'B')}`).join('\n');
    const parts = [['Sự kiện gần đây', d.ev?.length ? d.ev.map((e) => `${e.t ? new Date(e.t * 1000).toLocaleTimeString('vi-VN', { hour12: false }) : ''} [${e.k}] ${e.x}`).join('\n') : ''],
      ['Lỗi gần đây', d.err?.length ? JSON.stringify(d.err, null, 1) : ''], ['Console trước lúc lỗi', d.con || ''], ['Task', tasks], ['RAM trong theo nhóm kích thước', mem('Internal')], ['PSRAM theo nhóm kích thước', mem('Psram')]];
    for (const [title, text] of parts) { if (!text) continue; const det = el('details'); det.appendChild(el('summary', title)); det.appendChild(pre(text)); if (title === 'Console trước lúc lỗi') det.open = true; out.appendChild(det); }
  }

  /** Xem sức khoẻ trực tiếp: bảo board gửi mẫu dày hơn (debug op health.live, cần chủ trạm đã bật debug) rồi lấy từ server mỗi 5 giây. */
  function liveBlock(box, site, device, table, fmt) {
    const wrap = el('div'); box.appendChild(wrap);
    wrap.appendChild(el('h4', 'Xem trực tiếp'));
    const msg = el('p', 'Bấm Bắt đầu: board gửi mẫu sức khoẻ mỗi 15 giây trong 10 phút (cần chủ trạm đã bật debug từ xa).', 'help'); wrap.appendChild(msg);
    const go = el('button', 'Bắt đầu xem trực tiếp', 'fit'); go.type = 'button'; wrap.appendChild(go);
    const out = el('div'); wrap.appendChild(out);
    let timer = null, since = 0; const rows = [];
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } go.textContent = 'Bắt đầu xem trực tiếp'; };
    const draw = () => {
      out.textContent = '';
      out.appendChild(table(['Lúc', 'RAM trống', 'Khối liền', 'RAM thấp nhất', 'PSRAM trống', 'Flash', 'Stack dư', 'Task im', 'Nhiệt độ', 'CPU 0 · 1', 'Sóng', 'Rớt/giờ', 'Lỗi đọc', 'Chạy'],
        rows.slice(-12).reverse().map((r) => [new Date(r.at).toLocaleTimeString('vi-VN', { hour12: false }), fmt(r.s.hf, 'B'), fmt(r.s.hb, 'B'), fmt(r.s.hm, 'B'), fmt(r.s.pf, '%'), fmt(r.s.fu, '%'),
          `${fmt(r.s.sf, 'B')}${r.s.sn ? ` (${r.s.sn})` : ''}`, `${fmt(r.s.gp, '%')}${r.s.gn ? ` (${r.s.gn})` : ''}`, fmt(r.s.tc, '°C'), `${fmt(r.s.c0, '%')} · ${fmt(r.s.c1, '%')}`, r.s.sg == null ? '—' : `${r.s.lk || ''} ${r.s.sg} dBm`, fmt(r.s.dr, ''), fmt(r.s.me, '%'), r.s.up == null ? '—' : `${Math.round(r.s.up / 60)} phút`])));
    };
    const poll = async () => {
      try {
        const j = await core().api(`/api/admin/gateway-health-live?site=${encodeURIComponent(site)}&device=${encodeURIComponent(device)}&since=${since}`);
        for (const x of j.samples) { rows.push(x); since = Math.max(since, x.at); }
        if (j.samples.length) draw();
        if (!box.isConnected) stop();
      } catch (e) { msg.textContent = e.message; msg.classList.add('bad'); stop(); }
    };
    go.addEventListener('click', async () => {
      if (timer) { stop(); try { await core().api('/api/v1/radmin/debug', 'POST', { site, device, req: { Op: 'health.live', Sec: 0 } }); } catch { /* bỏ qua */ } return; }
      msg.classList.remove('bad'); msg.textContent = 'Đang yêu cầu board…';
      try { await core().api('/api/v1/radmin/debug', 'POST', { site, device, req: { Op: 'health.live', Sec: 15, Hold: 600 } }); }
      catch (e) { msg.textContent = `Không bật được: ${e.message} (board chưa chạy firmware có health.live, hoặc chủ trạm chưa bật debug).`; msg.classList.add('bad'); return; }
      msg.textContent = 'Đang nhận mẫu mỗi ~15 giây (đường 4G có thể chậm hơn).'; go.textContent = 'Dừng';
      timer = setInterval(poll, 5000); poll();
    });
  }

  /** Tab Kết nối, phần đầu: LỖI & LOG của board. Board tự báo khi vượt ngưỡng (kể cả lỗi xảy ra lúc offline: lưu trên board rồi gửi bù) kèm log để sửa. gatewayHealth.js */
  /** Bảng THÔNG SỐ HIỆN TẠI của board: mọi số đo health + mức (tốt / cảnh báo / nghiêm trọng), hiện sẵn — admin không phải mở chi tiết. */
  function nowTable(box, d, fmt) {
    const sn = d.snapshot;
    const head = el('h4', 'Thông số hiện tại'); box.appendChild(head);
    if (!sn) { box.appendChild(el('p', 'Chưa có số đo (board cần firmware mới để báo).', 'help')); return; }
    const st = new Map(d.state.map((x) => [x.kind, x]));
    const pct = (a, b) => (a != null && b ? ` · đã dùng ${Math.round(((b - a) / b) * 100)}%` : '');
    const v = (x, u) => fmt(x, u);
    const rows = [
      ['RAM trong trống', 'heap', `${v(sn.hf, 'B')}${sn.hm != null ? ` (thấp nhất ${v(sn.hm, 'B')})` : ''}`],
      ['Khối RAM liền lớn nhất', 'block', v(sn.hb, 'B')],
      ['PSRAM trống', 'psram', v(sn.pf, '%')],
      ['Flash (ổ đĩa LittleFS)', 'fs', sn.tk ? `còn ${sn.fk} KB / ${sn.tk} KB${pct(sn.fk, sn.tk)}` : v(sn.fu, '% đã dùng')],
      ['Bộ nhớ cấu hình (NVS)', 'nvs', v(sn.nv, '% đã dùng')],
      ['Tải CPU nhân 0', 'cpu0', v(sn.c0, '%')],
      ['Tải CPU nhân 1', 'cpu1', v(sn.c1, '%')],
      ['Stack dư ít nhất', 'stack', `${v(sn.sf, 'B')}${sn.sn ? ` (task ${sn.sn})` : ''}`],
      ['Task im lâu / hạn watchdog', 'gap', `${v(sn.gp, '%')}${sn.gn ? ` (task ${sn.gn})` : ''}${sn.go ? ` · chặn: ${sn.go}` : ''}`],
      ['Nhiệt độ chip', 'temp', v(sn.tc, '°C')],
      ['Sóng đường đang dùng', 'sig', sn.sg == null ? 'đường dây / chưa đo' : `${sn.lk || ''} ${sn.sg} dBm`],
      ['Rớt cloud trong 1 giờ', 'drops', v(sn.dr, 'lần')],
      ['Thiết bị không phản hồi', 'dev', st.get('dev') ? `${Math.round(st.get('dev').value)} thiết bị${st.get('dev').detail ? `: ${st.get('dev').detail}` : ''}` : '0'],
      ['Lỗi đọc thiết bị gián đoạn', 'mbe', `${v(sn.me, '%')}${st.get('mbe')?.detail ? ` (${st.get('mbe').detail})` : ''}`],
      ['Thiết bị đọc chậm nhất', 'mbl', `${v(sn.ml, 'ms')}${st.get('mbl')?.detail ? ` (${st.get('mbl').detail})` : ''}`],
      ['Chu kỳ đọc / chu kỳ đặt', 'load', v(sn.lo, '%')],
      ['Hàng đợi gửi đầy', 'queue', v(sn.qb, '%')],
      ['Đồng hồ chưa đồng bộ', 'time', v(sn.tu, 'phút')],
      ['Khởi động lại bất thường', 'crash', `${sn.cc ?? 0} lần${sn.rb ? ` · lần khởi động này: ${sn.rb}` : ''}`],
    ];
    const lvIcon = { ok: '✅ Tốt', warn: '⚠️ Cảnh báo', crit: '⛔ Nghiêm trọng' };
    const t = el('table', null, 'fd-drops'); const hr = el('tr');
    ['Chỉ số', 'Giá trị', 'Tình trạng'].forEach((h) => hr.appendChild(el('th', h))); t.appendChild(hr);
    for (const [label, kind, val] of rows) {
      const lv = st.get(kind)?.level || 'ok'; const row = el('tr');
      row.appendChild(el('td', label)); row.appendChild(el('td', val)); row.appendChild(el('td', lvIcon[lv] || lv));
      if (lv !== 'ok') row.style.fontWeight = '600';
      t.appendChild(row);
    }
    const wrap = el('div', null, 'fd-scroll'); wrap.appendChild(t); box.appendChild(wrap);
    if (sn.gt || sn.bk) {
      const extra = el('div');
      if (sn.gt) extra.appendChild(el('p', `3 task sát hạn watchdog nhất: ${sn.gt}`, 'help'));
      if (sn.bk) extra.appendChild(el('p', `Thao tác chặn dài nhất (cửa sổ đo): ${sn.bk}`, 'help'));
      box.appendChild(extra);
    }
    if (d.snapshotAt) box.appendChild(el('p', `Số đo lúc ${new Date(d.snapshotAt).toLocaleString('vi-VN', { hour12: false })}${sn.up != null ? ` · board chạy ${Math.round(sn.up / 60)} phút` : ''}`, 'help'));
  }

  async function healthPane(box, site, device) {
    const when = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { hour12: false }) : '—');
    const lv = { ok: 'Đã hết', warn: 'Cảnh báo', crit: 'Nghiêm trọng' };
    const fmt = (v, u) => (v == null ? '—' : u === 'B' ? (v >= 1024 ? `${(v / 1024).toFixed(1)} KB` : `${v} B`) : `${Math.round(v)}${u ? ` ${u}` : ''}`);
    const mins = (ms) => (ms < 90_000 ? 'ngay' : ms < 7_200_000 ? `trễ ${Math.round(ms / 60_000)} phút` : `trễ ${Math.round(ms / 3_600_000)} giờ`);
    const note = el('p', 'Đang tải…', 'help'); box.appendChild(el('h4', 'Lỗi & log của board')); box.appendChild(note);
    let d;
    try { d = await core().api(`/api/admin/gateway-health?site=${encodeURIComponent(site)}&device=${encodeURIComponent(device)}`); }
    catch (e) { note.textContent = e.message; note.classList.add('bad'); return; }
    const bad = d.state.filter((x) => x.level !== 'ok');
    note.textContent = `${d.online ? '🟢 Gateway đang trực tuyến.' : `🔴 Gateway đang offline${d.lastSeen ? ` (thấy lần cuối ${when(d.lastSeen)})` : ''} — lỗi xảy ra lúc này board vẫn lưu lại và gửi bù khi có mạng.`} ${bad.length ? `Đang có ${bad.length} lỗi chưa hết.` : 'Không có lỗi nào đang tồn tại.'}`;
    if (bad.length) note.classList.add(d.worst === 'crit' ? 'bad' : 'help');
    nowTable(box, d, fmt);
    const logBox = el('div');
    if (d.events.length) {
      const t = el('table', null, 'fd-drops'); const hr = el('tr');
      ['Xảy ra lúc', 'Lỗi', 'Mức', 'Gợi ý sửa', 'Báo về', ''].forEach((h) => hr.appendChild(el('th', h))); t.appendChild(hr);
      for (const r of d.events.slice(0, 30)) {
        const row = el('tr');
        [when(r.boardAt || r.at), `${r.label}${r.value != null ? ` (${fmt(r.value, r.unit)})` : ''}${r.detail ? ` — ${r.detail}` : ''}`, lv[r.level], r.advice || '', r.late ? mins(r.at - r.boardAt) : 'ngay'].forEach((v) => row.appendChild(el('td', v == null || v === '' ? '—' : String(v))));
        const c = el('td');
        if (r.hasDump) { const b = el('button', 'Xem log', 'fit'); b.type = 'button'; b.addEventListener('click', () => renderDump(logBox, site, device, r.ref, fmt)); c.appendChild(b); } else c.textContent = '—';
        row.appendChild(c); t.appendChild(row);
      }
      const wrap = el('div', null, 'fd-scroll'); wrap.appendChild(t); box.appendChild(wrap); box.appendChild(logBox);
    } else box.appendChild(el('p', 'Chưa có lỗi nào được board báo (board cần firmware từ mcu-0.7.11 để báo + gửi log).', 'help'));
    const more = el('details'); more.appendChild(el('summary', 'Chi tiết kỹ thuật (tổng hợp theo ngày, xem trực tiếp)')); box.appendChild(more);
    const table = (head, rows) => {
      const t = el('table', null, 'fd-drops'); const tr = el('tr'); head.forEach((h) => tr.appendChild(el('th', h))); t.appendChild(tr);
      for (const r of rows) { const row = el('tr'); r.forEach((v) => row.appendChild(el('td', v == null || v === '' ? '—' : String(v)))); t.appendChild(row); }
      const wrap = el('div', null, 'fd-scroll'); wrap.appendChild(t); return wrap;
    };
    if (d.daily.length) {
      more.appendChild(el('h4', 'Tổng hợp mỗi ngày (trung bình · min · max)'));
      const cols = [['heap', 'RAM trong trống', 'B'], ['block', 'Khối liền lớn nhất', 'B'], ['psram', 'PSRAM trống', '%'], ['fs', 'Flash đã dùng', '%'], ['stack', 'Stack dư ít nhất', 'B'], ['gap', 'Task im / hạn', '%'], ['temp', 'Nhiệt độ', '°C'], ['cpu0', 'CPU nhân 0', '%'], ['cpu1', 'CPU nhân 1', '%'], ['lat', 'Đọc thiết bị (chậm nhất)', 'ms'], ['load', 'Chu kỳ đọc / đặt', '%']];
      more.appendChild(table(['Ngày', ...cols.map((c) => c[1]), 'Firmware'], d.daily.map((r) => [r.day, ...cols.map(([k, , u]) => (r.agg?.[k] ? r.agg[k].map((v) => fmt(v, u)).join(' · ') : '—')), r.fw])));
    }
    liveBlock(more, site, device, table, fmt);
  }

  /** Tab Kết nối: lý do rớt do board báo khi nối lại (firmware có fwq q:"dc") + các lần server thấy mất kết nối (mọi gateway). docs/KEEPALIVE.md */
  async function dropsPane(box, site, device) {
    const when = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { hour12: false }) : '—');
    const secs = (s) => (s == null ? '—' : s < 120 ? `${Math.round(s)} s` : s < 7200 ? `${Math.round(s / 60)} phút` : `${Math.round(s / 3600)} giờ`);
    const note = el('p', 'Đang tải…', 'help'); box.appendChild(note);
    let d;
    try { d = await core().api(`/api/admin/gateway-drops?site=${encodeURIComponent(site)}&device=${encodeURIComponent(device)}`); }
    catch (e) { note.textContent = e.message; note.classList.add('bad'); return; }
    note.textContent = 'Board lưu lần rớt và lỗi kèm giờ xảy ra, có mạng lại thì gửi lên (firmware từ bản có lưu tạm). "Im trước khi đứt" lâu (gần 100 s) = có chặng đóng đường im → xem docs/KEEPALIVE.md.';
    const table = (head, rows) => {
      const t = el('table', null, 'fd-drops'); const tr = el('tr'); head.forEach((h) => tr.appendChild(el('th', h))); t.appendChild(tr);
      for (const r of rows) { const row = el('tr'); r.forEach((v) => row.appendChild(el('td', v == null || v === '' ? '—' : String(v)))); t.appendChild(row); }
      const wrap = el('div', null, 'fd-scroll'); wrap.appendChild(t); return wrap;
    };
    box.appendChild(el('h4', 'Board báo lý do'));
    if (!d.drops.length) box.appendChild(el('p', 'Chưa có báo cáo nào (board chưa chạy firmware có báo lý do, hoặc chưa rớt lần nào).', 'help'));
    else box.appendChild(table(['Lúc xảy ra', 'Mất', 'Lý do', 'Chi tiết', 'Đã nối', 'Im trước khi đứt', 'Nối hỏng', 'Đường'],
      d.drops.map((r) => [when(r.downAt || r.at), r.offMs == null ? '' : r.cause === 'boot' ? `${secs(r.offMs / 1000)} từ lúc bật` : secs(r.offMs / 1000), r.label,
        r.detail, r.cause === 'boot' ? '' : secs(r.upS), r.rxIdleS == null ? '' : `nhận ${secs(r.rxIdleS)} · gửi ${secs(r.txIdleS)}`,
        r.tries && (r.cause === 'err' || r.cause.startsWith('ota_') || r.cause === 'safe_mode') ? `lặp ${r.tries} lần` : r.tries ? `${r.tries} lần${r.lastErr ? ` — ${r.lastErr}` : ''}` : '', r.via])));
    box.appendChild(el('h4', 'Server thấy mất kết nối'));
    if (!d.offline.length) box.appendChild(el('p', 'Không có lần nào gần đây.', 'help'));
    else box.appendChild(table(['Lúc', 'Kéo dài', 'Cảnh báo'], d.offline.map((r) => [when(r.at), r.reason === 'back_online' && r.closedAt ? secs((r.closedAt - r.at) / 1000) : r.state === 'open' ? 'đang mất' : 'quá ngưỡng báo',
      r.state === 'done' ? 'đã gửi' : r.state === 'open' ? 'đang chờ' : 'không gửi (có lại sớm)'])));
  }

  /** Khoá / mở khoá đúng máy đang gắn với gateway này (theo mã phần cứng — hwBlock.js). */
  function lockPane(box, card, done) {
    const w = card.who;
    if (!w.hw) { box.appendChild(el('p', 'Gateway này chưa kích hoạt máy nào (chưa có mã phần cứng) nên không có gì để khoá.', 'help')); return; }
    const note = el('p', null, 'fd-note');
    box.appendChild(el('p', w.locked ? `Máy ${w.hw} đang bị khoá. Mở khoá khi đã xác minh với chủ gateway.` : `Khoá máy ${w.hw} khi khách báo mất: máy ngừng hoạt động, không đăng ký / cài đặt lại được cho tới khi mở khoá.`, 'help'));
    const reason = el('input'); reason.placeholder = 'Lý do (vd. khách báo mất, số phiếu)'; reason.autocomplete = 'off'; reason.maxLength = 200;
    const go = el('button', w.locked ? 'Mở khoá thiết bị này' : 'Khoá thiết bị này', w.locked ? 'fit' : 'danger fit'); go.type = 'button';
    go.addEventListener('click', async () => {
      const q = w.locked ? `Mở khoá thiết bị ${w.hw}? Board nhận lệnh mở khoá và hoạt động lại.` : `Khoá thiết bị ${w.hw}?`;
      if (!await window.IosUI.confirm(`${q}\n\n${window.AdminWho.line(card.who)}`)) return;
      go.disabled = true;
      try {
        if (w.locked) await core().api(`/api/admin/hw-blocks/${encodeURIComponent(w.hw)}`, 'DELETE');
        else await core().api('/api/admin/hw-blocks', 'POST', { hw: w.hw, reason: reason.value.trim() });
        core().msg(w.locked ? 'Đã mở khoá thiết bị.' : 'Đã khoá thiết bị.', 'ok');
        await done();
      } catch (e) { note.textContent = e.message; note.classList.add('bad'); go.disabled = false; }
    });
    if (!w.locked) box.appendChild(reason);
    box.append(go, note);
  }

  function bind() {
    $('#fd-q')?.addEventListener('input', debounce(() => search().catch((e) => core().msg(e.message, 'err'))));
    const res = $('#fd-res'); if (!res) return;
    res.addEventListener('click', async (e) => {
      const go = e.target.closest('a[data-go]');
      if (go) {
        e.preventDefault();
        if (window.__admGo) window.__admGo('admin.html?view=gateways', go.getAttribute('href')); else location.href = go.getAttribute('href');
        return;
      }
      const head = e.target.closest('.fd-sum');
      if (head && !e.target.closest('button,a,input,select')) { const card = head.closest('.fd-card'); toggle(card, !card.classList.contains('open')); return; }
      const b = e.target.closest('button[data-act]'); const card = e.target.closest('.fd-card'); if (!b || !card) return;
      b.closest('details')?.removeAttribute('open');
      b.disabled = true; status(card, 'Đang xử lý…');
      try {
        const r = await act(card, b.dataset.act);
        if (r === 'saved') { if ($('.fd-st', card).textContent === 'Đang xử lý…') await reopen(card, 'Đã lưu.'); }
        else if (r.startsWith('refresh:')) { await search(); core().msg(r.slice(8), 'ok'); }
        else if (r === 'keep') status(card, '');
        else await reopen(card, r);
      } catch (er) { status(card, er.message, true); } finally { b.disabled = false; }
    });
    res.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('fd-sum')) { e.preventDefault(); const card = e.target.closest('.fd-card'); toggle(card, !card.classList.contains('open')); } });
    // đổi kiểu giao diện: phải gõ lại tên tài khoản chủ gateway để xác nhận (chống chọn nhầm)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();

  window.AdminFind = { open() { if (wanted) $('#fd-q').value = wanted.replace('/', ' '); else if (wantedUser) $('#fd-q').value = params.get('q') || ''; search().catch((e) => core().msg(e.message, 'err')); $('#fd-q')?.focus(); } };
})();
