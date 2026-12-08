'use strict';
/* Trang quản trị: thêm user, đổi vai trò, đổi site/thiết bị, khoá, đăng xuất mọi máy, xoá. Chỉ role admin. */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch {}
  // Mở qua đường hầm SSH (ADMIN_SSH_LOGIN=true trên server): server tự cấp phiên admin, không cần đăng nhập.
  // Từ Internet endpoint này luôn trả 404 nên rơi về màn đăng nhập như cũ.
  if (!session?.token ) {
    fetch('/api/admin/local-session', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (j?.token) { localStorage.setItem('session', JSON.stringify({ token: j.token, apiBase: location.origin })); location.reload(); }
      else location.replace('admin-login.html');
    }).catch(() => location.replace('admin-login.html'));
    return;
  }
  const base = session.apiBase || location.origin;

  const ERR = {
    bad_hw: 'Mã phần cứng phải đúng 20 ký tự (chữ hoa và số, không có I, L, O, U).',
    invalid_solution: 'Giải pháp không có trong danh sách.',
    confirm_mismatch: 'Tên xác nhận không khớp — chưa đổi kiểu giao diện. Kiểm tra lại đúng gateway rồi gõ lại tên tài khoản.',
    invalid_id: 'Mã mục: chữ thường/số/gạch dưới, bắt đầu bằng chữ, tối đa 24 ký tự (không dùng “basic”).',
    invalid_folder: 'Thư mục này chưa có trên server (cần solutions/<tên>/webapp/ — chạy sync-solutions.ps1).',
    invalid_title: 'Tên hiển thị 1–60 ký tự, không chứa < >.',
    exists: 'Mã mục đã tồn tại.',
    in_use: 'Còn gateway đang dùng mục này — đổi gateway sang giải pháp khác trước.',
    forbidden: 'Bạn không có quyền quản trị.',
    unauthorized: 'Phiên hết hạn, đăng nhập lại.',
    session_revoked: 'Phiên đã bị thu hồi, đăng nhập lại.',
    account_disabled: 'Tài khoản đã bị khoá.',
    invalid_username: 'Tên đăng nhập 3–48 ký tự (chữ, số, _).',
    invalid_role: 'Vai trò không hợp lệ.',
    username_in_use: 'Tên đăng nhập đã có tài khoản.',
    invalid_site_or_device: 'Nhà máy/thiết bị chỉ gồm chữ, số, "_" và "-" (tối đa 48 ký tự).',
    last_admin: 'Không thể hạ quyền/khoá/xoá admin cuối cùng (hoặc chính bạn).',
    user_not_found: 'Không tìm thấy người dùng.',
    rate_limited: 'Thao tác quá nhanh, chờ một chút.',
    step_up_required: 'Cần xác nhận bằng vân tay / Authenticator.',
    reauth_required: 'Hãy đăng xuất rồi đăng nhập lại trước khi thao tác quản trị.',
    admin_not_allowlisted: 'Tên đăng nhập không nằm trong ADMIN_USERNAMES.',
    claim_root_private_key_missing: 'Thiếu CLAIM_ROOT_PRIVATE_KEY trên server.',
    claim_root_public_key_missing: 'Thiếu CLAIM_ROOT_PUBLIC_KEY trên server.',
    claim_secret_unavailable: 'Không lấy lại được QR (thiết bị cũ). Hãy phát hành lại tem.',
    device_already_claimed: 'Thiết bị đã có người dùng gắn. Phát hành lại sẽ cần huỷ liên kết.',
    not_found: 'Không tìm thấy thiết bị.',
  };

  let lastQr = null;

  function msg(text, cls) { const m = $('#msg'); m.textContent = text || ''; m.className = cls || ''; }

  function kitText(bundle) {
    const g = bundle?.gateway;
    if (!g) return '';
    return JSON.stringify({
      enroll: g.enroll?.url,
      body: g.enrollBody || { qr: bundle.qr },
      mqtt: { host: g.mqtt?.host, port: g.mqtt?.port, username: g.mqtt?.username, tls: true },
      topics: g.topics,
      pack: g.pack,
      payloadExample: g.payloadExample,
    }, null, 2);
  }

  async function api(path, method = 'GET', body, retried) {
    let ctlTok = null;
    try { ctlTok = JSON.parse(localStorage.getItem('ctl'))?.token; } catch {}
    const r = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, ...(ctlTok ? { 'X-Control-Token': ctlTok } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    // thao tác ghi của admin cần xác nhận lại bằng vân tay / Authenticator
    if (r.status === 401 && data.error === 'step_up_required' && !retried && window.Ctl) {
      try { localStorage.removeItem('ctl'); } catch {}
      if (await window.Ctl.unlock(data)) return api(path, method, body, true);
    }
    if (r.ok && Array.isArray(data.capacityWarnings) && data.capacityWarnings.length) await window.IosUI.alert('⚠ Cảnh báo năng lực server:\n\n' + data.capacityWarnings.join('\n\n'));
    if (!r.ok) throw new Error(ERR[data.error] || (window.ErrText ? window.ErrText(data.error, r.status) : (data.error || `Lỗi ${r.status}`)));
    return data;
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* Một trang, nhiều chế độ: ?view=users (Khách hàng, mặc định) · gateways · sys / sec / db (trang Hệ thống nhúng vào). */
  const params = new URLSearchParams(location.search);
  const VIEWS = ['users', 'gateways', 'sys', 'sec', 'db'];
  const view = VIEWS.includes(params.get('view')) ? params.get('view') : 'users';
  const pane = view === 'users' || view === 'gateways' ? 'find' : view;
  let solTimer = null;
  function showView() {
    document.body.classList.add(`view-${view}`);
    document.querySelectorAll('.adm-pane').forEach((p) => { p.hidden = p.dataset.at !== pane; });
    const title = { users: 'Khách hàng', gateways: 'Gateway', sys: 'Sức chứa, cảnh báo, giải pháp', sec: 'An ninh', db: 'Cơ sở dữ liệu' }[view];
    $('.top h1').textContent = title; document.title = `${title} — Quản trị PLC`;
    if (pane === 'find') window.AdminFind?.open();
    if (view === 'db') window.AdminDb?.open();
    if (view === 'sys') {
      loadCapacity().catch(() => {}); window.AdminLicense?.load();   // công tắc cảnh báo + giấy phép (admin-license.js)
      loadSolutions().catch((e) => msg(e.message, 'err')); solTimer = setInterval(() => { if (!document.hidden && window.innerHeight) loadSolutions().catch(() => {}); }, 20000);   // thư mục mới chép lên server tự vào ô chọn
      setInterval(() => { if (!document.hidden && window.innerHeight) loadCapacity().catch(() => {}); }, 60000);
    }
    if (view === 'sec') { loadDup().catch(() => {}); loadHwBlocks().catch(() => {}); }
  }

  function fmtTs(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleString('vi-VN'); } catch { return String(ts); }
  }

  /* nhận diện giải pháp: icon (bộ icon chung, metric-icons.js) + màu chủ đề — gateway nào dùng giải pháp nào nhìn là biết */
  const solIc = (icon) => (window.PlcQIcons ? window.PlcQIcons.svg(window.PlcQIcons.has(icon) ? icon : 'grid') : '');
  const solColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '');
  const solChip = (title, icon, color) => `<span class="sol-chip"${solColor(color) ? ` style="--c:${solColor(color)}"` : ''}><i>${solIc(icon || 'grid')}</i>${esc(title || 'Cơ bản')}</span>`;
  const solBadge = (icon, color) => `<span class="sol-badge"${solColor(color) ? ` style="--c:${solColor(color)}"` : ''}>${solIc(icon || 'grid')}</span>`;

  async function showQr(bundle) {
    lastQr = bundle;
    const title = bundle.label || `${bundle.site}/${bundle.device}`;
    $('#qr-title').textContent = title;
    const gw = bundle.gateway;
    $('#qr-meta').textContent = `${bundle.site} / ${bundle.device}`
      + `${bundle.profile ? ` · ${bundle.profile}` : ''}${bundle.note ? ` — ${bundle.note}` : ''}`
      + (gw?.topicBase ? ` · MQTT ${gw.topicBase}` : '')
      + (gw?.seed?.length ? ` · ${gw.seed.length} device con` : '');
    $('#qr-url').textContent = bundle.loginUrl || bundle.qr;
    const gwEl = $('#qr-gateway');
    if (gwEl) {
      const text = kitText(bundle);
      if (text) {
        gwEl.style.display = 'block';
        gwEl.textContent = text;
      } else {
        gwEl.style.display = 'none';
        gwEl.textContent = '';
      }
    }
    const host = $('#qr-canvas');
    host.innerHTML = '';
    const canvas = document.createElement('canvas');
    host.appendChild(canvas);
    const text = bundle.loginUrl || bundle.qr;
    if (window.QRCode?.toCanvas) {
      await window.QRCode.toCanvas(canvas, text, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
    } else {
      host.innerHTML = `<p class="help">Không tải được thư viện QR. Link: <code>${esc(text)}</code></p>`;
    }
    $('#qr-modal').classList.add('on');
  }

  function closeQr() { $('#qr-modal').classList.remove('on'); }

  // ---- Khoá thiết bị mất trộm theo mã phần cứng (server: hwBlock.js)
  const REPORT_STATE = { pending: 'chờ duyệt', approved: 'đã duyệt', rejected: 'đã từ chối', cancelled: 'chủ đã huỷ', released: 'đã mở khoá' };
  async function loadHwReports() {
    const el = $('#hwr-list'); if (!el) return;
    const r = await api('/api/admin/hw-reports');
    el.innerHTML = r.reports.length ? r.reports.slice(0, 30).map((x) => `
      <div class="row" data-pick${x.status === 'pending' ? ` data-who-gw="${esc(`${x.site}/${x.device}`)}"` : ' data-who-none'} style="justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--line,#333);padding:6px 0;gap:8px">
        <div><b>#${x.id}</b> <span style="font-family:monospace">${esc(x.hw)}</span> — ${esc(x.site)}/${esc(x.device)} · tài khoản #${x.userId}
          <b>${esc(REPORT_STATE[x.status] || x.status)}</b>
          <div class="help">${esc(x.reason || '(không ghi lý do)')} · báo lúc ${new Date(x.createdAt).toLocaleString('vi-VN')}${x.decidedAt ? ` · xử lý lúc ${new Date(x.decidedAt).toLocaleString('vi-VN')}` : ''}${x.note ? ` · ghi chú: ${esc(x.note)}` : ''}</div></div>
        ${x.status === 'pending' ? `<span class="who-hint">Bấm để xem thông tin và xử lý ▸</span><div class="who-acts" data-user="${x.userId}"><button class="danger fit" data-rep="approve" data-id="${x.id}">Duyệt (giữ khoá)</button><button class="fit" data-rep="reject" data-id="${x.id}">Từ chối (mở khoá)</button></div>` : ''}
      </div>`).join('') : '<p class="help">Chưa có báo cáo mất nào.</p>';
    window.AdminWho.pickList(el, (row) => {   // thêm thẻ của người báo mất, dưới thẻ gateway
      const acts = row.querySelector('.who-acts'); if (!acts) return;
      const box = document.createElement('div'); row.querySelector('.who-host').after(box); box.className = 'who-host'; box.style.flexBasis = '100%';
      window.AdminWho.user(box, { id: acts.dataset.user });
    });
    el.querySelectorAll('[data-rep]').forEach((btn) => btn.addEventListener('click', async () => {
      const approve = btn.dataset.rep === 'approve';
      const id0 = window.AdminWho.line(btn.closest('[data-pick]')?.who);
      const note = await window.IosUI.prompt(`${approve ? 'Ghi chú duyệt (đã xác minh thế nào?):' : 'Lý do từ chối (vd. khách đã tìm thấy máy):'}\n\n${id0}`, '');
      if (note === null) return;
      try { await api(`/api/admin/hw-reports/${btn.dataset.id}/${btn.dataset.rep}`, 'POST', { note }); msg(approve ? 'Đã duyệt: máy tiếp tục bị khoá.' : 'Đã từ chối: máy được mở khoá.'); await loadHwBlocks(); } catch (e) { msg(e.message, 'err'); }
    }));
  }
  async function loadHwBlocks() {
    const el = $('#hwb-list'); if (!el) return;
    loadHwReports().catch(() => {});
    const r = await api('/api/admin/hw-blocks');
    el.innerHTML = r.blocks.length ? r.blocks.map((b) => `
      <div class="row" data-pick data-who-hw="${esc(b.hw)}" style="justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--line,#333);padding:6px 0;gap:8px">
        <div><b style="font-family:monospace">${esc(b.hw)}</b> — ${esc(b.reason || '(không ghi lý do)')}
          <div class="help">khoá lúc ${new Date(b.blockedAt).toLocaleString('vi-VN')} · ${b.devices.length ? b.devices.map((d) => esc(`${d.site}/${d.device}`)).join(', ') : 'chưa gắn tem nào'}</div></div>
        <span class="who-hint">Bấm để xem thông tin và mở khoá ▸</span><div class="who-acts"><button class="fit" data-unblock="${esc(b.hw)}">Mở khoá</button></div>
      </div>`).join('') : '<p class="help">Chưa khoá thiết bị nào.</p>';
    window.AdminWho.pickList(el);
    el.querySelectorAll('[data-unblock]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!await window.IosUI.confirm(`Mở khoá thiết bị ${btn.dataset.unblock}? Board nhận lệnh mở khoá và hoạt động lại.\n\n${window.AdminWho.line(btn.closest('[data-pick]')?.who)}`)) return;
      try { await api(`/api/admin/hw-blocks/${encodeURIComponent(btn.dataset.unblock)}`, 'DELETE'); msg('Đã mở khoá thiết bị.'); await loadHwBlocks(); } catch (e) { msg(e.message, 'err'); }
    }));
  }
  /* Khoá mới: kiểm tra mã → xem đúng thiết bị rồi mới có nút Khoá. Sửa mã là phải kiểm tra lại. */
  let hwWho = null;
  const hwReset = () => { hwWho = null; $('#hwb-go').hidden = true; window.AdminWho.clear($('#hwb-who')); };
  $('#hwb-hw')?.addEventListener('input', hwReset);
  $('#hwb-check')?.addEventListener('click', async () => {
    hwReset();
    const hw = $('#hwb-hw').value.trim().toUpperCase().replace(/[\s-]/g, '');
    if (!/^[0-9A-HJKMNP-TV-Z]{20}$/.test(hw)) return msg(ERR.bad_hw, 'err');
    msg('');
    hwWho = await window.AdminWho.gateway($('#hwb-who'), { hw });
    $('#hwb-go').hidden = !hwWho;
    return undefined;
  });
  $('#hwb-go')?.addEventListener('click', async () => {
    const hw = $('#hwb-hw').value.trim(), reason = $('#hwb-reason').value.trim();
    if (!hwWho || !hw) return msg('Bấm Kiểm tra mã trước.', 'err');
    if (!await window.IosUI.confirm(`Khoá thiết bị ${hwWho.hw}?\n\nMáy ngừng hoạt động và không đăng ký / cài đặt lại được cho tới khi mở khoá.\n\n${window.AdminWho.line(hwWho)}`)) return;
    try {
      const r = await api('/api/admin/hw-blocks', 'POST', { hw: hwWho.hw, reason });
      msg(r.devices.length ? `Đã khoá ${r.hw} — gửi lệnh khoá tới ${r.devices.map((d) => `${d.site}/${d.device}`).join(', ')}.` : `Đã khoá ${r.hw} (chưa gắn tem nào — máy bị chặn khi đăng ký).`);
      $('#hwb-hw').value = ''; $('#hwb-reason').value = ''; hwReset();
      await loadHwBlocks();
    } catch (e) { msg(e.message, 'err'); }
  });

  async function loadDup() {
    const panel = $('#dup-panel');
    if (!panel) return;
    try {
      const j = await api('/api/admin/duplicate-suspects');
      const items = j.items || [];
      panel.hidden = !items.length;
      $('#dup-list').innerHTML = items.map((i) => `<div class="hw"><div><small>${esc(fmtTs(i.ts))}</small><br>${esc(i.detail || '')}</div></div>`).join('');
    } catch { panel.hidden = true; }
  }

  async function loadCapacity() {
    const c = await api('/api/admin/vps-capacity');
    const gb0 = (mb) => (mb / 1024).toFixed(1);
    const col = { ok: '#16a34a', warn: '#d97706', crit: '#dc2626' }[c.level] || '#64748b';
    const stt = $('#adm-status'); if (stt) stt.innerHTML = `${c.disk ? `Đĩa VPS dùng <b>${c.disk.usedPct}%</b> (${c.disk.freeGb} GB trống)` : ''} · DB <b>${gb0(c.db.mb)} GB</b> · <b>${c.widgets}</b> widget · tình trạng <b style="color:${col}">${{ ok: 'Ổn', warn: 'Chú ý', crit: 'Nguy cấp' }[c.level] || c.level}</b>`;
    const b = $('#cap-badge'); b.textContent = { ok: 'Ổn', warn: 'Chú ý', crit: 'Nguy cấp' }[c.level] || c.level; b.style.cssText = `background:${col};color:#fff`;
    $('#cap-alerts').innerHTML = c.alerts.map((a) => `<p style="margin:6px 0;padding:8px 10px;border-radius:8px;border:1px solid ${col};color:${col}">⚠ ${esc(a)}</p>`).join('');
    const gb = (mb) => (mb / 1024).toFixed(1);
    const bar = (pct, label) => `<div style="margin:6px 0"><div style="display:flex;justify-content:space-between"><span>${esc(label)}</span><b>${pct}%</b></div><div style="height:8px;border-radius:4px;background:var(--line,#e5e7eb)"><div style="height:8px;border-radius:4px;width:${Math.min(100, pct)}%;background:${pct >= c.thresholds.crit ? '#dc2626' : pct >= c.thresholds.warn ? '#d97706' : '#16a34a'}"></div></div></div>`;
    $('#cap-body').innerHTML =
      (c.disk ? bar(c.disk.usedPct, `Đĩa thật: ${c.disk.freeGb} GB trống / ${c.disk.totalGb} GB`) : '')
      + bar(c.db.pctOfUsable, `Cơ sở dữ liệu: ${gb(c.db.mb)} GB / ${c.usableGb} GB dùng được`)
      + bar(c.projected.pctOfUsable, `Đĩa dự kiến khi các gói đầy thời gian lưu: ${gb(c.projected.mb)} GB`)
      + `<p style="margin:8px 0">Tổng <b>${c.widgets}</b> widget (cảnh báo ${c.thresholds.wWarn}, mốc chuyển VPS ${c.thresholds.wMax}) · sao lưu trên VPS ${gb(c.backupsMb)} GB`
      + (c.growthMbPerDay != null ? ` · DB tăng ~${c.growthMbPerDay} MB/ngày${c.daysLeft != null ? `, còn ~${c.daysLeft} ngày đến khi đầy` : ''}` : ' · chưa đủ dữ liệu để ước tốc độ tăng (cần ≥ 2 ngày)')
      + ` · RAM app ${c.mem.rssMb} MB${c.mem.limitMb ? ` / giới hạn ${c.mem.limitMb} MB` : ''}</p>`
      + `<table style="width:100%;border-collapse:collapse"><tr><th align="left">Gói</th><th align="right">Người dùng</th><th align="right">Widget</th><th align="right">MB/widget</th><th align="right">Đĩa dự kiến</th></tr>`
      + c.plans.map((p) => `<tr><td>${esc(p.label)}</td><td align="right">${p.users}</td><td align="right">${p.widgets}</td><td align="right">${p.mbPerWidget}</td><td align="right">${gb(p.projectedMb)} GB</td></tr>`).join('') + '</table>'
      + `<p class="help" style="margin:8px 0 0">Đĩa dùng được lấy từ <code>PRICING_DISK_USABLE_GB</code> (đặt theo VPS thật). Ngưỡng: <code>CAP_WARN_PCT</code>, <code>CAP_CRIT_PCT</code>, <code>CAP_WIDGETS_WARN</code>, <code>CAP_WIDGETS_MAX</code>.</p>`;
  }

  /* ---------- Giải pháp: mục trong ô chọn ↔ thư mục webapp ---------- */
  let solView = { items: [], folders: [] };
  async function loadSolutions() {
    solView = await api('/api/admin/solutions');
    const pt = (p) => `Webapp ${p?.webapp ? '✓' : '—'} · Gateway ${p?.gateway ? '✓' : '—'}`;
    const ptc = (p) => `<span class="sol-parts"><span class="${p?.webapp ? '' : 'no'}">Webapp</span><span class="${p?.gateway ? '' : 'no'}">Gateway</span></span>`;
    const fo = (sel) => solView.folders.map((f) => `<option value="${esc(f.folder)}"${f.folder === sel ? ' selected' : ''}>${esc(f.folder)} — ${esc(f.title)} (${pt(f.parts)})</option>`).join('');
    $('#sol-list').innerHTML = `<div class="u" style="padding:8px 0;border-bottom:1px solid var(--line)"><div class="sol-head">${solBadge('grid', '')}<div><b>Cơ bản</b> <span class="help">(mã <code>basic</code> — luôn có, thư mục <code>webapp/</code>) ${solView.default === 'basic' ? '· mặc định' : ''}</span></div></div></div>`
      + solView.items.map((it) => `<div class="u sol" data-id="${esc(it.id)}" style="padding:8px 0;border-bottom:1px solid var(--line);display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));align-items:center">
        <div class="sol-head">${solBadge(it.icon, it.themeColor)}<div style="min-width:0"><b>${esc(it.id)}</b>${solView.default === it.id ? ' <span class="tag">mặc định</span>' : ''}<div class="help" style="margin:0">${it.users} gateway${it.missing ? ' · <b style="color:#c0392b">thiếu thư mục</b>' : (it.version ? ' · v' + esc(it.version) : '') + ptc(it.parts)}</div></div></div>
        <input data-f="title" value="${esc(it.title)}" maxlength="60" title="Tên hiển thị trong ô chọn">
        <select data-f="folder" title="Thư mục webapp">${fo(it.folder)}${it.missing ? `<option value="${esc(it.folder)}" selected>${esc(it.folder)} (mất)</option>` : ''}</select>
        <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-f="enabled"${it.enabled ? ' checked' : ''}> hiện trong ô chọn</label>
        <button data-sa="del" class="danger" style="width:auto;justify-self:end;padding:8px 16px">Xoá</button></div>`).join('');
    $('#sol-folder').innerHTML = fo('');
    const ig = (solView.ignored || []).map((f) => `${f.folder} (${f.reason})`);
    $('#sol-hint').textContent = (solView.folders.length ? 'Thư mục có dấu nhận diện (solution.json: "kind": "plciot-solution") tự có mục (mã = tên thư mục); webapp/ và gateway/ là hai thư mục riêng — thiếu phần nào thì mục không hiện ở ô chọn tương ứng. Danh sách tự cập nhật. “Thêm” chỉ để tạo thêm mục tên khác trỏ cùng thư mục.' : 'Chưa có thư mục giải pháp nào trong solutions/ trên server.') + (ig.length ? ` Bị bỏ qua: ${ig.join('; ')}.` : '');
  }
  $('#sol-add')?.addEventListener('click', () => {
    const id = $('#sol-id').value.trim(); const folder = $('#sol-folder').value;
    run(async () => { await api('/api/admin/solutions', 'POST', { id, title: $('#sol-title').value.trim() || id, folder }); $('#sol-id').value = ''; $('#sol-title').value = ''; await loadSolutions(); }, 'Đã thêm mục vào ô chọn.');
  });
  $('#sol-list')?.addEventListener('change', (e) => {
    const row = e.target.closest('.sol'); const f = e.target.dataset.f; if (!row || !f) return;
    const val = f === 'enabled' ? e.target.checked : e.target.value.trim();
    run(async () => { await api(`/api/admin/solutions/${encodeURIComponent(row.dataset.id)}`, 'PATCH', { [f]: val }); await loadSolutions(); }, 'Đã lưu.');
  });
  $('#sol-list')?.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-sa="del"]'); const row = e.target.closest('.sol'); if (!b || !row) return;
    if (!await window.IosUI.confirm(`Xoá mục “${row.dataset.id}” khỏi ô chọn? (không xoá thư mục webapp)`)) return;
    run(async () => { await api(`/api/admin/solutions/${encodeURIComponent(row.dataset.id)}`, 'DELETE'); await loadSolutions(); }, 'Đã xoá mục.');
  });

  async function run(fn, okText) {
    msg('');
    try { await fn(); msg(okText, 'ok'); } catch (e) { msg(e.message, 'err'); }
  }
  window.AdminCore = { api, msg, esc, run, showQr, fmtTs };   // cho admin-find.js (tab Tìm kiếm)

  $('#qr-close').onclick = closeQr;
  $('#qr-modal').addEventListener('click', (e) => { if (e.target === $('#qr-modal')) closeQr(); });
  $('#qr-print').onclick = () => window.print();
  $('#qr-copy').onclick = async () => {
    const t = lastQr?.loginUrl || lastQr?.qr || '';
    try {
      await navigator.clipboard.writeText(t);
      msg('Đã sao chép link claim.', 'ok');
    } catch {
      msg('Không sao chép được — chọn và copy thủ công.', 'err');
    }
  };
  // chờ các tệp sau (admin-find.js, admin-db.js…) nạp xong rồi mới mở đúng chế độ
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showView); else showView();
})();
