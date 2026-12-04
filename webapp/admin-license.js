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
    return `<div class="panel" style="margin:6px 0;padding:10px" data-lic="${esc(key)}">
      <div><b>${esc(g.name || g.device)}</b> <code>${esc(key)}</code> <span class="tag">${g.kind === 'mcu' ? 'board' : 'PC'}</span>
        · chủ ${esc(g.owner || '—')} · dùng được ${g.deviceLimit} thiết bị · ${st}${g.history ? ` · lưu ${g.retentionDays || '∞'} ngày` : ' · không lưu'}
        <small class="help"> · hoạt động ${day(g.lastActiveAt)}${L?.transfers ? ` · đã chuyển ${L.transfers} lần` : ''}${g.grantedBy ? ` · cấp bởi ${esc(g.grantedBy)}` : ''}${g.note ? ` · ${esc(g.note)}` : ''}</small></div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px">
        <input type="number" min="0" max="1000" value="${L?.devices || 0}" data-f="devices" title="Số thiết bị đã trả" style="width:90px">
        <select data-f="term"><option value="month">Tháng</option><option value="year">Năm</option><option value="lifetime"${L?.term === 'lifetime' ? ' selected' : ''}>Trọn đời</option></select>
        <input type="number" min="1" max="120" value="1" data-f="periods" title="Số kỳ (tháng/năm)" style="width:70px">
        <select data-f="keep" title="Thời gian lưu lịch sử">${(last?.prices?.retentionOptions || []).map((o) => `<option value="${o.days}"${(L?.retentionDays || 30) === o.days ? ' selected' : ''}>lưu ${o.days} ngày</option>`).join('')}</select>
        <select data-f="kind" title="Loại gateway"><option value="">loại: giữ</option><option value="mcu">board</option><option value="pc">PC</option></select>
        <input data-f="note" placeholder="Ghi chú (phiếu, chat…)" value="" style="flex:1;min-width:140px">
        <button class="fit" data-act="grant">Cấp / gia hạn</button>
      </div></div>`;
  }

  /* ---------- gói theo tag, điểm SMS / gọi (cloud/app/src/billing.js) ---------- */
  const PLAN = [['trial', 'Dùng thử'], ['basic', 'Cơ bản'], ['plus', 'Mở rộng'], ['factory', 'Nhà máy']];
  const SERVICE = { telegram: 'Telegram (miễn phí)', bark: 'Bark iPhone (miễn phí)', zalo: 'Zalo (VIP)', voice: 'Gọi tự động (VIP)', sms: 'SMS (VIP)' };
  /** Công tắc dịch vụ cảnh báo toàn hệ thống (cloud/app/src/alertServices.js). */
  async function loadSwitches() {
    const host = $('#al-switches');
    if (!host) return;
    try {
      const r = await C().api('/api/admin/alert-services');
      host.innerHTML = Object.entries(r.switches).map(([id, on]) => `<label style="margin-right:12px"><input type="checkbox" data-sw="${id}" ${on ? 'checked' : ''}> ${SERVICE[id]}</label>`).join('');
    } catch (e) { host.textContent = e.message; }
  }
  document.addEventListener('change', async (e) => {
    const c = e.target.closest?.('#al-switches [data-sw]');
    if (!c) return;
    await C().run(() => C().api('/api/admin/alert-services', 'PUT', { service: c.dataset.sw, enabled: c.checked }), 'Đã lưu.');
    loadSwitches();
  });

  async function billingAction(b) {
    const { api, run, esc } = C();
    const out = $('#bl-out'); const act = b.dataset.bl;
    const username = $('#bl-user').value.trim();
    const val = (id) => $(id)?.value;
    try {
      if (!username) return;
      if (act === 'points') await run(() => api('/api/admin/billing/points', 'POST', { username, points: Number(val('#bl-points')), note: val('#bl-note') }), 'Đã nạp điểm.');
      if (act === 'vip') await run(() => api('/api/admin/alert-vip', 'POST', { username, months: Number(b.dataset.off ? 0 : val('#bl-vip')) }), 'Đã cập nhật gói VIP.');
      if (act === 'plan') {
        const box = b.closest('[data-gw]'); const [site, device] = box.dataset.gw.split('/'); const f = (n) => box.querySelector(`[data-f="${n}"]`).value;
        await run(() => api(`/api/admin/gateway-plans/${encodeURIComponent(site)}/${encodeURIComponent(device)}`, 'PUT', { plan: f('plan'), months: Number(f('months')), extraTags: Number(f('extra') || 0), note: f('note') }), 'Đã cập nhật gói.');
      }
      const r = await api(`/api/admin/billing?username=${encodeURIComponent(username)}`);
      const { vip } = await api(`/api/admin/alert-vip?username=${encodeURIComponent(username)}`);
      const o = $('#bl-out');
      o.innerHTML = `<p><b>${esc(r.username)}</b>: ${r.points} điểm · ${vip.active ? `VIP đến ${day(vip.until)}` : 'chưa có VIP'}</p>
        <div class="row" style="gap:6px;flex-wrap:wrap"><input id="bl-vip" type="number" min="1" max="36" value="1" title="Số tháng VIP" style="width:90px"><button class="fit" data-bl="vip">Cấp / gia hạn VIP</button>${vip.active ? '<button class="fit" data-bl="vip" data-off="1">Thu hồi VIP</button>' : ''}</div>
        <div class="row" style="gap:6px;flex-wrap:wrap"><input id="bl-points" type="number" placeholder="Điểm nạp (âm = trừ)"><input id="bl-note" placeholder="Ghi chú"><button class="fit" data-bl="points">Nạp điểm</button></div>
        ${r.gateways.map((g) => `<div class="panel" style="margin:6px 0;padding:10px" data-gw="${esc(`${g.site}/${g.device}`)}"><b>${esc(g.name || g.device)}</b> <code>${esc(`${g.site}/${g.device}`)}</code> · ${esc(g.plan.label)}${g.plan.active ? ` đến ${day(g.plan.expiresAt)}` : ''} · ${g.usedTags} tag
          <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px"><select data-f="plan">${PLAN.map(([id, n]) => `<option value="${id}"${g.plan.id === id ? ' selected' : ''}>${n}</option>`).join('')}</select><input data-f="months" type="number" min="1" max="36" value="1" title="Số tháng" style="width:80px"><input data-f="extra" type="number" min="0" placeholder="Tag thêm (Nhà máy)" style="width:160px"><input data-f="note" placeholder="Ghi chú" style="flex:1;min-width:120px"><button class="fit" data-bl="plan">Cấp / gia hạn</button></div></div>`).join('')}`;
    } catch (err) { out.textContent = err.message; }
  }

  async function load() {
    const { api, esc } = C() || {};
    if (!api) return;
    const host = $('#lic-list');
    try {
      last = await api(`/api/admin/gateway-licenses?q=${encodeURIComponent(q)}`);
      const p = last.prices;
      if (p) $('#lic-help').dataset.p = '1';
      if (p && !p.enabled) {
        host.innerHTML = `<div class="panel" style="padding:10px"><b>Khách hàng: gói và cước</b> <small class="help">Nhập tên đăng nhập, bấm Xem.</small>
          <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px"><input id="bl-user" placeholder="Tên đăng nhập" style="min-width:160px"><button class="fit" data-bl="view">Xem</button></div>
          <div id="bl-out"></div></div>
          <div class="panel" style="padding:10px;margin-top:6px"><b>Dịch vụ cảnh báo (toàn hệ thống)</b> <small class="help">Tắt ở đây là tắt cho mọi gateway.</small><div id="al-switches">Đang tải…</div></div>`;
        loadSwitches();
        return;
      }
      host.innerHTML = (p ? `<p class="help">Giá tham khảo / thiết bị (sửa trong plans.json → gatewayLicense.retentionOptions): ${(p.retentionOptions || []).map((o) => `lưu ${o.days} ngày: ${vnd(o.month)} tháng · ${vnd(o.year)} năm · ${vnd(o.lifetime)} trọn đời`).join(' | ')}</p>` : '')
        + (last.gateways.map(row).join('') || '<p class="help">Không có gateway.</p>');
    } catch (e) { host.textContent = e.message; void esc; }
  }

  document.addEventListener('click', async (e) => {
    const bl = e.target.closest('[data-bl]');
    if (bl) { billingAction(bl); return; }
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
      if (!await window.IosUI.confirm(`${site}/${device}: ${what}?`)) return;
      await C().run(() => C().api(`/api/admin/gateway-licenses/${encodeURIComponent(site)}/${encodeURIComponent(device)}`, 'PUT', body), 'Đã cập nhật giấy phép.');
      load();
      return;
    }
    if (e.target.closest('#lic-move')) {
      const sp = (s) => { const [site, device] = String(s || '').trim().split('/'); return { site, device }; };
      const from = sp($('#lic-from').value); const to = sp($('#lic-to').value);
      if (!from.device || !to.device) return C().msg('Nhập dạng site/gateway cho cả hai ô.', 'err');
      if (!await window.IosUI.confirm(`Chuyển giấy phép ${from.site}/${from.device} → ${to.site}/${to.device}? (giới hạn số lần chuyển)`)) return;
      await C().run(() => C().api('/api/admin/gateway-licenses/transfer', 'POST', { from, to }), 'Đã chuyển giấy phép.');
      load();
    }
  });
  let t = null;
  document.addEventListener('input', (e) => { if (e.target?.id === 'lic-q') { clearTimeout(t); t = setTimeout(() => { q = e.target.value.trim(); load(); }, 300); } });
  window.AdminLicense = { load };
}());
