'use strict';
/*
 * Nút VÀNG nhỏ có chữ ("⬆ Logic mới" / "⬆ Firmware mới") nằm TRONG tab của từng gateway (devices.js renderGwTabs): có logic của quản trị viên chờ DUYỆT
 * hoặc firmware mới chờ CHO PHÉP cập nhật. Bấm → bảng nhỏ ngay tại chỗ (Duyệt / Từ chối / Cho phép cập nhật), không phải vào Cài đặt tìm.
 * Dùng lại API cũ (gateway-logic, system-history, ota/approve) và cùng bước xác nhận như điều khiển. Không có gì cần duyệt → không hiện gì.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api, unlock, LS } = S;
  const esc = (t) => S.escHtml(String(t ?? ''));

  const css = document.createElement('style');
  css.textContent = `
    .pu-pop{position:fixed;z-index:60;top:100px;left:10px;width:min(360px,calc(100vw - 20px));max-height:70vh;overflow:auto;background:var(--card,#1a222b);color:var(--tx,inherit);border:1px solid var(--line,#333);border-radius:14px;padding:10px 12px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
    .pu-pop[hidden]{display:none}
    .pu-it{padding:8px 0;border-top:1px solid var(--line,#333)}.pu-it:first-of-type{border-top:0}
    .pu-it .pu-r{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
    .pu-it small{display:block;opacity:.7;margin-top:2px}`;
  document.head.appendChild(css);

  const pop = document.createElement('div'); pop.className = 'pu-pop'; pop.hidden = true; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Cập nhật cần duyệt');
  document.body.appendChild(pop);

  let items = []; const names = new Map(); let busy = false;
  const nameOf = (gw) => names.get(gw) || gw.split('/')[1] || gw;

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
        const [L, H] = await Promise.all([api('GET', `/api/v1/gateway-logic?gw=${encodeURIComponent(gw)}`), (window.Security?.getShared || ((p) => api('GET', p)))(`/api/v1/system-history?gw=${encodeURIComponent(gw)}`)]);
        if (L.ok && L.body.pending) next.push({ type: 'logic', gw, id: L.body.pending.id, by: L.body.pending.by, note: L.body.pending.note, changed: L.body.pending.changed || [] });
        if (H.ok && H.body.kind === 'mcu' && H.body.updateAvailable && H.body.release) {
          next.push(H.body.pending ? { type: 'ota-wait', gw, version: H.body.release.version } : { type: 'ota', gw, version: H.body.release.version, notes: H.body.release.notes });
        }
      }));
      items = next;
      document.dispatchEvent(new Event('pending-updates-changed'));   // devices.js vẽ lại tab gateway
      if (!pop.hidden) draw();
    } finally { busy = false; }
  }

  let shownGw = null;
  function draw() {
    const list = items.filter((i) => !shownGw || i.gw === shownGw);
    if (!list.length) { pop.hidden = true; return; }
    pop.innerHTML = list.map((i) => {
      const n = esc(nameOf(i.gw));
      if (i.type === 'logic') return `<div class="pu-it"><b>Logic mới — ${n}</b><small>${esc(i.by || 'Quản trị viên')}${i.note ? ` · ${esc(i.note)}` : ''}${i.changed.length ? ` · đổi: ${i.changed.map((c) => `DO${esc(c)}`).join(', ')}` : ''}</small>
        <div class="pu-r"><button class="primary fit" data-lok="${esc(i.gw)}" data-id="${i.id}">Duyệt</button><button class="fit" data-lno="${esc(i.gw)}" data-id="${i.id}">Từ chối</button></div></div>`;
      if (i.type === 'ota') return `<div class="pu-it"><b>Firmware mới ${esc(i.version)} — ${n}</b>${i.notes ? `<small>${esc(String(i.notes).slice(0, 140))}</small>` : ''}
        <div class="pu-r"><button class="primary fit" data-ota="${esc(i.gw)}">Cho phép cập nhật (15 phút)</button></div></div>`;
      return `<div class="pu-it"><b>Đang cập nhật ${esc(i.version)} — ${n}</b><small>Board đang tự tải và cài, sẽ khởi động lại (~20 giây).</small></div>`;
    }).join('');
  }

  /** Dùng bởi devices.js: số việc cần làm / nhãn nút / mở bảng của một gateway ("site/device"). */
  const todo = (gw) => items.filter((i) => i.gw === gw && i.type !== 'ota-wait');
  window.PendingUpdates = {
    any: () => items.some((i) => i.type !== 'ota-wait'),
    reload: load,
    label: (gw) => {
      const t = todo(gw); if (!t.length) return '';
      if (t.length > 1) return `⬆ ${t.length} cập nhật`;
      return t[0].type === 'logic' ? '⬆ Logic mới' : '⬆ Firmware mới';
    },
    open: (gw, anchor) => {
      if (!pop.hidden && shownGw === gw) { pop.hidden = true; return; }
      shownGw = gw; pop.hidden = false; draw();
      if (pop.hidden) return;
      const r = anchor?.getBoundingClientRect?.();
      if (r) { pop.style.top = `${Math.min(r.bottom + 6, innerHeight - 120)}px`; pop.style.left = `${Math.max(10, Math.min(r.left, innerWidth - pop.offsetWidth - 10))}px`; }
    },
  };
  document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.gw-upd')) pop.hidden = true; });

  pop.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const done = async (m) => { await window.IosUI.alert(m); await load(); window.DevicesUi?.render?.(); };
    if (b.dataset.lok) {
      const gw = b.dataset.lok;
      if (!await window.IosUI.confirm(`Áp dụng logic mới cho ${nameOf(gw)}?\n\nXem bảng đầy đủ: Cài đặt → Logic điều khiển gateway.`)) return;
      b.disabled = true;
      const r = await withStepUp('POST', '/api/v1/gateway-logic/approve', { gw, id: Number(b.dataset.id) }, 'Xác nhận duyệt logic gateway');
      b.disabled = false;
      return r.ok ? done(`Đã áp dụng logic mới (bản ${r.body.rev}).`) : window.IosUI.alert(S.errText(r.body.error));
    }
    if (b.dataset.lno) {
      const gw = b.dataset.lno;
      if (!await window.IosUI.confirm(`Từ chối đề xuất logic của ${nameOf(gw)}? Gateway giữ nguyên logic đang chạy.`)) return;
      const r = await api('POST', '/api/v1/gateway-logic/reject', { gw, id: Number(b.dataset.id) });
      return r.ok ? done('Đã từ chối đề xuất.') : window.IosUI.alert(S.errText(r.body.error));
    }
    if (b.dataset.ota) {
      const gw = b.dataset.ota;
      if (!await window.IosUI.confirm(`Cho phép ${nameOf(gw)} cập nhật firmware trong 15 phút tới?\n\nCác đầu ra được TẮT trong lúc khởi động lại (~20 giây); bản mới lỗi thì tự quay về bản cũ.`)) return;
      b.disabled = true;
      const r = await withStepUp('POST', '/api/v1/ota/approve', { gw }, 'Xác nhận cho phép cập nhật firmware');
      b.disabled = false;
      return r.ok ? done(`Đã cho phép cập nhật lên ${r.body.version} — board sẽ tự cài trong vài phút.`) : window.IosUI.alert(S.errText(r.body.error));
    }
  });

  document.addEventListener('plc-gw-active', () => { if (!items.length) load(); });
  [2500, 9000, 25000].forEach((ms) => setTimeout(load, ms));   // phiên / danh sách gateway có thể chưa sẵn lúc mới mở: thử lại vài lần đầu
  setInterval(load, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
