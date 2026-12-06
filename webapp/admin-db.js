'use strict';
/* Admin → tab "DB": xem các bảng dạng BẢNG (chỉ đọc, whitelist cột phía server — cloud/app/src/dbBrowser.js).
 * Chọn bảng, chọn số hàng mỗi trang (có giới hạn), tìm theo MỘT trường hoặc mọi trường, bấm tiêu đề cột để sắp xếp, chia trang. */
(() => {
  const core = () => window.AdminCore;
  const $ = (s) => document.querySelector(s);
  const E = (v) => core().esc(v);
  let meta = null; const st = { view: 'users', field: '', q: '', sort: '', dir: 'desc', limit: 25, off: 0 };
  let seq = 0; let loaded = false;

  const cell = (col, v) => {
    if (v === null || v === undefined || v === '') return '<span class="db-nil">—</span>';
    if (col.type === 'time') { const n = Number(v); return E(n > 1e11 ? new Date(n).toLocaleString('vi-VN') : n > 0 ? new Date(n * 1000).toLocaleString('vi-VN') : String(v)); }
    if (col.type === 'bool') return Number(v) ? '✔' : '✖';
    const s = String(v); return s.length > 90 ? `<span title="${E(s)}">${E(s.slice(0, 90))}…</span>` : E(s);
  };

  function pager(total, capped) {
    const pages = Math.max(1, Math.ceil(total / st.limit)); const cur = Math.floor(st.off / st.limit) + 1;
    const nums = []; const add = (n) => { if (n >= 1 && n <= pages && !nums.includes(n)) nums.push(n); };
    add(1); for (let i = cur - 2; i <= cur + 2; i++) add(i); add(pages);
    nums.sort((a, b) => a - b);
    let h = `<button type="button" data-p="${cur - 1}"${cur <= 1 ? ' disabled' : ''}>‹</button>`; let prev = 0;
    for (const n of nums) { if (n - prev > 1) h += '<span class="db-gap">…</span>'; h += `<button type="button" data-p="${n}"${n === cur ? ' class="on"' : ''}>${n}</button>`; prev = n; }
    h += `<button type="button" data-p="${cur + 1}"${cur >= pages ? ' disabled' : ''}>›</button>`;
    h += `<span class="db-info">Trang ${cur}/${pages} · ${total}${capped ? '+' : ''} dòng</span>`;
    return h;
  }

  async function load() {
    const my = ++seq;
    const qs = new URLSearchParams({ view: st.view, field: st.field, q: st.q, sort: st.sort, dir: st.dir, limit: st.limit, offset: st.off });
    $('#db-msg').textContent = 'Đang tải…';
    const j = await core().api(`/api/admin/db/view?${qs}`);
    if (my !== seq) return;
    st.sort = j.sort; st.dir = j.dir;
    $('#db-msg').textContent = '';
    const cols = j.columns;
    $('#db-table').innerHTML = `<thead><tr>${cols.map((c) => `<th data-s="${E(c.name)}" class="${c.name === j.sort ? 'sorted' : ''}">${E(c.name)}${c.name === j.sort ? (j.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead>`
      + `<tbody>${j.rows.map((r) => `<tr>${cols.map((c) => `<td>${cell(c, r[c.name])}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}" class="db-nil">Không có dòng nào${st.q ? ' khớp' : ''}.</td></tr>`}</tbody>`;
    $('#db-pager').innerHTML = j.total > st.limit || st.off > 0 ? pager(j.total, j.capped) : `<span class="db-info">${j.total}${j.capped ? '+' : ''} dòng</span>`;
  }
  const run = () => load().catch((e) => { $('#db-msg').textContent = e.message; });

  function fillFields() {
    const v = meta.views.find((x) => x.id === st.view);
    $('#db-field').innerHTML = `<option value="">Tất cả các trường</option>${v.columns.filter((c) => c.type !== 'time').map((c) => `<option value="${E(c.name)}">${E(c.name)}</option>`).join('')}`;
    $('#db-field').value = st.field;
  }
  async function open() {
    if (!meta) {
      meta = await core().api('/api/admin/db/views');
      $('#db-view').innerHTML = meta.views.map((v) => `<option value="${E(v.id)}">${E(v.title)}</option>`).join('');
      $('#db-limit').innerHTML = meta.rowChoices.map((n) => `<option value="${n}"${n === st.limit ? ' selected' : ''}>${n} dòng / trang</option>`).join('');
      $('#db-view').value = st.view; fillFields();
    }
    if (!loaded) { loaded = true; run(); }
  }
  const reset = () => { st.off = 0; run(); };
  $('#db-view')?.addEventListener('change', (e) => { st.view = e.target.value; st.field = ''; st.q = ''; st.sort = ''; st.dir = 'desc'; $('#db-q').value = ''; fillFields(); reset(); });
  $('#db-field')?.addEventListener('change', (e) => { st.field = e.target.value; if (st.q) reset(); });
  $('#db-limit')?.addEventListener('change', (e) => { st.limit = Number(e.target.value); reset(); });
  const search = () => { st.q = $('#db-q').value.trim(); reset(); };
  $('#db-go')?.addEventListener('click', search);
  $('#db-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
  $('#db-clear')?.addEventListener('click', () => { $('#db-q').value = ''; st.q = ''; st.field = ''; $('#db-field').value = ''; reset(); });
  $('#db-pager')?.addEventListener('click', (e) => { const b = e.target.closest('[data-p]'); if (!b || b.disabled) return; st.off = (Number(b.dataset.p) - 1) * st.limit; run(); });
  $('#db-table')?.addEventListener('click', (e) => { const th = e.target.closest('th[data-s]'); if (!th) return; st.dir = st.sort === th.dataset.s && st.dir === 'desc' ? 'asc' : 'desc'; st.sort = th.dataset.s; reset(); });
  window.AdminDb = { open: () => open().catch((e) => core().msg(e.message, 'err')) };
})();
