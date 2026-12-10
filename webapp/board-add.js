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
  const fmt = (v) => (typeof v !== 'number' ? '—' : Math.abs(v) >= 1000 || Number.isInteger(v) ? String(Math.round(v * 100) / 100) : v.toFixed(Math.abs(v) < 10 ? 2 : 1));
  const session = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };
  const POLLS = [500, 1000, 2000, 5000, 10000];
  const ICONS = [['bulb', 'Đèn'], ['pump', 'Bơm'], ['valve', 'Van'], ['fan', 'Quạt'], ['motor', 'Động cơ'], ['alarm', 'Còi'], ['door', 'Cửa'], ['do', 'Khác']];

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
    if (!r.ok) return { Ok: false, Msg: j.error === 'not_mcu' ? 'Gateway này không phải board Waveshare.' : j.error === 'not_owner' ? 'Chỉ chủ gateway mới thêm được thiết bị.' : window.ErrText?.(j.error, r.status) || 'Lỗi.' };
    let b = {}; try { b = JSON.parse(j.body || '{}'); } catch { /* */ }
    if (j.status === 504) return { Ok: false, Msg: 'Board không trả lời — board đang mất mạng hoặc chưa cập nhật firmware có tính năng này.' };
    if (b.Ok === undefined) b.Ok = j.status >= 200 && j.status < 300;
    if (!b.Ok && !b.Msg) b.Msg = j.status === 401 || j.status === 403 ? 'Board từ chối (có thể firmware cũ chưa cho chủ trạm sửa từ xa — cập nhật firmware hoặc nhấn BOOT).' : (b.Err || 'Board từ chối.');
    if (b.Err === 'rev_conflict') { await refresh(); draw(); }
    return b;
  }
  const mut = async (method, path, body) => { const j = await m(method, path, { Rev: S?.Rev, ...body }); if (j.Ok) await refresh(); return j; };
  async function refresh() { const j = await m('GET', '/api/m/state'); if (j.Ok) S = j; else { S = null; toast(j.Msg || 'Không đọc được board', 'bad'); } return j; }
  function toast(t, k) {
    const e = box && $('.toast', box); if (!e) return;
    e.textContent = t; e.className = `toast ${k || ''}`; e.style.display = 'block';
    clearTimeout(toastT); toastT = setTimeout(() => { e.style.display = 'none'; }, k === 'bad' ? 6000 : 3000);
  }

  const devs = (k) => (S?.Devices || []).filter((d) => d.Kind === k);
  const tplName = (id) => (CAT && CAT.find((t) => t.id === id) || {}).name || id || '';
  const nextFree = (ex) => { const u = new Set(devs('rs485').filter((d) => d.Child !== F.child).map((d) => d.Unit)); for (let i = 1; i <= 247; i++) if (!u.has(i) && i !== ex) return i; return 1; };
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

  async function load(child) {
    S = null; PR = {}; closeSheet();
    const main = $('#ba-main', box); main.innerHTML = '<p class="muted">Đang tải…</p>'; $('#ba-hdr', box).textContent = '';
    if (!gw) { main.innerHTML = '<p class="muted">Chưa có gateway. Cần gateway Waveshare đã gắn vào tài khoản.</p>'; return; }
    const j = await refresh();
    if (!j.Ok) { main.innerHTML = '<p class="muted">Chưa đọc được board.</p>'; return; }
    m('POST', '/api/m/catalog', {}).then((c) => { if (!c.Ok) return; CAT = c.Templates || []; if (box && TAB === 'rs') draw(); });   // vẽ lại để hiện tên mẫu thay cho mã
    const d = child && (S.Devices || []).find((x) => x.Child === child);
    if (d && d.Kind === 'dio') { tab('io'); if (d.Ch) dioSheet(d.Ch > 0 ? 'do' : 'di', Math.abs(d.Ch)); return; }
    tab(d ? 'rs' : TAB);
    if (d?.Kind === 'rs485') devSheet(child);
    else if (child) toast(d ? 'Thiết bị này không sửa được trên webapp (cài bằng GatewayApp).' : 'Board không có thiết bị này.', 'bad');
  }

  function valsHtml(d) {
    const r = (d.Fields || []).filter((f) => f.Access !== 'Write').map((f) => `${esc(f.Label)}: <b>${fmt(f.Value)}</b> ${esc(f.Unit)}`);
    return r.join(' · ') || '<span class="muted">—</span>';
  }

  function draw() {
    if (!S || !box) return;
    $('#ba-hdr', box).textContent = `· Cloud: ${({ Connected: 'đã nối', Connecting: 'đang nối', Disconnected: 'mất nối', Disabled: 'chưa cài' })[S.Cloud] || S.Cloud || ''}`;
    $('#ba-main', box).innerHTML = TAB === 'rs' ? rsHtml() : ioHtml();
    (TAB === 'rs' ? wireRs : wireIo)();
  }

  // ---------------- RS485
  function rsHtml() {
    const p = S.Port || {};
    const near = POLLS.reduce((a, b) => (Math.abs(b - p.PollMs) < Math.abs(a - p.PollMs) ? b : a), POLLS[0]);
    let h = `<div class="card"><h3>Cổng RS485 (chung cho mọi thiết bị trên dây)</h3>
  <div class="row"><div><label>Tốc độ baud</label><select id="pb">${[1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].map((b) => `<option ${b === p.Baud ? 'selected' : ''}>${b}</option>`).join('')}</select></div>
  <div><label>Khung truyền</label><select id="pp">${[['None', '8-N-1'], ['Even', '8-E-1'], ['Odd', '8-O-1']].map(([v, n]) => `<option value="${v}"${v === p.Parity ? ' selected' : ''}>${n}</option>`).join('')}</select></div></div>
  <label>Chu kỳ đọc dữ liệu: <b id="pl">${near / 1000} giây</b></label><input id="pr" type="range" min="0" max="4" step="1" value="${POLLS.indexOf(near)}" style="padding:0">
  <p><button class="pri" style="width:100%" id="psave">Lưu cổng RS485</button></p>${p.Set ? '' : '<p class="muted">Chưa lưu — mặc định 9600, 8-N-1, 2 giây.</p>'}</div>`;
    const ds = devs('rs485');
    h += ds.length ? '' : '<p class="muted">Chưa có thiết bị RS485. Bấm nút bên dưới để thêm.</p>';
    for (const d of ds) {
      const pr = PR[d.Child];
      const set = [['Loại', d.Model ? tplName(d.Model) : 'Không theo thiết bị mẫu'], ['Slave ID', d.Unit], ['Thông số', d.Fields.map((f) => `${f.Label}${f.Unit ? ` (${f.Unit})` : ''}`).join(', ')]];
      h += `<div class="card dev"><div class="t">${esc(d.Title)}${d.Paused ? ' <span class="muted">(tạm dừng)</span>' : ''}</div>${kv(set)}
    <div class="vals">${valsHtml(d)}</div>
    ${pr ? `<div class="probe"><span class="dot ${pr.Ok ? 'on' : 'bad'}"></span>${pr.Ok ? (pr.Items || []).filter((x) => x.Value !== undefined).map((x) => `${fmt(x.Value)} ${esc(x.Unit)}`).join(' | ') : esc(pr.Msg || 'Không đọc được')}</div>` : ''}
    <div class="acts"><button class="pri" data-probe="${esc(d.Child)}">Đọc thử</button><button data-edit="${esc(d.Child)}">Sửa</button><button class="dan" data-rm="${esc(d.Child)}">Xoá</button></div></div>`;
    }
    const other = (S.Devices || []).filter((d) => d.Kind === 'tcp' || d.Kind === 'other');
    if (other.length) h += `<p class="muted">Thiết bị khác (cài bằng GatewayApp): ${other.map((d) => esc(d.Title)).join(', ')}</p>`;
    return `${h}<button class="pri big" id="radd">＋ Thêm thiết bị RS485</button>`;
  }
  function wireRs() {
    const main = $('#ba-main', box);
    $('#pr', main).oninput = (e) => { $('#pl', main).textContent = `${[0.5, 1, 2, 5, 10][e.target.value]} giây`; };
    $('#psave', main).onclick = async () => {
      const j = await mut('PUT', '/api/m/port', { Baud: +$('#pb', main).value, Parity: $('#pp', main).value, PollMs: POLLS[$('#pr', main).value] });
      toast(j.Ok ? (j.Msg || 'Đã lưu') : (j.Msg || j.Err), j.Ok ? 'ok' : 'bad'); draw();
    };
    $('#radd', main).onclick = () => devSheet('');
    main.querySelectorAll('[data-probe]').forEach((b) => { b.onclick = async () => {
      const c = b.dataset.probe; PR[c] = { Ok: true, Items: [], Msg: '' }; toast('Đang đọc thử…');
      const j = await m('POST', '/api/m/probe', { Child: c }); PR[c] = j; draw();
      toast(j.Ok ? 'Đọc được — đấu dây đúng' : `Không đọc được: ${j.Msg || ''}`, j.Ok ? 'ok' : 'bad');
    }; });
    main.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => devSheet(b.dataset.edit); });
    main.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => removeDev(b.dataset.rm, true); });
  }
  async function removeDev(c, rs) {
    const d = (S.Devices || []).find((x) => x.Child === c);
    if (!await window.IosUI.confirm(rs ? `Xoá "${d.Title}"? Thông số của thiết bị này sẽ không còn hiện trên app.` : `Bỏ "${d.Title}" khỏi app?`)) return;
    const j = await mut('POST', '/api/m/remove', { Child: c });
    toast(j.Msg || (j.Ok ? 'Đã xoá' : j.Err), j.Ok ? 'ok' : 'bad'); draw(); if (j.Ok) window.DevicesUi?.load?.().catch(() => {});
  }

  async function devSheet(child) {
    const d = child ? devs('rs485').find((x) => x.Child === child) : null;
    F = { child: child || '', tpl: d ? d.Model : '', unit: d ? d.Unit : nextFree(), title: d ? d.Title : '', show: d ? d.Fields.map((f) => f.Field) : null };
    openSheet('<p class="muted">Đang tải…</p>');
    if (!CAT) { const c = await m('POST', '/api/m/catalog', {}); if (c.Ok) CAT = c.Templates || []; else { closeSheet(); return toast(c.Msg || 'Không tải được thiết bị mẫu', 'bad'); } }
    sheetDev();
  }
  function sheetDev() {
    const t = CAT.find((x) => x.id === F.tpl);
    const used = devs('rs485').find((d) => d.Unit === F.unit && d.Child !== F.child);
    const brands = [...new Set(CAT.map((x) => x.brand || 'Khác'))];
    let h = `<h3>${F.child ? 'Sửa thiết bị' : 'Thêm thiết bị RS485'}</h3><label>1. Loại thiết bị</label>
      <select id="tpl"><option value="">— Chọn loại thiết bị —</option>${brands.map((b) => `<optgroup label="${esc(b)}">${CAT.filter((x) => (x.brand || 'Khác') === b).map((x) => `<option value="${esc(x.id)}"${x.id === F.tpl ? ' selected' : ''}>${esc(x.name)}${x.model ? ` · ${esc(x.model)}` : ''}</option>`).join('')}</optgroup>`).join('')}</select>
      ${t ? `<div class="tpl sel"><b>${esc(t.name)}</b><br><small>${esc(t.brand)} ${esc(t.model)} · mặc định ${t.serial.baud} 8-${t.serial.parity[0]}-1${t.note ? ` · ${esc(t.note)}` : ''}</small></div>` : !F.child ? '<p class="muted">Chưa có mẫu phù hợp? Nhờ kỹ sư thêm mẫu rồi mở lại.</p>' : '<p class="errtx">Thiết bị này không còn mẫu tương ứng trong thư viện. Muốn sửa thì chọn một loại — cấu hình thông số cũ sẽ được thay bằng mẫu đó.</p>'}
      <label>2. Địa chỉ trạm (Slave ID)</label>
      <div class="stepper"><button type="button" data-u="-1">−</button><input id="un" type="number" inputmode="numeric" min="1" max="247" value="${F.unit}" class="${used ? 'err' : ''}"><button type="button" data-u="1">+</button></div>
      ${used ? `<div class="errtx">Địa chỉ ID ${F.unit} đã dùng cho "${esc(used.Title)}", vui lòng chọn số khác (gợi ý: ID ${nextFree(F.unit)}).</div>` : ''}
      <label>3. Tên gọi hiển thị trên app</label><input id="ti" placeholder="${esc(t ? t.name : 'Ví dụ: Quạt hút xưởng 1')}" value="${esc(F.title)}">`;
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
    sh.querySelectorAll('[data-f]').forEach((c) => { c.onchange = () => { F.show = F.show.filter((x) => x !== c.dataset.f); if (c.checked) F.show.push(c.dataset.f); }; });
    $('#scancel', sh).onclick = closeSheet;
    $('#sprobe', sh)?.addEventListener('click', async () => {
      $('#pp2', sh).innerHTML = '<div class="probe">Đang đọc thử…</div>';
      const j = await m('POST', '/api/m/probe', { Template: F.tpl, Unit: F.unit });
      $('#pp2', sh).innerHTML = `<div class="probe"><span class="dot ${j.Ok ? 'on' : 'bad'}"></span>${j.Ok ? (j.Items || []).map((x) => (x.Value !== undefined ? `${esc(x.Label)}: <b>${fmt(x.Value)}</b> ${esc(x.Unit)}` : `${esc(x.Label)}: ${esc(x.Err)}`)).join('<br>') : esc(j.Msg || j.Err || 'Không đọc được')}</div>`;
    });
    $('#ssave', sh).onclick = async () => {
      const j = await mut('POST', '/api/m/device', { Template: F.tpl, Unit: F.unit, Title: F.title.trim(), Show: F.show, Child: F.child || undefined });
      if (!j.Ok) { if (j.Suggest) F.unit = j.Suggest; toast(j.Msg || j.Err, 'bad'); return sheetDev(); }
      closeSheet(); toast(j.Msg || 'Đã lưu — bấm "Đọc thử" để kiểm tra đấu dây', j.Msg ? '' : 'ok'); draw();
      window.DevicesUi?.load?.().catch(() => {});
      if (j.Child) { PR[j.Child] = { Ok: true, Items: [], Msg: '' }; m('POST', '/api/m/probe', { Child: j.Child }).then((p) => { PR[j.Child] = p; if (TAB === 'rs') draw(); }); }
    };
  }

  // ---------------- DI / DO
  function ioHtml() {
    const ncOf = (d) => Boolean(d && d.Fields.some((x) => (x.Field === 'in' || x.Field === 'fb') && x.Nc));
    let h = '<div class="card"><h3>Đầu ra DO (relay / transistor)</h3><p class="muted">Đặt tên để hiện trên app. Bật / tắt thử relay chỉ làm tại chỗ trên trang cài đặt của board (nhấn BOOT).</p><div class="grid">';
    for (let i = 1; i <= 8; i++) {
      const d = chOwner('do', i); const on = (S.Do || [])[i - 1];
      const fbf = d && d.Fields.find((x) => x.Field === 'fb');
      const out = d && d.Fields.find((x) => x.Field === 'on');
      const set = d ? [['Loại', iconName(d.Icon)], ['Chữ bật / tắt', `${out?.On || 'Bật'} / ${out?.Off || 'Tắt'}`], ['Phản hồi', fbf ? `${fbf.Label.replace('Phản hồi ', '')} · ${ncOf(d) ? 'NC' : 'NO'}` : 'không có']] : [];
      h += `<div class="ch"><div class="n"><span class="dot ${on ? 'on' : ''}"></span>DO${i}</div><div class="nm">${d ? esc(d.Title) : '<span class="muted">chưa dùng</span>'}</div>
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
      h += `<div class="ch"><div class="n"><span class="dot ${on ? 'on' : ''}"></span>DI${i} · ${on ? 'CÓ' : 'không'}</div><div class="nm">${d ? esc(d.Title) : '<span class="muted">chưa dùng</span>'}</div>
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
    F = { kind, ch, child: d ? d.Child : '', icon: d ? d.Icon : (kind === 'do' ? 'bulb' : 'di') };
    openSheet(`<h3>${kind.toUpperCase()}${ch}</h3>
      ${kind === 'do' ? `<label>Loại</label><div class="acts">${ICONS.map(([k, n]) => `<button type="button" class="${F.icon === k ? 'sel' : ''}" data-ic="${k}">${n}</button>`).join('')}</div>` : ''}
      <label>Tên hiện trên app</label><input id="dn" value="${esc(d ? d.Title : '')}" placeholder="${kind === 'do' ? 'Ví dụ: Đèn kho' : 'Ví dụ: Cửa tủ mở'}">
      ${kind === 'do' ? `<label>Tín hiệu phản hồi (DI nối tiếp điểm phụ / cảm biến chạy)</label><select id="fb"><option value="0">Không có</option>${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<option value="${i}"${i === fb ? ' selected' : ''}>DI${i}</option>`).join('')}</select>` : ''}
      ${kind === 'do' ? `<div class="row"><div><label>Chữ khi bật</label><input id="on" maxlength="16" value="${esc(out?.On || 'Bật')}"></div><div><label>Chữ khi tắt</label><input id="off" maxlength="16" value="${esc(out?.Off || 'Tắt')}"></div></div>` : ''}
      <label>Kiểu tiếp điểm ${kind === 'do' ? 'của tín hiệu phản hồi' : 'đầu vào'}</label>
      <select id="nc"><option value="0"${ncOld ? '' : ' selected'}>Thường mở (NO) — có tín hiệu khi đóng mạch</option><option value="1"${ncOld ? ' selected' : ''}>Thường đóng (NC) — có tín hiệu khi hở mạch</option></select>
      <div class="acts" style="margin-top:16px"><button type="button" id="dcancel">Huỷ</button><button type="button" class="pri" id="dsave">Lưu</button></div>`);
    const sh = $('#ba-sheetIn', box);
    sh.querySelectorAll('[data-ic]').forEach((b) => { b.onclick = () => { F.icon = b.dataset.ic; sh.querySelectorAll('[data-ic]').forEach((x) => { x.className = x === b ? 'sel' : ''; }); }; });
    $('#dcancel', sh).onclick = closeSheet;
    $('#dsave', sh).onclick = async () => {
      const j = await mut('POST', '/api/m/dio', { Kind: F.kind, Ch: F.ch, Title: $('#dn', sh).value.trim(), Icon: F.icon, Fb: F.kind === 'do' ? +$('#fb', sh).value : 0, Nc: $('#nc', sh).value === '1', On: F.kind === 'do' ? $('#on', sh).value.trim() : undefined, Off: F.kind === 'do' ? $('#off', sh).value.trim() : undefined, Child: F.child || undefined });
      if (!j.Ok) return toast(j.Msg || j.Err, 'bad');
      closeSheet(); toast('Đã lưu', 'ok'); draw(); window.DevicesUi?.load?.().catch(() => {});
    };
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
