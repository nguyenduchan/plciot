'use strict';
/*
 * Logic điều khiển gateway (server: cloud/app/src/gatewayLogic.js, docs/GATEWAY-LOGIC.md).
 *   - Cài đặt → "Logic điều khiển gateway": BẢNG logic đang chạy trên từng gateway (chỉ xem) + đề xuất của quản trị viên
 *     (hàng thay đổi tô màu) → chủ trạm DUYỆT (Face ID / TOTP như lệnh điều khiển) hoặc TỪ CHỐI. SCRIPT (board, server logicScripts.js,
 *     docs/GATEWAY-SCRIPT.md) cũng hiện ở đây: mô tả + testcase + mã → duyệt / từ chối. Lịch sử đề xuất nằm ở mục Thông báo (system-history.js).
 *   - KỊCH BẢN (server logicScenarios.js): chủ trạm chọn một bảng logic hoặc script đã soạn sẵn rồi áp dụng. Danh sách có bản sao trên máy
 *     này (localStorage "scn:…") để xem khi không nối được server.
 *   - ⏰ cạnh nút bật/tắt (devices.js): chủ trạm tự cài HẸN GIỜ, và "Tự động" (theo ngưỡng / chu kỳ / tự tắt sau) trong giới hạn
 *     quản trị viên cho phép (Allow, maxon) — phần DUY NHẤT webapp sửa được.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api, unlock, LS } = S;
  S.addErrors({
    logic_not_pending: 'Đề xuất này đã được xử lý hoặc đã có đề xuất mới hơn.',
    logic_rev_conflict: 'Logic trên gateway vừa thay đổi. Tải lại rồi thử lại.',
    logic_rejected: 'Gateway từ chối chương trình (sai cấu hình) — báo quản trị viên.',
    logic_unknown: 'Gateway chưa báo logic đang chạy (firmware cũ hoặc chưa kết nối).',
    user_invalid: 'Giá trị chưa hợp lệ. Kiểm tra lại các ô số.',
    user_not_allowed: 'Kiểu tự động này chưa được quản trị viên cho phép.',
    user_over_limit: 'Vượt giới hạn quản trị viên đã đặt.',
    user_unsupported: 'Gateway cần cập nhật phần mềm mới dùng được cài đặt tự động.',
    timer_invalid: 'Hẹn giờ không hợp lệ: cần giờ bật hoặc giờ tắt (HH:MM), tối đa 4 mốc.',
    gateway_timeout: 'Gateway không phản hồi — kiểm tra gateway đang có mạng rồi thử lại.',
    not_mcu: 'Chỉ board Waveshare có logic chạy trên gateway.',
    script_not_pending: 'Đề xuất script này đã được xử lý hoặc đã có đề xuất mới hơn.',
    script_busy: 'Đang gửi xuống gateway, chờ một chút.',
    script_test_failed: 'Script không còn đạt kiểm tra với thiết bị hiện tại — báo quản trị viên.',
    script_rejected: 'Gateway từ chối script — báo quản trị viên.',
    script_rev_conflict: 'Script trên gateway vừa thay đổi. Tải lại rồi thử lại.',
    scenario_not_found: 'Kịch bản này không còn. Tải lại rồi chọn lại.',
    scenario_partial: 'Gateway mới đổi được một phần — bấm áp dụng lại.',
    script_unsupported: 'Gateway cần cập nhật phần mềm mới chạy được kịch bản script.',
  });
  const esc = (t) => S.escHtml(String(t ?? ''));
  /** Script đòi firmware cao hơn bản board đang chạy → câu báo (và không cho bấm duyệt / áp dụng). */
  const fwShort = (fw) => (fw && !fw.ok ? `Cần firmware ${fw.min} trở lên (board đang chạy ${fw.current}). Cập nhật ở Cài đặt → Phiên bản & cập nhật.` : '');
  const when = (ts) => (ts ? new Date(ts).toLocaleString('vi-VN') : '—');
  const DAYS = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];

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

  // ------------------------------------------------------------------ bộ nhớ: logic từng gateway (cho nút ⏰)
  const cache = new Map();   // "site/device" → body của GET /api/v1/gateway-logic
  const timerText = (list) => (list || []).map((t) => `${t.On || ''}${t.On && t.Off ? '–' : ''}${t.Off ? (t.On ? t.Off : `tắt ${t.Off}`) : ''}${t.Date ? ` (${t.Date.slice(8, 10)}/${t.Date.slice(5, 7)})` : ''}`).join(', ');   // mốc 1 lần kèm ngày

  /** devices.js gọi khi vẽ nút bật/tắt: {ch, text} nếu là DO của board có logic. */
  function timerOf(gw, child, key) {
    const L = cache.get(gw);
    if (!L?.current?.keys) return null;
    for (const [ch, k] of Object.entries(L.current.keys)) {
      if (k === `${child}.${key}`) return { ch, text: L.current.outputs?.[ch]?.user?.Mode ? 'tự động' : timerText(L.current.timers?.[ch]) };   // ch = số DO (board) hoặc "thiết bị.field" (gateway PC)
    }
    return null;
  }

  const names = new Map();   // "site/device" → tên hiển thị do chủ đặt
  const nameOf = (gw) => names.get(gw) || gw.split('/')[1] || gw;
  const keepNames = (list) => { for (const x of list || []) if (x.name) names.set(`${x.site}/${x.device}`, x.name); };

  async function fetchLogic(gw) {
    const r = await api('GET', `/api/v1/gateway-logic?gw=${encodeURIComponent(gw)}`);
    if (r.ok) cache.set(gw, r.body);
    return r;
  }

  async function preload() {
    if (!LS.get('session', null)?.token) return;
    const g = await api('GET', '/api/v1/remote-support');
    if (!g.ok) return;
    keepNames(g.body.gateways);
    await Promise.all((g.body.gateways || []).map((x) => fetchLogic(`${x.site}/${x.device}`)));
    window.DevicesUi?.render?.();
  }

  // ------------------------------------------------------------------ bảng
  function table(rows, changed = []) {
    const ch = new Set(changed);
    const tr = rows.map((r) => `<tr class="${ch.has(r.ch) ? 'chg' : ''}">
      <td data-h="Đầu ra"><b>${esc(r.name)}</b>${typeof r.ch === 'number' && r.name !== `DO${r.ch}` ? ` <span class="muted">DO${r.ch}</span>` : (typeof r.ch === 'string' && r.name !== r.ch ? ` <span class="muted">${esc(r.ch)}</span>` : '')}${ch.has(r.ch) ? ' <span style="color:#d97706">● thay đổi</span>' : ''}</td>
      <td data-h="Khi điều khiển">${r.user.map(esc).join('<br>')}</td>
      <td data-h="Hẹn giờ">${r.timer.length ? r.timer.map(esc).join('<br>') : '<span class="muted">—</span>'}</td>
      <td data-h="Khi mất mạng">${esc(r.offline)}</td></tr>`).join('');
    return `<div class="gl-wrap"><table class="gl-tbl"><thead><tr><th>Đầu ra</th><th>Khi điều khiển (luôn áp dụng)</th><th>Hẹn giờ</th><th>Khi mất mạng</th></tr></thead><tbody>${tr}</tbody></table></div>`;
  }

  // ------------------------------------------------------------------ script (board Waveshare)
  const what = (x) => (x.scriptId ? `"${x.name}" v${x.ver}` : 'gỡ script');
  const code = (title, text) => `<details style="margin-top:4px"><summary class="muted">${esc(title)}</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;margin:4px 0">${esc(text)}</pre></details>`;
  function scriptPart(gw, sc) {
    if (!sc || (!sc.pending && !sc.running)) return '';
    const p = sc.pending;
    const tests = p ? [...String(p.tests).matchAll(/^\s*test\s+(.+)$/gim)].map((m) => m[1].trim()) : [];
    const prop = p ? `<div class="gl-prop">
        <div><b>${p.remove ? 'Đề xuất GỠ script' : `Đề xuất script ${esc(what(p))}`}</b> <span class="muted">· ${esc(p.by)} · ${esc(when(p.createdAt))}</span></div>
        ${p.note ? `<div style="margin:4px 0">${esc(p.note)}</div>` : ''}
        ${p.remove ? '<div class="muted">Gateway ngừng chạy script; đầu ra script đang bật được tắt.</div>' : `
        <div class="muted" style="margin:4px 0">Script tự điều khiển đầu ra thật. Giới hạn thiết bị, điều kiện bảo vệ và liên động ở bảng logic vẫn áp dụng.</div>
        <div class="muted">Đã chạy thử đạt: ${tests.map(esc).join(' · ')}</div>
        ${code('Xem mã script', p.src)}${code('Xem testcase', p.tests)}`}
        ${fwShort(p.fw) ? `<div style="color:var(--bad,#c33);margin-top:6px">${esc(fwShort(p.fw))}</div>` : ''}
        ${sc.canDecide ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
          <button class="primary fit" data-sc-ok="${esc(gw)}" data-id="${p.id}"${fwShort(p.fw) ? ' disabled' : ''}>Duyệt script</button>
          <button class="fit" data-sc-no="${esc(gw)}" data-id="${p.id}">Từ chối</button>
        </div>
        <div class="muted" style="margin-top:4px">Gateway phải đang có mạng; áp dụng ngay, không khởi động lại.</div>` : '<div class="muted">Chỉ chủ gateway duyệt được.</div>'}
      </div>` : '';
    const run = sc.running ? `<div class="muted" style="margin-top:6px">Script đang áp dụng: <b>${esc(what(sc.running))}</b> · từ ${esc(when(sc.running.at))}</div>${code('Xem mã đang chạy', sc.running.src)}` : '';
    return `${prop}${run}`;
  }

  // ------------------------------------------------------------------ kịch bản: chọn trong danh sách, bản gốc ở server, bản sao trên máy
  const scn = new Map();      // "site/device" → {body, at, stale}
  const picked = new Map();   // "site/device" → id đang chọn trong ô
  const scnKey = (gw) => `scn:${LS.get('session', null)?.userId ?? ''}:${gw}`;

  async function fetchScn(gw) {
    let r = null;
    try { r = await api('GET', `/api/v1/gateway-scenarios?gw=${encodeURIComponent(gw)}`); } catch { /* mất mạng */ }
    if (r?.ok) { LS.set(scnKey(gw), { at: Date.now(), body: r.body }); scn.set(gw, { body: r.body }); return; }
    const old = r?.status === 403 ? null : LS.get(scnKey(gw), null);
    if (old) scn.set(gw, { ...old, stale: true }); else scn.delete(gw);
  }

  function scnDetail(gw) {
    const x = scn.get(gw);
    const s = x?.body.scenarios.find((i) => i.id === picked.get(gw));
    if (!s) return '';
    const tests = [...String(s.tests || '').matchAll(/^\s*test\s+(.+)$/gim)].map((m) => m[1].trim());
    const view = s.kind === 'script'
      ? `<div class="muted">Script tự điều khiển đầu ra thật. Điều kiện bảo vệ và liên động của bảng logic vẫn áp dụng.</div>
         ${tests.length ? `<div class="muted">Đã chạy thử đạt: ${tests.map(esc).join(' · ')}</div>` : ''}${code('Xem mã script', s.src)}`
      : `<div class="muted">${s.changed.length ? 'Hàng tô màu = khác bản đang chạy:' : 'Bảng logic của kịch bản:'}</div>${table(s.rows, s.changed)}`;
    const why = x.stale ? 'Đang không kết nối được server — chỉ xem.' : !x.body.canApply ? 'Chỉ chủ gateway áp dụng được.' : s.active ? 'Gateway đang chạy kịch bản này.' : fwShort(s.fw);
    return `${s.note ? `<div style="margin:4px 0">${esc(s.note)}</div>` : ''}${view}
      <div style="margin-top:6px">${why ? `<span class="muted">${esc(why)}</span>` : `<button class="primary fit" data-scn-ok="${esc(gw)}">Áp dụng kịch bản</button>`}</div>`;
  }

  function scnPart(gw) {
    const x = scn.get(gw);
    if (!x) return '';
    const list = x.body.scenarios;
    if (!list.length) return '<div class="muted gl-scn">Chưa có kịch bản nào. Quản trị viên soạn theo yêu cầu của bạn.</div>';
    if (!list.some((s) => s.id === picked.get(gw))) picked.set(gw, list.find((s) => s.active)?.id ?? 0);
    const opt = (s) => `<option value="${s.id}"${s.id === picked.get(gw) ? ' selected' : ''}>${esc(s.name)} · ${s.kind === 'script' ? 'Script' : 'Bảng logic'}${s.active ? ' ✔ đang chạy' : ''}</option>`;
    return `<div class="gl-scn">
      <label class="gl-scn-pick"><b>Kịch bản</b><select data-scn-sel="${esc(gw)}"><option value="0">— chọn kịch bản —</option>${list.map(opt).join('')}</select></label>
      ${x.stale ? `<div class="muted">Bản lưu trên máy này, lúc ${esc(when(x.at))}.</div>` : ''}
      <div data-scn-detail="${esc(gw)}">${scnDetail(gw)}</div></div>`;
  }

  function wireScn() {
    body.querySelectorAll('[data-scn-sel]').forEach((el) => el.addEventListener('change', () => {
      const gw = el.dataset.scnSel;
      picked.set(gw, Number(el.value));
      el.closest('.gl-scn').querySelector('[data-scn-detail]').innerHTML = scnDetail(gw);
    }));
  }
  document.getElementById('gl-body')?.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-scn-ok]');
    if (!b) return;
    const gw = b.dataset.scnOk;
    const s = scn.get(gw)?.body.scenarios.find((i) => i.id === picked.get(gw));
    if (!s) return;
    if (!await window.IosUI.confirm(`Chuyển gateway ${nameOf(gw)} sang kịch bản "${s.name}"?\n\nGateway chỉ chạy một chương trình: bảng logic hoặc script đang chạy sẽ được thay (kể cả khi mất mạng). Hẹn giờ của bạn giữ nguyên.`)) return;
    b.disabled = true; msg('Đang gửi xuống gateway…');
    const r = await withStepUp('POST', '/api/v1/gateway-scenarios/apply', { gw, id: s.id }, 'Xác nhận đổi kịch bản gateway');
    b.disabled = false;
    if (!r.ok) {
      msg(r.body.error === 'cancelled' ? 'Đã huỷ.' : r.body.message ? `${S.errText(r.body.error)} (${r.body.message})` : S.errText(r.body.error), true);
      if (r.body.error !== 'scenario_partial') return;
    } else msg(`Gateway ${nameOf(gw)} đang chạy kịch bản "${s.name}".`);
    await loadSection(); window.DevicesUi?.render?.();
  });

  function card(L, sc) {
    const gw = `${L.site}/${L.device}`;
    const script = scriptPart(gw, sc);
    const scen = scn.get(gw)?.body.scenarios.length || L.current ? scnPart(gw) : '';
    if (!L.current && !L.pending && !script && !scen && L.kind !== 'mcu') return '';   // gateway PC bản cũ (chưa báo logic): bỏ qua
    const cur = L.current;
    const p = L.pending;
    const prop = p ? `<div class="gl-prop">
        <div><b>Đề xuất thay đổi</b> <span class="muted">· ${esc(p.by)} · ${esc(when(p.createdAt))}</span></div>
        ${p.note ? `<div style="margin:4px 0">${esc(p.note)}</div>` : ''}
        <div class="muted" style="margin:4px 0">Logic sau khi duyệt (hàng tô màu = thay đổi${p.changed.length ? `: ${p.changed.map((c) => `DO${c}`).join(', ')}` : ' — không có hàng nào khác bản đang chạy'}):</div>
        ${table(p.rows, p.changed)}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
          <button class="primary fit" data-gl-ok="${esc(gw)}" data-id="${p.id}">Duyệt logic offline</button>
          <button class="fit" data-gl-no="${esc(gw)}" data-id="${p.id}">Từ chối</button>
        </div>
        <div class="muted" style="margin-top:4px">Duyệt cần xác nhận như lệnh điều khiển. Gateway phải đang có mạng; áp dụng ngay, không khởi động lại.</div>
      </div>` : '';
    return `<div style="border-top:1px solid var(--line,#333);padding:10px 0">
      <div><b>${esc(nameOf(gw))}</b> <span class="muted">· ID ${esc(L.device)} ${cur ? `· bản ${cur.rev} · cập nhật ${esc(when(cur.updatedAt))}` : '· chưa nhận được logic từ gateway'}</span></div>
      ${scen}
      ${prop}
      ${script}
      ${cur ? `<div class="muted" style="margin-top:6px">Đang chạy:</div>${table(cur.rows)}` : ''}
    </div>`;
  }

  const body = document.getElementById('gl-body'), msgEl = document.getElementById('gl-msg'), sec = document.getElementById('gl-sec');
  const msg = (t, bad) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = bad ? 'var(--bad,#c33)' : ''; } };

  async function loadSection() {
    if (!body) return;
    body.innerHTML = '<span class="muted">Đang tải…</span>';
    let g = null;
    try { g = await api('GET', '/api/v1/remote-support'); } catch { /* mất mạng */ }
    if (!g?.ok) return offlineList(g);
    keepNames(g.body.gateways);
    LS.set(scnKey('*'), g.body.gateways || []);
    const rs = await Promise.all((g.body.gateways || []).filter(inScope).map((x) => fetchLogic(`${x.site}/${x.device}`)));
    const html = (await Promise.all(rs.filter((r) => r.ok).map(async (r) => {
      const key = `${r.body.site}/${r.body.device}`;
      const [sc] = await Promise.all([api('GET', `/api/v1/gateway-script?gw=${encodeURIComponent(key)}`), fetchScn(key)]);
      return card(r.body, sc.ok ? sc.body : null);
    }))).join('');
    body.innerHTML = html || '<span class="muted">Chưa có gateway nào báo logic (cần firmware board 0.3.9+ hoặc phần mềm gateway PC mới).</span>';
    wireScript(); wireScn();
    body.querySelectorAll('[data-gl-ok]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.glOk;
      if (!await window.IosUI.confirm(`Áp dụng logic mới cho gateway ${nameOf(gw)}?\n\nCác hàng tô màu sẽ thay đổi cách gateway tự bật/tắt thiết bị (kể cả khi mất mạng).`)) return;
      b.disabled = true;
      const r = await withStepUp('POST', '/api/v1/gateway-logic/approve', { gw, id: Number(b.dataset.id) }, 'Xác nhận duyệt logic gateway');
      b.disabled = false;
      if (!r.ok) return msg(r.body.message ? `${S.errText(r.body.error)} (${r.body.message})` : S.errText(r.body.error), true);
      msg(`Đã áp dụng logic mới cho ${gw} (bản ${r.body.rev}).`);
      loadSection(); window.DevicesUi?.render?.();
    }));
    body.querySelectorAll('[data-gl-no]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.glNo;
      if (!await window.IosUI.confirm(`Từ chối đề xuất đổi logic của gateway ${gw}? Gateway giữ nguyên logic đang chạy.`)) return;
      const r = await api('POST', '/api/v1/gateway-logic/reject', { gw, id: Number(b.dataset.id) });
      if (!r.ok) return msg(S.errText(r.body.error), true);
      msg('Đã từ chối đề xuất.');
      loadSection();
    }));
  }
  /** Không nối được server: chỉ hiện danh sách kịch bản đã lưu trên máy này (xem, không áp dụng). */
  async function offlineList(g) {
    const gws = LS.get(scnKey('*'), []).filter(inScope);
    keepNames(gws);
    await Promise.all(gws.map((x) => fetchScn(`${x.site}/${x.device}`)));
    body.innerHTML = gws.map((x) => `${x.site}/${x.device}`).filter((gw) => scn.get(gw)?.body.scenarios.length)
      .map((gw) => `<div style="border-top:1px solid var(--line,#333);padding:10px 0"><b>${esc(nameOf(gw))}</b>${scnPart(gw)}</div>`).join('');
    wireScn();
    msg(g ? S.errText(g.body.error) : 'Không kết nối được server.', true);
  }
  function wireScript() {
    body.querySelectorAll('[data-sc-ok]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.scOk;
      if (!await window.IosUI.confirm(`Áp dụng đề xuất script cho gateway ${nameOf(gw)}?\n\nThay đổi cách gateway tự bật/tắt thiết bị (kể cả khi mất mạng).`)) return;
      b.disabled = true; msg('Đang kiểm tra và gửi xuống gateway…');
      const r = await withStepUp('POST', '/api/v1/gateway-script/approve', { gw, id: Number(b.dataset.id) }, 'Xác nhận duyệt script gateway');
      b.disabled = false;
      if (!r.ok) return msg(r.body.message ? `${S.errText(r.body.error)} (${r.body.message})` : S.errText(r.body.error), true);
      msg(`Gateway ${nameOf(gw)} đã nhận (bản ${r.body.rev}).`);
      loadSection();
    }));
    body.querySelectorAll('[data-sc-no]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.scNo;
      if (!await window.IosUI.confirm(`Từ chối đề xuất script của gateway ${nameOf(gw)}? Gateway giữ nguyên.`)) return;
      const r = await api('POST', '/api/v1/gateway-script/reject', { gw, id: Number(b.dataset.id) });
      if (!r.ok) return msg(S.errText(r.body.error), true);
      msg('Đã từ chối đề xuất.');
      loadSection();
    }));
  }
  sec?.addEventListener('toggle', () => { if (sec.open) loadSection(); });
  document.addEventListener('plc-gw-scope', () => { if (sec?.open) loadSection(); });

  // ------------------------------------------------------------------ hộp hẹn giờ (nút ⏰) — GIỐNG BÁO THỨC ĐIỆN THOẠI
  // Danh sách: mỗi mốc = giờ lớn + "Lặp lại …" + CÔNG TẮC bật/tắt (gạt là lưu ngay, như báo thức). Chạm vào mốc → màn sửa: giờ bật,
  // giờ tắt, công tắc "Lặp lại" (bật → chọn ngày trong tuần, mặc định mọi ngày; tắt → chạy 1 LẦN vào lần tới của giờ đã đặt), Xoá, Huỷ/Lưu.
  // Mốc 1 lần đã chạy xong tự hiện công tắc TẮT (như báo thức "Không lặp lại" sau khi reo); bật lại → tính ngày mới.
  // Mốc đang TẮT chỉ lưu trên server (current.timersOff) — gateway chỉ nhận mốc đang bật (firmware cũ không hiểu cờ tắt).
  const pad = (n) => String(n).padStart(2, '0');
  const localNow = (tzMin) => new Date(Date.now() + tzMin * 60000);   // đọc bằng getUTC*: giờ địa phương của gateway
  const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const dmy = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
  /** Ngày chạy của mốc 1 lần: hôm nay nếu giờ (bật, không có thì tắt) còn ở phía trước, không thì ngày mai. */
  function onceDate(at, tzMin) {
    const n = localNow(tzMin);
    const [h, m] = at.split(':').map(Number);
    if (h * 60 + m <= n.getUTCHours() * 60 + n.getUTCMinutes()) n.setUTCDate(n.getUTCDate() + 1);
    return ymd(n);
  }
  /** Mốc 1 lần đã qua (ngày trước hôm nay, hoặc hôm nay mà giờ cuối đã qua) = đã chạy xong. */
  function expired(t, tzMin) {
    if (!t.Date) return false;
    const n = localNow(tzMin), today = ymd(n);
    if (t.Date !== today) return t.Date < today;
    const last = [t.On, t.Off].filter(Boolean).sort().pop();
    const [h, m] = last.split(':').map(Number);
    return h * 60 + m <= n.getUTCHours() * 60 + n.getUTCMinutes();
  }
  const timeText = (t) => (t.On && t.Off ? `${t.On} → ${t.Off}` : t.On ? `Bật ${t.On}` : `Tắt ${t.Off}`);
  function repeatText(t, tzMin) {
    if (t.Date) return expired(t, tzMin) ? `1 lần · đã chạy ${dmy(t.Date)}` : `1 lần · ${dmy(t.Date)}`;
    const d = t.Days?.length ? t.Days : [1, 2, 3, 4, 5, 6, 7];
    if (d.length === 7) return 'Hằng ngày';
    if (d.join() === '1,2,3,4,5') return 'Ngày thường (T2–T6)';
    if (d.join() === '6,7') return 'Cuối tuần';
    return d.map((x) => DAYS[x - 1]).join(', ');
  }

  async function openTimer(gw, ch, label) {
    const L = cache.get(gw) || (await fetchLogic(gw)).body;
    const tz = Number(L?.current?.tz ?? 420);
    // danh sách làm việc: mốc đang bật (gateway báo) + mốc đang tắt (server); mốc 1 lần đã chạy → hiện tắt
    let items = [
      ...(L?.current?.timers?.[ch] || []).map((t) => ({ ...t, En: !expired(t, tz) })),
      ...(L?.current?.timersOff?.[ch] || []).map((t) => ({ ...t, En: false })),
    ];
    const box = document.createElement('div');
    box.className = 'gl-modal';
    box.innerHTML = `<div role="dialog" aria-modal="true" class="al-dlg"></div>`;
    document.body.append(box);
    const dlg = box.firstElementChild;
    const close = () => box.remove();
    let busy = false;

    /** Gửi toàn bộ danh sách (mốc bật → gateway, mốc tắt → server). Lỗi: trả về thông báo, danh sách cũ giữ nguyên. */
    async function save(next) {
      const payload = next.map((t) => {
        const o = { En: t.En !== false }; if (t.On) o.On = t.On; if (t.Off) o.Off = t.Off;
        if (t.Date) { o.Date = o.En && expired(t, tz) ? onceDate(t.On || t.Off, tz) : t.Date; o.Days = []; }   // bật lại mốc 1 lần đã chạy: lần tới
        else if (t.Days?.length && t.Days.length < 7) o.Days = t.Days;
        return o;
      });
      busy = true;
      const r = await withStepUp('PUT', '/api/v1/gateway-logic/timer', { gw, id: String(ch), timers: payload }, 'Xác nhận đổi hẹn giờ');
      busy = false;
      if (!r.ok) return r.body.error === 'cancelled' ? 'Đã huỷ.' : S.errText(r.body.error);
      items = payload;
      await fetchLogic(gw);
      window.DevicesUi?.render?.();
      return null;
    }

    function list(msg = '') {
      dlg.onclick = dlg.oninput = null;   // bỏ trình xử lý của màn sửa
      dlg.innerHTML = `
        <div class="al-top"><h3>⏰ Hẹn giờ — ${esc(label)}</h3><button type="button" class="fit al-x" aria-label="Đóng">✕</button></div>
        <p class="muted al-sub">Gateway tự bật/tắt đúng giờ, kể cả khi mất mạng. Giữa hai mốc vẫn bật/tắt tay được.</p>
        <div class="al-list">${items.length ? items.map((t, i) => `
          <div class="al-item${t.En === false ? ' off' : ''}" data-i="${i}">
            <button type="button" class="al-open" data-i="${i}"><b class="al-time">${esc(timeText(t))}</b><small>${esc(repeatText(t, tz))}</small></button>
            <label class="al-sw" title="${t.En === false ? 'Đang tắt — gạt để bật' : 'Đang bật — gạt để tắt'}"><input type="checkbox" data-i="${i}" ${t.En === false ? '' : 'checked'}><span></span></label>
          </div>`).join('') : '<p class="muted al-empty">Chưa có hẹn giờ.</p>'}</div>
        <div class="al-err">${esc(msg)}</div>
        ${outOf()?.user?.Mode ? '<p class="muted al-hint">Đang chạy tự động — các mốc hẹn giờ tạm không chạy.</p>' : ''}
        ${cache.get(gw)?.current?.userSupported ? '<button type="button" class="al-auto">⚙ Tự động / tự tắt</button>' : ''}
        <button type="button" class="primary al-add"${items.length >= 4 ? ' disabled title="Tối đa 4 hẹn giờ"' : ''}>+ Thêm hẹn giờ</button>`;
    }

    const outOf = () => cache.get(gw)?.current?.outputs?.[ch];
    const num = (el) => (el && el.value.trim() !== '' ? Number(el.value.trim().replace(',', '.')) : NaN);

    /** Màn "Tự động": chế độ + "tự tắt sau". Chỉ hiện lựa chọn quản trị viên cho phép; server + gateway kiểm lại. */
    function auto() {
      dlg.onclick = dlg.oninput = null;
      const o = outOf() || {}, u = o.user || {}, levels = o.allow?.Level || [], names = cache.get(gw)?.current?.names?.f || {};
      const limit = o.maxOnSec ? Math.floor(o.maxOnSec / 60) : 0;
      const modes = [['', 'Tay / hẹn giờ'], ...(levels.length ? [['level', 'Theo ngưỡng']] : []), ...(o.allow?.Cycle ? [['cycle', 'Chạy / nghỉ theo chu kỳ']] : [])];
      const opt = (v, t, cur) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(t)}</option>`;
      const row = (label, cls, value, extra = '') => `<label class="al-row"><span>${label}</span><input class="${cls}" inputmode="decimal" value="${esc(value ?? '')}" ${extra}></label>`;
      dlg.innerHTML = `
        <div class="al-top"><button type="button" class="fit al-back">Huỷ</button><h3>⚙ ${esc(label)}</h3><button type="button" class="primary fit al-ok">Lưu</button></div>
        <div class="al-form">
          <label class="al-row"><span>Chế độ</span><select class="au-mode">${modes.map(([v, t]) => opt(v, t, u.Mode || '')).join('')}</select></label>
          <div class="au-level" hidden>
            <label class="al-row"><span>Theo</span><select class="au-field">${levels.map((a) => opt(a.Field, names[a.Field] || a.Field, u.Field)).join('')}</select></label>
            <label class="al-row"><span>Kiểu</span><select class="au-dir">${opt('low', 'Bật khi thấp', u.On > u.Off ? 'high' : 'low')}${opt('high', 'Bật khi cao', u.On > u.Off ? 'high' : 'low')}</select></label>
            ${row('Bật ở mức', 'au-on', u.Mode === 'level' ? u.On : '')}
            ${row('Tắt ở mức', 'au-off', u.Mode === 'level' ? u.Off : '')}
            <p class="muted al-hint au-range"></p>
          </div>
          <div class="au-cycle" hidden>
            ${row('Chạy (phút)', 'au-run', u.OnSec ? u.OnSec / 60 : '')}
            ${row('Nghỉ (phút)', 'au-rest', u.OffSec ? u.OffSec / 60 : '')}
          </div>
          ${row('Tự tắt sau (phút)', 'au-max', u.MaxOnSec ? u.MaxOnSec / 60 : '', 'placeholder="không đặt"')}
          ${limit ? `<p class="muted al-hint">Giới hạn của trạm: tối đa ${limit} phút.</p>` : ''}
          <p class="muted al-hint">Đang tự động mà bạn bật/tắt tay, hoặc bị tự tắt vì chạy quá lâu, thì tự động TẠM NGHỈ. Bấm Lưu để chạy lại. Gateway khởi động lại thì tự động chạy lại.</p>
          <p class="muted al-hint">Điều kiện bảo vệ và liên động của trạm vẫn được áp dụng.</p>
          <div class="al-err"></div>
        </div>`;
      const q = (s) => dlg.querySelector(s);
      const show = () => {
        const m = q('.au-mode').value;
        q('.au-level').hidden = m !== 'level'; q('.au-cycle').hidden = m !== 'cycle';
        const a = levels.find((x) => x.Field === q('.au-field')?.value);
        q('.au-range').textContent = a ? `Nhập trong khoảng ${a.Min} … ${a.Max}.` : '';
      };
      show();
      dlg.oninput = show;
      dlg.onclick = async (e) => {
        if (e.target.closest('.al-back')) return list();
        if (busy || !e.target.closest('.al-ok')) return;
        const fail = (t) => { q('.al-err').textContent = t; };
        const body = { gw, id: String(ch), mode: q('.au-mode').value, maxOnSec: q('.au-max').value.trim() === '' ? 0 : Math.round(num(q('.au-max')) * 60) };
        if (!Number.isFinite(body.maxOnSec)) return fail('"Tự tắt sau" phải là số phút.');
        if (body.mode === 'level') {
          const on = num(q('.au-on')), off = num(q('.au-off'));
          if (!Number.isFinite(on) || !Number.isFinite(off)) return fail('Nhập đủ mức bật và mức tắt.');
          if (q('.au-dir').value === 'low' ? on >= off : on <= off) return fail(q('.au-dir').value === 'low' ? 'Mức bật phải THẤP hơn mức tắt.' : 'Mức bật phải CAO hơn mức tắt.');
          Object.assign(body, { field: q('.au-field').value, on, off });
        }
        if (body.mode === 'cycle') {
          Object.assign(body, { onSec: Math.round(num(q('.au-run')) * 60), offSec: Math.round(num(q('.au-rest')) * 60) });
          if (!(body.onSec >= 60) || !(body.offSec >= 60)) return fail('Thời gian chạy và nghỉ tối thiểu 1 phút.');
        }
        const okBtn = q('.al-ok'); okBtn.disabled = true; busy = true;
        const r = await withStepUp('PUT', '/api/v1/gateway-logic/user', body, 'Xác nhận đổi cài đặt tự động');
        busy = false; okBtn.disabled = false;
        if (!r.ok) return fail(r.body.error === 'cancelled' ? 'Đã huỷ.' : S.errText(r.body.error));
        await fetchLogic(gw);
        window.DevicesUi?.render?.();
        list();
      };
    }

    function edit(i) {
      const isNew = i < 0;
      const t = isNew ? { On: '06:00', Off: '18:00', En: true } : items[i];
      const rep = !t.Date;   // đang lặp lại?
      const days = t.Date ? [1, 2, 3, 4, 5, 6, 7] : (t.Days?.length ? t.Days : [1, 2, 3, 4, 5, 6, 7]);
      dlg.innerHTML = `
        <div class="al-top"><button type="button" class="fit al-back">Huỷ</button><h3>${isNew ? 'Thêm hẹn giờ' : 'Sửa hẹn giờ'}</h3><button type="button" class="primary fit al-ok">Lưu</button></div>
        <div class="al-form">
          <label class="al-row"><span>Bật lúc</span><input type="time" class="al-on" value="${esc(t.On || '')}"></label>
          <label class="al-row"><span>Tắt lúc</span><input type="time" class="al-off" value="${esc(t.Off || '')}"></label>
          <p class="muted al-hint">Để trống một ô nếu chỉ cần bật hoặc chỉ cần tắt.</p>
          <div class="al-row"><span>Lặp lại</span><label class="al-sw"><input type="checkbox" class="al-rep" ${rep ? 'checked' : ''}><span></span></label></div>
          <div class="gl-days al-days"${rep ? '' : ' hidden'}>${DAYS.map((d, k) => `<label class="${days.includes(k + 1) ? 'on' : ''}"><input type="checkbox" value="${k + 1}" ${days.includes(k + 1) ? 'checked' : ''}>${d}</label>`).join('')}</div>
          <p class="muted al-hint al-once"></p>
          <div class="al-err"></div>
          ${isNew ? '' : '<button type="button" class="danger al-del">Xoá hẹn giờ</button>'}
        </div>`;
      const q = (s) => dlg.querySelector(s);
      const hint = () => {
        const on = q('.al-rep').checked, at = q('.al-on').value || q('.al-off').value;
        q('.al-days').hidden = !on;
        q('.al-once').textContent = on ? '' : (at ? `Không lặp lại — chạy 1 lần, ngày ${dmy(onceDate(at, tz))}.` : 'Không lặp lại — chạy 1 lần.');
      };
      hint();
      dlg.oninput = hint;
      dlg.onclick = async (e) => {
        const dl = e.target.closest('.al-days label');
        if (dl) { setTimeout(() => { dl.classList.toggle('on', dl.querySelector('input').checked); }); return; }
        if (e.target.closest('.al-back')) return list();
        if (busy) return;
        if (e.target.closest('.al-del')) {
          const err = await save(items.filter((_, k) => k !== i));
          if (err) { q('.al-err').textContent = err; return; }
          return list();
        }
        if (!e.target.closest('.al-ok')) return;
        const on = q('.al-on').value, off = q('.al-off').value;
        if (!on && !off) { q('.al-err').textContent = 'Cần giờ bật hoặc giờ tắt.'; return; }
        if (on && on === off) { q('.al-err').textContent = 'Giờ bật và giờ tắt phải khác nhau.'; return; }
        const n = { En: true }; if (on) n.On = on; if (off) n.Off = off;
        if (q('.al-rep').checked) {
          const d = [...dlg.querySelectorAll('.al-days input:checked')].map((x) => Number(x.value));
          if (!d.length) { q('.al-err').textContent = 'Chọn ít nhất một ngày, hoặc tắt "Lặp lại".'; return; }
          if (d.length < 7) n.Days = d;
        } else {
          n.Date = onceDate(on || off, tz); n.Days = [];
        }
        const okBtn = q('.al-ok'); okBtn.disabled = true; okBtn.textContent = 'Đang lưu…';
        const err = await save(isNew ? [...items, n] : items.map((x, k) => (k === i ? n : x)));   // lưu = bật (như báo thức vừa chỉnh)
        okBtn.disabled = false; okBtn.textContent = 'Lưu';
        if (err) { q('.al-err').textContent = err; return; }
        list();
      };
    }

    box.addEventListener('click', (e) => { if (e.target === box) close(); });
    dlg.addEventListener('click', async (e) => {
      if (!dlg.querySelector('.al-list')) return;   // đang ở màn sửa: edit() tự xử lý
      if (e.target.closest('.al-x')) return close();
      if (e.target.closest('.al-add')) return edit(-1);
      if (e.target.closest('.al-auto')) return auto();
      const o = e.target.closest('.al-open'); if (o) return edit(Number(o.dataset.i));
    });
    dlg.addEventListener('change', async (e) => {
      const sw = e.target.closest('.al-list .al-sw input'); if (!sw || busy) return;
      const i = Number(sw.dataset.i);
      const next = items.map((x, k) => (k === i ? { ...x, En: sw.checked } : x));
      sw.disabled = true;
      const err = await save(next);   // gạt công tắc = lưu ngay (như báo thức)
      list(err || '');
    });
    list();
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.dw-timer');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    openTimer(b.dataset.gw, b.dataset.ch, b.dataset.label || b.dataset.ch);
  });

  window.GwLogic = { timerOf, reload: preload };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(preload, 1500)); else setTimeout(preload, 1500);
})();
