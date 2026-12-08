'use strict';
/**
 * Tab "Giấy phép" của trang quản trị: cấp / gia hạn / thu hồi / chuyển giấy phép theo gateway
 * (API /api/admin/gateway-licenses — cloud/app/src/licenseRoutes.js). Dùng AdminCore (admin.js).
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const C = () => window.AdminCore;
  const TERM = { month: 'tháng', year: 'năm', lifetime: 'trọn đời' };
  const vnd = (n) => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`;
  const day = (t) => (t ? new Date(t).toLocaleDateString('vi-VN') : '—');
  let q = ''; let last = null;

  function row(g) {
    const { esc } = C();
    const L = g.license;
    const st = g.licensed
      ? `<b>${L.devices}</b> thiết bị · ${TERM[L.term] || L.term}${L.term === 'lifetime' ? '' : ` · hết ${day(L.expiresAt)}`}`
      : L?.lapsedAt ? `hết hiệu lực (mất kết nối) ${day(L.lapsedAt)}` : L && !L.active ? `đã hết hạn ${day(L.expiresAt)}` : (g.kind === 'mcu' ? 'miễn phí' : 'chỉ xem');
    const key = `${g.site}/${g.device}`;
    return `<div class="panel" style="margin:6px 0;padding:10px" data-lic="${esc(key)}" data-pick data-who-gw="${esc(key)}">
      <div><b>${esc(g.name || g.device)}</b> <code>${esc(key)}</code> <span class="tag">${g.kind === 'mcu' ? 'board' : 'PC'}</span>
        · chủ ${esc(g.owner || '—')} · dùng được ${g.deviceLimit} thiết bị · ${st}${g.history ? ` · lưu ${g.retentionDays || '∞'} ngày` : ' · không lưu'}
        <small class="help"> · hoạt động ${day(g.lastActiveAt)}${L?.transfers ? ` · đã chuyển ${L.transfers} lần` : ''}${g.grantedBy ? ` · cấp bởi ${esc(g.grantedBy)}` : ''}${g.note ? ` · ${esc(g.note)}` : ''}</small></div>
      <span class="who-hint">Bấm để xem thông tin và cấp / chuyển giấy phép ▸</span>
      <div class="who-acts" style="margin-top:6px">
        <input type="number" min="0" max="1000" value="${L?.devices || 0}" data-f="devices" title="Số thiết bị đã trả" style="width:90px">
        <select data-f="term"><option value="month">Tháng</option><option value="year">Năm</option><option value="lifetime"${L?.term === 'lifetime' ? ' selected' : ''}>Trọn đời</option></select>
        <input type="number" min="1" max="120" value="1" data-f="periods" title="Số kỳ (tháng/năm)" style="width:70px">
        <select data-f="keep" title="Thời gian lưu lịch sử">${(last?.prices?.retentionOptions || []).map((o) => `<option value="${o.days}"${(L?.retentionDays || 30) === o.days ? ' selected' : ''}>lưu ${o.days} ngày</option>`).join('')}</select>
        <select data-f="kind" title="Loại gateway"><option value="">loại: giữ</option><option value="mcu">board</option><option value="pc">PC</option></select>
        <input data-f="note" placeholder="Ghi chú (phiếu, chat…)" value="" style="flex:1;min-width:140px">
        <button class="fit" data-act="grant">Cấp / gia hạn</button>
        <div style="flex-basis:100%;display:flex;gap:6px;flex-wrap:wrap">
          <input data-move-to placeholder="Gateway hỏng: chuyển giấy phép sang site/gateway" autocomplete="off" style="flex:1;min-width:220px">
          <button class="fit" type="button" data-act="movecheck">Kiểm tra gateway nhận</button>
          <div data-move-who style="flex-basis:100%"></div>
          <button class="fit danger" type="button" data-act="move" hidden>Chuyển giấy phép sang gateway này</button>
        </div>
      </div></div>`;
  }

  const SERVICE = { telegram: 'Telegram', bark: 'Bark iPhone', android: 'App Android' };
  /** Công tắc dịch vụ cảnh báo toàn hệ thống (cloud/app/src/alertServices.js). */
  async function loadSwitches() {
    const host = $('#al-switches');
    if (!host) return;
    try {
      const r = await C().api('/api/admin/alert-services');
      host.innerHTML = Object.entries(r.switches).filter(([id]) => SERVICE[id]).map(([id, on]) => `<label style="margin-right:12px"><input type="checkbox" data-sw="${id}" ${on ? 'checked' : ''}> ${SERVICE[id]}</label>`).join('');
    } catch (e) { host.textContent = e.message; }
  }
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('#al-switches [data-sw]');
    if (!c) return;
    await C().run(() => C().api('/api/admin/alert-services', 'PUT', { service: c.dataset.sw, enabled: c.checked }), 'Đã lưu.');
    loadSwitches();
  });

  async function load() {
    const { api, esc } = C() || {};
    if (!api) return;
    const host = $('#lic-list');
    try {
      last = await api(`/api/admin/gateway-licenses?q=${encodeURIComponent(q)}`);
      window.AdminWho.pickList(host);
      const p = last.prices;
      const byTag = Boolean(p && !p.enabled);   // đang bán theo tag: gói cấp ở trang Gateway / chat hỗ trợ
      $('#lic-q').hidden = byTag; $('#lic-help').hidden = byTag;
      $('#lic-title').textContent = byTag ? 'Dịch vụ cảnh báo (toàn hệ thống)' : 'Giấy phép theo gateway';
      if (byTag) {
        host.innerHTML = '<p class="help" style="margin-top:0">Tắt ở đây là tắt cho mọi gateway. Gói cước cấp ở trang Gateway (hoặc ngay trong chat hỗ trợ).</p><div id="al-switches">Đang tải…</div>';
        loadSwitches();
        return;
      }
      host.innerHTML = (p ? `<p class="help">Giá tham khảo / thiết bị (sửa trong plans.json → gatewayLicense.retentionOptions): ${(p.retentionOptions || []).map((o) => `lưu ${o.days} ngày: ${vnd(o.month)} tháng · ${vnd(o.year)} năm · ${vnd(o.lifetime)} trọn đời`).join(' | ')}</p>` : '')
        + (q ? ((last.gateways.map(row).join('') || '<p class="help">Không có gateway khớp.</p>') + (last.total > last.gateways.length ? `<p class="help">Hiện ${last.gateways.length}/${last.total} — gõ thêm để thu hẹp.</p>` : '')) : `<p class="help">Có <b>${last.total ?? 0}</b> gateway. Gõ tên, site, gateway hoặc chủ để tìm — không liệt kê hết.</p>`);
    } catch (e) { host.textContent = e.message; void esc; }
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#lic-list button[data-act="grant"]');
    if (b) {
      const box = b.closest('[data-lic]');
      const [site, device] = box.dataset.lic.split('/');
      const f = (k) => box.querySelector(`[data-f="${k}"]`).value;
      const devices = Number(f('devices'));
      const body = { devices, term: f('term'), periods: Number(f('periods')) || 1, note: f('note') };
      if (box.querySelector('[data-f="keep"]')?.value) body.retentionDays = Number(f('keep'));
      if (f('kind')) body.kind = f('kind');
      const what = devices === 0 ? 'THU HỒI giấy phép' : `cấp ${devices} thiết bị · ${TERM[body.term]}${body.term === 'lifetime' ? '' : ` × ${body.periods}`}${body.retentionDays ? ` · lưu ${body.retentionDays} ngày` : ''}`;
      if (!await window.IosUI.confirm(`${site}/${device}: ${what}?\n\n${window.AdminWho.line(box.who)}`)) return;
      await C().run(() => C().api(`/api/admin/gateway-licenses/${encodeURIComponent(site)}/${encodeURIComponent(device)}`, 'PUT', body), 'Đã cập nhật giấy phép.');
      load();
      return;
    }
    const mv = e.target.closest('#lic-list button[data-act="movecheck"], #lic-list button[data-act="move"]');
    if (mv) {
      const box = mv.closest('[data-lic]'); const sp = (s) => { const [site, device] = String(s || '').trim().split('/'); return { site, device }; };
      const from = sp(box.dataset.lic); const to = sp(box.querySelector('[data-move-to]').value);
      const go = box.querySelector('[data-act="move"]');
      if (mv.dataset.act === 'movecheck') {
        go.hidden = true; box.moveTo = null;
        if (!to.device) return C().msg('Nhập gateway nhận dạng site/gateway.', 'err');
        const d = await window.AdminWho.gateway(box.querySelector('[data-move-who]'), to);
        if (d) { box.moveTo = { ...to, who: d }; go.hidden = false; }
        return;
      }
      if (!box.moveTo || box.moveTo.site !== to.site || box.moveTo.device !== to.device) { go.hidden = true; return C().msg('Kiểm tra lại gateway nhận.', 'err'); }
      if (!await window.IosUI.confirm(`Chuyển giấy phép? (giới hạn số lần chuyển)\n\nTỪ:\n${window.AdminWho.line(box.who)}\n\nSANG:\n${window.AdminWho.line(box.moveTo.who)}`)) return;
      await C().run(() => C().api('/api/admin/gateway-licenses/transfer', 'POST', { from, to }), 'Đã chuyển giấy phép.');
      load();
    }
  });
  let t = null;
  document.addEventListener('input', (e) => { if (e.target?.id === 'lic-q') { clearTimeout(t); t = setTimeout(() => { q = e.target.value.trim(); load(); }, 300); } });
  window.AdminLicense = { load };
}());
