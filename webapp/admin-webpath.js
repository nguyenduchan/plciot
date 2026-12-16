'use strict';
/* Admin → Hệ thống → Đường vào web: xem + đổi (trực tiếp VPS / Cloudflare). API: /api/admin/web-path (cloud/app/src/webPath.js). */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(method, body, sub = '') {
    const r = await fetch(`/api/admin/web-path${sub}`, {
      method, cache: 'no-store',
      headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || j.error || `Lỗi ${r.status}`);
    return j;
  }
  function msg(t, err) { const m = $('#msg'); m.textContent = t || ''; m.className = `msg${err ? ' err' : ''}`; }

  /** Hai đường: mỗi dòng một chặng đo thật (pathHealth.js). Đóng có chủ ý (cf) hiện màu vàng, không phải lỗi. */
  function drawPaths(h) {
    const el = $('#paths');
    if (!h || !h.at) { el.textContent = 'Chưa có số đo (đo lần đầu sau khoảng 20 giây kể từ khi app khởi động).'; return; }
    const rows = Object.values(h.paths).map((p) => {
      const cls = p.ok === true ? (p.warn ? 'off' : 'ok') : p.ok === false ? 'bad' : 'off';
      return `<div class="pr"><span class="dot ${cls}"></span><b>${esc(p.name)}</b><small>${esc(p.state)}${p.ms != null ? ` · ${p.ms} ms` : ''}${p.detail ? ` · ${esc(p.detail)}` : ''}${p.fails ? ` · hỏng ${p.fails} lần liền` : ''}${p.warn ? ` · ⚠ ${esc(p.warn)}` : ''}</small></div>`;
    });
    const p = h.paths;
    const mqttBoth = p.mqttDirect.ok === true && p.mqttWss.ok === true;
    const webStandby = p.webCf.ok === true && (p.webDirect.ok === true || p.webDirect.state === 'đóng');
    el.innerHTML = rows.join('') + `<div class="pr" style="margin-top:6px">${mqttBoth ? '✅ Board / gateway: cả hai đường sẵn sàng.' : '⚠️ Board / gateway: thiếu một đường.'} ${webStandby ? '✅ Webapp: đường dự phòng sẵn sàng.' : '⚠️ Webapp: có đường không thông.'}</div>`
      + `<small style="color:var(--mut)">Đo lúc ${esc(new Date(h.at).toLocaleTimeString('vi-VN'))}; báo admin khi hỏng ${h.failsToAlert} lần liền.</small>`;
  }

  function draw(s) {
    drawPaths(s.health);
    const m = $('#mode');
    if (!s.enabled) { m.textContent = 'Chưa bật'; m.className = 'big'; $('#info').textContent = 'Chưa đặt CF_API_TOKEN trong cloud/.env trên VPS (docs/WEB-DIRECT.md).'; $('#b-cf').disabled = $('#b-direct').disabled = true; return; }
    m.textContent = s.mode === 'direct' ? '⚡ Đang đi trực tiếp VPS' : s.mode === 'cf' ? '🛡 Đang đi qua Cloudflare' : 'Chưa có bản ghi DNS';
    m.className = `big ${s.mode || ''}`;
    const d = s.dns;
    $('#info').innerHTML = `Tên miền: <b>${esc(s.domain)}</b><br>DNS: ${d ? `${esc(d.type)} → ${esc(d.content)} ${d.proxied ? '(qua Cloudflare)' : '(DNS only)'}` : '—'}<br>Caddy trên VPS: ${s.caddy ? 'đang chạy (mở cổng 80/443)' : 'dừng'}<br>`
      + `Đổi gần nhất: ${s.since ? `${esc(new Date(s.since).toLocaleString('vi-VN'))} bởi ${esc(s.by || '')}` : '—'}`;
    $('#o-mqtt').checked = Boolean(s.mqtt); $('#o-auto').checked = Boolean(s.auto);
    const mt = s.metrics;
    $('#metrics').innerHTML = (s.reason ? `Lý do lần đổi gần nhất: <b>${esc(s.reason)}</b><br>` : '')
      + `MQTT thẳng của board: ${s.boardDirect ? 'bật' : 'tắt (board đi Cloudflare)'}`
      + (mt ? `<br>Tải đường trực tiếp: ${mt.rpm} yêu cầu/phút · ${mt.rate429} lần 429/phút · trễ ${mt.lagMs} ms (ngưỡng ${mt.limits.rpm} / ${mt.limits.r429} / ${mt.limits.lagMs} ms)` : '');
    $('#b-cf').disabled = s.mode === 'cf';
    $('#b-direct').disabled = s.mode === 'direct';
  }
  async function load() { try { draw(await api('GET')); } catch (e) { msg(e.message, true); } }

  async function set(mode, now) {
    const what = mode === 'cf' ? 'Chuyển sang Cloudflare? Caddy trên VPS sẽ dừng, đường trực tiếp đóng.' : 'Chuyển về đường trực tiếp VPS?';
    if (!confirm(what)) return;
    msg('Đang đổi…');
    $('#b-cf').disabled = $('#b-direct').disabled = true;
    try { draw(await api('PUT', { mode, now, mqtt: $('#o-mqtt').checked })); msg('Đã đổi. Máy người dùng nhận sau 1–5 phút.'); } catch (e) { msg(e.message, true); load(); }
  }
  async function opt(key, el) {
    try { await api('PUT', { [key]: el.checked }, '/settings'); msg('Đã lưu tuỳ chọn.'); } catch (e) { msg(e.message, true); el.checked = !el.checked; }
  }
  $('#o-mqtt').addEventListener('change', (e) => opt('mqtt', e.target));
  $('#o-auto').addEventListener('change', (e) => opt('auto', e.target));
  $('#b-cf').addEventListener('click', () => set('cf', true));
  $('#b-direct').addEventListener('click', () => set('direct', false));
  load();
}());
