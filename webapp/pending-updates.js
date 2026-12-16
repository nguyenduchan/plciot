'use strict';
/*
 * Việc đang chờ chủ trạm của MỌI gateway của tài khoản (không chỉ gateway đang chọn), hiện trong mục Thông báo → tab "Cập nhật firmware" (alarm-tab.js); mỗi việc ghi tên gateway. Mỗi việc ghi rõ
 * LOẠI: FIRMWARE (thay phần mềm board) · LOGIC OFFLINE (luật của quản trị viên) · SCRIPT. Gateway khác có việc chờ: chấm vàng trên tab của nó.
 * Dùng lại API cũ (gateway-logic, gateway-script, system-history, ota/approve) và cùng bước xác nhận như điều khiển. Không có gì → không hiện.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api, unlock, LS } = S;
  const esc = (t) => S.escHtml(String(t ?? ''));

  const css = document.createElement('style');
  css.textContent = `
    .pu-bar{display:flex;flex-direction:column;gap:8px;min-width:0}.pu-bar[hidden]{display:none}
    .pu-it{border:2px solid #fbbf24;border-radius:14px;padding:10px 12px;background:var(--card,#1a222b)}
    .pu-it .pu-k{display:inline-block;margin-right:6px;padding:1px 8px;border-radius:8px;background:#fbbf24;color:#3b2300;font-size:12px;font-weight:800}
    .pu-it .pu-r{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
    .pu-it small{display:block;opacity:.75;margin-top:4px}
    .pu-gw{font-weight:700;font-size:14px;margin-bottom:6px}.pu-gw span{font-weight:400;opacity:.6;font-size:12px;margin-left:4px}`;
  document.head.appendChild(css);

  const bar = document.createElement('div'); bar.className = 'pu-bar'; bar.hidden = true;
  bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'Việc chờ bạn duyệt');

  let items = []; const names = new Map(); let busy = false; let shownGw = null; let waitT = 0;
  const nameOf = (gw) => names.get(gw) || gw.split('/')[1] || gw;

  /** Chỉ báo trên tab khi bản trên máy chủ MỚI HƠN bản đang chạy (đổi sang bản khác: Cài đặt → Phiên bản & cập nhật). */
  const newer = (next, now) => {
    const n = (v) => (/(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')) || []).slice(1).map(Number);
    const x = n(next), y = n(now);
    if (!x.length || !y.length) return false;
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return String(now).includes('-') && !String(next).includes('-');   // cùng số: bản chính thức mới hơn bản -dev
  };

  async function withStepUp(method, path, payload, title) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await api(method, path, payload);
      if (r.status === 401 && r.body.error === 'step_up_required') {
        LS.del('ctl');
        if (attempt < 2 && await unlock({ ...r.body, title })) continue;
        return { ok: false, body: { error: 'cancelled' } };
      }
      return r;
    }
    return { ok: false, body: { error: 'cancelled' } };
  }

  async function load() {
    if (busy || !LS.get('session', null)?.token) return;
    busy = true;
    try {
      const g = await (window.Security?.getShared ? window.Security.getShared('/api/v1/remote-support') : api('GET', '/api/v1/remote-support'));
      if (!g.ok) return;
      const next = [];
      await Promise.all((g.body.gateways || []).map(async (x) => {
        const gw = `${x.site}/${x.device}`; names.set(gw, x.name || '');
        const q = `?gw=${encodeURIComponent(gw)}`;
        const [L, C, H] = await Promise.all([api('GET', `/api/v1/gateway-logic${q}`), api('GET', `/api/v1/gateway-script${q}`), (window.Security?.getShared || ((p) => api('GET', p)))(`/api/v1/system-history${q}`)]);
        if (L.ok && L.body.pending) next.push({ type: 'logic', gw, id: L.body.pending.id, by: L.body.pending.by, note: L.body.pending.note, changed: L.body.pending.changed || [] });
        if (C.ok && C.body.pending && C.body.canDecide) next.push({ type: 'script', gw, id: C.body.pending.id, by: C.body.pending.by, note: C.body.pending.note, name: C.body.pending.name, ver: C.body.pending.ver, remove: C.body.pending.remove });
        // tab giám sát chỉ bản MỚI HƠN, kể cả lúc đang cài; hạ phiên bản chỉ làm và theo dõi trong Cài đặt
        const p = H.ok ? H.body.progress : null;
        if (p && p.phase !== 'done' && p.phase !== 'cancelled' && H.body.version !== p.to && newer(p.to, p.from || H.body.version)) {
          next.push({ type: 'ota-wait', gw, version: p.to, from: p.from || (H.body.version === p.to ? '' : H.body.version), progress: p });
        } else if (H.ok && H.body.kind === 'mcu' && H.body.pending) {
          if (newer(H.body.pending.to, H.body.version)) next.push({ type: 'ota-wait', gw, version: H.body.pending.to, from: H.body.version });
        } else if (H.ok && H.body.kind === 'mcu' && H.body.updateAvailable && H.body.release && newer(H.body.release.version, H.body.version)) {
          next.push({ type: 'ota', gw, version: H.body.release.version, from: H.body.version, choices: H.body.choices });
        }
      }));
      // việc về điều khiển trước, firmware sau cùng
      const rank = { script: 0, logic: 1, ota: 2, 'ota-wait': 3 };
      items = next.sort((a, b) => rank[a.type] - rank[b.type]);
      document.dispatchEvent(new Event('pending-updates-changed'));   // devices.js vẽ lại tab gateway + hàng này
      draw();
      clearTimeout(waitT);   // đang cài: hỏi lại mỗi 15 s để mục biến mất ngay khi board báo bản mới
      if (items.some((i) => i.type === 'ota-wait')) waitT = setTimeout(load, 15000);
    } finally { busy = false; }
  }

  /** Mỗi việc nằm trong khung ghi rõ gateway nào (hiện đủ mọi gateway của tài khoản). */
  const wrap = (i, html) => html.replace('<div class="pu-it">', `<div class="pu-it" data-gw="${esc(i.gw)}"><div class="pu-gw">${esc(nameOf(i.gw))} <span>${esc(i.gw)}</span></div>`);

  function row(i) { return wrap(i, row1(i)); }
  function row1(i) {
    const who = `${esc(i.by || 'Quản trị viên')}${i.note ? ` · ${esc(i.note)}` : ''}`;
    if (i.type === 'script') return `<div class="pu-it"><span class="pu-k">SCRIPT</span><b>${i.remove ? 'Đề nghị gỡ script' : `Chờ duyệt: ${esc(i.name)} v${esc(i.ver)}`}</b><small>${who}</small><small>Xem mã: Cài đặt → Logic điều khiển gateway.</small>
      <div class="pu-r"><button type="button" class="primary fit" data-sok="${i.id}">Duyệt script</button><button type="button" class="fit" data-sno="${i.id}">Từ chối</button></div></div>`;
    if (i.type === 'logic') return `<div class="pu-it"><span class="pu-k">LOGIC OFFLINE</span><b>Chờ duyệt luật mới</b><small>${who}${i.changed.length ? ` · đổi: ${i.changed.map((c) => `DO${esc(c)}`).join(', ')}` : ''}</small>
      <div class="pu-r"><button type="button" class="primary fit" data-lok="${i.id}">Duyệt logic</button><button type="button" class="fit" data-lno="${i.id}">Từ chối</button></div></div>`;
    const ver = `${esc(i.from || '?')} → ${esc(i.version)}`;
    if (i.type === 'ota-wait') return `<div class="pu-it"><span class="pu-k">FIRMWARE</span><b>Cập nhật ${i.from ? ver : esc(i.version)}</b>
      ${i.progress && window.OtaProgress ? `<div data-otap="${esc(i.gw)}"></div>` : '<small>Board đang tự tải và cài, sẽ khởi động lại (~20 giây).</small>'}</div>`;
    return `<div class="pu-it"><span class="pu-k">FIRMWARE</span><b>Có bản mới: ${ver}</b>
      <small>Thay phần mềm của board, không phải duyệt logic hay script.</small>
      ${window.FwSelect?.html(i.gw, i.choices, i.from, { open: false }) || ''}</div>`;
  }

  function draw() {
    const pane = document.getElementById('alm-upd');
    if (pane && bar.parentNode !== pane) pane.appendChild(bar);
    // chỉ việc của gateway ĐANG MỞ (chưa chọn gateway nào thì hiện hết) — thông báo không lẫn sang gateway khác
    const list = (shownGw ? items.filter((i) => i.gw === shownGw) : [...items]);
    const html = list.map(row).join('');
    bar.hidden = !list.length;
    if (bar.__h !== html) { bar.__h = html; bar.innerHTML = html; }
    window.AlarmTab?.updates(list.length, list.some((i) => i.type === 'ota-wait' && i.progress));
    for (const i of list) if (i.progress) window.OtaProgress?.watch(i.gw, i.progress);
  }

  /** Dùng bởi devices.js: gateway ("site/device") có việc chờ không / đang xem gateway nào. */
  window.PendingUpdates = {
    has: (gw) => items.some((i) => i.gw === gw && i.type !== 'ota-wait'),
    show: (gw) => { shownGw = gw || null; draw(); },
    reload: load,
  };

  bar.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const gw = b.closest('[data-gw]')?.dataset.gw || shownGw; const name = nameOf(gw);
    const find = (type) => items.find((i) => i.gw === gw && i.type === type);
    const done = async (m) => { await window.IosUI.alert(m); await load(); window.DevicesUi?.render?.(); };
    const send = async (path, payload, title) => { b.disabled = true; const r = await withStepUp('POST', path, payload, title); b.disabled = false; return r; };
    const failed = (r) => window.IosUI.alert(r.body.message ? `${S.errText(r.body.error)} (${r.body.message})` : S.errText(r.body.error));
    if (b.dataset.sok) {
      if (!await window.IosUI.confirm(`Áp dụng SCRIPT cho gateway ${name}?\n\nThay đổi cách gateway tự bật/tắt thiết bị (kể cả khi mất mạng).`)) return;
      const r = await send('/api/v1/gateway-script/approve', { gw, id: Number(b.dataset.sok) }, 'Xác nhận duyệt script gateway');
      return r.ok ? done(`Gateway đã nhận script (bản ${r.body.rev}).`) : failed(r);
    }
    if (b.dataset.lok) {
      if (!await window.IosUI.confirm(`Áp dụng LOGIC OFFLINE mới cho ${name}?\n\nXem bảng đầy đủ: Cài đặt → Logic điều khiển gateway.`)) return;
      const r = await send('/api/v1/gateway-logic/approve', { gw, id: Number(b.dataset.lok) }, 'Xác nhận duyệt logic gateway');
      return r.ok ? done(`Đã áp dụng logic mới (bản ${r.body.rev}).`) : failed(r);
    }
    if (b.dataset.sno || b.dataset.lno) {
      const script = Boolean(b.dataset.sno);
      if (!await window.IosUI.confirm(`Từ chối đề xuất ${script ? 'script' : 'logic'} của ${name}? Gateway giữ nguyên.`)) return;
      const r = await api('POST', `/api/v1/gateway-${script ? 'script' : 'logic'}/reject`, { gw, id: Number(b.dataset.sno || b.dataset.lno) });
      return r.ok ? done('Đã từ chối đề xuất.') : failed(r);
    }
    if (b.dataset.fwOk) {
      const i = find('ota'); const c = window.FwSelect.choice(gw); if (!i || !c) return;
      if (!await window.IosUI.confirm(window.FwSelect.confirmText(name, c, i.from))) return;
      const r = await send('/api/v1/ota/approve', { gw, version: c.version }, 'Xác nhận cho phép cập nhật firmware');
      return r.ok ? done(`Đã cho phép cài ${r.body.version} — board sẽ tự cài trong vài phút.`) : failed(r);
    }
  });

  document.addEventListener('ota-progress-ended', () => setTimeout(load, 2500));
  // vừa cho phép cập nhật ở Cài đặt → hiện thanh tiến độ trong Thông báo ngay, không chờ vòng 2 phút
  document.addEventListener('ota-approved', () => { load(); setTimeout(load, 4000); });
  // mở mục Thông báo / tab Cập nhật firmware → lấy việc chờ mới nhất của mọi gateway
  let lastOpen = 0;
  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('[data-tab="alm"], [data-alm="upd"]')) return;
    if (Date.now() - lastOpen > 5000) { lastOpen = Date.now(); load(); }
  });
  document.addEventListener('plc-gw-active', () => { if (!items.length) load(); });
  [2500, 9000, 25000].forEach((ms) => setTimeout(load, ms));   // phiên / danh sách gateway có thể chưa sẵn lúc mới mở: thử lại vài lần đầu
  setInterval(load, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
