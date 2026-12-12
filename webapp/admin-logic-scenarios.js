'use strict';
/**
 * Khung "Kịch bản của gateway này" trên trang soạn logic: lưu bảng logic đang soạn HOẶC phiên bản script đang mở thành một kịch bản
 * để CHỦ TRẠM chọn trên webapp. Lưu không gửi gì xuống board. Server: cloud/app/src/logicScenarios.js (/api/v1/radmin/scenarios*).
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const side = $('#lg-side');
  if (!side) return;
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '');

  const box = document.createElement('div');
  box.className = 'panel';
  box.innerHTML = `<h2>Kịch bản của gateway này</h2>
    <p class="help">Chủ trạm chọn một kịch bản trên webapp (Cài đặt → Logic điều khiển gateway). Mỗi kịch bản là bảng logic đang soạn, hoặc phiên bản script đang mở.</p>
    <div id="scn-list" class="help">—</div>
    <label class="lg-note">Tên kịch bản<input id="scn-name" maxlength="60" placeholder="vd: Mùa mưa"></label>
    <label class="lg-note">Mô tả cho chủ trạm<input id="scn-note" maxlength="300" placeholder="vd: Bơm ít hơn khi bồn trên 60"></label>
    <div class="row"><button type="button" id="scn-save" class="primary fit">💾 Lưu thành kịch bản</button></div>
    <p class="help" id="scn-state" role="status"></p>`;
  side.insertBefore(box, side.firstChild);

  let gw = null, list = [];
  const say = (t, cls) => { const s = $('#scn-state'); s.textContent = t || ''; s.className = `help ${cls || ''}`; };
  async function api(path, body) {
    const r = await fetch(`/api/v1/radmin/scenarios${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || (j.error === 'step_up_required' ? 'Cần xác nhận lại (vân tay / Authenticator) rồi thử lại.' : j.error || `Lỗi ${r.status}`));
    return j;
  }
  function draw() {
    $('#scn-list').innerHTML = list.length ? list.map((s) => `<div class="lg-prop"><b>${esc(s.name)}</b> <span class="tag">${s.kind === 'script' ? `Script v${esc(s.ver)}` : 'Bảng logic'}</span>${s.active ? ' <span class="tag ok">đang chạy</span>' : ''}
      <br><small>${s.note ? `${esc(s.note)} · ` : ''}${esc(s.by)} · ${esc(when(s.updatedAt))}</small>
      <br><button type="button" class="fit" data-del="${s.id}">Xoá</button></div>`).join('') : 'Chưa có kịch bản nào.';
  }
  async function load() {
    const at = gw;
    try {
      const j = await api(`?site=${encodeURIComponent(at.site)}&device=${encodeURIComponent(at.device)}`);
      if (at !== gw) return;
      list = j.scenarios; draw();
    } catch (e) { if (at === gw) $('#scn-list').textContent = e.message; }
  }
  document.addEventListener('lg-info', (e) => {
    gw = { site: e.detail.site, device: e.detail.device }; list = [];
    $('#scn-name').value = ''; $('#scn-note').value = ''; $('#scn-list').textContent = 'Đang tải…'; say('');
    load();
  });
  $('#scn-save').addEventListener('click', async (e) => {
    if (!gw) return say('Chọn gateway trước.', 'bad');
    const name = $('#scn-name').value.trim(), note = $('#scn-note').value.trim();
    if (!name) { $('#scn-name').focus(); return say('Đặt tên kịch bản.', 'bad'); }
    let body = { kind: 'logic', text: $('#lg-text').value };
    if ($('#lg-script') && !$('#lg-script').hidden) {
      const v = window.LGScript?.current();
      if (!v) return say('Lưu phiên bản script trước (bản đã đạt testcase) rồi mới lưu thành kịch bản.', 'bad');
      body = { kind: 'script', scriptId: v.id, ver: v.ver };
    }
    const old = list.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (old && !confirm(`Đã có kịch bản "${old.name}". Ghi đè?`)) return undefined;
    e.target.disabled = true; say('Đang lưu…');
    try {
      await api('/save', { ...gw, ...body, name, note, id: old?.id });
      say(`✔ Đã lưu "${name}" (${body.kind === 'script' ? 'script' : 'bảng logic'}).`, 'good');
      await load();
    } catch (x) { say(`✖ ${x.message}`, 'bad'); } finally { e.target.disabled = false; }
    return undefined;
  });
  $('#scn-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del]');
    const s = b && list.find((x) => x.id === Number(b.dataset.del));
    if (!s || !confirm(`Xoá kịch bản "${s.name}"? Gateway vẫn giữ chương trình đang chạy.`)) return;
    try { await api('/delete', { ...gw, id: s.id }); say('Đã xoá.'); await load(); } catch (x) { say(`✖ ${x.message}`, 'bad'); }
  });
})();
