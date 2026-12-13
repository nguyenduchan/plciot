'use strict';
/* Admin → mục "Sự cố & lỗi": mọi sự cố sức khoẻ board + gateway mất kết nối, hiện SẴN (không cần chọn gateway), có nút lọc —
   cùng kiểu mục Thông báo trên webapp. Dữ liệu: GET /api/admin/health-incidents (cloud/app/src/gatewayHealth.js, healthIncidents). */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) { location.replace('admin-login.html'); return; }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LEVEL = { crit: 'Nguy kịch', warn: 'Cảnh báo', ok: 'Đã khắc phục' };
  const F = { t: 'open', l: '', k: '', q: '' };   // bộ lọc hiện tại
  try { Object.assign(F, JSON.parse(localStorage.getItem('incF') || '{}'), { q: '' }); } catch { /* mặc định */ }
  let data = null, loading = false, timer = null;

  async function api(path) {
    const r = await fetch(path, { headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && ['unauthorized', 'session_revoked', 'admin_session_required', 'app_locked'].includes(j.error)) {
      try { localStorage.removeItem('session'); } catch { /* bỏ qua */ }
      location.replace('admin-login.html');
    }
    if (!r.ok) throw new Error(j.error || `Lỗi ${r.status}`);
    return j;
  }

  const dur = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 1) return 'vừa xong';
    if (m < 60) return `${m} phút`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h} giờ${m % 60 ? ` ${m % 60} phút` : ''}`;
    return `${Math.floor(h / 24)} ngày ${h % 24} giờ`;
  };
  const clock = (t) => new Date(t).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const fmtVal = (x) => {
    const v = num(x.value); if (v === null || x.kind === 'offline') return '';
    const big = x.unit === 'B' && v >= 1024 ? `${(v / 1024).toFixed(1)} KB` : `${Math.round(v * 10) / 10} ${x.unit || ''}`.trim();
    const th = num(x.threshold);
    return `${big}${th !== null ? ` · ngưỡng ${x.unit === 'B' && th >= 1024 ? `${(th / 1024).toFixed(1)} KB` : `${th} ${x.unit || ''}`.trim()}` : ''}`;
  };

  function reflectFilters() {
    document.querySelectorAll('#f-time .chip').forEach((b) => b.classList.toggle('on', b.dataset.t === F.t));
    document.querySelectorAll('#f-level .chip').forEach((b) => b.classList.toggle('on', b.dataset.l === F.l));
    $('#chip-ok').classList.toggle('hidden', F.t === 'open');
    if (F.t === 'open' && F.l === 'ok') F.l = '';
    try { localStorage.setItem('incF', JSON.stringify({ t: F.t, l: F.l, k: F.k })); } catch { /* không lưu được */ }
  }

  function render() {
    if (!data) return;
    const items = data.items || [];
    const c = data.counts || { crit: 0, warn: 0, total: 0, gateways: 0 };
    // số trên nút mức: theo tập đang xem (sau bộ lọc loại + tìm, trước bộ lọc mức)
    const q = F.q.trim().toLowerCase();
    const textOk = (x) => !q || `${x.name} ${x.site}/${x.device} ${(x.owners || []).join(' ')} ${x.label} ${x.detail || ''}`.toLowerCase().includes(q);
    const base = items.filter((x) => (!F.k || x.kind === F.k) && textOk(x));
    const nOf = (l) => base.filter((x) => x.level === l).length;
    $('#n-crit').textContent = nOf('crit') ? ` ${nOf('crit')}` : '';
    $('#n-warn').textContent = nOf('warn') ? ` ${nOf('warn')}` : '';
    // chip loại: đếm trên tập đã lọc mức + tìm (để thấy loại nào đang có)
    const kinds = new Map();
    for (const x of items.filter((y) => (!F.l || y.level === F.l) && textOk(y))) { const k = kinds.get(x.kind) || { label: x.label, n: 0 }; k.n += 1; kinds.set(x.kind, k); }
    if (F.k && !kinds.has(F.k)) F.k = '';
    $('#kinds').innerHTML = `<button type="button" class="chip${F.k ? '' : ' on'}" data-k="">Tất cả</button> `
      + [...kinds.entries()].sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `<button type="button" class="chip${F.k === k ? ' on' : ''}" data-k="${esc(k)}">${esc(v.label)}<span class="n">${v.n}</span></button>`).join(' ');
    const shown = base.filter((x) => !F.l || x.level === F.l);
    const gws = new Set(shown.map((x) => `${x.site}/${x.device}`)).size;
    $('#sum').textContent = shown.length ? `${shown.length} sự cố · ${gws} gateway${F.t === 'open' ? ' đang xảy ra' : ''}` : '';
    $('#sub').textContent = F.t === 'open'
      ? (c.total ? `Đang có ${c.crit} nguy kịch · ${c.warn} cảnh báo trên ${c.gateways} gateway` : 'Không có sự cố nào đang mở')
      : `Lịch sử ${data.days || ''} ngày gần đây — mỗi dòng là một lần đổi mức hoặc mất kết nối`;
    $('#sub').textContent += ` · cập nhật ${new Date().toLocaleTimeString('vi-VN')}`;
    if (!shown.length) {
      $('#list').innerHTML = `<div class="empty">${F.t === 'open' && !items.length ? '<b>✓ Mọi gateway đang khoẻ</b>Không có sự cố sức khoẻ hay mất kết nối.' : 'Không có sự cố khớp bộ lọc.'}</div>`;
      return;
    }
    $('#list').innerHTML = shown.map((x) => {
      const id = `${x.site}/${x.device}`;
      const owners = (x.owners || []).length ? ` · chủ: ${esc(x.owners.join(', '))}` : ' · chưa có chủ';
      const when = x.open ? `đã ${dur(data.now - x.at)} · từ ${clock(x.at)}`
        : x.closedAt ? `${clock(x.at)} → ${clock(x.closedAt)} (${dur(x.closedAt - x.at)})` : clock(x.at);
      const val = fmtVal(x);
      return `<div class="card ${esc(x.level)}" data-id="${esc(x.id)}">
        <div class="top"><span class="ttl">${esc(x.label)}</span><span class="tag ${esc(x.level)}">${esc(LEVEL[x.level] || x.level)}</span>${x.late ? '<span class="late">báo trễ (board mất mạng)</span>' : ''}<span class="when">${esc(when)}</span></div>
        <div class="gw"><b>${esc(x.name || id)}</b> <span class="id">${esc(id)}</span>${owners}</div>
        ${val || x.detail ? `<div class="val">${esc(val)}${val && x.detail ? ' · ' : ''}${esc(x.detail || '')}</div>` : ''}
        ${x.advice ? `<p class="adv">${esc(x.advice)}</p>` : ''}
        <div class="act"><button type="button" class="primary" data-act="open" data-gw="${esc(id)}">Mở gateway</button>${x.hasDump && x.ref ? `<button type="button" data-act="log" data-site="${esc(x.site)}" data-dev="${esc(x.device)}" data-ref="${esc(x.ref)}">Xem log</button>` : ''}</div>
        <div class="log hidden"></div>
      </div>`;
    }).join('');
  }

  async function load() {
    if (loading) return; loading = true;
    try {
      data = await api(F.t === 'open' ? '/api/admin/health-incidents?status=open' : `/api/admin/health-incidents?status=history&days=${F.t}`);
      render();
    } catch (e) { $('#sub').textContent = `Không tải được: ${e.message}`; }
    loading = false;
  }

  function consoleText(d) {
    const c = d?.console ?? d?.Console;
    if (Array.isArray(c)) return c.join('\n');
    return typeof c === 'string' ? c : '';
  }
  async function showLog(btn) {
    const card = btn.closest('.card'); const box = card.querySelector('.log');
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden'); box.textContent = 'Đang tải log…';
    try {
      const j = await api(`/api/admin/gateway-health-dump?site=${encodeURIComponent(btn.dataset.site)}&device=${encodeURIComponent(btn.dataset.dev)}&ref=${encodeURIComponent(btn.dataset.ref)}`);
      const f = (j.findings || []).map((x) => `<li>${x.level === 'crit' ? '🔴' : x.level === 'warn' ? '🟠' : 'ℹ️'} ${esc(x.text)}</li>`).join('');
      const con = consoleText(j.dump).slice(-2400);
      box.innerHTML = `<div><b>Log lúc ${esc(clock(j.at))}</b>${j.fw ? ` · firmware ${esc(j.fw)}` : ''}</div>${f ? `<ul>${f}</ul>` : ''}${con ? `<div>Console cuối:</div><pre>${esc(con)}</pre>` : ''}`;
    } catch (e) { box.textContent = `Không tải được log: ${e.message}`; }
  }

  function openGateway(id) {
    const url = `admin.html?view=gateways&gw=${encodeURIComponent(id).replace('%2F', '/')}`;
    if (window.__admGo) window.__admGo('admin.html?view=gateways', url); else location.href = url;
  }

  $('#f-time').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (!b) return; F.t = b.dataset.t; F.k = ''; reflectFilters(); load(); });
  $('#f-level').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (!b) return; F.l = b.dataset.l; reflectFilters(); render(); });
  $('#kinds').addEventListener('click', (e) => { const b = e.target.closest('.chip'); if (!b) return; F.k = b.dataset.k; reflectFilters(); render(); });
  $('#q').addEventListener('input', (e) => { F.q = e.target.value; render(); });
  $('#list').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    if (b.dataset.act === 'open') openGateway(b.dataset.gw); else showLog(b);
  });

  reflectFilters();
  load();
  timer = setInterval(() => { if (!document.hidden && F.t === 'open') load(); }, 30000);   // danh sách đang mở tự làm mới
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  window.addEventListener('pagehide', () => clearInterval(timer));
})();
