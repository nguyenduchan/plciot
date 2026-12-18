'use strict';
/*
 * Cài đặt thiết bị của board Waveshare trên webapp — GIỐNG HỆT trang cài đặt điện thoại cũ của board (https://<IP>/m khi nhấn BOOT):
 * hai tab RS485 / DI-DO, thẻ cổng RS485, thẻ thiết bị (Đọc thử / Sửa / Xoá), "＋ Thêm thiết bị RS485" (1. loại, 2. Slave ID, 3. tên, thông số hiện trên app),
 * lưới DO1–8 / DI1–8 (đặt tên, biểu tượng, DI phản hồi, kiểu tiếp điểm NO / NC). Chọn bằng ô chọn và số; chỉ TÊN mới gõ chữ.
 * Webapp không nối LAN với board: lệnh đi qua server (POST /api/v1/gateway/m → MQTT rpc, chỉ chủ gateway). Chủ gateway làm không cần BOOT
 * (firmware mobile.cpp, nhãn rpc "owner:"). Thêm / sửa ở đây hay trên board đều ghi vào CÙNG một cấu hình của board.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v) => (typeof v !== 'number' ? '—' : window.fullNum(v));
  const session = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };
  const POLLS = [200, 500, 1000, 2000, 5000, 10000];
  const ICONS = [['bulb', 'Đèn'], ['pump', 'Bơm'], ['valve', 'Van'], ['fan', 'Quạt'], ['motor', 'Động cơ'], ['alarm', 'Còi'], ['door', 'Cửa'], ['relay', 'Rơ-le khác']];
  const DI_ICONS = [['door', 'Cửa'], ['alarm', 'Báo động'], ['sensor', 'Cảm biến'], ['pump', 'Bơm chạy'], ['motor', 'Động cơ chạy'], ['valve', 'Van mở'], ['di', 'Nút / tiếp điểm']];
  // thiết bị RS485 / Ethernet tự khai thanh ghi: loại quyết định biểu tượng thẻ trên app
  const DEV_TYPES = [['pump', 'Bơm'], ['fan', 'Quạt'], ['motor', 'Động cơ'], ['vfd', 'Biến tần'], ['valve', 'Van'], ['tank', 'Bồn / mức nước'], ['energy', 'Công tơ điện'], ['env', 'Nhiệt độ'], ['humidity', 'Độ ẩm'], ['pressure', 'Áp suất'], ['flow', 'Lưu lượng'], ['sensor', 'Cảm biến khác'], ['gear', 'Thiết bị khác']];
  const typeOk = (list, k) => list.some((x) => x[0] === k);

  let box = null; let gw = ''; let S = null; let CAT = null; let F = {}; let PR = {}; let TAB = 'rs'; let toastT = 0;

  const CSS = `
.bam{position:fixed;inset:0;z-index:1000;background:#0f1419;color:#e6edf3;overflow:auto;font:16px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding-bottom:40px;
 --bg:#0f1419;--card:#1a222b;--line:#2a3541;--tx:#e6edf3;--mu:#8b98a5;--ac:#14b8a6;--ok:#22c55e;--bad:#ef4444;--warn:#f59e0b;--fill:#24303c;--fg:#e6edf3;--mut:#8b98a5}
.bam *{box-sizing:border-box}
.bam header{position:sticky;top:0;z-index:5;background:#0b0f14;border-bottom:1px solid var(--line);padding:10px 16px}
.bam header b{font-size:17px}.bam .sub{color:var(--mu);font-size:13px}.bam .hrow{display:flex;gap:8px;align-items:center}.bam .hrow select{flex:1}
.bam .tabs{display:flex;gap:8px;margin-top:8px}.bam .tabs button{flex:1}
.bam main{padding:12px 16px;max-width:640px;margin:auto}
.bam .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin:12px 0}
.bam h3{margin:0 0 10px;font-size:16px}.bam label{display:block;color:var(--mu);font-size:13px;margin:10px 0 4px}
.bam select,.bam input{width:100%;padding:12px;border-radius:10px;border:1px solid var(--line);background:#0b0f14;color:var(--tx);font-size:16px}
.bam input.err{border-color:var(--bad)}.bam .errtx{color:var(--bad);font-size:13px;margin-top:4px}
.bam button{padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:#24303c;color:var(--tx);font-size:15px;cursor:pointer;min-height:0}
.bam button.pri{background:var(--ac);border-color:var(--ac);color:#04201d;font-weight:600}.bam button.danger{background:#c0392b;border-color:#c0392b;color:#fff;font-weight:600}.bam button.big{width:100%;padding:16px;font-size:17px}
.bam button.sel{background:var(--ac);color:#04201d;border-color:var(--ac)}.bam button.dan{color:#fca5a5}.bam button:disabled{opacity:.5}
.bam .row{display:flex;gap:8px;align-items:center}.bam .row>*{flex:1}
.bam .stepper{display:flex;gap:8px}.bam .stepper button{width:64px;font-size:24px;flex:none}.bam .stepper input{text-align:center;font-size:22px}
.bam .kv{margin:8px 0 0;font-size:14px}.bam .kv div{display:flex;gap:8px;padding:3px 0}.bam .kv span{color:var(--mu);flex:none;min-width:92px}.bam .kv b{font-weight:500;overflow-wrap:anywhere}
.bam .ch .kv{font-size:13px}.bam .ch .kv span{min-width:0}
.bam .dev .t{font-weight:600}.bam .dev .m{color:var(--mu);font-size:13px}.bam .vals{margin:8px 0;font-variant-numeric:tabular-nums}
.bam .dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--mu);margin-right:6px}.bam .dot.on{background:var(--ok)}.bam .dot.bad{background:var(--bad)}
.bam .probe{margin-top:8px;padding:8px 10px;border-radius:8px;background:#0b0f14;font-size:15px}
.bam .acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.bam .acts button{flex:1;min-width:84px;padding:10px}
.bam .grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}.bam .ch{background:#0b0f14;border:1px solid var(--line);border-radius:10px;padding:10px}
.bam .ch .n{font-size:13px;color:var(--mu)}.bam .ch .nm{font-weight:600;min-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bam .sheet{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;z-index:20}.bam .sheet.open{display:block}
.bam .sheet .in{position:absolute;left:0;right:0;bottom:0;max-height:88vh;overflow:auto;background:var(--card);border-radius:18px 18px 0 0;padding:16px 16px 28px;max-width:640px;margin:auto}
.bam .tpl{padding:12px;border:1px solid var(--line);border-radius:10px;margin:6px 0}.bam .tpl.sel{border-color:var(--ac);background:#0f2a28}
.bam .tpl small{color:var(--mu)}.bam .chk{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);color:var(--tx);font-size:16px;margin:0}.bam .chk input{width:22px;height:22px;flex:none}
.bam .off{border-color:var(--warn)}.bam .q{display:flex;gap:8px;align-items:center;padding:8px 0;border-top:1px solid var(--line)}.bam .q>div{flex:1}.bam .q button{flex:none;padding:8px 12px}
.bam .st{font-size:13px;color:var(--warn)}.bam .st.done{color:var(--ok)}.bam .st.failed{color:var(--bad)}
.bam .toast{position:fixed;left:16px;right:16px;bottom:16px;padding:14px;border-radius:12px;background:#24303c;z-index:30;display:none;max-width:608px;margin:auto}
.bam .toast.bad{background:#4c1d1d}.bam .toast.ok{background:#14382c}.bam .muted{color:var(--mu);font-size:13px}
.bam header{display:block;justify-content:flex-start;align-items:stretch;backdrop-filter:none;box-shadow:none}
.bam .big{display:block;justify-content:flex-start;align-items:stretch;margin-bottom:0}
.bam .row{margin-top:0}.bam .row:first-child{margin-top:0}.bam .row>button{flex:1}
.bam .grid{grid-template-columns:1fr 1fr}
.bam .muted{margin:6px 0 0}
.bam select,.bam input:not([type=checkbox]){display:block;margin:0;box-shadow:none;height:auto}
.bam input[type=range]{padding:0}
.bam input[type=checkbox]{width:22px;height:22px;margin:0}
.bam button{width:auto;height:auto;transform:none;box-shadow:none}.bam button.big{width:100%;display:block}
.bam label{margin:10px 0 4px}.bam label.chk{margin:0}
.bam .hrow{margin:0}.bam .hrow select{width:auto;flex:1}
.bam .stepper input{width:auto;flex:1}
.bam .stepper button{width:64px}
.bam .ch .acts button{min-width:0;padding:10px 4px}
.bam header{padding-top:calc(14px + env(safe-area-inset-top,0px))}
.bam #ba-x{width:48px;height:44px;font-size:20px;padding:0;flex:none}
.bam{padding-bottom:calc(40px + env(safe-area-inset-bottom,0px))}`;
  function addCss() {
    if (document.getElementById('bam-css')) return;
    const s = document.createElement('style'); s.id = 'bam-css'; s.textContent = CSS; document.head.appendChild(s);
  }

  /** Gọi một route /api/m/* của board qua server. Trả {Ok, Msg, ...} như trang /m. */
  async function m(method, path, body) {
    const s = session();
    if (!s?.token) return { Ok: false, Msg: 'Phiên đăng nhập đã hết — hãy đăng nhập lại.' };
    const [site, device] = gw.split('/');
    let r;
    try {
      r = await fetch(`${s.apiBase || location.origin}/api/v1/gateway/m`, {
        method: 'POST', headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ site, device, method, path, body: body ? JSON.stringify(body) : undefined }),
      });
    } catch { return { Ok: false, Msg: 'Không kết nối được máy chủ.' }; }
    let j = {}; try { j = await r.json(); } catch { /* */ }
    if (!r.ok) return { Ok: false, NotMcu: j.error === 'not_mcu', Msg: j.error === 'not_mcu' ? 'Gateway này không phải board Waveshare.' : j.error === 'not_owner' ? 'Chỉ chủ gateway mới thêm được thiết bị.' : window.ErrText?.(j.error, r.status) || 'Lỗi.' };
    let b = {}; try { b = JSON.parse(j.body || '{}'); } catch { /* */ }
    if (b.Err === 'gateway_offline') return { Ok: false, Msg: 'Board đang mất kết nối với cloud nên chưa đọc / sửa được. Kiểm tra nguồn và mạng (4G) của board, chờ board trực tuyến rồi thử lại.' };
    if (j.status === 504) return { Ok: false, Msg: 'Board không trả lời — board đang mất mạng hoặc chưa cập nhật firmware có tính năng này.' };
    if (b.Ok === undefined) b.Ok = j.status >= 200 && j.status < 300;
    if (!b.Ok && !b.Msg) b.Msg = j.status === 401 || j.status === 403 ? 'Board từ chối (có thể firmware cũ chưa cho chủ trạm sửa từ xa — cập nhật firmware hoặc nhấn BOOT).' : (b.Err || 'Board từ chối.');
    if (b.Err === 'rev_conflict') { await refresh(); draw(); }
    return b;
  }
  /** Mã trạng thái của trường ("0=Dừng, 1=Chạy, 2=Lỗi") ↔ [{ v, t }]: lưu phía server (/api/gateways/…/display), board không cần biết. */
  const parseStates = (txt) => String(txt || '').split(/[,;\n]+/).map((s) => s.trim().match(/^(-?\d+)\s*[=:]\s*(.+)$/)).filter(Boolean).map((x) => ({ v: Number(x[1]), t: x[2].trim() }));
  const statesText = (st) => (st || []).map((x) => `${x.v}=${x.t}`).join(', ');
  async function displayApi(method, child, body) {
    const s = session(); if (!s?.token || !child) return null;
    const [site, device] = gw.split('/');
    try {
      const r = await fetch(`${s.apiBase || location.origin}/api/gateways/${encodeURIComponent(site)}/${encodeURIComponent(device)}/children/${encodeURIComponent(child)}/display`, {
        method, headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }
  /** Gửi nhãn mã của các trường chỉ đọc đã nhập / đã sửa; ô để trống = xoá (về số đo thường). */
  async function saveStates() {
    let ok = true;
    for (const r of F.regs) {
      if (!r.key || r.statesTxt === undefined || r.statesTxt === r.statesSaved) continue;
      const st = parseStates(r.statesTxt);
      const j = await displayApi('PUT', F.child, { key: r.key, states: st });
      if (!j) ok = false; else { r.statesSaved = r.statesTxt; if (r.statesTxt.trim() && !j.states) ok = false; }
    }
    if (!ok) toast('Chưa lưu được nhãn mã trạng thái: cần ít nhất 2 mã dạng 0=Dừng, 1=Chạy.', 'bad');
  }
  const mut = async (method, path, body) => { const j = await m(method, path, { Rev: S?.Rev, ...body }); if (j.Ok) await refresh(); return j; };
  async function refresh() { const j = await m('GET', '/api/m/state'); if (j.Ok) S = j; else { S = null; if (!j.NotMcu) toast(j.Msg || 'Không đọc được board', 'bad'); } return j; }
  function toast(t, k) {
    const e = box && $('.toast', box); if (!e) return;
    e.textContent = t; e.className = `toast ${k || ''}`; e.style.display = 'block';
    clearTimeout(toastT); toastT = setTimeout(() => { e.style.display = 'none'; }, k === 'bad' ? 6000 : 3000);
  }

  const devs = (k) => (S?.Devices || []).filter((d) => d.Kind === k);
  const tplName = (id) => (CAT && CAT.find((t) => t.id === id) || {}).name || id || '';
  const nextFree = (ex) => { const u = new Set([...devs('rs485').filter((d) => d.Child !== F.child).map((d) => d.Unit), ...queuedUnits()]); for (let i = 1; i <= 247; i++) if (!u.has(i) && i !== ex) return i; return 1; };
  // thiết bị mới còn đang chờ board cũng giữ chỗ Slave ID của nó
  const queuedUnits = () => (S?.Queue || []).filter((q) => q.status === 'pending' && q.target.startsWith('add:')).map((q) => Number(q.target.slice(4)));
  // thiết bị sau module Ethernet (Modbus TCP): Slave ID chỉ trùng khi cùng một module
  const ethDevs = () => devs('tcp').filter((d) => d.Host);
  const unitUser = (unit) => (F.tcp ? ethDevs().find((d) => d.Unit === unit && d.Host === F.tcp.Host && d.Port === Number(F.tcp.Port) && d.Child !== F.child)
    : devs('rs485').find((d) => d.Unit === unit && d.Child !== F.child) || (!F.child && queuedUnits().includes(unit) ? { Title: 'thiết bị đang chờ áp dụng' } : undefined));
  const kv = (rows) => `<div class="kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>`;
  const iconName = (k) => (ICONS.find((x) => x[0] === k) || [null, 'Khác'])[1];
  /** DI đang làm tín hiệu phản hồi của một DO → {d: thiết bị DO, ch: số DO}. */
  const fbUser = (di) => {
    for (let i = 1; i <= 8; i++) {
      const d = chOwner('do', i); const f = d && d.Fields.find((x) => x.Field === 'fb');
      if (f && Number((/DI(\d)/.exec(f.Label) || [])[1]) === di) return { d, ch: i };
    }
    return null;
  };
  const chOwner = (kind, ch) => (S?.Devices || []).find((d) => d.Kind === 'dio' && d.Ch === (kind === 'do' ? ch : -ch));
  const gateways = () => (window.DevicesUi?.getDashboard?.()?.gateways || []).filter((g) => g.site && g.device && !g.shared);

  function frame() {
    const l = gateways();
    box.innerHTML = `<header><div class="hrow"><b>Cài đặt thiết bị</b><span class="sub" id="ba-hdr"></span><span style="flex:1"></span><button type="button" id="ba-x" style="flex:none" aria-label="Đóng">✕</button></div>
      <div class="hrow" style="margin-top:6px"><select id="ba-gw" aria-label="Gateway Waveshare">${l.map((g) => `<option value="${esc(`${g.site}/${g.device}`)}"${`${g.site}/${g.device}` === gw ? ' selected' : ''}>${esc(g.name || g.device)} · ${esc(g.device)}</option>`).join('')}</select></div>
      <div class="tabs"><button type="button" id="tb-rs">RS485</button><button type="button" id="tb-io">DI / DO</button></div></header>
      <main id="ba-main"><p class="muted">Đang tải…</p></main>
      <div class="sheet" id="ba-sheet"><div class="in" id="ba-sheetIn"></div></div><div class="toast"></div>`;
    $('#ba-x', box).onclick = close;
    $('#ba-gw', box).onchange = (e) => { gw = e.target.value; load(); };
    $('#tb-rs', box).onclick = () => tab('rs'); $('#tb-io', box).onclick = () => tab('io');
    $('#ba-sheet', box).addEventListener('click', (e) => { if (e.target.id === 'ba-sheet') closeSheet(); });
  }
  function tab(t) { TAB = t; $('#tb-rs', box).className = t === 'rs' ? 'sel' : ''; $('#tb-io', box).className = t === 'io' ? 'sel' : ''; draw(); }
  function openSheet(h) { $('#ba-sheetIn', box).innerHTML = h; $('#ba-sheet', box).className = 'sheet open'; }
  function closeSheet() { if (box) $('#ba-sheet', box).className = 'sheet'; }

  /* Phần cứng cắm vào board chọn theo MÃ: server giữ hồ sơ cài đặt của từng mã (docs/HW-PROFILES.md), thêm mã mới không phải nạp firmware. */
  async function hwApi(path, body) {
    const s = session();
    if (!s?.token) return { Ok: false, Msg: 'Phiên đăng nhập đã hết — hãy đăng nhập lại.' };
    try {
      const r = await fetch(`${s.apiBase || location.origin}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${s.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { Ok: true, ...j } : { Ok: false, Msg: j.detail || j.error || `Lỗi ${r.status}` };
    } catch { return { Ok: false, Msg: 'Không kết nối được máy chủ.' }; }
  }

  async function hwSheet(kind, from = {}) {
    openSheet('<p class="muted">Đang tải danh sách mã thiết bị…</p><div class="acts"><button type="button" id="scancel">Đóng</button></div>');
    $('#scancel', box).onclick = closeSheet;
    const j = await hwApi('/api/v1/hw-profiles');
    if (!box) return;
    const list = (j.profiles || []).filter((x) => x.kind === kind);
    if (kind === 'eth' && list.length) list.unshift({ ...list[0], id: 'auto', name: 'Tự nhận loại module (khuyên dùng)', factory: { ip: 'tự dò IP' } });
    if (!list.length) { closeSheet(); return toast(j.Msg || 'Chưa có mã thiết bị nào', 'bad'); }
    let p = list[0]; let msg = ''; let busy = false; let hostIp = '';
    const V = { ip: '', newIp: '192.168.10.10', baud: String(from.serial?.baud || 9600), parity: from.serial?.parity || 'None', password: '' };
    const render = () => {
      if (!box) return;
      const eth = p.kind === 'eth';
      openSheet(`<h3>${eth ? 'Module RS485 → Ethernet' : 'Modem 4G'}</h3><label>Mã thiết bị</label><select id="hwp">${opts(list.map((x) => [esc(x.id), esc(x.name)]), p.id)}</select>
        ${eth ? `<label>IP hiện tại của module</label><input id="hwip" inputmode="decimal" maxlength="15" placeholder="${p.id === 'auto' ? 'Để trống: board tự tìm' : `${esc(p.factory.ip)} (xuất xưởng)`}" value="${esc(V.ip)}">
          <label>IP đặt cho module</label><input id="hwnew" inputmode="decimal" maxlength="15" value="${esc(V.newIp)}">
          <div class="row"><div><label>Baud của thiết bị RS485</label><select id="hwb">${opts(Object.keys(p.baud).map((b) => [b, b]), V.baud)}</select></div><div><label>Parity</label><select id="hwpa">${opts(Object.keys(p.parity).map((b) => [b, b]), V.parity)}</select></div></div>
          <label>Mật khẩu trang cấu hình module (bỏ trống nếu chưa đặt)</label><input id="hwpw" type="password" maxlength="32" value="${esc(V.password)}">
          <p class="muted">“Cài module” đặt lại IP, cổng 502, chế độ Modbus TCP ↔ RTU, baud / parity. Cài đặt khác của module về mặc định.</p>` : '<p class="muted">Áp dụng cấu hình của mã này xuống modem. Board tự quay về cấu hình cũ nếu không nối được máy chủ trong 10 phút.</p>'}
        <p class="muted" id="hwmsg">${esc(msg)}</p>
        <div class="acts"><button type="button" id="scancel">Đóng</button>${eth ? '<button type="button" id="hwscan">Dò module</button>' : ''}<button type="button" class="pri" id="hwgo"${busy ? ' disabled' : ''}>${eth ? 'Cài module' : 'Áp dụng'}</button></div>
        ${hostIp ? '<button type="button" class="big" id="hwuse" style="margin-top:8px">＋ Thêm thiết bị RS485 nối vào module này</button>' : ''}`);
      $('#scancel', box).onclick = closeSheet;
      $('#hwp', box).onchange = (e) => { p = list.find((x) => x.id === e.target.value); msg = ''; hostIp = ''; render(); };
      for (const [id, k] of [['#hwip', 'ip'], ['#hwnew', 'newIp'], ['#hwb', 'baud'], ['#hwpa', 'parity'], ['#hwpw', 'password']]) { const el = $(id, box); if (el) el[el.tagName === 'SELECT' ? 'onchange' : 'oninput'] = () => { V[k] = el.value.trim(); }; }
      const [site, device] = gw.split('/');
      const run = (action, extra) => hwApi('/api/v1/gateway/hw', { site, device, profile: p.id, action, ...extra });
      const go = $('#hwgo', box); const scan = $('#hwscan', box);
      if (go) go.onclick = async () => {
        if (busy) return;
        busy = true; msg = 'Đang cài, khoảng 1 phút…'; render();
        const r = await run('apply', V);
        busy = false; msg = r.Msg || r.msg || ''; if (r.Ok && r.ip) { hostIp = r.ip; V.ip = r.ip; }
        render();
      };
      if (scan) scan.onclick = async () => {
        if (busy) return;
        busy = true; const found = [];
        for (let from = 2; from && box;) {
          msg = `Đang dò 192.168.10.${from}…`; render();
          const r = await run('scan', { from });
          if (!r.Ok) { msg = r.Msg; break; }
          found.push(...r.found); from = r.next; msg = '';
        }
        busy = false;
        if (!msg) msg = found.length ? `Tìm thấy: ${found.join(', ')}` : 'Không thấy module nào ở 192.168.10.x. Module mới: để trống IP hiện tại rồi bấm Cài module.';
        if (found.length) { V.ip = found[0]; hostIp = found[0]; }
        render();
      };
      const use = $('#hwuse', box);
      if (use) use.onclick = async () => { closeSheet(); await regSheet('', true); if (F.tcp) { F.tcp.Host = hostIp; if (from.model) useTpl(from.model); else sheetReg(); } };
    };
    render();
  }

  /* Tên mẫu để hiện thay cho mã. Board khai theo thanh ghi (S.Custom) chỉ cần TÊN → hỏi thẳng server: bắt board tải mẫu (HTTPS) làm nó bận
     vài giây, "Sửa thiết bị" phải xếp hàng chờ sau. Board cũ lưu theo mẫu nằm trên board nên vẫn phải bảo board tải. */
  async function loadNames() {
    let list = null;
    if (S?.Custom) {
      try { const r = await fetch(`${session()?.apiBase || location.origin}/api/v1/device-templates`); if (r.ok) list = (await r.json()).templates; } catch { /* hiện mã */ }
    } else {
      const c = await m('POST', '/api/m/catalog', {}); if (c.Ok) list = c.Templates;
    }
    if (!list) return;
    CAT = list;
    if (box && S && TAB === 'rs') draw();
  }

  async function load(child) {
    S = null; PR = {}; closeSheet();
    const main = $('#ba-main', box); main.innerHTML = '<p class="muted">Đang đọc cấu hình từ board…</p>'; $('#ba-hdr', box).textContent = '';
    if (!gw) { main.innerHTML = '<p class="muted">Chưa có gateway. Cần gateway Waveshare đã gắn vào tài khoản.</p>'; return; }
    const j = await refresh();
    if (!box) return;
    const title = (window.DevicesUi?.getDashboard?.()?.devices || []).find((x) => x.childId === child && `${x.gw?.site}/${x.gw?.device}` === gw)?.title;
    $('.tabs', box).hidden = Boolean(j.NotMcu);
    if (j.NotMcu) {   // gateway PC / mua sẵn: thiết bị khai ngoài webapp, ở đây chỉ đặt cảnh báo
      main.innerHTML = '<p class="muted">Gateway này không phải board Waveshare: thiết bị khai trong phần mềm gateway, ở đây chỉ đặt được cảnh báo.</p>';
      if (child) alertSheet(child, title);
      return;
    }
    if (!j.Ok) {
      main.innerHTML = `<p class="muted">${esc(j.Msg || 'Chưa đọc được board.')}</p><button type="button" class="pri big" id="ba-retry">Thử lại</button>`;
      $('#ba-retry', main).onclick = () => load(child);
      if (child) alertSheet(child, title);
      return;
    }
    loadNames();
    const d = child && (S.Devices || []).find((x) => x.Child === child);
    if (d && d.Kind === 'dio') { tab('io'); if (d.Ch) dioSheet(d.Ch > 0 ? 'do' : 'di', Math.abs(d.Ch)); return; }
    tab(d ? 'rs' : TAB);
    if (d?.Kind === 'rs485') devSheet(child);
    else if (d?.Kind === 'tcp' && d.Host && S.TcpOk) regSheet(child, true);
    else if (child) alertSheet(child, d?.Title);
  }

  function valsHtml(d) {
    const r = (d.Fields || []).filter((f) => f.Access !== 'Write').map((f) => `${esc(f.Label)}: <b>${fmt(f.Value)}</b> ${esc(f.Unit)}`);
    return r.join(' · ') || '<span class="muted">—</span>';
  }

  function draw() {
    if (!S || !box) return;
    $('#ba-hdr', box).textContent = `· Cloud: ${S.Offline ? 'board mất kết nối' : ({ Connected: 'đã nối', Connecting: 'đang nối', Disconnected: 'mất nối', Disabled: 'chưa cài' })[S.Cloud] || S.Cloud || ''}`;
    $('#ba-main', box).innerHTML = netHtml() + (TAB === 'rs' ? rsHtml() : ioHtml());
    (TAB === 'rs' ? wireRs : wireIo)();
    wireQueue();
    watch();
  }

  // ---------------- board mất kết nối: bản lưu + thay đổi đang chờ (server tự gửi khi board trở lại — boardQueue.js)
  const QST = { pending: 'Chờ board trực tuyến', done: 'Đã áp dụng', failed: 'Không áp dụng được' };
  const waiting = () => (S?.Queue || []).filter((q) => q.status === 'pending');
  const queuedFor = (target) => waiting().some((q) => q.target === target);
  const when = (t) => new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  function netHtml() {
    let h = '';
    if (S.Offline) {
      h += `<div class="card off"><b>Board đang mất kết nối</b><p class="muted">Thay đổi vẫn lưu được, sẽ tự áp dụng khi board trực tuyến lại và có thông báo kết quả. ${S.NoCache
        ? 'Chưa có bản lưu cấu hình của board: lúc này chỉ thêm được thiết bị RS485 mới.' : `Đang hiện bản lưu lúc ${when(S.CachedAt)}.`}</p></div>`;
    }
    const q = S.Queue || [];
    if (!q.length) return h;
    return `${h}<div class="card"><h3>Thay đổi đã lưu</h3>${q.map((x) => `<div class="q"><div>${esc(x.label)}<div class="st ${esc(x.status)}">${QST[x.status] || esc(x.status)}${x.message ? `: ${esc(x.message)}` : ''}</div></div>
      <button type="button" data-q="${x.id}">${x.status === 'pending' ? 'Huỷ' : 'Ẩn'}</button></div>`).join('')}</div>`;
  }
  function wireQueue() {
    $('#ba-main', box).querySelectorAll('[data-q]').forEach((b) => { b.onclick = async () => {
      const s = session(); const [site, device] = gw.split('/'); b.disabled = true;
      try {
        await fetch(`${s.apiBase || location.origin}/api/v1/gateway/m/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ site, device, id: Number(b.dataset.q) }) });
      } catch { toast('Không kết nối được máy chủ.', 'bad'); }
      await refresh(); draw();
    }; });
  }
  /* Đang mất kết nối / còn thay đổi chờ: hỏi lại mỗi 15 giây để trạng thái tự đổi. Không vẽ đè lên bảng đang nhập. */
  let watchT = 0;
  function watch() {
    clearTimeout(watchT);
    if (!S || !(S.Offline || waiting().length)) return;
    watchT = setTimeout(async () => {
      if (!box) return;
      if (sheetOpen()) return watch();
      const was = waiting().length; const j = await m('GET', '/api/m/state');
      if (!box) return;
      if (!j.Ok) return watch();
      S = j;
      if (sheetOpen()) return watch();
      draw();
      if (was && !waiting().length) { toast('Board đã trực tuyến — đã xử lý các thay đổi đang chờ.', 'ok'); window.DevicesUi?.load?.().catch(() => {}); }
    }, 15000);
  }

  // ---------------- RS485
  function rsHtml() {
    const p = S.Port || {};
    const near = POLLS.reduce((a, b) => (Math.abs(b - p.PollMs) < Math.abs(a - p.PollMs) ? b : a), POLLS[0]);
    let h = S.NoCache ? '' : `<div class="card"><h3>Cổng RS485 (chung cho mọi thiết bị trên dây)</h3>
  <div class="row"><div><label>Tốc độ baud</label><select id="pb">${[1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].map((b) => `<option ${b === p.Baud ? 'selected' : ''}>${b}</option>`).join('')}</select></div>
  <div><label>Khung truyền</label><select id="pp">${[['None', '8-N-1'], ['Even', '8-E-1'], ['Odd', '8-O-1']].map(([v, n]) => `<option value="${v}"${v === p.Parity ? ' selected' : ''}>${n}</option>`).join('')}</select></div></div>
  <label>Chu kỳ đọc dữ liệu: <b id="pl">${near / 1000} giây</b></label><input id="pr" type="range" min="0" max="5" step="1" value="${POLLS.indexOf(near)}" style="padding:0">
  <p><button class="pri" style="width:100%" id="psave">Lưu cổng RS485</button></p>${p.Set ? '' : '<p class="muted">Chưa lưu — mặc định 9600, 8-N-1, 2 giây.</p>'}</div>`;
    const ds = [...devs('rs485'), ...(S.TcpOk ? ethDevs() : [])];
    h += ds.length || S.NoCache ? '' : '<p class="muted">Chưa có thiết bị RS485. Bấm nút bên dưới để thêm.</p>';
    for (const d of ds) {
      const pr = PR[d.Child];
      const set = [...(d.Model && d.Model !== 'custom' ? [['Mẫu', tplName(d.Model)]] : []), ...(d.Host ? [['Module Ethernet', `${d.Host}:${d.Port}`]] : []), ['Slave ID', d.Unit], ['Thông số', d.Fields.map((f) => `${f.Label}${f.Unit ? ` (${f.Unit})` : ''}`).join(', ')]];
      h += `<div class="card dev"><div class="t">${esc(d.Title)}${d.Paused ? ' <span class="muted">(tạm dừng)</span>' : ''}${queuedFor(`dev:${d.Child}`) ? ' <span class="st">⏳ chờ áp dụng</span>' : ''}</div>${kv(set)}
    <div class="vals">${S.Offline ? '<span class="muted">Chưa có giá trị đo (board mất kết nối)</span>' : valsHtml(d)}</div>
    ${pr ? `<div class="probe"><span class="dot ${pr.Ok ? 'on' : 'bad'}"></span>${pr.Ok ? (pr.Items || []).filter((x) => x.Value !== undefined).map((x) => `${fmt(x.Value)} ${esc(x.Unit)}`).join(' | ') : esc(pr.Msg || 'Không đọc được')}</div>` : ''}
    <div class="acts"><button class="pri" data-probe="${esc(d.Child)}"${S.Offline ? ' disabled' : ''}>Đọc thử</button><button data-edit="${esc(d.Child)}">Sửa</button><button class="dan" data-rm="${esc(d.Child)}">Xoá</button></div></div>`;
    }
    const other = (S.Devices || []).filter((d) => (d.Kind === 'tcp' && !(S.TcpOk && d.Host)) || d.Kind === 'other');
    if (other.length) h += `<p class="muted">Thiết bị khác (cài bằng GatewayApp): ${other.map((d) => esc(d.Title)).join(', ')}</p>`;
    return `${h}<button class="pri big" id="radd">＋ Thêm thiết bị RS485</button>${S.TcpOk && S.Custom ? '<button class="big" id="eadd" style="margin-top:8px">＋ Thêm thiết bị qua Ethernet (Modbus TCP)</button>' : ''}<button class="big" id="hwmodem" style="margin-top:8px">＋ Modem 4G (chọn mã)</button>`;
  }
  function wireRs() {
    const main = $('#ba-main', box);
    const pr0 = $('#pr', main);
    if (pr0) pr0.oninput = (e) => { $('#pl', main).textContent = `${[0.5, 1, 2, 5, 10][e.target.value]} giây`; };
    const psave = $('#psave', main);
    if (psave) psave.onclick = async () => {
      const j = await mut('PUT', '/api/m/port', { Baud: +$('#pb', main).value, Parity: $('#pp', main).value, PollMs: POLLS[$('#pr', main).value] });
      toast(j.Ok ? (j.Msg || 'Đã lưu') : (j.Msg || j.Err), j.Ok ? 'ok' : 'bad'); draw();
    };
    $('#radd', main).onclick = () => devSheet('');
    const eadd = $('#eadd', main); if (eadd) eadd.onclick = () => regSheet('', true);
    const hm = $('#hwmodem', box); if (hm) hm.onclick = () => hwSheet('modem');
    main.querySelectorAll('[data-probe]').forEach((b) => { b.onclick = async () => {
      const c = b.dataset.probe; PR[c] = { Ok: true, Items: [], Msg: '' }; toast('Đang đọc thử…');
      const j = await m('POST', '/api/m/probe', { Child: c }); PR[c] = j; draw();
      toast(j.Ok ? 'Đọc được — đấu dây đúng' : `Không đọc được: ${j.Msg || ''}`, j.Ok ? 'ok' : 'bad');
    }; });
    main.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => (ethDevs().some((d) => d.Child === b.dataset.edit) ? regSheet(b.dataset.edit, true) : devSheet(b.dataset.edit)); });
    main.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => removeDev(b.dataset.rm, true); });
  }
  async function removeDev(c, rs) {
    const d = (S.Devices || []).find((x) => x.Child === c);
    if (!await window.IosUI.confirm(rs ? `Xoá "${d.Title}"? Thông số của thiết bị này sẽ không còn hiện trên app.` : `Bỏ "${d.Title}" khỏi app?`)) return;
    const j = await mut('POST', '/api/m/remove', { Child: c });
    toast(j.Msg || (j.Ok ? 'Đã xoá' : j.Err), j.Ok ? 'ok' : 'bad'); draw(); if (j.Ok) window.DevicesUi?.load?.().catch(() => {});
  }

  /* Board có S.Custom: thiết bị RS485 khai theo TỪNG THANH GHI (đọc + ghi), không cần biết trước loại thiết bị. Board cũ: chọn theo mẫu. */
  const devSheet = (child) => (S?.Custom ? regSheet(child) : tplSheet(child));

  const NAMES = [['Nhiệt độ', '°C'], ['Độ ẩm', '%'], ['Áp suất', 'bar'], ['Lưu lượng', 'm³/h'], ['Mức nước', '%'], ['Điện áp', 'V'], ['Dòng điện', 'A'], ['Công suất', 'kW'], ['Điện năng', 'kWh'], ['Tần số', 'Hz'], ['Tốc độ', 'rpm'], ['Clo dư', 'mg/L'], ['Độ đục', 'NTU'], ['pH', ''], ['Chạy / dừng', ''], ['Trạng thái', ''], ['Mã lỗi', '']];
  const WORDS = { UInt16: 1, Int16: 1, Bool: 1, UInt32: 2, Int32: 2, Float32: 2, Float64: 4 };
  const TYPE_NAMES = [['UInt16', 'Số nguyên 16 bit'], ['Int16', 'Số nguyên 16 bit có dấu'], ['UInt32', 'Số nguyên 32 bit'], ['Int32', 'Số nguyên 32 bit có dấu'], ['Float32', 'Số thực 32 bit'], ['Float64', 'Số thực 64 bit'], ['Bool', 'Đóng / mở (0, 1)']];
  const ORDER16 = [['AB', 'AB — thường gặp'], ['BA', 'BA — đảo byte']];
  const ORDER32 = [['ABCD', 'ABCD — thường gặp'], ['CDAB', 'CDAB — đảo word'], ['BADC', 'BADC — đảo byte'], ['DCBA', 'DCBA — đảo cả hai']];
  const opts = (list, sel) => list.map(([v, n]) => `<option value="${v}"${String(v) === String(sel) ? ' selected' : ''}>${n}</option>`).join('');
  const fixOrder = (type, order) => (WORDS[type] === 1 ? (order === 'BA' || order === 'BADC' || order === 'DCBA' ? 'BA' : 'AB') : (ORDER32.some(([v]) => v === order) ? order : 'ABCD'));
  const slugOf = (s, sep, max) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, sep).slice(0, max).replace(/^[-_]+|[-_]+$/g, '');
  const newReg = (prev) => ({ key: '', label: '', unit: '', addr: prev ? Number(prev.addr || 0) + (WORDS[prev.type] || 1) : 0, fc: prev?.fc || 3, type: prev?.type || 'UInt16', order: prev?.order || 'AB', scale: 1, access: 'r', kind: 'gauge' });
  const given = (v) => v !== '' && v !== undefined && v !== null;

  /** Danh sách thanh ghi đang nhập → "mẫu thiết bị" gửi xuống board (khoá giữ nguyên khi sửa để không đứt mục đã gắn). */
  function toTpl() {
    const used = new Set(F.regs.map((r) => r.key).filter(Boolean)); const seen = new Set();
    const fields = F.regs.map((r) => {
      let key = r.key && !seen.has(r.key) ? r.key : '';
      if (!key) { const base = slugOf(r.label, '_', 28) || `r${r.addr}`; key = base; for (let i = 2; used.has(key) || seen.has(key); i++) key = `${base}_${i}`; r.key = key; }
      seen.add(key);
      const access = r.fc === 4 ? 'r' : r.access;
      const f = { key, label: r.label.trim() || `Thanh ghi ${r.addr}`, unit: r.unit.trim(), addr: Number(r.addr), fc: r.fc, type: r.type, order: r.order, scale: access !== 'r' && r.kind === 'toggle' ? 1 : Number(r.scale) || 1, access, kind: access === 'r' ? (r.kind === 'number' ? 'number' : 'gauge') : (r.kind === 'toggle' ? 'toggle' : 'slider') };
      if (access === 'r') { if (given(r.min)) f.min = Number(r.min); if (given(r.max)) f.max = Number(r.max); }
      else {
        if (r.wfc === 16 || WORDS[r.type] > 1) f.wfc = 16;
        if (f.kind === 'slider') { if (given(r.min)) f.min = Number(r.min); if (given(r.max)) f.max = Number(r.max); }
        else { for (const k of ['von', 'voff', 'ron', 'raddr']) if (given(r[k]) && WORDS[r.type] === 1) f[k] = Number(r[k]); if (r.on) f.on = r.on; if (r.off) f.off = r.off; }
      }
      return f;
    });
    return { id: slugOf(F.title, '-', 24) || 'rs485', name: F.title.trim() || 'Thiết bị RS485', icon: F.icon, fields };
  }
  const regErr = () => {
    if (F.tcp && !/^(\d{1,3}\.){3}\d{1,3}$/.test(F.tcp.Host)) return 'Nhập địa chỉ IP của module Ethernet.';
    if (!F.regs.length) return 'Thêm ít nhất một thanh ghi.';
    for (const [i, r] of F.regs.entries()) {
      if (!given(r.addr) || !Number.isInteger(Number(r.addr)) || r.addr < 0 || r.addr > 65535) return `Thanh ghi số ${i + 1}: địa chỉ từ 0 đến 65535.`;
      if (given(r.min) && given(r.max) && Number(r.min) > Number(r.max)) return `Thanh ghi số ${i + 1}: Min lớn hơn Max.`;
    }
    return '';
  };

  async function regSheet(child, eth) {
    const old = eth && child ? ethDevs().find((x) => x.Child === child) : null;
    F = { child: child || '', title: '', unit: eth ? 1 : nextFree(), regs: [newReg()], read: {}, note: '', saved: Boolean(child), icon: ((k) => (typeOk(DEV_TYPES, k) ? k : ''))(child && S?.Devices?.find((x) => x.Child === child)?.Icon), every: (child && S?.Devices?.find((x) => x.Child === child)?.Every) || 0,
      tcp: eth ? { Host: old?.Host || '', Port: old?.Port || 502 } : null };
    if (!child) return sheetReg();
    const mine = F;
    openSheet('<p class="muted">Đang đọc thiết bị…</p><div class="acts"><button type="button" id="scancel">Huỷ</button></div>');
    $('#scancel', box).onclick = closeSheet;
    const j = await m('POST', '/api/m/regs', { Child: child });
    if (!box || F !== mine) return;
    if (!j.Ok) { closeSheet(); return toast(j.Msg || 'Không đọc được thiết bị', 'bad'); }
    if (j.Tcp) F.tcp = { Host: j.Tcp.Host, Port: j.Tcp.Port };
    Object.assign(F, { title: j.Title || '', unit: j.Unit, regs: (j.Fields || []).map((f) => ({ ...f, label: f.label || f.key, unit: f.unit || '', order: fixOrder(f.type, f.order), kind: f.access === 'r' ? (f.kind === 'number' ? 'number' : 'gauge') : (f.kind === 'toggle' ? 'toggle' : 'slider') })) });
    sheetReg();
    displayApi('GET', child).then((d) => { if (!d?.fields || F !== mine) return; let any = false; for (const r of F.regs) { const st = d.fields[r.key]?.states; if (st) { r.statesTxt = r.statesSaved = statesText(st); any = true; } } if (any) sheetReg(); });
  }

  function regHtml(r, i) {
    const read = F.read[r.key]; const w = r.fc !== 4 && r.access !== 'r'; const tg = r.kind === 'toggle';
    const num = (k, label, ph = '') => `<div><label>${label}</label><input data-k="${k}" type="number" inputmode="decimal" placeholder="${ph}" value="${esc(r[k] ?? '')}"></div>`;
    const readLine = read ? (read.Err ? `<span class="dot bad"></span><span class="errtx">${esc(read.Err)}</span>` : `<span class="dot on"></span>Đọc được: <b>${fmt(read.Value)}</b> ${esc(r.unit)}`) : r.access === 'w' ? '<span class="muted">Chỉ ghi</span>' : '<span class="muted">Chưa đọc</span>';
    const test = !w || S?.Offline ? '' : !F.saved ? '<p class="muted">Lưu thiết bị rồi mới ghi thử được.</p>'
      : tg ? `<div class="acts"><button type="button" data-w="${i}" data-v="1">Ghi: ${esc(r.on || 'Bật')}</button><button type="button" data-w="${i}" data-v="0">Ghi: ${esc(r.off || 'Tắt')}</button></div>`
        : `<div class="row" style="align-items:flex-end"><div><label>Ghi thử giá trị</label><input data-wv="${i}" type="number" inputmode="decimal"></div><button type="button" data-w="${i}" style="flex:none">Ghi</button></div>`;
    return `<div class="tpl" data-r="${i}">
      <div class="row"><div style="flex:2"><label>Tên số liệu</label><input data-k="label" list="ba-names" maxlength="40" placeholder="Ví dụ: Nhiệt độ" value="${esc(r.label)}"></div><div><label>Địa chỉ thanh ghi</label><input data-k="addr" type="number" inputmode="numeric" min="0" max="65535" value="${esc(r.addr)}"></div></div>
      <div class="row"><div><label>Đọc / ghi</label><select data-k="access"${r.fc === 4 ? ' disabled' : ''}>${opts([['r', 'Chỉ đọc'], ['rw', 'Đọc và ghi'], ['w', 'Chỉ ghi (lệnh)']], r.fc === 4 ? 'r' : r.access)}</select></div><div><label>Đơn vị</label><input data-k="unit" maxlength="12" value="${esc(r.unit)}"></div></div>
      <div class="row"><div><label>Loại thanh ghi</label><select data-k="fc">${opts([[3, 'Holding (FC03)'], [4, 'Input (FC04, chỉ đọc)']], r.fc)}</select></div><div><label>Kiểu dữ liệu</label><select data-k="type">${opts(TYPE_NAMES, r.type)}</select></div></div>
      <div class="row"><div><label>Thứ tự byte</label><select data-k="order">${opts(WORDS[r.type] === 1 ? ORDER16 : ORDER32, r.order)}</select></div>${w && tg ? '<div></div>' : `<div><label>Chia cho</label><input data-k="scale" type="number" inputmode="decimal" list="ba-scales" value="${esc(r.scale)}"></div>`}</div>
      ${w ? `<div class="row"><div><label>Điều khiển kiểu</label><select data-k="kind">${opts([['slider', 'Đặt giá trị (số)'], ['toggle', 'Bật / tắt']], tg ? 'toggle' : 'slider')}</select></div><div><label>Lệnh ghi</label><select data-k="wfc">${opts(WORDS[r.type] > 1 ? [[16, 'FC16']] : [[6, 'FC06 (thường gặp)'], [16, 'FC16']], r.wfc === 16 || WORDS[r.type] > 1 ? 16 : 6)}</select></div></div>
        ${tg ? `<div class="row"><div><label>Chữ khi bật</label><input data-k="on" maxlength="16" placeholder="Bật" value="${esc(r.on || '')}"></div><div><label>Chữ khi tắt</label><input data-k="off" maxlength="16" placeholder="Tắt" value="${esc(r.off || '')}"></div></div>
        ${WORDS[r.type] === 1 ? `<details${r.open ? ' open' : ''}><summary>Thiết bị dùng số khác 1 / 0 (biến tần…)</summary><div class="row">${num('von', 'Ghi khi Bật', '1')}${num('voff', 'Ghi khi Tắt', '0')}</div><div class="row">${num('raddr', 'Thanh ghi trạng thái', 'như trên')}${num('ron', 'Đọc ra = đang bật', '')}</div></details>` : ''}`
    : `<div class="row">${num('min', 'Cho ghi nhỏ nhất', 'không giới hạn')}${num('max', 'Cho ghi lớn nhất', 'không giới hạn')}</div>`}`
    : `<div class="row">${num('min', 'Thang đồng hồ từ', '0')}${num('max', 'đến', '100')}</div>
      <div class="row"><div style="flex:1 1 100%"><label>Mã trạng thái (tuỳ chọn)</label><input data-k="statesTxt" maxlength="200" placeholder="0=Dừng, 1=Chạy, 2=Lỗi" value="${esc(r.statesTxt || '')}"><div class="muted" style="font-size:12px">Chỉ điền nếu số này là MÃ (chế độ, lỗi…) thay vì số đo: biểu đồ sẽ tô màu từng mã và tính thời gian ở mỗi mã.</div></div></div>`}
      <div class="row" style="align-items:center;margin-top:8px"><div>${readLine}</div><button type="button" class="dan" data-del="${i}" style="flex:none">Bỏ</button></div>${test}</div>`;
  }

  /** Chọn mã thiết bị đã lưu trên máy chủ: điền đủ Slave ID, thanh ghi, IP module mặc định — chỉ còn bấm Lưu. */
  function useTpl(id) {
    const t = (CAT || []).find((x) => x.id === id); F.model = id; F.read = {}; F.saved = false;
    if (!t) return;
    if (!F.title) F.title = t.name;
    F.serial = t.serial;
    if (typeOk(DEV_TYPES, t.icon)) F.icon = t.icon;
    if (t.unit && !unitUser(t.unit)) F.unit = t.unit;
    if (F.tcp && !F.tcp.Host) F.tcp.Host = '192.168.10.10';
    F.regs = t.fields.map((f) => ({ ...f, label: f.label || f.key, unit: f.unit || '', order: fixOrder(f.type, f.order), kind: f.access === 'r' ? (f.kind === 'number' ? 'number' : 'gauge') : (f.kind === 'toggle' ? 'toggle' : 'slider') }));
    sheetReg();
  }

  const EVERY = [[0, 'Theo chu kỳ chung'], [1000, '1 giây'], [2000, '2 giây'], [5000, '5 giây'], [10000, '10 giây'], [30000, '30 giây'], [60000, '60 giây']];
  const everyHtml = () => (S?.DevEvery ? `<label>Chu kỳ đọc thiết bị này</label><select id="ev">${EVERY.map(([v, n]) => `<option value="${v}"${v === (F.every || 0) ? ' selected' : ''}>${n}</option>`).join('')}</select><p class="muted">Thiết bị đổi chậm (công tơ, nhiệt độ) đặt chu kỳ dài để thiết bị khác được đọc nhanh hơn.</p>` : '');
  const everyWire = (sh) => { const el = $('#ev', sh); if (el) el.onchange = () => { F.every = Number(el.value); F.saved = false; }; };
  const everyArg = () => (S?.DevEvery ? F.every || 0 : undefined);

  function sheetReg() {
    const used = unitUser(F.unit);
    const wrap = $('#ba-sheet .in', box); const top = wrap?.scrollTop || 0;
    openSheet(`<h3>${F.child ? 'Sửa thiết bị' : F.tcp ? 'Thêm thiết bị qua Ethernet' : 'Thêm thiết bị RS485'}</h3>
      ${F.tcp ? `<div class="row"><div style="flex:2"><label>Địa chỉ IP của module Ethernet</label><input id="eh" inputmode="decimal" maxlength="15" placeholder="Ví dụ: 192.168.10.10" value="${esc(F.tcp.Host)}"></div><div><label>Cổng</label><input id="ep" type="number" inputmode="numeric" min="1" max="65535" value="${esc(F.tcp.Port)}"></div></div>
      <p class="muted">Module phải cùng mạng với board. Cắm thẳng module vào board (không qua router): đặt module trong dải 192.168.10.x. Module RS485 → Ethernet đặt ở chế độ “Modbus TCP ↔ RTU”.</p>${F.child ? '' : '<button type="button" class="big" id="hweth">Module mới? Cài bằng board (không cần máy tính)</button>'}` : ''}
      ${!F.child && CAT?.length ? `<label>Thiết bị mẫu có sẵn</label><select id="usetpl"><option value="">— Tự khai từng thanh ghi —</option>${opts(CAT.map((t) => [esc(t.id), esc(t.name)]), F.model || '')}</select>` : ''}
      <label>Tên thiết bị</label><input id="ti" maxlength="40" placeholder="Ví dụ: Biến tần bơm 1" value="${esc(F.title)}">
      <label>Loại thiết bị (bắt buộc)</label><select id="dtype"><option value="">— Chọn loại —</option>${opts(DEV_TYPES, F.icon || '')}</select>
      <label>Địa chỉ trạm (Slave ID)</label>
      <div class="stepper"><button type="button" data-u="-1">−</button><input id="un" type="number" inputmode="numeric" min="1" max="247" value="${F.unit}" class="${used ? 'err' : ''}"><button type="button" data-u="1">+</button></div>
      ${used ? `<div class="errtx">Địa chỉ ID ${F.unit} đã dùng cho "${esc(used.Title)}", chọn số khác (gợi ý: ID ${nextFree(F.unit)}).</div>` : ''}
      ${everyHtml()}
      <p class="muted">Chưa rõ thiết bị? Thêm vài thanh ghi liên tiếp, bấm “Đọc thử”, giữ lại thanh ghi ra số đúng.</p>
      <datalist id="ba-names">${NAMES.map(([n]) => `<option value="${n}">`).join('')}</datalist><datalist id="ba-scales"><option value="1"><option value="10"><option value="100"><option value="1000"></datalist>
      <label>Thanh ghi</label>${F.regs.map(regHtml).join('')}
      <div class="acts"><button type="button" id="radd1">＋ 1 thanh ghi</button><button type="button" id="radd5">＋ 5 liên tiếp</button></div>
      <p class="muted" id="rnote">${esc(F.note)}</p>
      <div class="acts" style="margin-top:16px"><button type="button" id="scancel">Đóng</button><button type="button" id="sprobe"${used || S.Offline ? ' disabled' : ''}>Đọc thử</button><button type="button" class="pri" id="ssave"${used ? ' disabled' : ''}>Lưu</button></div>`);
    const sh = $('#ba-sheetIn', box);
    const again = $('#ba-sheet .in', box); if (again) again.scrollTop = top;
    const dirty = (r) => { F.saved = false; if (r) delete F.read[r.key]; };
    $('#ti', sh).oninput = (e) => { F.title = e.target.value; };
    $('#dtype', sh).onchange = (e) => { F.icon = e.target.value; F.saved = false; };
    everyWire(sh);
    const he = $('#hweth', sh); if (he) he.onclick = () => hwSheet('eth', { model: F.model, serial: F.serial });
    const use = $('#usetpl', sh);
    if (use) use.onchange = () => { useTpl(use.value); };
    for (const [id, k] of [['#eh', 'Host'], ['#ep', 'Port']]) { const el = $(id, sh); if (el) el.oninput = () => { F.tcp[k] = k === 'Port' ? Number(el.value) : el.value.trim(); F.saved = false; F.read = {}; }; }
    sh.querySelectorAll('[data-u]').forEach((b) => { b.onclick = () => { F.unit = Math.min(247, Math.max(1, F.unit + Number(b.dataset.u))); F.read = {}; dirty(); sheetReg(); }; });
    $('#un', sh).onchange = (e) => { F.unit = Math.min(247, Math.max(1, +e.target.value || 1)); F.read = {}; dirty(); sheetReg(); };
    sh.querySelectorAll('[data-r]').forEach((card) => {
      const r = F.regs[+card.dataset.r];
      const det = card.querySelector('details'); if (det) det.ontoggle = () => { r.open = det.open; };
      card.querySelectorAll('[data-k]').forEach((el) => {
        const k = el.dataset.k;
        el[el.tagName === 'SELECT' ? 'onchange' : 'oninput'] = () => {
          r[k] = k === 'fc' || k === 'wfc' ? Number(el.value) : el.value;
          if (k === 'type') r.order = fixOrder(r.type, r.order);
          const hit = k === 'label' && NAMES.find(([n]) => n === el.value);
          if (hit && !r.unit) { r.unit = hit[1]; card.querySelector('[data-k="unit"]').value = hit[1]; }
          if (k === 'statesTxt') return;   // lưu riêng phía server, không đụng cấu hình board
          if (k === 'label' || k === 'unit') { F.saved = false; return; }
          dirty(r);
          if (el.tagName === 'SELECT') sheetReg();
        };
      });
    });
    sh.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { F.regs.splice(+b.dataset.del, 1); dirty(); sheetReg(); }; });
    const add = (n) => { for (let i = 0; i < n; i++) F.regs.push(newReg(F.regs[F.regs.length - 1])); dirty(); sheetReg(); };
    $('#radd1', sh).onclick = () => add(1);
    $('#radd5', sh).onclick = () => add(5);
    $('#scancel', sh).onclick = closeSheet;
    $('#sprobe', sh).onclick = () => testRead();
    $('#ssave', sh).onclick = saveReg;
    withAlerts($('#ssave', sh));
    sh.querySelectorAll('[data-w]').forEach((b) => { b.onclick = () => testWrite(+b.dataset.w, b.dataset.v ?? $(`[data-wv="${b.dataset.w}"]`, sh).value); });
  }
  const sheetOpen = () => Boolean(box) && $('#ba-sheet', box).className.includes('open');
  function note(t) { F.note = t; const el = sheetOpen() && $('#rnote', box); if (el) el.textContent = t; }

  /** Đọc thử: chưa lưu → board đọc theo danh sách đang nhập; đã lưu → đọc đúng thiết bị đã lưu. */
  async function testRead(quiet) {
    const bad = regErr() || (F.icon ? '' : 'Chọn loại thiết bị trước khi lưu.'); if (bad) return toast(bad, 'bad');
    // board chưa lưu cổng RS485 lần nào thì không đọc được → lưu luôn thông số đang hiện (mặc định 9600 8-N-1)
    if (!F.tcp && S?.Port && !S.Port.Set) await mut('PUT', '/api/m/port', { Baud: S.Port.Baud, Parity: S.Port.Parity, PollMs: S.Port.PollMs });
    const mine = F; if (!quiet) note('Đang đọc thử…');
    const j = await m('POST', '/api/m/probe', F.saved ? { Child: F.child } : { Custom: toTpl(), Unit: F.unit, Tcp: F.tcp || undefined });
    if (!box || F !== mine) return;
    F.read = {}; for (const x of j.Items || []) F.read[x.Field] = x;
    F.note = j.Ok ? 'Đọc được. Số nào vô lý thì đổi “Chia cho”, kiểu dữ liệu hoặc thứ tự byte rồi đọc lại.' : `Chưa đọc được: ${j.Msg || ''} Kiểm tra dây A/B, Slave ID và tốc độ cổng RS485.`;
    if (sheetOpen()) sheetReg();
  }
  async function saveReg() {
    const bad = regErr(); if (bad) return toast(bad, 'bad');
    const mine = F; const btn = $('#ssave', box); btn.disabled = true; btn.textContent = 'Đang lưu…';
    if (!await saveAlerts()) { if (F === mine) sheetReg(); return; }
    const j = await mut('POST', '/api/m/device', { Custom: toTpl(), Unit: F.unit, Title: F.title.trim(), Child: F.child || undefined, Tcp: F.tcp || undefined, Every: everyArg() });
    if (!box || F !== mine) return;
    if (!j.Ok) { if (j.Suggest) F.unit = j.Suggest; toast(j.Msg || j.Err || 'Không lưu được', 'bad'); return sheetReg(); }
    if (j.Queued) { closeSheet(); toast(j.Msg, 'ok'); return draw(); }
    F.child = j.Child || F.child; F.saved = true; F.note = 'Đã lưu. Đang đọc thử…';
    await saveStates();
    toast('Đã lưu', 'ok'); draw(); sheetReg(); window.DevicesUi?.load?.().catch(() => {});
    await testRead(true);
  }
  /** Ghi thử đi đúng đường điều khiển bình thường (server ký lệnh, board giữ mọi lớp chặn), rồi đọc lại. */
  async function testWrite(i, raw) {
    const r = F.regs[i]; const v = Number(raw);
    if (raw === '' || !Number.isFinite(v)) return toast('Nhập giá trị cần ghi.', 'bad');
    if (!window.Ctl?.send) return toast('Trang này không gửi được lệnh.', 'bad');
    const mine = F; note(`Đang ghi ${r.label || r.key} = ${v}…`);
    const j = await window.Ctl.send({ child: F.child, key: r.key, v, gw });
    if (!box || F !== mine) return;
    if (!j?.ok) { const why = window.ErrText?.(j?.error, j?.status) || j?.error || 'lỗi'; note(`Chưa ghi được: ${why}`); return toast(`Chưa ghi được: ${why}`, 'bad'); }
    await new Promise((res) => setTimeout(res, 2500));
    if (!box || F !== mine) return;
    await testRead(true);
    if (F === mine) note(`Đã gửi lệnh ghi ${r.label || r.key} = ${v}. Số “Đọc được” ở trên là giá trị board đọc lại.`);
  }

  async function tplSheet(child) {
    const d = child ? devs('rs485').find((x) => x.Child === child) : null;
    F = { child: child || '', tpl: d ? d.Model : '', unit: d ? d.Unit : nextFree(), title: d ? d.Title : '', show: d ? d.Fields.map((f) => f.Field) : null, every: d?.Every || 0 };
    openSheet('<p class="muted">Đang tải…</p>');
    if (!CAT) { const c = await m('POST', '/api/m/catalog', {}); if (c.Ok) CAT = c.Templates || []; else { closeSheet(); return toast(c.Msg || 'Không tải được thiết bị mẫu', 'bad'); } }
    sheetDev();
  }
  function sheetDev() {
    const t = CAT.find((x) => x.id === F.tpl);
    const used = unitUser(F.unit);
    const brands = [...new Set(CAT.map((x) => x.brand || 'Khác'))];
    let h = `<h3>${F.child ? 'Sửa thiết bị' : 'Thêm thiết bị RS485'}</h3><label>1. Loại thiết bị</label>
      <select id="tpl"><option value="">— Chọn loại thiết bị —</option>${brands.map((b) => `<optgroup label="${esc(b)}">${CAT.filter((x) => (x.brand || 'Khác') === b).map((x) => `<option value="${esc(x.id)}"${x.id === F.tpl ? ' selected' : ''}>${esc(x.name)}${x.model ? ` · ${esc(x.model)}` : ''}</option>`).join('')}</optgroup>`).join('')}</select>
      ${t ? `<div class="tpl sel"><b>${esc(t.name)}</b><br><small>${esc(t.brand)} ${esc(t.model)} · mặc định ${t.serial.baud} 8-${t.serial.parity[0]}-1${t.note ? ` · ${esc(t.note)}` : ''}</small></div>` : !F.child ? '<p class="muted">Chưa có mẫu phù hợp? Nhờ kỹ sư thêm mẫu rồi mở lại.</p>' : '<p class="errtx">Thiết bị này không còn mẫu tương ứng trong thư viện. Muốn sửa thì chọn một loại — cấu hình thông số cũ sẽ được thay bằng mẫu đó.</p>'}
      <label>2. Địa chỉ trạm (Slave ID)</label>
      <div class="stepper"><button type="button" data-u="-1">−</button><input id="un" type="number" inputmode="numeric" min="1" max="247" value="${F.unit}" class="${used ? 'err' : ''}"><button type="button" data-u="1">+</button></div>
      ${used ? `<div class="errtx">Địa chỉ ID ${F.unit} đã dùng cho "${esc(used.Title)}", vui lòng chọn số khác (gợi ý: ID ${nextFree(F.unit)}).</div>` : ''}
      <label>3. Tên gọi hiển thị trên app</label><input id="ti" placeholder="${esc(t ? t.name : 'Ví dụ: Quạt hút xưởng 1')}" value="${esc(F.title)}">${everyHtml()}`;
    if (t) {
      const show = F.show || t.fields.filter((f) => f.show !== false).map((f) => f.key); F.show = show;
      h += `<label>Thông số hiện trên app chủ xưởng</label>${t.fields.map((f) => `<label class="chk"><input type="checkbox" data-f="${esc(f.key)}"${show.includes(f.key) ? ' checked' : ''}><span>${esc(f.label)}${f.unit ? ` (${esc(f.unit)})` : ''}${f.access === 'w' ? ' <small class="muted">· lệnh</small>' : f.access === 'rw' ? ' <small class="muted">· đọc/ghi</small>' : ''}</span></label>`).join('')}<div id="pp2"></div>`;
    }
    h += `<div class="acts" style="margin-top:16px"><button type="button" id="scancel">Huỷ</button>${t ? '<button type="button" id="sprobe">Đọc thử</button>' : ''}<button type="button" class="pri" id="ssave"${!t || used ? ' disabled' : ''}>Lưu</button></div>`;
    $('#ba-sheetIn', box).innerHTML = h;
    const sh = $('#ba-sheetIn', box);
    $('#tpl', sh).onchange = (e) => { F.tpl = e.target.value; F.show = null; sheetDev(); };
    sh.querySelectorAll('[data-u]').forEach((b) => { b.onclick = () => { F.unit = Math.min(247, Math.max(1, F.unit + Number(b.dataset.u))); sheetDev(); }; });
    $('#un', sh).onchange = (e) => { F.unit = Math.min(247, Math.max(1, +e.target.value || 1)); sheetDev(); };
    $('#ti', sh).oninput = (e) => { F.title = e.target.value; };
    everyWire(sh);
    sh.querySelectorAll('[data-f]').forEach((c) => { c.onchange = () => { F.show = F.show.filter((x) => x !== c.dataset.f); if (c.checked) F.show.push(c.dataset.f); }; });
    $('#scancel', sh).onclick = closeSheet;
    $('#sprobe', sh)?.addEventListener('click', async () => {
      $('#pp2', sh).innerHTML = '<div class="probe">Đang đọc thử…</div>';
      const j = await m('POST', '/api/m/probe', { Template: F.tpl, Unit: F.unit });
      $('#pp2', sh).innerHTML = `<div class="probe"><span class="dot ${j.Ok ? 'on' : 'bad'}"></span>${j.Ok ? (j.Items || []).map((x) => (x.Value !== undefined ? `${esc(x.Label)}: <b>${fmt(x.Value)}</b> ${esc(x.Unit)}` : `${esc(x.Label)}: ${esc(x.Err)}`)).join('<br>') : esc(j.Msg || j.Err || 'Không đọc được')}</div>`;
    });
    withAlerts($('#ssave', sh));
    $('#ssave', sh).onclick = async () => {
      if (!await saveAlerts()) return;
      const j = await mut('POST', '/api/m/device', { Template: F.tpl, Unit: F.unit, Title: F.title.trim(), Show: F.show, Child: F.child || undefined, Every: everyArg() });
      if (!j.Ok) { if (j.Suggest) F.unit = j.Suggest; toast(j.Msg || j.Err, 'bad'); return sheetDev(); }
      closeSheet(); toast(j.Msg || 'Đã lưu — bấm "Đọc thử" để kiểm tra đấu dây', j.Msg ? '' : 'ok'); draw();
      window.DevicesUi?.load?.().catch(() => {});
      if (j.Child) { PR[j.Child] = { Ok: true, Items: [], Msg: '' }; m('POST', '/api/m/probe', { Child: j.Child }).then((p) => { PR[j.Child] = p; if (TAB === 'rs') draw(); }); }
    };
  }

  // ---------------- DI / DO
  function ioHtml() {
    if (S.NoCache) return '<p class="muted">Chưa có bản lưu DI / DO của board. Mở lại mục này khi board trực tuyến.</p>';
    const ncOf = (d) => Boolean(d && d.Fields.some((x) => (x.Field === 'in' || x.Field === 'fb') && x.Nc));
    let h = '<div class="card"><h3>Đầu ra DO (relay / transistor)</h3><p class="muted">Đặt tên để hiện trên app. Bật / tắt thử relay chỉ làm tại chỗ trên trang cài đặt của board (nhấn BOOT).</p><div class="grid">';
    for (let i = 1; i <= 8; i++) {
      const d = chOwner('do', i); const on = (S.Do || [])[i - 1];
      const fbf = d && d.Fields.find((x) => x.Field === 'fb');
      const out = d && d.Fields.find((x) => x.Field === 'on');
      const set = d ? [['Loại', iconName(d.Icon)], ['Chữ bật / tắt', `${out?.On || 'Bật'} / ${out?.Off || 'Tắt'}`], ['Phản hồi', fbf ? `${fbf.Label.replace('Phản hồi ', '')} · ${ncOf(d) ? 'NC' : 'NO'}` : 'không có']] : [];
      h += `<div class="ch"><div class="n"><span class="dot ${on ? 'on' : ''}"></span>DO${i}${queuedFor(`dio:do:${i}`) ? ' <span class="st">⏳ chờ</span>' : ''}</div><div class="nm">${d ? esc(d.Title) : '<span class="muted">chưa dùng</span>'}</div>
    ${d ? kv(set) : ''}
    <div class="acts"><button data-dio="do:${i}">${d ? 'Sửa' : 'Đặt tên'}</button>${d ? `<button class="dan" data-dio-rm="${esc(d.Child)}">✕</button>` : ''}</div></div>`;
    }
    h += `</div>${S.DoOk === false ? '<p class="errtx">⚠ Không điều khiển được DO (chip TCA9554 không trả lời)</p>' : ''}</div><div class="card"><h3>Đầu vào DI</h3><p class="muted">Chấm xanh = có tín hiệu (cập nhật khi mở lại).</p><div class="grid">`;
    for (let i = 1; i <= 8; i++) {
      const d = chOwner('di', i); const on = (S.Di || [])[i - 1]; const used = !d && fbUser(i);
      if (used) {
        h += `<div class="ch"><div class="n"><span class="dot ${on ? 'on' : ''}"></span>DI${i} · ${on ? 'CÓ' : 'không'}</div><div class="nm">Phản hồi DO${used.ch}</div><div class="muted">${esc(used.d.Title)} · ${ncOf(used.d) ? 'NC' : 'NO'}</div>
    <div class="acts"><button data-dio="do:${used.ch}">Sửa DO${used.ch}</button></div></div>`;
        continue;
      }
      h += `<div class="ch"><div class="n"><span class="dot ${on ? 'on' : ''}"></span>DI${i} · ${S.Offline ? '—' : on ? 'CÓ' : 'không'}${queuedFor(`dio:di:${i}`) ? ' <span class="st">⏳ chờ</span>' : ''}</div><div class="nm">${d ? esc(d.Title) : '<span class="muted">chưa dùng</span>'}</div>
    ${d ? `<div class="muted">${ncOf(d) ? 'Thường đóng (NC)' : 'Thường mở (NO)'}</div>` : ''}
    <div class="acts"><button data-dio="di:${i}">${d ? 'Sửa' : 'Đặt tên'}</button>${d ? `<button class="dan" data-dio-rm="${esc(d.Child)}">✕</button>` : ''}</div></div>`;
    }
    return `${h}</div></div>`;
  }
  function wireIo() {
    const main = $('#ba-main', box);
    main.querySelectorAll('[data-dio]').forEach((b) => { b.onclick = () => { const [k, c] = b.dataset.dio.split(':'); dioSheet(k, +c); }; });
    main.querySelectorAll('[data-dio-rm]').forEach((b) => { b.onclick = () => removeDev(b.dataset.dioRm, false); });
  }
  function dioSheet(kind, ch) {
    const d = chOwner(kind, ch); let fb = 0;
    if (d && kind === 'do') { const f = d.Fields.find((x) => x.Field === 'fb'); if (f) { const mm = /DI(\d)/.exec(f.Label); fb = mm ? +mm[1] : 0; } }
    const ncOld = Boolean(d && d.Fields.some((x) => (x.Field === 'in' || x.Field === 'fb') && x.Nc));
    const out = d && d.Fields.find((x) => x.Field === 'on');
    F = { kind, ch, child: d ? d.Child : '', icon: d && typeOk(kind === 'do' ? ICONS : DI_ICONS, d.Icon) ? d.Icon : '' };
    openSheet(`<h3>${kind.toUpperCase()}${ch}</h3>
      <label>Loại (bắt buộc)</label><div class="acts" style="flex-wrap:wrap">${(kind === 'do' ? ICONS : DI_ICONS).map(([k, n]) => `<button type="button" class="${F.icon === k ? 'sel' : ''}" data-ic="${k}">${n}</button>`).join('')}</div>
      <label>Tên hiện trên app</label><input id="dn" value="${esc(d ? d.Title : '')}" placeholder="${kind === 'do' ? 'Ví dụ: Đèn kho' : 'Ví dụ: Cửa tủ mở'}">
      ${kind === 'do' ? `<label>Tín hiệu phản hồi (DI nối tiếp điểm phụ / cảm biến chạy)</label><select id="fb"><option value="0">Không có</option>${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<option value="${i}"${i === fb ? ' selected' : ''}>DI${i}</option>`).join('')}</select>` : ''}
      ${kind === 'do' ? `<div class="row"><div><label>Chữ khi bật</label><input id="on" maxlength="16" value="${esc(out?.On || 'Bật')}"></div><div><label>Chữ khi tắt</label><input id="off" maxlength="16" value="${esc(out?.Off || 'Tắt')}"></div></div>` : ''}
      <label>Kiểu tiếp điểm ${kind === 'do' ? 'của tín hiệu phản hồi' : 'đầu vào'}</label>
      <select id="nc"><option value="0"${ncOld ? '' : ' selected'}>Thường mở (NO) — có tín hiệu khi đóng mạch</option><option value="1"${ncOld ? ' selected' : ''}>Thường đóng (NC) — có tín hiệu khi hở mạch</option></select>
      <div class="acts" style="margin-top:16px"><button type="button" id="dcancel">Huỷ</button><button type="button" class="pri" id="dsave">Lưu</button></div>`);
    const sh = $('#ba-sheetIn', box);
    sh.querySelectorAll('[data-ic]').forEach((b) => { b.onclick = () => { F.icon = b.dataset.ic; sh.querySelectorAll('[data-ic]').forEach((x) => { x.className = x === b ? 'sel' : ''; }); }; });
    $('#dcancel', sh).onclick = closeSheet;
    withAlerts($('#dsave', sh));
    $('#dsave', sh).onclick = async () => {
      if (!F.icon) return toast('Chọn loại thiết bị trước khi lưu.', 'bad');
      if (!await saveAlerts()) return;
      const j = await mut('POST', '/api/m/dio', { Kind: F.kind, Ch: F.ch, Title: $('#dn', sh).value.trim(), Icon: F.icon, Fb: F.kind === 'do' ? +$('#fb', sh).value : 0, Nc: $('#nc', sh).value === '1', On: F.kind === 'do' ? $('#on', sh).value.trim() : undefined, Off: F.kind === 'do' ? $('#off', sh).value.trim() : undefined, Child: F.child || undefined });
      if (!j.Ok) return toast(j.Msg || j.Err, 'bad');
      closeSheet(); toast(j.Queued ? j.Msg : 'Đã lưu', 'ok'); draw(); window.DevicesUi?.load?.().catch(() => {});
    };
  }

  /* Khung "Cảnh báo" (alert-limits.js) chèn trước hàng nút của hộp Sửa thiết bị; bấm Lưu là lưu cả cảnh báo (lưu ở máy chủ, không cần board). */
  function withAlerts(saveBtn) {
    const acts = saveBtn?.closest('.acts');
    if (!acts || !window.AlertLimits) return;
    if (!F.child) { acts.insertAdjacentHTML('beforebegin', '<p class="muted">🔔 Cảnh báo: lưu thiết bị trước, rồi mở lại (⚙) để đặt.</p>'); return; }
    if (F.alert?.child !== F.child) F.alert = { child: F.child, node: window.AlertLimits.section(gw, F.child) };
    acts.before(F.alert.node);
  }
  async function saveAlerts() {
    const err = F.alert ? await F.alert.node.save() : '';
    if (err) toast(err, 'bad');
    return !err;
  }
  /** Thiết bị không sửa được ở đây (hoặc chưa đọc được board) vẫn đặt được cảnh báo. */
  function alertSheet(child, title) {
    F = { child };
    openSheet(`<h3>${esc(title || child)}</h3><div class="acts" style="margin-top:16px"><button type="button" id="acancel">Đóng</button><button type="button" class="pri" id="asave">Lưu cảnh báo</button></div>`);
    withAlerts($('#asave', box));
    // gateway không phải board: màn này chỉ có khung cảnh báo → đóng khung là đóng cả màn (chờ chút để thấy “Đã lưu”)
    const only = $('.tabs', box).hidden;
    $('#acancel', box).onclick = only ? close : closeSheet;
    $('#asave', box).onclick = async () => { if (await saveAlerts()) { closeSheet(); toast('Đã lưu', 'ok'); if (only) setTimeout(close, 1200); } };
  }
  function close() { const was = Boolean(box); box?.remove(); box = null; F = {}; if (was) document.dispatchEvent(new Event('plc-board-changed')); }
  /** key = "site/device"; child (tuỳ chọn) = mở thẳng phần sửa của thiết bị đó. */
  function open(key, child) {
    close(); addCss();
    const l = gateways();
    gw = l.some((g) => `${g.site}/${g.device}` === key) ? key : (l[0] ? `${l[0].site}/${l[0].device}` : '');
    box = document.createElement('div'); box.className = 'bam';
    document.body.appendChild(box);
    frame(); load(child);
  }
  window.BoardAdd = { open, close };
}());
