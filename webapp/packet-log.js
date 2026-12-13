'use strict';
/*
 * "Nhật ký gói tin" (server: gatewayPackets.js): chủ gateway xem MỌI gói tin giữa board và server của gateway mình — chỉ đọc, đã che
 * khoá / token / mật khẩu. Gói thường (số liệu, trạng thái) gộp đếm theo phút; điều khiển, phản hồi, cấu hình, sức khoẻ, cảnh báo,
 * thao tác của quản trị ghi từng dòng. Log chẩn đoán chỉ ghi "đã gửi X KB" (nội dung chỉ kỹ sư xem). Giữ 7 ngày / 500 dòng.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api } = S;
  const sec = document.getElementById('pk-sec'); const body = document.getElementById('pk-body'); const msgEl = document.getElementById('pk-msg');
  if (!sec || !body) return;
  const esc = (t) => S.escHtml(String(t ?? ''));
  const msg = (t, bad) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = bad ? 'var(--bad,#c33)' : ''; } };
  const dirText = { up: '⬆ Board → server', down: '⬇ Server → board', admin: '🛠 Quản trị' };
  let cur = ''; let filter = '';
  const when = (ms) => new Date(ms).toLocaleString('vi-VN', { hour12: false });

  async function loadList() {
    body.innerHTML = '<span class="muted">Đang tải…</span>';
    const r = await api('GET', '/api/v1/remote-support');
    if (!r.ok) { body.textContent = ''; return msg(S.errText(r.body.error), true); }
    const gws = r.body.gateways || [];
    if (!gws.length) { body.innerHTML = '<span class="muted">Chưa có gateway nào.</span>'; return; }
    if (!gws.some((g) => `${g.site}/${g.device}` === cur)) cur = `${gws[0].site}/${gws[0].device}`;
    body.innerHTML = `<div class="row" style="gap:8px;flex-wrap:wrap">
        <select id="pk-gw" class="fit" style="flex:1 1 200px" aria-label="Gateway">${gws.map((g) => `<option value="${esc(`${g.site}/${g.device}`)}"${`${g.site}/${g.device}` === cur ? ' selected' : ''}>${esc(g.name || g.device)} · ${esc(g.device)}</option>`).join('')}</select>
        <select id="pk-kind" class="fit" style="flex:1 1 160px" aria-label="Lọc">
          <option value="">Tất cả gói</option><option value="ack">Phản hồi lệnh</option><option value="cmd">Lệnh điều khiển</option><option value="config">Cấu hình</option>
          <option value="fwq">Sức khoẻ / yêu cầu của board</option><option value="alert">Cảnh báo</option><option value="telemetry">Số liệu giám sát (gộp)</option>
          <option value="status">Trạng thái (gộp)</option><option value="admin">Thao tác của quản trị</option></select>
        <button type="button" class="fit" id="pk-refresh">Tải lại</button></div>
      <div id="pk-list" style="margin-top:8px"></div>`;
    body.querySelector('#pk-gw').addEventListener('change', (e) => { cur = e.target.value; draw(); });
    body.querySelector('#pk-kind').addEventListener('change', (e) => { filter = e.target.value; draw(); });
    body.querySelector('#pk-refresh').addEventListener('click', draw);
    body.querySelector('#pk-kind').value = filter;
    draw();
  }

  async function draw() {
    const list = body.querySelector('#pk-list'); if (!list || !cur) return;
    list.innerHTML = '<span class="muted">Đang tải…</span>';
    const [site, device] = cur.split('/');
    const qs = filter ? (filter === 'admin' ? '&dir=admin' : `&kind=${encodeURIComponent(filter)}`) : '';
    const r = await api('GET', `/api/gateways/${encodeURIComponent(site)}/${encodeURIComponent(device)}/packets?limit=200${qs}`);
    if (!r.ok) { list.textContent = ''; return msg(S.errText(r.body.error), true); }
    msg(`Giữ ${r.body.keepDays} ngày gần nhất. Khoá, token, mật khẩu, chữ ký, số điện thoại đã được che.`);
    const rows = r.body.packets || [];
    if (!rows.length) { list.innerHTML = '<span class="muted">Chưa có gói tin nào được ghi (gói mới sẽ hiện sau khi board gửi).</span>'; return; }
    list.innerHTML = rows.map((p) => `<div style="border-top:1px solid var(--line,#333);padding:8px 0">
        <div class="row" style="justify-content:space-between;gap:8px"><b>${esc(p.label)}${p.n > 1 ? ` × ${p.n}` : ''}</b><span class="muted">${esc(when(p.at))}</span></div>
        <div class="muted">${esc(dirText[p.dir] || p.dir)} · ${p.size >= 1024 ? `${(p.size / 1024).toFixed(1)} KB` : `${p.size} B`}</div>
        <div>${esc(p.summary || '')}</div>
        ${p.body ? `<details><summary class="muted">Nội dung (đã che bí mật)</summary><pre style="white-space:pre-wrap;word-break:break-all;font-size:12px;margin:4px 0">${esc(p.body)}</pre></details>` : ''}
      </div>`).join('');
  }

  sec.addEventListener('toggle', () => { if (sec.open) loadList(); });
  document.addEventListener('plc-gw-scope', () => { if (sec.open) loadList(); });
})();
