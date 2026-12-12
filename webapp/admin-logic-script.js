'use strict';
/**
 * Tab "📜 Berry script" của trang soạn logic: soạn script Berry + testcase → Kiểm tra → Lưu phiên bản → Gửi cho CHỦ TRẠM DUYỆT; xem nhật ký
 * board, đề nghị quay về bản cũ / gỡ. Server: cloud/app/src/logicScripts.js (/api/v1/radmin/scripts*) — docs/GATEWAY-SCRIPT.md.
 */
(function () {
  const $ = (s) => document.querySelector(s);
  const host = $('#lg-script');
  if (!host) return;
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch { /* chưa đăng nhập */ }
  if (!session?.token) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('vi-VN') : '');

  let gw = null;          // {site, device}
  let board = null;       // trả lời của /scripts/board
  let list = [];
  let doc = null;         // {id, name, versions}
  let loaded = null;      // phiên bản đang mở {ver, src, tests, name}
  let autoT = null;

  const SAMPLE_SRC = `# DO1 chớp 5 giây bật / 5 giây tắt, DO2 ngược lại
var t0 = now()
def loop()
  var phase = (now() - t0) % 10
  set_do(1, phase < 5)
  set_do(2, phase >= 5)
end
`;
  const SAMPLE_TESTS = `test nửa chu kỳ đầu
  wait 2
  expect do1 on
  expect do2 off

test nửa chu kỳ sau
  wait 7
  expect do1 off
  expect do2 on
`;

  host.innerHTML = `
    <div class="sc-row sc-docbar"><button type="button" data-doc="board">📘 Hàm phần cứng Waveshare</button><button type="button" data-doc="basic">📗 Berry cơ bản</button></div>
    <div class="sc-row">
      <label>Script đã lưu<select id="sc-list"></select></label>
      <label>Phiên bản<select id="sc-ver"></select></label>
      <button type="button" id="sc-new">Script mới</button>
    </div>
    <label class="sc-name">Tên script<input id="sc-name" maxlength="60" placeholder="vd: Bơm nước theo mức bồn"></label>
    <label>Script (Berry) <small id="sc-size"></small><textarea id="sc-src" class="sc-code" rows="14" spellcheck="false"></textarea></label>
    <label>Testcase<textarea id="sc-tests" class="sc-code" rows="10" spellcheck="false"></textarea></label>
    <label>Mô tả cho chủ trạm (script này làm gì — chủ trạm đọc trước khi duyệt)<input id="sc-note" maxlength="300" placeholder="vd: Bơm bật khi mức bồn dưới 20, tắt khi trên 80"></label>
    <div class="sc-row">
      <button type="button" id="sc-verify">✔ Kiểm tra + chạy testcase</button>
      <button type="button" id="sc-save">💾 Lưu phiên bản</button>
      <button type="button" id="sc-push" class="primary">📨 Gửi chủ trạm duyệt</button>
    </div>
    <p id="sc-state" class="help" role="status"></p>
    <div id="sc-report"></div>
    <div class="sc-box">
      <div class="sc-row"><b>Trên board</b><button type="button" id="sc-refresh">↻ Đọc lại</button>
        <label class="sc-inline"><input type="checkbox" id="sc-auto"> tự đọc mỗi 5 giây</label>
        <button type="button" id="sc-stop" class="lg-x">Đề nghị gỡ script</button></div>
      <div id="sc-board" class="help">Bấm "Đọc lại".</div>
    </div>
    <div class="sc-box"><b>Đề xuất gửi chủ trạm</b><div id="sc-props" class="help">—</div></div>
    <div class="sc-box"><b>Lịch sử nạp trên gateway này</b><div id="sc-hist" class="help">—</div></div>
    <details class="sc-box"><summary>Thiết bị và giới hạn script dùng được</summary><div id="sc-fields" class="help">Đọc board để xem.</div></details>
    <details class="sc-box"><summary>Cách viết script và testcase</summary><pre class="lg-cheat">def loop() … end      bắt buộc, board gọi mỗi 0,5 giây; biến khai bên ngoài giữ giá trị
di(1)                 đầu vào DI 1..8 (true/false)
get_do(1)             trạng thái DO hiện tại
set_do(1, true)       đề nghị bật/tắt DO
di_rose(1) di_fell(1) có sườn từ lượt trước
do_pulse(1, 2000)     bật rồi tự tắt sau 2000 ms
quality("tb.gia_tri") good / stale / range / never
val("tb.gia_tri")     số đọc được, nil khi mất số liệu
set("tb.gia_tri", 30) ghi thiết bị; false nếu vượt giới hạn
now()                 giây từ lúc board bật   online()  còn nối cloud/PC
hour() minute() weekday()   giờ địa phương, nil khi board chưa có giờ
log("…") / print(…)   ghi vào nhật ký board
import math, string

Testcase:
test tên            di1 = 1        tb.gia_tri = 20 | lost | bad
online = 0          time = 06:30 1 | lost        wait 5
expect do1 on       expect tb.gia_tri 30         expect_reject tb.gia_tri</pre>
      <p class="help">Giới hạn đã đặt lúc thêm thiết bị (min/max, chỉ đọc, tạm dừng, thời gian giữa hai lần bật/tắt) và điều kiện/liên động của chương trình logic luôn đứng trên script.</p></details>`;

  const say = (t, cls) => { const s = $('#sc-state'); s.textContent = t || ''; s.className = `help ${cls || ''}`; };
  async function api(path, method = 'GET', body) {
    const r = await fetch(`/api/v1/radmin/scripts${path}`, { method, headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const known = { step_up_required: 'Cần xác nhận lại (vân tay / Authenticator) rồi thử lại.', rate_limited: 'Thao tác quá nhanh, chờ một chút.', gateway_timeout: 'Board không trả lời.' };
      const e = new Error(j.message || known[j.error] || j.error || `Lỗi ${r.status}`); e.report = j.report; throw e;
    }
    return j;
  }
  const q = () => `site=${encodeURIComponent(gw.site)}&device=${encodeURIComponent(gw.device)}`;
  const dirty = () => !loaded || loaded.src !== $('#sc-src').value || loaded.tests !== $('#sc-tests').value || loaded.name !== $('#sc-name').value.trim();
  const sizes = () => { $('#sc-size').textContent = `${new TextEncoder().encode($('#sc-src').value).length} / 6000 byte`; $('#sc-push').disabled = dirty() || !board; };

  function open(ver) {
    loaded = doc?.versions.find((v) => v.ver === Number(ver)) || null;
    if (!loaded) return;
    loaded = { ...loaded, name: doc.name };
    $('#sc-name').value = doc.name; $('#sc-src').value = loaded.src; $('#sc-tests').value = loaded.tests; $('#sc-ver').value = loaded.ver;
    $('#sc-report').innerHTML = ''; say(`Đang mở bản ${loaded.ver}${loaded.testedOk ? ' (testcase đã đạt)' : ' (chưa đạt testcase)'}.`);
    $('#sc-note').value = '';
    document.dispatchEvent(new CustomEvent('sc-loaded'));
    sizes();
  }
  async function openScript(id, ver) {
    if (!id) return fresh();
    doc = await api(`/${id}`);
    $('#sc-list').value = String(doc.id);
    $('#sc-ver').innerHTML = doc.versions.map((v) => `<option value="${v.ver}">v${v.ver} ${v.testedOk ? '✔' : '✖'} · ${esc(when(v.at))} · ${esc(v.by)}</option>`).join('');
    open(ver || doc.versions[0]?.ver);
    return undefined;
  }
  function fresh() {
    doc = null; loaded = null;
    $('#sc-list').value = ''; $('#sc-ver').innerHTML = ''; $('#sc-name').value = ''; $('#sc-src').value = SAMPLE_SRC; $('#sc-tests').value = SAMPLE_TESTS;
    $('#sc-report').innerHTML = ''; say('Script mới (đang điền mẫu).'); $('#sc-note').value = '';
    document.dispatchEvent(new CustomEvent('sc-loaded', { detail: { sample: true } }));
    sizes();
  }
  async function loadList() {
    list = (await api('')).scripts;
    $('#sc-list').innerHTML = '<option value="">— script mới —</option>' + list.map((s) => `<option value="${s.id}">${esc(s.name)} (v${s.ver}${s.testedOk ? ' ✔' : ''})</option>`).join('');
    if (doc) $('#sc-list').value = String(doc.id);
  }

  function drawReport(r) {
    if (!r) { $('#sc-report').innerHTML = ''; return; }
    const head = r.error || r.compile;
    $('#sc-report').innerHTML = `${r.minFw ? `<p class="help">Script này cần firmware ${esc(r.minFw)} trở lên.</p>` : ''}${head ? `<div class="lg-w bad">${esc(head)}</div>` : ''}${(r.tests || []).map((t) => `
      <details class="sc-t" ${t.ok ? '' : 'open'}><summary>${t.ok ? '✔' : '✖'} ${esc(t.name)}</summary>
      ${t.fails ? `<pre class="sc-fail">${esc(t.fails)}</pre>` : ''}${t.log ? `<pre class="lg-cheat">${esc(t.log)}</pre>` : ''}</details>`).join('')}`;
  }

  const STATE = { none: 'Không có script', running: '🟢 Đang chạy', fault: '🔴 Dừng vì lỗi', disabled: '⚪ Bị tắt' };
  const PSTATUS = { pending: '⏳ Chờ chủ trạm duyệt', applied: '✅ Đã duyệt và áp dụng', rejected: '✖ Chủ trạm từ chối', failed: '⚠ Lỗi', superseded: '↷ Bị thay bằng đề xuất mới' };
  const propName = (p) => (p.scriptId ? `"${p.name}" v${p.ver}` : 'gỡ script');
  function drawBoard() {
    const b = board?.board;
    if (!b) return;
    $('#sc-props').innerHTML = (board.proposals || []).length ? board.proposals.map((p) => `<div class="lg-prop">${esc(when(p.createdAt))} · <b>${esc(PSTATUS[p.status] || p.status)}</b> · ${esc(propName(p))} · ${esc(p.by)}${p.note ? ` — ${esc(p.note)}` : ''}${p.decidedBy ? ` · ${esc(p.decidedBy)}` : ''}${p.result ? ` · ${esc(p.result)}` : ''}</div>`).join('') : 'Chưa gửi đề xuất nào.';
    $('#sc-board').innerHTML = `<p><b>${esc(STATE[b.State] || b.State)}</b>${b.Src ? ` · "${esc(b.Name)}" v${esc(b.Ver)} · rev ${esc(b.Rev)} · ${esc(String(b.Sha).slice(0, 8))}` : ''}</p>
      ${b.Err ? `<div class="lg-w bad">${esc(b.Err)}</div>` : ''}
      ${b.Src ? `<p>${esc(b.Ticks)} lượt · lượt dài nhất ${esc(b.MaxTickMs)} ms · bộ nhớ ${Math.round(b.MemPeak / 1024)} / ${Math.round(b.MemCap / 1024)} KB</p>` : ''}
      ${(b.Do || []).map((d) => `<span class="lg-chip">DO${esc(d.Ch)}: ${d.Out ? 'BẬT' : 'TẮT'}${d.Why ? ` · ${esc(d.Why)}` : ''}</span>`).join('')}
      ${(b.Out || []).map((o) => `<span class="lg-chip">${esc(o.Key)} = ${esc(o.Sent ?? '—')}${o.Err ? ` · ${esc(o.Err)}` : ''}${o.Paused ? ' · tạm nhường' : ''}</span>`).join('')}
      <pre class="lg-cheat sc-log">${esc((b.Log || []).join('\n') || '(chưa có nhật ký)')}</pre>`;
    $('#sc-fields').innerHTML = (b.Fields || []).length ? (b.Fields).map((f) => `<span class="lg-chip">${esc(f.Key)} · ${f.W ? 'ghi được' : 'chỉ đọc'}${f.Min != null ? ` ≥ ${esc(f.Min)}` : ''}${f.Max != null ? ` ≤ ${esc(f.Max)}` : ''}${f.En === false ? ' · tạm dừng' : ''}</span>`).join('') : 'Board chưa khai thiết bị nào (chỉ dùng được DI / DO).';
    $('#sc-hist').innerHTML = board.history.length ? board.history.map((h) => `<div class="lg-prop">${esc(when(h.at))} · ${h.scriptId ? `"${esc(h.name)}" v${esc(h.ver)}` : 'gỡ script'} · ${esc(h.by)} · ${esc(h.result)}
      ${h.scriptId ? `<button type="button" class="sc-back" data-id="${h.scriptId}" data-ver="${h.ver}">Đề nghị quay về bản này</button>` : ''}</div>`).join('') : 'Chưa nạp lần nào.';
  }
  let reading = false;
  async function readBoard() {
    if (!gw || reading) return;
    reading = true;
    const at = gw;
    try {
      const r = await api(`/board?${q()}`);
      if (at !== gw) return;
      board = r; drawBoard(); sizes();
      document.dispatchEvent(new CustomEvent('sc-board', { detail: r.board }));
    } catch (e) { board = null; $('#sc-board').innerHTML = `<div class="lg-w bad">${esc(e.message)}</div>`; sizes(); } finally { reading = false; }
  }

  async function run(btn, text, fn) {
    if (!gw) return say('Chọn gateway trước.', 'bad');
    btn.disabled = true; say(text);
    try { await fn(); } catch (e) { say(`✖ ${e.message}`, 'bad'); drawReport(e.report); } finally { btn.disabled = false; sizes(); }
    return undefined;
  }
  const body = () => ({ ...gw, src: $('#sc-src').value, tests: $('#sc-tests').value });
  $('#sc-verify').addEventListener('click', (e) => run(e.target, 'Đang kiểm…', async () => {
    const r = await api('/verify', 'POST', body());
    drawReport(r); say(r.ok ? '✔ Biên dịch được và mọi testcase đạt.' : '✖ Chưa đạt — xem bên dưới.', r.ok ? 'good' : 'bad');
  }));
  $('#sc-save').addEventListener('click', (e) => run(e.target, 'Đang lưu…', async () => {
    const name = $('#sc-name').value.trim();
    if (!name) throw new Error('Đặt tên script trước khi lưu.');
    const r = await api('/save', 'POST', { ...body(), name, id: doc?.id });
    await openScript(r.id, r.ver); await loadList(); drawReport(r.report);
    say(`Đã lưu bản ${r.ver}${r.testedOk ? ' — testcase đạt.' : ' — testcase CHƯA đạt, chưa đẩy được.'}`, r.testedOk ? 'good' : 'bad');
  }));
  async function propose(payload, done) {
    const r = await api('/propose', 'POST', { ...gw, ...payload });
    drawReport(r.report); say(`✔ ${done} Chủ trạm duyệt trên webapp (Cài đặt → Logic điều khiển gateway) thì board mới đổi.`, 'good');
    await readBoard();
  }
  $('#sc-push').addEventListener('click', (e) => {
    if (dirty()) return say('Lưu phiên bản trước rồi mới đẩy.', 'bad');
    const note = $('#sc-note').value.trim();
    if (!note) { $('#sc-note').focus(); return say('Viết mô tả cho chủ trạm trước khi gửi.', 'bad'); }
    if (!confirm(`Gửi "${doc.name}" v${loaded.ver} cho chủ trạm ${gw.site}/${gw.device} duyệt?`)) return undefined;
    return run(e.target, 'Đang chạy testcase rồi gửi đề xuất…', () => propose({ id: doc.id, ver: loaded.ver, note }, `Đã gửi bản ${loaded.ver}.`));
  });
  $('#sc-hist').addEventListener('click', (e) => {
    const b = e.target.closest('.sc-back');
    if (b && confirm(`Gửi chủ trạm đề xuất quay về bản v${b.dataset.ver}?`)) {
      run(b, 'Đang gửi đề xuất…', async () => {
        await openScript(b.dataset.id, Number(b.dataset.ver));
        await propose({ id: Number(b.dataset.id), ver: Number(b.dataset.ver), note: $('#sc-note').value.trim() || `Quay về bản v${b.dataset.ver}` }, 'Đã gửi đề xuất quay về bản cũ.');
      });
    }
  });
  $('#sc-stop').addEventListener('click', (e) => {
    if (confirm('Gửi chủ trạm đề xuất gỡ script? Khi được duyệt, đầu ra script đang bật sẽ được tắt.')) run(e.target, 'Đang gửi đề xuất…', () => propose({ remove: true, note: $('#sc-note').value.trim() }, 'Đã gửi đề xuất gỡ script.'));
  });
  $('#sc-refresh').addEventListener('click', readBoard);
  $('#sc-auto').addEventListener('change', (e) => { clearInterval(autoT); if (e.target.checked) autoT = setInterval(() => { if (!host.hidden) readBoard(); }, 5000); });
  $('#sc-new').addEventListener('click', fresh);
  $('#sc-list').addEventListener('change', (e) => openScript(Number(e.target.value)).catch((x) => say(x.message, 'bad')));
  $('#sc-ver').addEventListener('change', (e) => open(e.target.value));
  for (const id of ['#sc-src', '#sc-tests', '#sc-name']) $(id).addEventListener('input', sizes);
  $('#sc-src').addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); e.target.setRangeText('  ', e.target.selectionStart, e.target.selectionEnd, 'end'); sizes(); } });

  host.querySelector('.sc-docbar').addEventListener('click', (e) => { const b = e.target.closest('[data-doc]'); if (b) window.LGDocs?.show(b.dataset.doc); });
  window.LGScript = { readBoard, current: () => (doc && loaded && !dirty() && loaded.testedOk ? { id: doc.id, ver: loaded.ver } : null) };   // phiên bản đang mở, dùng cho kịch bản
  let shown = false;
  function activate() {
    if (host.hidden) return;
    if (!shown) { shown = true; fresh(); loadList().catch((e) => say(e.message, 'bad')); }
    if (gw && !board) readBoard();
  }
  document.addEventListener('lg-info', (e) => {
    gw = { site: e.detail.site, device: e.detail.device }; board = null;
    $('#sc-board').textContent = 'Bấm "Đọc lại".'; $('#sc-hist').textContent = '—'; $('#sc-props').textContent = '—'; $('#sc-note').value = ''; $('#sc-fields').textContent = 'Đọc board để xem.'; $('#sc-report').innerHTML = ''; say('');
    activate();
  });
  document.addEventListener('lg-tab', (e) => { if (e.detail === 'script') activate(); });
})();
