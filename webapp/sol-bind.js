'use strict';
/*
 * Màn GIAO DIỆN MẪU của một gateway, DÙNG CHUNG cho chủ gateway (mục Thiết bị) và quản trị viên (admin-find.js): chọn giao diện, rồi gắn
 * phần cứng thật vào các ITEM có sẵn của nó (theo từng thiết bị mẫu, vd. "Trạm bơm 1" → Lưu lượng, Áp suất…): một thông số của thiết bị đã
 * thêm, hoặc (chỉ chủ gateway) một kênh DI / DO của board. Lưu ở server (gateway_solutions.binds, khoá "<thiết bị mẫu>/<item>" →
 * "<thiết bị>.<thông số>"); chỉ đổi cách hiển thị, không đổi cấu hình điều khiển.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const session = () => { try { return JSON.parse(localStorage.getItem('session')); } catch { return null; } };

  const CSS = `
.sb{margin:0 0 14px;border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--fg)}
.sb>summary{cursor:pointer;padding:14px 16px;font-weight:600}.sb>summary small{display:block;font-weight:400;color:var(--mut)}
.sb-body{padding:0 12px 12px}.sb h4{margin:14px 4px 6px;font-size:15px}
.sb button.sb-i{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;margin:6px 0;padding:12px;text-align:left;background:transparent;border:1px solid var(--line);border-radius:10px;color:var(--fg);box-shadow:none}
.sb button.sb-i b{font-weight:500;text-align:right;overflow-wrap:anywhere}.sb button.sb-i.none b{color:var(--mut);font-weight:400;white-space:nowrap;flex:none}
.sb-sheet{position:fixed;inset:0;z-index:900;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center}
.sb .sb-sol{display:block;margin:4px 4px 0}.sb .sb-sol select{display:block;width:100%;margin-top:4px}
.sb-in{width:100%;max-width:640px;max-height:88vh;overflow:auto;background:var(--card);color:var(--fg);border-radius:18px 18px 0 0;padding:16px 16px calc(24px + env(safe-area-inset-bottom,0px))}
.sb-in h3{margin:0 0 4px}.sb-in label{display:block;margin:12px 0 4px;color:var(--mut);font-size:13px}.sb-in select{width:100%}
.sb .sb-row{display:flex;align-items:center;gap:12px}.sb .sb-row>.sb-i{flex:1;min-width:0}.sb .sb-row>h4{flex:1}
.sb .sb-row>input{flex:none;margin:0}.sb .sb-row.off>.sb-i,.sb .sb-row.off>span,.sb .sb-row.off>h4{opacity:.45}
.sb .sb-row>span{flex:1;padding:12px 0}.sb .sb-hint{display:block;margin:8px 4px 0;color:var(--mut)}
.sb-in .sb-acts{display:flex;gap:8px;margin-top:14px}.sb-in .sb-acts button{flex:1}.sb-msg{color:var(--bad);margin-top:8px}`;

  async function call(method, path, body) {
    const s = session();
    if (!s?.token) return { ok: false, data: {}, status: 401 };
    try {
      const r = await fetch(`${s.apiBase || location.origin}${path}`, { method, headers: { Authorization: `Bearer ${s.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
    } catch { return { ok: false, status: 0, data: { error: 'network' } }; }
  }
  const errText = (r) => window.ErrText?.(r.data?.error, r.status) || 'Lỗi.';

  function addCss() {
    if (document.getElementById('sb-css')) return;
    const s = document.createElement('style'); s.id = 'sb-css'; s.textContent = CSS; document.head.appendChild(s);
  }
  const closeSheet = () => document.querySelector('.sb-sheet')?.remove();

  /** Gắn kiểu cũ (khoá không có thiết bị mẫu) hiện ở thiết bị mẫu đầu tiên có item đó. */
  const refOf = (data, pos, slot) => data.binds[`${pos.id}/${slot.id}`]
    || (data.positions.find((p) => p.slots.some((s) => s.id === slot.id)) === pos ? data.binds[slot.id] || '' : '');

  /** Toàn bộ bảng gắn sau khi đổi một mục (gắn kiểu cũ được chuyển sang đúng mục đang hiện). */
  function nextBinds(data, posId, slotId, ref) {
    const out = {};
    for (const p of data.positions) for (const s of p.slots) {
      const v = p.id === posId && s.id === slotId ? ref : refOf(data, p, s);
      if (v) out[`${p.id}/${s.id}`] = v;
    }
    return out;
  }

  /**
   * Gắn màn vào `el`. io = {
   *   get() → {solution,title,solutions,positions,fields,binds},  setSolution(id, data) → false nếu người dùng huỷ,
   *   setBinds(binds, base) → false nếu huỷ,  channel?(kind, ch, title) → "thiết_bị.field",  addDevice?() }
   * Lỗi: ném Error (câu hiện cho người dùng). Trả { reload }.
   */
  function panel(el, io) {
    addCss();
    let data = null; let open = null; let seq = 0;

    /** Mục ẩn được của giao diện (chỉ chủ gateway, khi giao diện đã nạp): khoá → tên. */
    function hideable() {
      if (!io.setHidden || !data.solution) return null;
      const spec = window.SolMulti?.spec(data.solution);
      return (spec && window.IndustryEngine?.parts(spec)) || null;
    }
    const isOff = (key) => (data.hidden || []).includes(key);
    const toggle = (key, label) => `<input type="checkbox" data-hide="${esc(key)}" aria-label="Hiện ${esc(label)} trên màn giám sát" title="Hiện trên màn giám sát"${isOff(key) ? '' : ' checked'}>`;
    /** Một dòng có công tắc ẩn / hiện (key = '' hoặc không ẩn được → chỉ có nội dung). */
    const row = (key, label, html) => `<div class="sb-row${key && isOff(key) ? ' off' : ''}">${html}${key ? toggle(key, label) : ''}</div>`;

    function render(err) {
      if (!data) { el.innerHTML = err ? `<p class="sb-msg">${esc(err)}</p>` : ''; return; }
      const all = data.positions.flatMap((p) => p.slots.map((s) => [p, s]));
      const done = all.filter(([p, s]) => refOf(data, p, s)).length;
      const isOpen = open ?? done === 0;
      const parts = hideable();
      const keys = new Set(parts ? [...parts.metrics, ...parts.devices].map((x) => x.key) : []);
      const has = (key) => (keys.has(key) ? key : '');
      // chỉ số tính bằng công thức và các khối không gắn phần cứng được: chỉ có công tắc
      const slotIds = new Set(data.positions.flatMap((p) => p.slots.map((s) => `m:${s.id}`)));
      const others = parts ? [...parts.metrics.filter((x) => !slotIds.has(x.key)), ...parts.blocks] : [];
      el.innerHTML = `<details class="sb"${isOpen && data.solution ? ' open' : ''}><summary>Giao diện mẫu${data.title ? `: ${esc(data.title)}` : ''}<small>${all.length ? `Đã gắn ${done}/${all.length} mục. Bấm vào mục để chọn thiết bị.` : 'Chọn giao diện rồi gắn thiết bị thật vào.'}</small></summary><div class="sb-body">
        <label class="sb-sol">Giao diện<select><option value="">Cơ bản</option>${data.solutions.map((x) => `<option value="${esc(x.id)}"${x.id === data.solution ? ' selected' : ''}>${esc(x.title)}</option>`).join('')}</select></label>
        <div class="sb-msg" role="alert">${esc(err || '')}</div>
        ${parts ? '<small class="sb-hint">Công tắc: hiện / ẩn trên màn giám sát. Cùng một chỉ số ở nhiều thiết bị thì đổi cùng lúc. Cảnh báo vẫn chạy.</small>' : ''}
        ${data.positions.map((p) => `${row(has(`d:${p.id}`), p.title, `<h4>${esc(p.title)}</h4>`)}${p.slots.map((s) => {
          const ref = refOf(data, p, s); const f = data.fields.find((x) => x.ref === ref);
          return row(has(`m:${s.id}`), s.label, `<button type="button" class="sb-i${ref ? '' : ' none'}" data-pos="${esc(p.id)}" data-slot="${esc(s.id)}"><span>${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</span><b>${ref ? esc(f ? `${f.device} — ${f.label}` : ref) : 'Chưa gắn ›'}</b></button>`);
        }).join('')}`).join('')}
        ${others.length ? `<h4>Mục khác trên màn giám sát</h4>${others.map((x) => row(x.key, x.label, `<span>${esc(x.label)}</span>`)).join('')}` : ''}</div></details>`;
      el.querySelector('details').ontoggle = (e) => { open = e.target.open; };
      el.querySelectorAll('[data-hide]').forEach((c) => { c.onchange = async () => {
        const off = new Set(data.hidden || []);
        if (c.checked) off.delete(c.dataset.hide); else off.add(c.dataset.hide);
        try { await io.setHidden([...off]); data.hidden = [...off]; render(); } catch (x) { render(x.message); }
      }; });
      el.querySelector('.sb-sol select').onchange = async (e) => {
        const sel = e.target; sel.disabled = true;
        try {
          if (await io.setSolution(sel.value, data) === false) { render(); return; }
          open = true; await reload();
        } catch (x) { render(x.message); }
      };
      el.querySelectorAll('.sb-i').forEach((b) => { b.onclick = () => sheet(b.dataset.pos, b.dataset.slot); });
    }

    async function reload() {
      const my = ++seq;
      try { const d = await io.get(); if (my !== seq) return; data = d; render(); } catch (x) { if (my === seq) { data = null; render(x.message); } }
    }

    function sheet(posId, slotId) {
      const p = data.positions.find((x) => x.id === posId); const s = p?.slots.find((x) => x.id === slotId); if (!s) return;
      const cur = refOf(data, p, s);
      const devices = [...new Set(data.fields.map((f) => f.device))];
      const chans = (k) => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<option value="${k}:${i}">${k.toUpperCase()}${i}</option>`).join('');
      closeSheet();
      const box = document.createElement('div'); box.className = 'sb-sheet';
      box.innerHTML = `<div class="sb-in"><h3>${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</h3><small>${esc(p.title)}</small>
        <label>Phần cứng cấp số liệu cho mục này</label>
        <select><option value="">— Chưa gắn —</option>
          ${devices.map((d) => `<optgroup label="${esc(d)}">${data.fields.filter((f) => f.device === d).map((f) => `<option value="${esc(f.ref)}"${f.ref === cur ? ' selected' : ''}>${esc(d)} — ${esc(f.label)}</option>`).join('')}</optgroup>`).join('')}
          ${cur && !data.fields.some((f) => f.ref === cur) ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : ''}
          ${io.channel ? `<optgroup label="Đầu vào của board">${chans('di')}</optgroup><optgroup label="Đầu ra của board">${chans('do')}</optgroup>` : ''}</select>
        <div class="sb-msg" role="alert"></div>
        ${io.addDevice ? '<div class="sb-acts"><button type="button" data-a="add">＋ Thêm thiết bị RS485</button></div>' : ''}
        <div class="sb-acts"><button type="button" data-a="cancel">Huỷ</button><button type="button" class="primary" data-a="save">Lưu</button></div></div>`;
      document.body.appendChild(box);
      box.onclick = async (e) => {
        const a = e.target === box ? 'cancel' : e.target.dataset?.a;
        if (a === 'cancel') return closeSheet();
        if (a === 'add') { closeSheet(); return io.addDevice(); }
        if (a !== 'save') return undefined;
        const btn = e.target; const msg = $('.sb-msg', box); btn.disabled = true; msg.textContent = '';
        try {
          let ref = $('select', box).value;
          const ch = /^(di|do):(\d)$/.exec(ref);
          if (ch) ref = await io.channel(ch[1], Number(ch[2]), `${s.label} ${p.title}`);
          data = await io.get();   // bên kia (chủ trạm / quản trị viên) có thể vừa sửa
          if (await io.setBinds(nextBinds(data, posId, slotId, ref), data.binds) === false) { btn.disabled = false; return undefined; }
          closeSheet(); open = true; await reload();
        } catch (x) { msg.textContent = x.message; btn.disabled = false; }
        return undefined;
      };
    }

    reload();
    return { reload, redraw: () => { if (data) render(); } };
  }
  window.SolPanel = { mount: panel };

  // ---------------- chủ gateway: mục Thiết bị
  let gw = null; let mine = null;
  const gwQuery = () => `site=${encodeURIComponent(gw.site)}&device=${encodeURIComponent(gw.device)}`;
  const must = (r) => { if (!r.ok) throw new Error(errText(r)); return r.data; };

  /** Kênh DI / DO của board → "<thiết bị>.<thông số>". Kênh chưa dùng thì tạo luôn trên board. */
  async function channelRef(kind, ch, title) {
    const board = async (method, path, body) => {
      const r = await call('POST', '/api/v1/gateway/m', { site: gw.site, device: gw.device, method, path, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) throw new Error(r.data?.error === 'not_mcu' ? 'Gateway này không phải board Waveshare.' : errText(r));
      let b = {}; try { b = JSON.parse(r.data.body || '{}'); } catch { /* */ }
      if (r.data.status >= 300 || b.Ok === false) throw new Error(b.Msg || 'Board không trả lời hoặc từ chối.');
      return b;
    };
    const st = await board('GET', '/api/m/state');
    for (const d of (st.Devices || []).filter((x) => x.Kind === 'dio')) {
      if (kind === 'do' && d.Ch === ch) return `${d.Child}.on`;
      if (kind === 'di' && d.Ch === -ch) return `${d.Child}.in`;
      if (kind === 'di' && d.Fields.some((f) => f.Field === 'fb' && Number((/DI(\d)/.exec(f.Label) || [])[1]) === ch)) return `${d.Child}.fb`;
    }
    const made = await board('POST', '/api/m/dio', { Rev: st.Rev, Kind: kind, Ch: ch, Title: title.slice(0, 40), Icon: kind === 'do' ? 'bulb' : 'di', Fb: 0, Nc: false });
    return `${made.Child}.${kind === 'do' ? 'on' : 'in'}`;
  }

  /** Đổi giao diện: server dựng lại bản webapp của tài khoản → tải về rồi mở lại. */
  async function applyApp() {
    window.DevicesUi?.load?.().catch(() => {});
    if (await window.AppUpdate?.check?.() === 'ready') document.getElementById('app-update-check')?.click();
  }

  const ownerIo = {
    get: async () => must(await call('GET', `/api/v1/gateway/binds?${gwQuery()}`)),
    setSolution: async (solution, data) => {
      const bound = Object.keys(data.binds).length;
      if (bound && !await window.IosUI.confirm(`Đổi giao diện sẽ bỏ ${bound} mục đã gắn. Tiếp tục?`)) return false;
      must(await call('PUT', '/api/v1/gateway/solution', { site: gw.site, device: gw.device, solution }));
      await applyApp();
      return true;
    },
    setBinds: async (binds) => {
      must(await call('PUT', '/api/v1/gateway/binds', { site: gw.site, device: gw.device, binds }));
      window.DevicesUi?.load?.().catch(() => {});   // gateway có bảng gắn mới → giao diện mẫu dựng lại
      return true;
    },
    setHidden: async (hidden) => {
      must(await call('PUT', '/api/v1/gateway/hidden', { site: gw.site, device: gw.device, hidden }));
      window.DevicesUi?.load?.().catch(() => {});   // giao diện mẫu dựng lại theo lựa chọn mới
    },
    channel: channelRef,
    addDevice: () => window.BoardAdd?.open(`${gw.site}/${gw.device}`),
  };

  /* Một khung duy nhất, chuyển chỗ theo giao diện đang chạy: có giao diện mẫu → mục "Thiết bị" của nó (#sol-slot, industry-engine.js);
   * "Cơ bản" → đầu danh sách thiết bị. Giữ nguyên phần tử nên không mất trạng thái khi giao diện dựng lại. */
  const hostEl = document.createElement('div'); hostEl.id = 'sol-bind';
  function place() {
    const slot = document.getElementById('sol-slot');
    if (slot) { if (hostEl.parentNode !== slot) slot.appendChild(hostEl); return; }
    const grid = document.getElementById('dev-grid');
    if (grid && hostEl.nextSibling !== grid) grid.before(hostEl);
  }
  document.addEventListener('plc-sol-dom', place);
  document.addEventListener('plc-sol-spec', () => mine?.redraw());   // giao diện vừa nạp xong: vẽ ô ẩn / hiện

  document.addEventListener('plc-gw-active', (e) => {
    const g = e.detail?.gw || null;
    const same = g?.site === gw?.site && g?.device === gw?.device && g?.solution === gw?.solution;
    gw = g;
    if (same && mine) return;
    closeSheet(); mine = null;
    hostEl.innerHTML = ''; place();
    if (!g || g.shared) return;
    const box = document.createElement('div'); hostEl.appendChild(box);
    mine = panel(box, ownerIo);
  });
  document.addEventListener('plc-board-changed', () => mine?.reload());
}());
