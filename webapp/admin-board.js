'use strict';
/**
 * Trang quản trị: cài đặt board Waveshare TỪ XA (thay GatewayAdmin → 📱 Cài đặt hiện trường, 📚 Thiết bị mẫu, cấu hình đầy đủ).
 * Gọi API LAN của board qua relay: POST /api/v1/radmin/rpc (cloud/app/src/remoteAdmin.js — phiên admin web, ghi phải reauth,
 * chủ trạm phải bật "Hỗ trợ từ xa"). Cùng /api/m/* với trang điện thoại tại chỗ. Ghi thử / bật-tắt DO / hoàn tất / gắn tài khoản: CHỈ tại chỗ.
 * Tài liệu: docs/ADMIN-WEB-LOGIC.md, docs/MOBILE-SETUP.md.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '');
  const full = (v) => {
    if (Number.isInteger(v)) return String(v);
    const digits = String(v).replace(/e.*$/, '').replace(/[-.]/g, '').replace(/^0+/, '').length;
    const f32 = digits >= 9 && Math.abs(Math.fround(v) - v) <= Math.abs(v) * 6e-9;
    return String(Number(v.toPrecision(f32 ? 7 : 12)));
  };
  const fmt = (v) => (typeof v === 'number' ? full(v) : v);
  const ERR = {
    radmin_not_allowed: 'Chủ trạm chưa bật "Hỗ trợ từ xa" cho gateway này.', gateway_not_found: 'Không tìm thấy gateway.', radmin_route_blocked: 'Thao tác này chỉ làm được tại chỗ.',
    step_up_required: 'Cần xác nhận lại (vân tay / Authenticator) rồi thử lại.', unauthorized: 'Phiên hết hạn, đăng nhập lại.', rate_limited: 'Thao tác quá nhanh, chờ một chút.',
    rev_conflict: 'Có người vừa sửa cấu hình — đã tải lại, hãy làm lại.', mqtt_unavailable: 'Chưa gửi được tới board (MQTT).', template_invalid: 'Mẫu chưa hợp lệ',
  };
  const ICONS = [['bulb', 'Đèn'], ['pump', 'Bơm'], ['valve', 'Van'], ['fan', 'Quạt'], ['motor', 'Động cơ'], ['alarm', 'Còi'], ['door', 'Cửa'], ['do', 'Khác']];
  let gws = []; let cur = null; let S = null; let CAT = null; let TAB = 'rs'; let timer = null; let sheetOpen = false; let REV = -1;
  const PR = {}; let F = {};

  const msg = (t, cls) => { const m = $('#msg'); m.textContent = t || ''; m.className = cls || ''; };
  const keyOf = (g) => `${g.site}/${g.device}`;
  async function web(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && ['unauthorized', 'session_revoked', 'app_locked'].includes(j.error)) { try { localStorage.removeItem('session'); } catch { /* không có */ } location.replace('admin-login.html'); }
    if (!r.ok) { const e = new Error(`${ERR[j.error] || j.error || `Lỗi ${r.status}`}${j.detail ? `: ${j.detail}` : ''}`); e.code = j.error; throw e; }
    return j;
  }
  /** Gọi API LAN của board qua relay. Trả {Ok, ...JSON board, _status}. */
  async function rpc(method, path, obj) {
    let j;
    try { j = await web('/api/v1/radmin/rpc', 'POST', { site: cur.site, device: cur.device, method, path, body: obj === undefined ? undefined : JSON.stringify(obj) }); } catch (e) { return { Ok: false, Msg: e.message, Err: e.code, _status: 0 }; }
    let b = {}; try { b = JSON.parse(j.body || '{}'); } catch { b = { Ok: false, Msg: String(j.body || '').slice(0, 200) }; }
    if (b.Ok === undefined) b.Ok = j.status >= 200 && j.status < 300;
    b._status = j.status;
    if (b.Err === 'rev_conflict') { closeSheet(); await refresh(); render(); toast(ERR.rev_conflict, 'bad'); }
    return b;
  }
  const mut = async (method, path, body) => { const j = await rpc(method, path, { Rev: S ? S.Rev : undefined, ...body }); if (j.Ok) { await refresh(); REV = S?.Rev ?? REV; } return j; };
  const toast = (t, cls) => msg(t, cls === 'ok' ? 'ok' : cls === 'bad' ? 'err' : '');

  /* ---------- danh sách board ---------- */
  let total = 0; let matched = 0;
  function drawList() {
    const q = $('#lg-find').value.trim();
    const hint = !q ? `<p class="help">Có <b>${total}</b> board. Gõ tên chủ, ID hoặc phiên bản để tìm.</p>` : '';
    $('#lg-list').innerHTML = hint + gws.map((g) => `
      <button type="button" class="lg-gw${cur && keyOf(cur) === keyOf(g) ? ' on' : ''}" data-k="${esc(keyOf(g))}">
        <b>${esc(g.name || g.owner || '(chưa có chủ)')}</b> <span class="tag ${g.allowed ? 'ok' : 'bad'}">${g.allowed ? 'cho phép' : 'chưa cho phép'}</span>
        <small>${esc(keyOf(g))}${g.owner ? ` · ${esc(g.owner)}` : ''}${g.version ? ` · ${esc(g.version)}` : ''}${g.lastSeen ? ` · ${esc(when(g.lastSeen))}` : ''}</small></button>`).join('')
      + (q && !gws.length ? '<p class="help">Không có board khớp.</p>' : '') + (q && matched > gws.length ? `<p class="help">Hiện ${gws.length}/${matched} — gõ thêm để thu hẹp.</p>` : '');
  }
  let findSeq = 0;
  async function search(extra) {
    const q = $('#lg-find').value.trim(); const my = ++findSeq;
    const j = await web(`/api/v1/radmin/gateways?kind=mcu&limit=30&q=${encodeURIComponent(q)}${extra || ''}`);
    if (my !== findSeq) return;
    gws = (j.gateways || []).filter((g) => g.kind === 'mcu'); total = j.total ?? gws.length; matched = j.matched ?? gws.length; drawList();
  }
  $('#lg-list').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) pick(gws.find((g) => keyOf(g) === b.dataset.k)); });
  let findT = null;
  $('#lg-find').addEventListener('input', () => { clearTimeout(findT); findT = setTimeout(() => search().catch((e) => msg(e.message, 'err')), 300); });

  async function pick(g) {
    if (!g) return;
    cur = g; S = null; REV = -1; drawList(); msg('');
    $('#bd-main').hidden = false; $('#bd-title').textContent = keyOf(g);
    $('#bd-tags').innerHTML = `<span class="tag">${esc(g.version || 'Waveshare')}</span>`;
    $('#bd-body').innerHTML = '<p class="help">Đang kết nối tới board…</p>';
    // xem đúng board (toàn bộ thông tin) rồi mới hiện phần cài đặt
    clearInterval(timer); $('#bd-main').classList.add('wait');
    const who = await window.AdminWho.gateway($('#bd-card'), { site: g.site, device: g.device });
    if (cur !== g || !who) return;
    $('#bd-main').classList.remove('wait');
    await refresh(); render(); startTimer();
  }
  function startTimer() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (sheetOpen || !cur || !['rs', 'io'].includes(TAB) || !window.innerHeight) return;   // tab nhúng đang ẩn thì không hỏi board
      await refresh();
      if (S && S.Rev !== REV) { const lc = S.LastChange; if (REV >= 0 && lc && lc.Rev === S.Rev) toast(`${lc.By} vừa sửa: ${lc.What}`, 'ok'); REV = S.Rev; render(); } else if (S) live();
    }, 4000);
  }

  async function refresh() {
    const j = await rpc('GET', '/api/m/state');
    if (!j.Ok) { S = null; banner(j); return; }
    S = j;
    $('#bd-who').textContent = `${S.Version || ''} · cloud: ${({ Connected: 'đã nối', Connecting: 'đang nối', Disconnected: 'mất nối', Disabled: 'chưa cài' })[S.Cloud] || S.Cloud || ''}${S.Techs?.length ? ` · KTV đang cài: ${S.Techs.join(', ')}` : ''}${S.SafeMode ? ' · ⚠ an toàn' : ''}`;
    banner();
  }
  function banner(err) {
    const b = $('#bd-banner');
    if (err) { b.innerHTML = `<div class="warn">${esc(err.Msg || ERR[err.Err] || 'Không đọc được board.')} <button type="button" id="bd-retry">Thử lại</button></div>`; $('#bd-retry').onclick = async () => { await refresh(); render(); }; return; }
    b.innerHTML = S && !S.Enabled ? '<div class="warn">Cài đặt hiện trường đang <b>TẮT</b> (board đã chạy thật) — chỉ xem được. <button type="button" id="bd-on">Bật cài đặt hiện trường</button></div>' : '';
    const on = $('#bd-on'); if (on) on.onclick = async () => { const j = await rpc('PUT', '/api/mobile', { Enabled: true }); toast(j.Ok ? 'Đã bật.' : (j.Msg || j.Err), j.Ok ? 'ok' : 'bad'); await refresh(); render(); };
  }

  document.querySelector('.bd-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-t]'); if (!b) return; TAB = b.dataset.t; document.querySelectorAll('.bd-tabs button').forEach((x) => x.classList.toggle('on', x === b)); render(); });
  function render() {
    const body = $('#bd-body'); body.onclick = null;
    if (TAB === 'dbg') return window.BoardDebug(body, { site: cur.site, device: cur.device, web, rpc, ask, toast });
    if (TAB === 'tpl') return tplTab();
    if (TAB === 'adv') return advTab();
    if (!S) { body.innerHTML = '<p class="help">Chưa đọc được trạng thái board.</p>'; return null; }
    body.innerHTML = TAB === 'rs' ? rsHtml() : ioHtml();
    return null;
  }
  const devs = (k) => S.Devices.filter((d) => d.Kind === k);
  const vals = (d) => d.Fields.filter((f) => f.Access !== 'Write').map((f) => `${esc(f.Label)}: <b>${esc(fmt(f.Value))}</b> ${esc(f.Unit)}`).join(' · ') || '<span class="help">—</span>';
  function live() { if (TAB === 'rs') for (const d of devs('rs485')) { const e = document.getElementById(`v-${d.Child}`); if (e) e.innerHTML = vals(d); } else if (TAB === 'io') render(); }
  const tplName = (id) => (CAT && CAT.find((t) => t.id === id) || {}).name || id || '';
  const POLLS = [200, 500, 1000, 2000, 5000, 10000];

  /* ---------- RS485 ---------- */
  function rsHtml() {
    const p = S.Port;
    let h = `<h2>Cổng RS485 (chung cho mọi thiết bị trên dây)</h2><div class="bd-row">
      <label>Tốc độ baud<select id="pb">${[1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].map((b) => `<option ${b === p.Baud ? 'selected' : ''}>${b}</option>`).join('')}</select></label>
      <label>Khung truyền<select id="pp">${[['None', '8-N-1'], ['Even', '8-E-1'], ['Odd', '8-O-1']].map(([v, n]) => `<option value="${v}" ${v === p.Parity ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <label>Chu kỳ đọc<select id="pr">${POLLS.map((v) => `<option value="${v}" ${v === p.PollMs ? 'selected' : ''}>${v / 1000} giây</option>`).join('')}</select></label>
      <button type="button" class="primary fit" data-a="port">Lưu cổng</button></div>${p.Set ? '' : '<p class="help">Chưa lưu — mặc định 9600, 8-N-1.</p>'}<h2 style="margin-top:18px">Thiết bị RS485</h2><div class="bd-grid">`;
    for (const d of devs('rs485')) {
      const pr = PR[d.Child];
      h += `<div class="bd-card"><h3>${esc(d.Title)}${d.Paused ? ' <small class="help">(tạm dừng)</small>' : ''}</h3><div class="m">${esc(tplName(d.Model))} · Slave ID ${d.Unit}</div>
        <div class="bd-vals" id="v-${esc(d.Child)}">${vals(d)}</div>
        ${pr ? `<div class="bd-probe"><span class="dot ${pr.Ok ? 'on' : 'bad'}"></span>${pr.Ok ? (pr.Items || []).filter((x) => x.Value !== undefined).map((x) => `${esc(fmt(x.Value))} ${esc(x.Unit)}`).join(' | ') : esc(pr.Msg || 'Không đọc được')}</div>` : ''}
        <div class="bd-acts"><button type="button" class="primary" data-a="probe" data-c="${esc(d.Child)}">Đọc thử</button>${d.Model ? `<button type="button" data-a="edit" data-c="${esc(d.Child)}">Sửa</button>` : ''}<button type="button" class="danger" data-a="rm" data-c="${esc(d.Child)}">Xoá</button></div></div>`;
    }
    const other = S.Devices.filter((d) => d.Kind === 'tcp' || d.Kind === 'other');
    return `${h}</div>${devs('rs485').length ? '' : '<p class="help">Chưa có thiết bị RS485.</p>'}${other.length ? `<p class="help">Thiết bị khác (Modbus TCP / tự khai trong cấu hình): ${other.map((d) => esc(d.Title)).join(', ')} — sửa ở tab Nâng cao.</p>` : ''}
      <p><button type="button" class="primary" data-a="add">＋ Thêm thiết bị RS485</button></p>`;
  }

  /* ---------- DI / DO ---------- */
  const owner = (kind, ch) => S.Devices.find((d) => d.Kind === 'dio' && d.Ch === (kind === 'do' ? ch : -ch));
  function ioHtml() {
    let h = '<h2>Đầu ra DO</h2><p class="help">Bật/tắt thử chỉ làm được tại chỗ. Ở đây đặt tên / biểu tượng hiện trên app.</p><div class="bd-grid">';
    for (let i = 1; i <= 8; i++) { const d = owner('do', i); h += `<div class="bd-card"><h3><span class="dot ${S.Do[i - 1] ? 'on' : ''}"></span>DO${i}</h3><div class="bd-vals">${d ? esc(d.Title) : '<span class="help">chưa dùng</span>'}</div><div class="bd-acts"><button type="button" data-a="dio" data-k="do" data-ch="${i}">${d ? 'Sửa' : 'Đặt tên'}</button>${d ? `<button type="button" class="danger" data-a="rm" data-c="${esc(d.Child)}">✕</button>` : ''}</div></div>`; }
    h += `</div>${S.DoOk ? '' : '<p class="help" style="color:var(--bad)">⚠ Không điều khiển được DO (chip TCA9554 không trả lời)</p>'}<h2 style="margin-top:18px">Đầu vào DI</h2><div class="bd-grid">`;
    for (let i = 1; i <= 8; i++) { const d = owner('di', i); h += `<div class="bd-card"><h3><span class="dot ${S.Di[i - 1] ? 'on' : ''}"></span>DI${i} · ${S.Di[i - 1] ? 'CÓ' : 'không'}</h3><div class="bd-vals">${d ? esc(d.Title) : '<span class="help">chưa dùng</span>'}</div><div class="bd-acts"><button type="button" data-a="dio" data-k="di" data-ch="${i}">${d ? 'Sửa' : 'Đặt tên'}</button>${d ? `<button type="button" class="danger" data-a="rm" data-c="${esc(d.Child)}">✕</button>` : ''}</div></div>`; }
    return `${h}</div>`;
  }

  /* ---------- hộp thoại ---------- */
  function openSheet(h) { sheetOpen = true; $('#bd-sheet-in').innerHTML = h; $('#bd-sheet').hidden = false; }
  function closeSheet() { sheetOpen = false; $('#bd-sheet').hidden = true; }
  $('#bd-sheet').addEventListener('click', (e) => { if (e.target.id === 'bd-sheet') closeSheet(); });
  const ask = (text, ok) => new Promise((res) => { openSheet(`<p>${esc(text)}</p><div class="bd-acts"><button type="button" class="danger" id="ask-y">${esc(ok || 'Đồng ý')}</button><button type="button" id="ask-n">Huỷ</button></div>`); $('#ask-y').onclick = () => { closeSheet(); res(true); }; $('#ask-n').onclick = () => { closeSheet(); res(false); }; });
  async function loadCat() { const j = await rpc('POST', '/api/m/catalog', {}); if (j.Ok) CAT = j.Templates || []; return CAT || []; }
  const nextFree = () => { const u = new Set(devs('rs485').filter((d) => d.Child !== F.child).map((d) => d.Unit)); for (let i = 1; i <= 247; i++) if (!u.has(i)) return i; return 1; };

  async function devSheet(child) {
    const d = child ? S.Devices.find((x) => x.Child === child) : null;
    F = { child: child || '', tpl: d ? d.Model : '', unit: d ? d.Unit : nextFree(), title: d ? d.Title : '', show: d ? d.Fields.map((f) => f.Field) : null, q: '', every: d?.Every || 0 };
    openSheet('<p class="help">Đang tải danh sách mẫu…</p>'); await loadCat(); sheetDev();
  }
  function sheetDev() {
    const t = CAT.find((x) => x.id === F.tpl); const q = F.q.toLowerCase();
    const list = CAT.filter((x) => !q || `${x.name} ${x.brand} ${x.model}`.toLowerCase().includes(q));
    const used = devs('rs485').find((d) => d.Unit === F.unit && d.Child !== F.child);
    let h = `<h3>${F.child ? 'Sửa thiết bị' : 'Thêm thiết bị RS485'}</h3><label class="help">1. Loại thiết bị</label>`;
    h += t && !F.pick ? `<div class="bd-tpl sel" data-a="repick"><b>${esc(t.name)}</b><br><small>${esc(t.brand)} ${esc(t.model)} · mặc định ${t.serial.baud} 8-${esc(t.serial.parity[0])}-1 · bấm để đổi</small></div>`
      : `<input id="sh-q" placeholder="Tìm: biến tần, đồng hồ điện…" value="${esc(F.q)}">${list.map((x) => `<div class="bd-tpl ${x.id === F.tpl ? 'sel' : ''}" data-a="tpl" data-id="${esc(x.id)}"><b>${esc(x.name)}</b><br><small>${esc(x.brand)} ${esc(x.model)}${x.note ? ` · ${esc(x.note)}` : ''}</small></div>`).join('') || '<p class="help">Chưa có mẫu phù hợp — thêm ở tab Thiết bị mẫu.</p>'}`;
    h += `<label class="help">2. Địa chỉ trạm (Slave ID)</label><input id="sh-unit" type="number" min="1" max="247" value="${F.unit}">${used ? `<p class="help" style="color:var(--bad)">ID ${F.unit} đã dùng cho "${esc(used.Title)}".</p>` : ''}
      <label class="help">3. Tên hiển thị trên app</label><input id="sh-title" placeholder="${esc(t ? t.name : 'Ví dụ: Quạt hút xưởng 1')}" value="${esc(F.title)}">`;
    if (S.DevEvery) h += `<label class="help">Chu kỳ đọc thiết bị này</label><select id="sh-every">${[0, 1000, 2000, 5000, 10000, 30000, 60000].map((v) => `<option value="${v}" ${v === F.every ? 'selected' : ''}>${v ? `${v / 1000} giây` : 'Theo chu kỳ chung'}</option>`).join('')}</select>`;
    if (t) { const show = F.show || t.fields.filter((f) => f.show !== false).map((f) => f.key); F.show = show; h += `<label class="help">Thông số hiện trên app</label>${t.fields.map((f) => `<label class="bd-chk"><input type="checkbox" data-k="${esc(f.key)}" ${show.includes(f.key) ? 'checked' : ''}> ${esc(f.label)}${f.unit ? ` (${esc(f.unit)})` : ''}${f.access === 'w' ? ' · lệnh' : f.access === 'rw' ? ' · đọc/ghi' : ''}</label>`).join('')}<div id="sh-probe" class="bd-probe"></div>`; }
    h += `<div class="bd-acts" style="margin-top:14px"><button type="button" id="sh-x">Huỷ</button>${t ? '<button type="button" data-a="probetpl">Đọc thử</button>' : ''}<button type="button" class="primary" data-a="save" ${!t || used ? 'disabled' : ''}>Lưu</button></div>`;
    $('#bd-sheet-in').innerHTML = h;
    $('#sh-x').onclick = closeSheet;
    $('#sh-q')?.addEventListener('input', (e) => { F.q = e.target.value; sheetDev(); const i = $('#sh-q'); i.focus(); i.setSelectionRange(99, 99); });
    $('#sh-unit').onchange = (e) => { F.unit = Math.min(247, Math.max(1, +e.target.value || 1)); sheetDev(); };
    $('#sh-title').oninput = (e) => { F.title = e.target.value; };
    const ev = $('#sh-every'); if (ev) ev.onchange = () => { F.every = +ev.value; };
    $('#bd-sheet-in').querySelectorAll('input[data-k]').forEach((c) => { c.onchange = () => { F.show = F.show.filter((x) => x !== c.dataset.k); if (c.checked) F.show.push(c.dataset.k); }; });
  }
  function dioSheet(kind, ch) {
    const d = owner(kind, ch); let fb = 0;
    if (d && kind === 'do') { const f = d.Fields.find((x) => x.Field === 'fb'); const m = f && /DI(\d)/.exec(f.Label); fb = m ? +m[1] : 0; }
    F = { kind, ch, child: d ? d.Child : '', icon: d ? d.Icon : (kind === 'do' ? 'bulb' : 'di') };
    openSheet(`<h3>${kind.toUpperCase()}${ch}</h3>${kind === 'do' ? `<label class="help">Loại</label><div class="bd-acts">${ICONS.map(([k, n]) => `<button type="button" data-ic="${k}" class="${F.icon === k ? 'primary' : ''}">${n}</button>`).join('')}</div>` : ''}
      <label class="help">Tên hiện trên app</label><input id="dn" value="${esc(d ? d.Title : '')}">
      ${kind === 'do' ? `<label class="help">Tín hiệu phản hồi (DI)</label><select id="fb"><option value="0">Không có</option>${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<option value="${i}" ${i === fb ? 'selected' : ''}>DI${i}</option>`).join('')}</select>` : ''}
      <div class="bd-acts" style="margin-top:14px"><button type="button" id="sh-x">Huỷ</button><button type="button" class="primary" data-a="savedio">Lưu</button></div>`);
    $('#sh-x').onclick = closeSheet;
    $('#bd-sheet-in').querySelectorAll('[data-ic]').forEach((b) => { b.onclick = () => { F.icon = b.dataset.ic; $('#bd-sheet-in').querySelectorAll('[data-ic]').forEach((x) => x.classList.toggle('primary', x === b)); }; });
  }

  /* ---------- hành động ---------- */
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const a = b.dataset.a; const c = b.dataset.c;
    if (a === 'port') { const j = await mut('PUT', '/api/m/port', { Baud: +$('#pb').value, Parity: $('#pp').value, PollMs: +$('#pr').value }); toast(j.Ok ? (j.Msg || 'Đã lưu cổng RS485') : (j.Msg || ERR[j.Err] || j.Err), j.Ok ? 'ok' : 'bad'); render(); }
    else if (a === 'probe') { PR[c] = { Ok: true, Items: [], Msg: '' }; toast('Đang đọc thử…'); const j = await rpc('POST', '/api/m/probe', { Child: c }); PR[c] = j; render(); toast(j.Ok ? 'Đọc được — đấu dây đúng.' : `Không đọc được: ${j.Msg || ''}`, j.Ok ? 'ok' : 'bad'); }
    else if (a === 'add') devSheet();
    else if (a === 'edit') devSheet(c);
    else if (a === 'rm') { const d = S.Devices.find((x) => x.Child === c); if (!(await ask(`Xoá "${d.Title}"? Thông số này sẽ không còn hiện trên app.`, 'Xoá'))) return; const j = await mut('POST', '/api/m/remove', { Child: c }); toast(j.Msg || j.Err || 'Đã xoá', j.Ok ? 'ok' : 'bad'); render(); }
    else if (a === 'tpl') { F.tpl = b.dataset.id; F.pick = 0; F.show = null; sheetDev(); }
    else if (a === 'repick') { F.pick = 1; sheetDev(); }
    else if (a === 'probetpl') { $('#sh-probe').textContent = 'Đang đọc thử…'; const j = await rpc('POST', '/api/m/probe', { Template: F.tpl, Unit: F.unit }); $('#sh-probe').innerHTML = `<span class="dot ${j.Ok ? 'on' : 'bad'}"></span>${j.Ok ? (j.Items || []).map((x) => (x.Value !== undefined ? `${esc(x.Label)}: <b>${esc(fmt(x.Value))}</b> ${esc(x.Unit)}` : `${esc(x.Label)}: ${esc(x.Err)}`)).join('<br>') : esc(j.Msg || j.Err || 'Không đọc được')}`; }
    else if (a === 'save') { const j = await mut('POST', '/api/m/device', { Template: F.tpl, Unit: F.unit, Title: F.title.trim(), Show: F.show, Child: F.child || undefined, Every: S.DevEvery ? F.every : undefined }); if (!j.Ok) { if (j.Suggest) F.unit = j.Suggest; toast(j.Msg || ERR[j.Err] || j.Err, 'bad'); return; } closeSheet(); toast(j.Msg || 'Đã lưu — bấm "Đọc thử" để kiểm tra đấu dây', 'ok'); render(); }
    else if (a === 'dio') dioSheet(b.dataset.k, +b.dataset.ch);
    else if (a === 'savedio') { const j = await mut('POST', '/api/m/dio', { Kind: F.kind, Ch: F.ch, Title: $('#dn').value.trim(), Icon: F.icon, Fb: F.kind === 'do' ? +$('#fb').value : 0, Child: F.child || undefined }); if (!j.Ok) { toast(j.Msg || ERR[j.Err] || j.Err, 'bad'); return; } closeSheet(); toast('Đã lưu', 'ok'); render(); }
  });

  /* ---------- thư viện thiết bị mẫu ---------- */
  const BLANK = { id: 'ten-mau', name: 'Tên hiển thị', brand: '', model: '', icon: '', note: '', serial: { baud: 9600, parity: 'None' }, test: [], fields: [{ key: 'ten', label: 'Tên thông số', fc: 3, addr: 0, type: 'UInt16', order: 'AB', scale: 1, unit: '', access: 'r', kind: 'gauge' }] };
  async function tplTab() {
    const body = $('#bd-body'); body.innerHTML = '<p class="help">Đang tải…</p>';
    let j; try { j = await web('/api/v1/radmin/templates'); } catch (e) { body.innerHTML = `<p class="help">${esc(e.message)}</p>`; return; }
    const list = (j.templates || []).filter((t) => !t.deleted);
    body.innerHTML = `<h2>Thư viện thiết bị mẫu (dùng chung mọi board)</h2><p class="help">Board tải danh sách mỗi lần mở "Thêm thiết bị". Sửa mẫu không đổi thiết bị đang chạy — bấm Sửa → Lưu trên thiết bị để áp mẫu mới.</p>
      <div class="bd-acts"><button type="button" class="primary" id="tp-new">＋ Mẫu mới</button><button type="button" id="tp-imp">⇩ Nhập JSON</button></div><div class="bd-grid" style="margin-top:12px">${list.map((t) => `<div class="bd-card"><h3>${esc(t.name)}</h3><div class="m">${esc(t.id)} · ${esc(t.brand)} ${esc(t.model)} · ${t.fields.length} thông số</div><div class="bd-acts"><button type="button" data-tp="edit" data-id="${esc(t.id)}">Sửa JSON</button><button type="button" data-tp="copy" data-id="${esc(t.id)}">Nhân bản</button><button type="button" class="danger" data-tp="del" data-id="${esc(t.id)}">Xoá</button></div></div>`).join('') || '<p class="help">Chưa có mẫu.</p>'}</div>`;
    const by = (id) => list.find((t) => t.id === id);
    const editor = (obj) => {
      openSheet(`<h3>Mẫu thiết bị (JSON)</h3><textarea class="bd-json" id="tp-json" spellcheck="false">${esc(JSON.stringify(obj, null, 2))}</textarea><p class="help" id="tp-err" style="color:var(--bad)"></p>
        <div class="bd-acts"><button type="button" id="sh-x">Huỷ</button><button type="button" class="primary" id="tp-save">Lưu lên server</button></div>`);
      $('#sh-x').onclick = closeSheet;
      $('#tp-save').onclick = async () => {
        let t; try { t = JSON.parse($('#tp-json').value); } catch (er) { $('#tp-err').textContent = `JSON sai: ${er.message}`; return; }
        try { const r = await web(`/api/v1/radmin/templates/${encodeURIComponent(String(t.id || '').toLowerCase())}`, 'PUT', t); closeSheet(); toast(`Đã lưu mẫu "${r.id}" (rev ${r.rev}).`, 'ok'); CAT = null; tplTab(); } catch (er) { $('#tp-err').textContent = er.message; }
      };
    };
    $('#tp-new').onclick = () => editor(BLANK);
    $('#tp-imp').onclick = () => editor({});
    body.querySelectorAll('[data-tp]').forEach((x) => { x.onclick = async () => {
      const t = by(x.dataset.id); const k = x.dataset.tp;
      if (k === 'edit') { const { rev: _r, deleted: _d, updatedAt: _u, updatedBy: _b, ...o } = t; editor(o); }
      else if (k === 'copy') { const { rev: _r, deleted: _d, updatedAt: _u, updatedBy: _b, ...o } = t; editor({ ...o, id: `${o.id}-2`, name: `${o.name} (bản sao)` }); }
      else if (await ask(`Xoá mẫu "${t.name}"? (ẩn khỏi danh sách, thiết bị đang chạy không đổi)`, 'Xoá')) { try { await web(`/api/v1/radmin/templates/${encodeURIComponent(t.id)}`, 'DELETE'); toast('Đã xoá mẫu.', 'ok'); CAT = null; tplTab(); } catch (er) { toast(er.message, 'bad'); } }
    }; });
  }

  /* ---------- nâng cao: cấu hình đầy đủ + nhật ký ---------- */
  async function advTab() {
    const body = $('#bd-body'); body.innerHTML = '<p class="help">Đang đọc cấu hình…</p>';
    const [c, ev] = await Promise.all([rpc('GET', '/api/config'), rpc('GET', '/api/events')]);
    if (!c.Ok && c._status !== 200) { body.innerHTML = `<p class="help">${esc(c.Msg || ERR[c.Err] || 'Không đọc được cấu hình.')}</p>`; return; }
    const { Ok: _o, _status: _s, ...cfg } = c;
    body.innerHTML = `<h2>Cấu hình đầy đủ (JSON)</h2><p class="help">Cửa sổ cài đặt đầy đủ của GatewayApp. Board GIỮ nguyên mọi khoá Cloud*, Site, Device, MqttId, Mobile, Solution, mật khẩu MQTT dù có sửa ở đây. Sai cấu hình có thể làm board ngừng đọc thiết bị.</p>
      <textarea id="cfg" class="bd-json" spellcheck="false">${esc(JSON.stringify(cfg, null, 2))}</textarea><p id="cfg-err" class="help" style="color:var(--bad)"></p>
      <div class="bd-acts"><button type="button" id="cfg-reload">↺ Tải lại</button><button type="button" class="primary" id="cfg-save">Lưu cấu hình</button></div>
      <h2 style="margin-top:18px">Nhật ký sự kiện gần nhất</h2><div class="help" id="evs">${esc(JSON.stringify(ev.Events || ev.Items || ev, null, 1)).slice(0, 4000)}</div>`;
    $('#cfg-reload').onclick = advTab;
    $('#cfg-save').onclick = async () => {
      let o; try { o = JSON.parse($('#cfg').value); } catch (er) { $('#cfg-err').textContent = `JSON sai: ${er.message}`; return; }
      if (!(await ask('Lưu cấu hình này xuống board? Board có thể khởi động lại việc đọc thiết bị.', 'Lưu'))) return;
      const j = await rpc('PUT', '/api/config', o); toast(j.Ok ? 'Đã lưu cấu hình.' : (j.Msg || ERR[j.Err] || j.Err || `Lỗi ${j._status}`), j.Ok ? 'ok' : 'bad');
    };
  }

  (async () => {
    try {
      const k = new URLSearchParams(location.search).get('gw');
      if (k) { await search(`&gw=${encodeURIComponent(k)}`); pick(gws.find((g) => keyOf(g) === k)); } else await search();
    } catch (e) { msg(e.message, 'err'); }
  })();
})();
