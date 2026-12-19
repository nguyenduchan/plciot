'use strict';
/**
 * Dashboard thiết bị theo UI contract (GET /api/v1/ui/dashboard).
 * Thêm thiết bị: quét/dán QR → server tự chọn type/widget.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const LS = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* đầy bộ nhớ */ } },
  };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  // mở link kích hoạt khi chưa đăng nhập (gateway-login.js nhớ lại) → đăng nhập xong quay về trang duyệt
  const claim = LS.get('pendingClaim', null);
  if (claim && LS.get('session', null)?.token) {
    localStorage.removeItem('pendingClaim');
    if (Date.now() - claim.at < 3600_000 && /^[A-Za-z0-9_-]{20,64}$/.test(claim.c)) location.replace(`gateway-login.html#claim=${claim.c}`);
  }

  let dashboard = null;
  const live = {}; // childId → { key: value }

  function session() {
    return LS.get('session', null);
  }

  async function api(method, path, body) {
    const s = session();
    if (!s?.token ) return { ok: false, data: { error: 'unauthorized' } };
    const r = await fetch(`${s.apiBase || location.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${s.token}`,
        'Content-Type': 'application/json',
        ...(LS.get('ctl', null)?.token ? { 'X-Control-Token': LS.get('ctl').token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  }

  function toast(msg, bad) {
    if (window.toast) return window.toast(msg, bad);
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle('err', Boolean(bad));
    t.hidden = false;
    setTimeout(() => { t.hidden = true; }, 3200);
  }

  // Webapp nhiều gateway: số liệu sống khoá theo "<topic gateway>|<childId>" để hai gateway trùng tên thiết bị con không đè nhau
  const lk = (d) => `${d.gw?.base || dashboard?.telemetry?.topicBase || ''}|${d.childId}`;
  const gwKey = (d) => (d.gw?.site && d.gw?.device ? `${d.gw.site}/${d.gw.device}` : undefined);
  function val(dev, bind) {
    const o = live[lk(dev)];
    if (!o) return null;
    return o[bind];
  }

  /** Icon nhỏ mô tả giá trị (mức nước → giọt nước, nhiệt độ → nhiệt kế…). */
  const wic = (w) => (window.PlcIcons ? `<span class="wic" aria-hidden="true">${window.PlcIcons.value(w.bind || w.id, w.kind, w.unit, w.label)}</span>` : '');

  /** Icon của thiết bị theo danh mục chuẩn: mã icon gateway gửi → loại → tên/mã thiết bị (loại chung chung như dynamic không lấn át tên). */
  const GENERIC_TYPE = /^(dynamic|generic|iot-hub|custom|device)$/i;
  const iconFor = (d) => (window.PlcIcons ? window.PlcIcons.pick(d.icon, GENERIC_TYPE.test(d.type || '') ? null : d.type, d.title, d.childId, d.type) : 'gear');
  const RUN_KEY = /^(run|q_run|on|running|start|q_on|enable|q_start)$/i;
  const SPEED_KEY = /(speed|rpm|freq|^sp$)/i;
  /** Trạng thái chạy + tốc độ quay của một thiết bị (suy từ số liệu sống) → điều khiển hiệu ứng icon. */
  function devState(d) {
    const o = live[lk(d)] || {};
    let on = null; let pct = null;
    for (const w of d.widgets || []) {
      if (w.locked || !w.bind) continue;
      const v = o[w.bind];
      if (RUN_KEY.test(w.bind) && v != null) on = Number(v) === 1 || v === true;
      if (SPEED_KEY.test(w.bind) && Number.isFinite(Number(v))) { const mx = Number(w.max ?? 100) || 100; pct = (Number(v) / mx) * 100; }
    }
    if (on == null) on = Object.keys(o).length > 0;   // không có khoá chạy/dừng (bồn, cảm biến): có số liệu = đang hoạt động
    if (on && pct === 0 && /^(pump|fan|motor|conveyor|compressor|mixer|generator|chiller|vfd)$/.test(iconFor(d))) on = false;
    return { on, spin: window.PlcIcons ? window.PlcIcons.spinSeconds(on ? pct : null) : '2.4' };
  }

  const icStyle = () => document.documentElement.dataset.icStyle || '3d';
  const FLAT_GAUGE = new Set(['scada', 'carbon']);   // kiểu phẳng: thanh tiến trình thay đồng hồ tròn
  const POLAR = (cx, cy, r, deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];

  /** Đồng hồ tròn 270° (kiểu Grafana/ThingsBoard): vạch chia, cung giá trị đổi màu theo ngưỡng, vùng thấp/cao, núm chỉ. */
  function radialSvg(pct, lvl, lowP, highP, has) {
    const R = 46; const C = 2 * Math.PI * R; const arc = C * 0.75;
    const col = lvl === 'high' ? '#f2495c' : lvl === 'low' ? '#f2b705' : 'var(--acc,#3b82f6)';
    const ticks = Array.from({ length: 11 }, (_, i) => {
      const a = 135 + 27 * i; const long = i % 5 === 0;
      const [x1, y1] = POLAR(60, 60, long ? 36 : 38, a); const [x2, y2] = POLAR(60, 60, 42, a);
      return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="currentColor" stroke-opacity="${long ? .55 : .28}" stroke-width="${long ? 1.8 : 1.2}"/>`;
    }).join('');
    const zone = (from, to, c) => `<circle cx="60" cy="60" r="55" fill="none" stroke="${c}" stroke-width="3" stroke-linecap="butt" stroke-dasharray="0 ${(2 * Math.PI * 55 * 0.75 * from / 100).toFixed(1)} ${(2 * Math.PI * 55 * 0.75 * (to - from) / 100).toFixed(1)} ${(2 * Math.PI * 55).toFixed(1)}" transform="rotate(135 60 60)" opacity=".85"/>`;
    const zones = (lowP != null && lowP > 0 ? zone(0, lowP, '#f2b705') : '') + (highP != null && highP < 100 ? zone(highP, 100, '#f2495c') : '');
    const [kx, ky] = POLAR(60, 60, R, 135 + 270 * pct / 100);
    return `<svg class="rg-svg" viewBox="0 6 120 112" aria-hidden="true">
      <circle class="rg-track" cx="60" cy="60" r="${R}" fill="none" stroke="currentColor" stroke-opacity=".13" stroke-width="10" stroke-linecap="round" stroke-dasharray="${arc.toFixed(1)} ${C.toFixed(1)}" transform="rotate(135 60 60)"/>
      <g class="rg-zones">${zones}</g><g class="rg-ticks">${ticks}</g>
      <circle class="rg-arc" cx="60" cy="60" r="${R}" fill="none" stroke="${col}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(has ? Math.max(0.01, arc * pct / 100) : 0).toFixed(1)} ${C.toFixed(1)}" transform="rotate(135 60 60)"/>
      ${has ? `<circle class="rg-knob" cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="5.5" fill="#fff" stroke="${col}" stroke-width="3"/>` : ''}
    </svg>`;
  }

  /** Bồn trụ 3D: thân kính, nước có mặt elip, thước chia, đổi màu khi chạm ngưỡng. */
  function tank3dSvg(pct, lvl, has) {
    const H = 52; const h = has ? H * pct / 100 : 0; const y = 18 + H - h;
    const liq = lvl === 'high' ? 'fill="#e0626d"' : lvl === 'low' ? 'fill="#f2b705"' : 'fill="url(#g3-liq)"';
    const top = lvl === 'high' ? '#ff9aa4' : lvl === 'low' ? '#ffe08a' : '#a8d8ff';
    return `<svg class="t3-svg" viewBox="0 0 70 84" aria-hidden="true">
      <ellipse cx="30" cy="70" rx="22" ry="7" fill="#1d2530"/>
      <path d="M8 18v52a22 7 0 0 0 44 0V18z" fill="rgba(255,255,255,.07)"/>
      ${h > 0.5 ? `<path d="M8 ${y.toFixed(1)}v${(70 - y).toFixed(1)}a22 7 0 0 0 44 0V${y.toFixed(1)}z" ${liq} opacity=".92"/><ellipse cx="30" cy="${y.toFixed(1)}" rx="22" ry="7" fill="${top}" opacity=".95"/>` : ''}
      <ellipse cx="30" cy="18" rx="22" ry="7" fill="rgba(255,255,255,.1)" stroke="rgba(255,255,255,.55)" stroke-width="1.4"/>
      <path d="M8 18v52a22 7 0 0 0 44 0V18" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="1.6"/>
      <path d="M13 24v42" stroke="#fff" stroke-opacity=".35" stroke-width="3.4" stroke-linecap="round"/>
      <path d="M56 22h6M56 35h4M56 48h6M56 61h4" stroke="currentColor" stroke-opacity=".5" stroke-width="1.5" stroke-linecap="round"/>
    </svg>`;
  }

  // ---- Phản hồi thật: lệnh (DO) so với đầu vào (DI nối cảm biến / tiếp điểm relay) do gateway khai bằng w.fb -------------------------
  // "Đã gửi" ≠ "đã chạy": chỉ khi đầu vào phản hồi khớp lệnh mới báo "cảm biến xác nhận"; lệch quá FB_WAIT_MS thì cảnh báo rõ.
  const FB_WAIT_MS = 6000;
  // ---- Trạng thái của MỘT lệnh (hiện ngay trên thẻ): Đang gửi → Đã gửi tới máy chủ → Gateway nhận (ack theo id) → Cảm biến xác nhận ----
  // Ghép lệnh ↔ phản hồi: ack mang đúng id của lệnh (awaiting); telemetry KHÔNG mang id nên "cảm biến xác nhận" ghép theo giá trị: đầu vào fb == giá trị lệnh.
  // Kết quả cuối: confirmed (cảm biến khớp) | done (không có cảm biến: chỉ biết gateway đã ghi) | rejected | noreply | mismatch | failed.
  const cmdSt = new Map();                 // holdKey → { st, dev, w, want, id, err, reached, t }
  const CMD_FINAL = new Set(['confirmed', 'done', 'rejected', 'noreply', 'mismatch', 'failed']);
  function cmdSet(dev, w, st, extra) {
    const k = holdKey(dev, w);
    const now = Date.now();
    const prev = cmdSt.get(k);
    // đồng hồ của lệnh: t0 = lúc bấm ('sending'); ms[trạng thái] = số ms từ t0 tới lúc vào trạng thái đó (hiện cạnh từng node + tổng)
    const t0 = st === 'sending' || !prev?.t0 ? now : prev.t0;
    const ms = st === 'sending' ? { sending: 0 } : { ...(prev?.ms || {}) };
    ms[st] = now - t0;
    const cur = { dev, w, ...(prev || {}), ...extra, st, t: now, t0, ms }; if (st === 'sending') { delete cur.legs; delete cur.unsent; }
    cmdSt.set(k, cur);
    if (st === 'acked' && w.fb) setTimeout(() => { const c = cmdSt.get(k); if (c && c.st === 'acked' && c.t === cur.t) cmdSet(dev, w, 'mismatch'); }, FB_WAIT_MS);
    if (CMD_FINAL.has(st)) {   // trạng thái chỉ hiện trong lúc điều khiển rồi tự mờ đi và ẩn: thành công 3 giây, lỗi 10 giây
      const hold = 10000;   // đủ lâu để đọc thời gian từng đoạn
      setTimeout(() => { const c = cmdSt.get(k); if (c && c.t === cur.t) { c.fading = true; render(); } }, hold - 450);
      setTimeout(() => { const c = cmdSt.get(k); if (c && c.t === cur.t) { cmdSt.delete(k); render(); } }, hold);
    }
    render();
  }
  const inFlight = (dev, w) => ['sending', 'sent'].includes(cmdSt.get(holdKey(dev, w))?.st);
  const cmdClear = (dev, w) => { cmdSt.delete(holdKey(dev, w)); };
  /** Gói telemetry mới về: lệnh đang chờ cảm biến mà đầu vào fb đã khớp giá trị lệnh → xác nhận. */
  function confirmCheck() {
    for (const c of [...cmdSt.values()]) {
      if (!c.w.fb || (c.st !== 'sent' && c.st !== 'acked')) continue;
      const raw = val(c.dev, c.w.fb);
      // đầu ra cũng phải đã đổi: nếu không, đầu vào luôn 0 (chưa đấu dây) "xác nhận" lệnh Tắt trước khi gateway kịp nhận
      if (Number(val(c.dev, c.w.bind)) !== c.want) continue;
      if (raw != null && raw !== '' && ((Number(raw) === 1 || raw === true) ? 1 : 0) === c.want) cmdSet(c.dev, c.w, 'confirmed', { reached: 3 });
    }
  }
  /** Tên đầu vào phản hồi để hiện cho người dùng: "DI1" (đọc từ nhãn / khoá của field fb), không rõ số thì lấy nhãn. */
  function fbName(dev, w) {
    const src = dev.widgets.find((x) => x.bind === w.fb);
    const m = /\bDI\s?(\d+)/i.exec(src?.label || '') || /^di(\d+)$/i.exec(w.fb);
    return m ? `DI${m[1]}` : (src?.label || w.fb);
  }
  const lab = (w, b) => (b ? (w.onText || 'Bật') : (w.offText || 'Tắt'));
  function cmdHtml(dev, w) {
    const c = cmdSt.get(holdKey(dev, w)); if (!c) return '';
    const what = w.kind === 'toggle' ? `“${lab(w, c.want === 1)}”` : `${c.want}${w.unit ? ' ' + w.unit : ''}`;
    const T = {
      sending: ['wait', `Đang gửi lệnh ${what}…`],
      sent: ['wait', 'Đã gửi tới máy chủ — chờ gateway nhận…'],
      acked: w.fb ? ['wait', `Gateway đã ghi lệnh — chờ ${esc(fbName(dev, w))} xác nhận ${what}…`] : ['wait', 'Gateway đã ghi lệnh…'],
      confirmed: ['ok', `✔ Đã thực hiện ${what} — ${esc(fbName(dev, w))} xác nhận`],
      // Thiết bị không có đầu vào xác nhận: chỉ biết gateway đã ghi lệnh → trung tính (không xanh "thành công"), nút Thiết bị vẽ viền rỗng
      done: ['note', `Gateway đã ghi lệnh ${what}. Thiết bị này không có tín hiệu xác nhận nên chưa kiểm chứng được trạng thái thực.`],
      rejected: ['bad', `✖ Thiết bị từ chối, không có gì thay đổi. ${esc(window.ErrText(c.err || 'bad_command'))}`],
      noreply: ['bad', '✖ Không thành công — gateway không phản hồi. Trạng thái điều khiển không đổi.'],
      mismatch: ['bad', `⚠ Gateway đã ghi lệnh nhưng ${esc(fbName(dev, w))} chưa đổi theo — kiểm tra relay / dây / cảm biến`],
      failed: ['bad', `✖ Lệnh chưa gửi được, thiết bị không thay đổi. ${esc(c.err || '')}`],
    }[c.st] || ['wait', ''];
    // Đường đi của lệnh: Bạn → Cloud → Gateway → Thiết bị → (Cảm biến). Nút đã qua = xanh, đang chờ = vàng nhấp nháy, gói tin dừng ở đây = đỏ, chưa tới = xám.
    // `at` = nút mà gói tin đang ở / bị kẹt. Gateway trả ack = đã ghi xuống thiết bị; "rejected" là thiết bị từ chối nên kẹt ở nút Thiết bị.
    const steps = ['Bạn', 'Cloud', 'Gateway', 'Thiết bị'].concat(w.fb ? [fbName(dev, w)] : []);
    const bad = T[0] === 'bad';
    const at = { sending: 1, failed: 1, sent: 2, noreply: 2, rejected: 3, acked: 4, mismatch: 4, done: steps.length, confirmed: steps.length }[c.st] ?? 1;
    const node = c.unsent ? 0 : at;   // không liên lạc được máy chủ: gói tin kẹt ngay ở điện thoại, không phải ở Cloud
    // thời gian (ms) tính từ lúc bấm: node đã qua = lúc nhận được xác nhận ở bước đó; node kẹt = lúc phát hiện lỗi; node đang chờ chưa có số
    const m = c.ms || {};
    const gwMs = m.acked ?? m.done ?? m.rejected;   // gateway trả ack (kể cả từ chối) = đã phản hồi
    const nodeMs = [null, m.sent, gwMs, m.acked ?? m.done, m.confirmed];
    const msText = (i) => {
      const v = i === node ? (bad ? m[c.st] : undefined) : (i < node ? nodeMs[i] : undefined);
      return v == null ? '' : `<em class="dw-ms">${v} ms</em>`;
    };
    const final = CMD_FINAL.has(c.st);
    const total = final && m[c.st] != null ? ` <b class="dw-total">· Tổng ${m[c.st]} ms</b>` : '';
    const items = steps.map((n, i) => `<li class="${c.st === 'done' && i === node - 1 ? 'open' : i < node ? 'done' : i === node ? (bad ? 'err' : 'active') : ''}"${i === node && !bad ? ' aria-current="step"' : ''}><i></i><span>${esc(n)}</span>${msText(i)}</li>`).join('');
    const where = c.unsent ? '<div class="dw-where">Gói tin <b>chưa tới được máy chủ</b></div>' : bad && steps[node] ? `<div class="dw-where">Gói tin dừng tại <b>${esc(steps[node])}</b></div>` : '';
    return `<div class="dw-cmd ${T[0]}${c.fading ? ' out' : ''}" role="${bad ? 'alert' : 'status'}"><ol class="dw-steps">${items}</ol>${where}<div class="dw-cmdtxt">${T[1]}${total}</div>${legsHtml(c.legs)}</div>`;
  }
  /** Dòng cảm biến tĩnh (khi không có lệnh nào đang hiện): trạng thái thật so với trạng thái lệnh gần nhất. */
  function fbHtml(dev, w, cmdOn) {
    if (!w.fb) return '';
    const raw = val(dev, w.fb);
    // Đang có lệnh: vẫn hiện số đo cảm biến (không ẩn) nhưng chưa kết luận khớp/lệch — việc đó do đường trạng thái lệnh báo
    if (cmdSt.has(holdKey(dev, w))) return raw == null || raw === '' ? '' : `<div class="dw-fb idle" role="status"><i class="lamp"></i>Phản hồi ${esc(fbName(dev, w))}: ${esc(lab(w, Number(raw) === 1 || raw === true))}</div>`;
    if (raw == null || raw === '') return `<div class="dw-fb idle" role="status"><i class="lamp"></i>Phản hồi ${esc(fbName(dev, w))}: chưa có tín hiệu</div>`;
    const fbOn = Number(raw) === 1 || raw === true;
    if (fbOn === cmdOn) return `<div class="dw-fb ok" role="status"><i class="lamp on"></i>${esc(fbName(dev, w))} xác nhận: ${esc(lab(w, fbOn))}</div>`;
    return `<div class="dw-fb bad" role="alert"><i class="lamp"></i>⚠ Lệnh ${esc(lab(w, cmdOn))} nhưng ${esc(fbName(dev, w))} báo ${esc(lab(w, fbOn))} — kiểm tra relay / dây / cảm biến</div>`;
  }

  var CARDS_STEP = 10;   // số thẻ dựng mỗi đợt
  /* ---- Nhiều cảm biến: chỉ cập nhật + tải biểu đồ cho thẻ đang xem (và một màn hình trên / dưới) ---- */
  var near = new Set();   // dev.id của thẻ đang ở gần khung nhìn
  var watchCards = typeof IntersectionObserver === 'function' ? new IntersectionObserver((list) => {
    let came = false;
    for (const e of list) {
      const id = e.target.dataset.id;
      if (!e.isIntersecting) near.delete(id); else if (!near.has(id)) { near.add(id); came = true; }
    }
    if (came) scheduleRender();
  }, { rootMargin: '100% 0px' }) : null;
  const isNear = (id) => !watchCards || near.has(String(id));

  /** Widget kèm dòng cảnh báo (notif.js) ở phía dưới, nếu cảm biến này đang báo lỗi. */
  function widgetHtml(dev, w) {
    let html = widgetBody(dev, w).trim();
    const chart = window.HistChart?.spark(dev, w, () => val(dev, w.bind), isNear(dev.id)) || '';   // đường 24 giờ từ số đã lưu (history-chart.js)
    if (chart && html.endsWith('</div>')) html = `${html.slice(0, -'</div>'.length).replace('<div class="d muted">biểu đồ live</div>', '')}${chart}</div>`;
    const warn = w.locked ? '' : window.AlertPoints?.html(dev, w) || '';
    return warn && html.endsWith('</div>') ? `${html.replace('class="dw', 'class="dw has-warn').slice(0, -'</div>'.length)}${warn}</div>` : html;
  }

  // Số đo: KHÔNG làm tròn; chỉ bỏ sai số nhị phân (thanh ghi float32: 201.1999969 → 201.2)
  window.fullNum = (v) => {
    if (Number.isInteger(v)) return String(v);
    const digits = String(v).replace(/e.*$/, '').replace(/[-.]/g, '').replace(/^0+/, '').length;
    const f32 = digits >= 9 && Math.abs(Math.fround(v) - v) <= Math.abs(v) * 6e-9;
    return String(Number(v.toPrecision(f32 ? 7 : 12)));
  };

  /** Đại lượng đo của ô (mã metric-icons.js) → màu và biểu tượng của ô số đo. */
  const qid = (w) => window.PlcQIcons?.forField(w.bind || w.id, w.unit, w.label, w.kind) || 'chart';
  /* Không đoán được đại lượng từ trường thì lấy theo tên / loại thiết bị: ô nào cũng có biểu tượng đúng loại. */
  const badge = (w, lit, dev) => {
    if (!window.PlcQIcons) return '';
    let id = qid(w);
    if (id === 'chart' && dev) id = window.PlcQIcons.forMetric({ id: dev.childId, label: `${dev.title || ''} ${dev.icon || ''}` });
    return `<span class="vt-ic${lit === false ? ' off' : ''}" aria-hidden="true">${window.PlcQIcons.svg(id)}</span>`;
  };
  /** Trường chỉ nhận 0/1 (đầu vào số, phản hồi): hiện đèn trạng thái, không hiện số. */
  const asStatus = (w) => (w.kind === 'kpi' && w.min != null && w.max != null && Number(w.min) === 0 && Number(w.max) === 1
    ? { ...w, kind: 'status', onText: w.onText || 'Có tín hiệu', offText: w.offText || 'Không' } : w);

  function widgetBody(dev, w) {
    // Vượt giới hạn widget của gói: làm mờ, KHÔNG hiện/cập nhật số liệu, không điều khiển; bấm vào để biết lý do + nâng gói
    if (w.locked) {
      return `<div class="dw locked" data-locked="1" data-wid="${esc(w.id)}" role="button" tabindex="0" aria-label="Widget bị khoá — bấm để xem lý do"><div class="k">${esc(w.label)}</div><div class="v">🔒 <small>Đã khoá</small></div></div>`;
    }
    const v = val(dev, w.bind);
    w = asStatus(w);
    // hiện đủ chữ số như thiết bị trả về, không làm tròn (fullNum)
    const show = v == null || v === '' ? '—' : (typeof v === 'number' ? window.fullNum(v) : v);
    const unit = w.unit ? ` <small>${esc(w.unit)}</small>` : '';
    if (w.kind === 'gauge') {
      const min = Number(w.min ?? 0); const max = Number(w.max ?? 100);
      const n = v == null || v === "" ? NaN : Number(v);   // chưa có số liệu thì không kết luận "mức thấp"
      const pct = Number.isFinite(n) ? Math.max(0, Math.min(100, ((n - min) / (max - min || 1)) * 100)) : 0;
      const lvl = Number.isFinite(n) && w.low != null && n <= w.low ? 'low' : Number.isFinite(n) && w.high != null && n >= w.high ? 'high' : '';
      if (!FLAT_GAUGE.has(icStyle())) {        // đồng hồ tròn kiểu Grafana / ThingsBoard (kiểu SCADA giữ thanh phẳng)
        const zp = (x) => (x == null ? null : Math.max(0, Math.min(100, ((Number(x) - min) / (max - min || 1)) * 100)));
        return `<div class="dw vt gauge rg ${lvl}" data-q="${qid(w)}" data-wid="${esc(w.id)}"><div class="k">${wic(w)}${esc(w.label)}${lvl ? ` <b class="lvl">${lvl === 'low' ? 'Mức thấp' : 'Mức cao'}</b>` : ''}</div>
        <div class="rg-wrap">${radialSvg(pct, lvl, zp(w.low), zp(w.high), Number.isFinite(n))}<div class="rg-val">${badge(w)}<b class="${String(show).length > 6 ? 'long' : ''}">${esc(show)}</b>${w.unit ? `<small>${esc(w.unit)}</small>` : ''}</div></div>
        <div class="rg-range"><span>${esc(min)}</span><span>${esc(max)}</span></div></div>`;
      }
      return `<div class="dw vt gauge ${lvl}" data-q="${qid(w)}" data-wid="${esc(w.id)}"><div class="k">${wic(w)}${esc(w.label)}${lvl ? ` <b class="lvl">${lvl === 'low' ? 'Mức thấp' : 'Mức cao'}</b>` : ''}</div>
        <div class="gauge-bar"><i style="width:${pct}%"></i></div>
        <div class="v">${esc(show)}${unit}</div></div>`;
    }
    if (w.kind === 'tank') {
      // bồn nước: cột chứa dọc, đổi màu + chữ khi chạm ngưỡng thấp/cao (giống thẻ bồn của GatewayApp)
      const min = Number(w.min ?? 0); const max = Number(w.max ?? 100); const n = v == null || v === "" ? NaN : Number(v);
      const pct = Number.isFinite(n) ? Math.max(0, Math.min(100, ((n - min) / (max - min || 1)) * 100)) : 0;
      const lvl = Number.isFinite(n) && w.low != null && n <= w.low ? 'low' : Number.isFinite(n) && w.high != null && n >= w.high ? 'high' : '';
      if (icStyle() === 'grafana' || icStyle() === 'carbon') {   // thanh bar gauge ngang kiểu Grafana / Carbon
        return `<div class="dw vt tankw bargauge ${lvl}" data-q="${qid(w)}" data-wid="${esc(w.id)}"><div class="k">${wic(w)}${esc(w.label)}${lvl ? ` <b class="lvl">${lvl === 'low' ? 'Mức thấp' : 'Mức cao'}</b>` : ''}</div>
        <div class="bg-bar"><i style="width:${pct}%"></i></div><div class="v">${esc(show)}${unit}</div></div>`;
      }
      if (icStyle() !== 'scada') {        // bồn trụ 3D có mặt nước + thước chia (kiểu SCADA giữ cột phẳng)
        return `<div class="dw vt tankw tank3d ${lvl}" data-q="${qid(w)}" data-wid="${esc(w.id)}">${tank3dSvg(pct, lvl, Number.isFinite(n))}
        <div><div class="k">${wic(w)}${esc(w.label)}${lvl ? ` <b class="lvl">${lvl === 'low' ? 'Mức thấp' : 'Mức cao'}</b>` : ''}</div><div class="v">${esc(show)}${unit}</div></div></div>`;
      }
      return `<div class="dw vt tankw ${lvl}" data-q="${qid(w)}" data-wid="${esc(w.id)}"><div class="tank"><i style="height:${pct}%"></i></div>
        <div><div class="k">${wic(w)}${esc(w.label)}${lvl ? ` <b class="lvl">${lvl === 'low' ? 'Mức thấp' : 'Mức cao'}</b>` : ''}</div><div class="v">${esc(show)}${unit}</div></div></div>`;
    }
    if (w.kind === 'ring') {
      const pct = Math.max(0, Math.min(100, Number(v) || 0));
      return `<div class="dw vt ringw" data-q="${qid(w)}" data-wid="${esc(w.id)}"><div class="ring" style="--p:${pct}"><span>${esc(show)}${v != null ? '%' : ''}</span></div>
        <div class="k">${wic(w)}${esc(w.label)}</div></div>`;
    }
    if (w.kind === 'toggle') {
      const on = Number(v) === 1 || v === true;
      const c = w.cmd || {};
      // ★ = lệnh nguy hiểm: mỗi lần phải xác nhận (Face ID / Authenticator / mật khẩu). Tem có thể đặt sẵn (khoá, không bỏ được).
      // Server tắt xác thực thêm (đăng nhập là đủ) → ★ không còn tác dụng, ẩn đi
      const confirms = confirmOn();
      const star = c.key != null && confirms
        ? `<button type="button" class="dw-star ${c.critical ? 'on' : ''}" data-dev="${esc(dev.id)}" data-wid="${esc(w.id)}" data-key="${esc(c.key)}" data-crit="${c.critical ? 1 : 0}" ${c.criticalLocked ? 'disabled' : ''} title="${c.critical ? (c.criticalLocked ? 'Lệnh nguy hiểm do tem đặt' : 'Bỏ đánh dấu nguy hiểm') : 'Đánh dấu lệnh nguy hiểm'}">${c.critical ? '★' : '☆'}</button>`
        : '';
      const info = [c.critical && confirms ? `⚠ Nguy hiểm — xác nhận từng lần${c.criticalLocked ? ' (tem đặt)' : ''}` : '', c.limits ? `Giới hạn ${c.limits.min}–${c.limits.max}` : '',
        w.toggleMs > 0 ? `Tối thiểu ${secTxt(w.toggleMs)} giữa 2 lần bật/tắt` : ''].filter(Boolean).join(' · ');
      const left = coolLeft(dev, w);
      const busy = inFlight(dev, w);   // lệnh chưa được gateway trả lời: công tắc đứng giữa, bấm thêm không gửi lại
      // Huy hiệu độ tin cậy: có đầu vào phản hồi (cảm biến / tiếp điểm) = lệnh được kiểm chứng bằng tín hiệu thật; không có = chỉ biết gateway đã ghi lệnh
      const trust = w.fb
        ? `<span class="dw-trust ok" title="Lệnh được kiểm chứng bằng tín hiệu phản hồi ${esc(fbName(dev, w))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/></svg>Phản hồi ${esc(fbName(dev, w))}</span>`
        : '<span class="dw-trust" title="Không có tín hiệu phản hồi: chỉ biết gateway đã ghi lệnh"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="dash" d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/></svg>Không xác nhận</span>';
      // ⏰ hẹn giờ bật/tắt (chạy trên board, cả khi mất mạng) — chỉ đầu ra DO của board Waveshare (gateway-logic.js biết DO nào)
      const tm = c.key != null && window.GwLogic?.timerOf(gwKey(dev), dev.childId, c.key);
      const timerBtn = tm ? `<button type="button" class="dw-timer" data-gw="${esc(gwKey(dev))}" data-ch="${esc(String(tm.ch))}" data-label="${esc(w.label)}" title="Hẹn giờ bật/tắt">⏰${tm.text ? ` <small>${esc(tm.text)}</small>` : ''}</button>` : '';
      return `<div class="dw ctlw ${c.critical ? 'crit' : ''}${w.fb ? ' verified' : ''}" data-wid="${esc(w.id)}"><div class="k">${wic(w)}${esc(w.label)} ${star}${timerBtn}${trust}</div>
        <button type="button" class="fit dw-toggle ${on ? 'on' : ''}${left ? ' cool' : ''}${busy ? ' pending' : ''}" aria-busy="${busy}" data-dev="${esc(dev.id)}" data-wid="${esc(w.id)}" aria-disabled="${left ? 'true' : 'false'}">${on ? `● ${esc(w.onText || 'Bật')}` : `○ ${esc(w.offText || 'Tắt')}`}<small>${busy ? 'đang gửi…' : left ? `⏳ chờ ${secTxt(left)}` : `bấm để ${on ? esc(w.offText || 'Tắt') : esc(w.onText || 'Bật')}`}</small></button><div class="dw-status">${cmdHtml(dev, w)}${fbHtml(dev, w, on)}</div>${info ? `<div class="d muted dw-info">${esc(info)}</div>` : ''}</div>`;
    }
    if (w.kind === 'slider') {
      // thanh trượt đặt giá trị (vd tốc độ bơm): thả tay mới gửi lệnh {child,key,v}, giá trị thật hiện qua telemetry
      const min = Number(w.min ?? 0); const max = Number(w.max ?? 100); const step = Number(w.step ?? 1);
      const n = v == null || v === "" ? NaN : Number(v);   // chưa có số liệu thì không kết luận "mức thấp"
      const cur = Number.isFinite(n) ? n : min;
      const lim = w.cmd?.limits;
      const sk = `${dev.id}|${w.id}`;
      if (staged[sk] !== undefined && staged[sk] === cur) delete staged[sk];     // thiết bị đã tới đúng giá trị đã chọn
      const pend = staged[sk] !== undefined;
      const sval = pend ? staged[sk] : cur;
      const pendText = pend ? `Chưa gửi — thiết bị đang ở ${show}${w.unit ? ' ' + w.unit : ''}, giá trị mới ${sval}${w.unit ? ' ' + w.unit : ''}. Bấm “Gửi lệnh” để áp dụng hoặc “Huỷ”.` : '';
      const unitTxt = w.unit ? `<span class="dw-nu">${esc(w.unit)}</span>` : '';
      const rangeTxt = `Khoảng ${min}–${max}${lim ? `, giới hạn ${lim.min}–${lim.max}` : ''}${step !== 1 ? `, bước ${step}` : ''}`;
      // Số đang đặt = ô NHẬP SỐ lớn nằm TRÊN thanh trượt (ngón tay không che khuất; chạm vào để gõ chính xác bằng bàn phím), cạnh nút −/+.
      return `<div class="dw ctlw${pend ? ' pending' : ''}" data-wid="${esc(w.id)}"><div class="k">${wic(w)}${esc(w.label)}</div>
        <div class="dw-numrow dw-vtop"><button type="button" class="dw-step" data-d="-1" aria-label="Giảm ${step}">−</button><input type="number" class="dw-numin" inputmode="decimal" enterkeyhint="done" min="${min}" max="${max}" step="${Math.min(step, 1)}" value="${sval}" aria-label="${esc(w.label)} — nhập số bằng bàn phím"><button type="button" class="dw-step" data-d="1" aria-label="Tăng ${step}">+</button>${unitTxt}<button type="button" class="dw-cancel" data-dev="${esc(dev.id)}" data-wid="${esc(w.id)}" tabindex="${pend ? 0 : -1}">Huỷ</button></div>
        <div class="slider-row"><input type="range" class="dw-slider" data-dev="${esc(dev.id)}" data-wid="${esc(w.id)}" min="${min}" max="${max}" step="${step}" value="${sval}" aria-label="${esc(w.label)}"${pend ? ' data-dirty="1"' : ''}>
          <button type="button" class="dw-send${pend ? ' dirty' : ''}" data-dev="${esc(dev.id)}" data-wid="${esc(w.id)}"${pend ? '' : ' disabled'}>Gửi lệnh</button></div>
        <div class="dw-pendinfo" aria-live="polite">${esc(pendText)}</div><div class="dw-status">${cmdHtml(dev, w)}</div>
        <div class="d muted dw-info">${esc(rangeTxt)}</div></div>`;
    }
    if (w.kind === 'status' || w.kind === 'chip') {
      const on = Number(v) === 1 || v === true || (typeof v === 'number' && v > 0);
      return `<div class="dw vt statw" data-q="${qid(w)}" data-wid="${esc(w.id)}">${badge(w, on, dev)}<div class="k">${wic(w)}${esc(w.label)}</div>
        <div class="chip ${on ? 'on' : ''}"><i class="lamp"></i>${esc(w.onText || w.offText ? (on ? (w.onText || 'Bật') : (w.offText || 'Tắt')) : String(show))}</div></div>`;
    }
    if (w.kind === 'state') {   // mã trạng thái nhiều giá trị: hiện NHÃN của mã hiện tại (server khai w.states = [{ v, t, c? }])
      const cur = (w.states || []).find((x) => Number(x.v) === Math.round(Number(v)));
      return `<div class="dw vt statw" data-q="${qid(w)}" data-wid="${esc(w.id)}">${badge(w, true, dev)}<div class="k">${wic(w)}${esc(w.label)}</div>
        <div class="chip on"><i class="lamp"></i>${esc(cur ? cur.t : (v == null || v === '' ? '—' : `Mã ${show}`))}</div></div>`;
    }
    if (w.kind === 'sparkline' || w.kind === 'line' || w.kind === 'bar') {
      return `<div class="dw vt num" data-q="${qid(w)}" data-wid="${esc(w.id)}">${badge(w, true, dev)}<div class="k">${wic(w)}${esc(w.label)}</div>
        <div class="v">${esc(show)}${unit}</div><div class="d muted">biểu đồ live</div></div>`;
    }
    // kpi / text / default
    return `<div class="dw vt num" data-q="${qid(w)}" data-wid="${esc(w.id)}">${badge(w, true, dev)}<div class="k">${wic(w)}${esc(w.label)}</div>
      <div class="v">${esc(show)}${unit}</div></div>`;
  }

  /** Mã biểu tượng gateway gửi trong config (icon) → emoji (không cần font/ảnh riêng, chạy trên điện thoại). */
  const DEV_ICON = { tank: '🛢', pump: '⛽', env: '🌡', valve: '🚰', motor: '⚙️', energy: '⚡', pressure: '🧭', conveyor: '📦', di: '⬇️', do: '⬆️', custom: '➕' };

  /** HTML một thẻ thiết bị. readonly = xem thử: không nút gỡ, không điều khiển được. */
  // Thiết bị mà MỌI widget đều bị khoá theo gói: gộp vào một dòng thu gọn thay vì kéo dài màn hình bằng hàng chục thẻ "Đã khoá".
  const allLocked = (d) => d.widgets.length > 0 && d.widgets.every((w) => w.locked);
  // Hai kiểu khoá: giấy phép theo thiết bị (server gắn d.lic, đang tắt) → "Chưa đăng ký"; gói theo tag (tagPlans.js, không có d.lic,
  // chỉ khoá widget) → "Ngoài gói". Không ghi số điểm / giá ở đây: bảng gói đổi theo cấu hình server.
  const isUnreg = (d) => (d.lic ? d.lic.state === 'unregistered' : allLocked(d));
  function unregCard(d) {
    const L = d.lic;
    const icon = window.PlcIcons ? `<span class="dev-ic" aria-hidden="true">${window.PlcIcons.device(iconFor(d), { on: false })}</span>` : '';
    const why = L
      ? `Thiết bị thứ ${L.slot || '?'} trên gateway này${L.freeDevices ? ` — miễn phí tối đa ${L.freeDevices} thiết bị` : ''}. Thiết bị chưa đăng ký đang bị tắt: không nhận số liệu, không điều khiển, không lưu lịch sử.`
      : 'Thiết bị này nằm ngoài gói đang dùng nên bị khoá: không nhận số liệu, không điều khiển, không lưu lịch sử. Xem gói và hạn mức ở Cài đặt → chọn gateway → Gói dịch vụ.';
    return `<article class="dev-card unreg" data-id="${esc(d.id)}" data-child="${esc(d.childId)}" data-type="${esc(d.type)}">
      <header>${icon}<h3>${esc(d.title)}</h3><span class="lic-tag unreg">${L ? 'Chưa đăng ký' : 'Ngoài gói'}</span></header>
      <p class="help">${why}</p>
      <div class="row"><button type="button" class="primary fit lic-buy">Mua gói / Kích hoạt</button></div>
    </article>`;
  }
  /** Dòng báo đầu danh sách khi có thiết bị bị khoá cả thẻ. */
  function unregBanner(list) {
    const lic = list.find((d) => d.lic)?.lic;
    const text = lic
      ? `${list.length} thiết bị chưa đăng ký${lic.freeDevices ? ` — mỗi gateway miễn phí tối đa ${lic.freeDevices} thiết bị` : ''}, thiết bị thêm cần mua gói.`
      : `${list.length} thiết bị nằm ngoài gói đang dùng nên bị khoá.`;
    return `<div class="plan-banner" id="plan-banner">🔒 <span>${esc(text)}</span><button type="button" class="primary" id="plan-up">Mua gói / Kích hoạt</button></div>`;
  }
  function licTag(d) {
    const L = d.lic;
    if (!L || L.state !== 'free') return '';
    const t = L.control ? 'Miễn phí · không lưu dữ liệu cloud' : 'Miễn phí · chỉ xem · không lưu dữ liệu cloud';
    return `<span class="lic-tag free" title="Thiết bị miễn phí: chỉ có số liệu trực tiếp (1 giây/lần khi mở app). Muốn lưu lịch sử trên cloud thì mua gói cho gateway.">${t}</span>`;
  }


  /** Nhãn loại ở góc thẻ: bỏ khi nó chỉ lặp lại tiêu đề ("Băng tải" + "BĂNG TẢI"). */
  function typeTag(d) {
    if (GENERIC_TYPE.test(d.type || '')) return '';
    const label = TYPE_VI[d.type] || d.type || '';
    const norm = (x) => String(x).toLowerCase().replace(/\s+/g, ' ').trim();
    if (!label || norm(d.title).startsWith(norm(label))) return '';
    return `<span class="muted">${esc(label)}</span>`;
  }

  /** Nhãn widget chỉ lặp lại tên thiết bị ("Ánh sáng 1" / "Ánh sáng"): ô nhỏ bỏ nhãn. */
  const sameName = (title, label) => { const n = (x) => String(x ?? '').toLowerCase().replace(/\s+/g, ' ').trim(); return !!n(label) && n(title).startsWith(n(label)); };
  function cardHtml(d, readonly) {
    const st = devState(d);
    const icon = window.PlcIcons ? `<span class="dev-ic" aria-hidden="true">${window.PlcIcons.device(iconFor(d), { on: st.on, speed: st.spin })}</span>` : '';
    // ô nhỏ (lưới 2 cột trên điện thoại): thiết bị chỉ có MỘT widget đo / điều khiển bật-tắt; nhiều widget hoặc thanh trượt thì cả hàng
    const tile = d.widgets.length === 1 && !d.widgets[0].locked && d.widgets[0].kind !== 'slider' && d.widgets[0].kind !== 'toggle'; // điều khiển luôn một hàng đơn
    return `<article class="dev-card${tile ? ' tile' : ''}${tile && sameName(d.title, d.widgets[0].label) ? ' tile-same' : ''}${window.PlcIcons?.category ? ` cat-${window.PlcIcons.category(iconFor(d))}` : ''}${d.color ? ` acc-${esc(d.color)}` : ''}${readonly ? ' readonly' : ''}${st.on ? '' : ' is-off'}" data-id="${esc(d.id)}" data-child="${esc(d.childId)}" data-type="${esc(d.type)}">
      <header>${icon}<h3>${esc(d.title)}</h3>${typeTag(d)}${licTag(d)}${!readonly && d.gw && !sharedGw(d.gw) ? `<button type="button" class="dev-set" data-set="${esc(d.childId)}" data-set-gw="${esc(`${d.gw.site}/${d.gw.device}`)}" title="Cài đặt thiết bị" aria-label="Cài đặt thiết bị ${esc(d.title)}">⚙</button>` : ''}
      </header>
      <div class="dev-widgets">${d.widgets.map((w) => widgetHtml(d, w)).join('')}</div>
    </article>`;
  }

  // ---- Làm mượt: cập nhật số liệu TẠI CHỖ thay vì dựng lại cả lưới -------------------------------------------------
  // Trước đây mỗi gói telemetry gọi render() → gán lại innerHTML cả lưới: thanh trượt đang kéo bị huỷ/nhảy về giá trị cũ,
  // thanh bồn/gauge mất hiệu ứng chuyển động. Giờ: cấu trúc không đổi thì chỉ "vá" (morph) phần số liệu; phần tử giữ nguyên.
  let lastSig = '';
  var ctlSig = '';   // var: render() có thể chạy trước dòng này lúc khởi động
  // Server có đòi xác nhận khi điều khiển không (CONTROL_STEPUP). Hỏi một lần; chưa biết thì coi như không (mặc định của server).
  let stepUp = false; let stepUpAsked = false;
  function confirmOn() {
    if (!stepUpAsked && window.Security) {
      stepUpAsked = true;
      window.Security.api('GET', '/api/control/status').then((r) => {
        if (!r.ok) { stepUpAsked = false; return; }
        if (Boolean(r.body.stepUp) !== stepUp) { stepUp = Boolean(r.body.stepUp); lastSig = ''; render(); }
      }).catch(() => { stepUpAsked = false; });
    }
    return stepUp;
  }
  let activeSlider = null;                 // thanh trượt người dùng đang kéo/vừa thả: không đụng tới trong lúc đó
  const hold = new Map();                  // "<gw>|<child>|<field>" → { v, until }: giá trị vừa gửi, bỏ qua telemetry cũ cho tới khi gateway xác nhận
  const holdKey = (dev, w) => `${lk(dev)}|${w.bind}`;
  const setHold = (dev, w, v) => hold.set(holdKey(dev, w), { v: Number(v), until: Date.now() + 3500 });
  const clearHold = (dev, w) => hold.delete(holdKey(dev, w));
  // ---- Bảo vệ tiếp điểm: đầu ra số có w.toggleMs (gateway khai) → sau mỗi lần đổi trạng thái, nút khoá + đếm ngược tới khi được đổi lại.
  // Chỉ là lớp nhắc trên giao diện: server (429 toggle_too_fast) và gateway/firmware mới là chốt chặn thật (chặn cả script / API).
  const cool = new Map();                  // holdKey → mốc ms được đổi lại
  const coolLeft = (dev, w) => Math.max(0, (cool.get(holdKey(dev, w)) || 0) - Date.now());
  const setCool = (dev, w, ms) => { if (ms > 0) { cool.set(holdKey(dev, w), Date.now() + ms); coolTick(); } };
  let coolTimer = null;
  function coolTick() {
    if (coolTimer) return;
    coolTimer = setInterval(() => {
      const now = Date.now();
      for (const [k, t] of cool) if (t <= now) cool.delete(k);
      if (!cool.size) { clearInterval(coolTimer); coolTimer = null; }
      if (!document.hidden) render();   // vá (morph) số giây trên nút; tab ẩn thì thôi, hiện lại tự vẽ
    }, 1000);
  }
  const secTxt = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)} phút ${Math.ceil((ms % 60000) / 1000)} giây` : `${Math.ceil(ms / 1000)} giây`);

  // Lệnh đã tới máy chủ CHƯA phải là thiết bị đã làm: chờ gateway trả ack (ok / lý do từ chối). Không có ack sau ACK_WAIT_MS → báo rõ
  // "chưa phản hồi" thay vì để nút tự nhảy về giá trị cũ không lời giải thích.
  const ACK_WAIT_MS = 8000;
  const awaiting = new Map();              // id lệnh → { dev, w, prev, timer }
  const early = new Map();                 // ack về TRƯỚC khi máy chủ trả mã lệnh (gateway đáp rất nhanh): giữ tạm, kẻo báo “không phản hồi” oan
  // THỜI GIAN TỪNG ĐOẠN của lệnh (chẩn đoán độ trễ): server ghép số của nó với mốc board gửi kèm phản hồi; webapp gửi số đo của mình để
  // cả chuỗi nằm trong một dòng log `[lat]` trên server. Hỏi trễ 1,5 s để kịp có số "board chờ modem" (đi sau phản hồi).
  const LEGS = [['webNetMs', 'Webapp↔Cloud'], ['boardMs', 'Board ghi và tạo phản hồi'], ['upMs', 'Board→Cloud']];
  function legsHtml(v) {
    if (!v) return '';
    const parts = LEGS.filter(([k]) => v[k] != null).map(([k, n]) => `${n} <b>${v[k]} ms</b>${k === 'upMs' && v.modemMs != null ? ` (chờ modem ${v.modemMs} ms)` : ''}`);
    const extra = [v.errMs != null ? `chia chiều đi / về sai số ±${v.errMs} ms` : '', v.resent ? `server gửi lại ${v.resent} lần` : ''].filter(Boolean).join(' · ');
    const go = v.toBoardMs != null ? `<b>Webapp → Gateway ${v.toBoardMs} ms</b> (Webapp→Cloud ${v.webUpMs} · Cloud→Board ${v.downMs})<br>` : '';
    return parts.length || go ? `<div class="dw-legs">${go}${parts.join(' · ')}${extra ? `<br><small>${extra}</small>` : ''}</div>` : '';
  }
  function fetchLegs(id, p) {
    const k = holdKey(p.dev, p.w);
    const c0 = cmdSt.get(k);
    if (!c0?.t0) return;
    const total = Date.now() - c0.t0;
    const http = c0.ms?.sent;
    setTimeout(async () => {
      const r = await api('GET', `/api/control/trace/${encodeURIComponent(id)}?total=${total}${http != null ? `&http=${http}` : ''}`).catch(() => null);
      if (!r?.ok) return;
      console.log('[lat]', id, JSON.stringify(r.data));
      const c = cmdSt.get(k);
      if (c && c.t0 === c0.t0) { c.legs = r.data; render(); }
    }, 1500);
  }
  function revert(p) {
    clearHold(p.dev, p.w);
    live[lk(p.dev)] = { ...live[lk(p.dev)], [p.w.bind]: p.prev };
    render();
  }
  /** Gateway đã ghi lệnh (ack ok): lúc này mới đổi trạng thái điều khiển sang giá trị đã gửi; giữ ngắn để telemetry cũ không kéo về. */
  function applyWanted(dev, w) {
    const c = cmdSt.get(holdKey(dev, w));
    if (c?.want == null || !Number.isFinite(Number(c.want))) return;
    live[lk(dev)] = { ...live[lk(dev)], [w.bind]: Number(c.want) };
    setHold(dev, w, c.want);
  }
  function trackAck(id, dev, w, prev) {
    if (!id) { applyWanted(dev, w); cmdSet(dev, w, 'done', { reached: 2 }); return; }
    cmdSet(dev, w, 'sent', { id: String(id), reached: 1 });
    const timer = setTimeout(async () => {
      if (!awaiting.has(id)) return;
      // Gói trả lời không được giữ lại: trình duyệt lỡ một lần (kết nối đang nối lại) là mất. Server còn giữ kết quả → hỏi trước khi kết luận.
      const r = await api('GET', `/api/control/trace/${encodeURIComponent(id)}`).catch(() => null);
      if (!awaiting.has(id)) return;                        // ack về trong lúc đang hỏi
      if (typeof r?.data?.ok === 'boolean') return onAck({ id, ok: r.data.ok, err: r.data.err, waitMs: r.data.waitMs });
      awaiting.delete(id);
      if (cmdSt.get(holdKey(dev, w))?.st === 'sent') cmdSet(dev, w, 'noreply');
    }, ACK_WAIT_MS);
    awaiting.set(id, { dev, w, prev, timer });
    const a = early.get(String(id));
    if (a) { early.delete(String(id)); onAck(a); }
  }
  function onAck(a) {
    const p = a && awaiting.get(String(a.id));
    if (!p) {
      if (a?.id) { early.set(String(a.id), a); setTimeout(() => early.delete(String(a.id)), ACK_WAIT_MS); }
      return;
    }
    clearTimeout(p.timer); awaiting.delete(String(a.id));
    fetchLegs(String(a.id), p);
    if (a.ok) {
      const c = cmdSt.get(holdKey(p.dev, p.w));
      if (c && c.st === 'confirmed') return;                 // telemetry về trước ack: đã xác nhận bằng cảm biến rồi
      applyWanted(p.dev, p.w);
      return cmdSet(p.dev, p.w, p.w.fb ? 'acked' : 'done', { reached: 2 });
    }
    revert(p);
    if ((a.err || a.error) === 'toggle_too_fast') setCool(p.dev, p.w, Number(a.waitMs) || Number(p.w.toggleMs) || 0);
    cmdSet(p.dev, p.w, 'rejected', { err: a.err || a.error || 'bad_command' });
  }
  // Giá trị thanh trượt người dùng đã chọn nhưng CHƯA gửi: lưu ở đây để không mất khi lưới dựng lại, và luôn hiện rõ "chưa gửi".
  const staged = {};                       // "<dev.id>|<w.id>" → số
  const PENDING_TTL_MS = 60000;            // quên quá 60 giây thì bỏ, nhưng PHẢI báo cho người dùng (không im lặng nhảy về số cũ)
  const releaseSlider = (sl) => setTimeout(() => { if (activeSlider === sl) activeSlider = null; }, 900);

  /** Vá thay cả nút bằng nút mới (cấu trúc ô đổi): nút mới chưa có sự kiện bấm → gắn lại, nếu không nút bật/tắt chết cho tới lần dựng lại sau. */
  const rebind = (el) => bind(null, el);
  function morph(a, b) {
    if (a.nodeType === 3 || b.nodeType === 3) { if (a.nodeType === 3 && b.nodeType === 3 && a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
    if (a.nodeType !== 1 || b.nodeType !== 1) return;
    for (const at of [...a.attributes]) if (at.name !== 'disabled' && !b.hasAttribute(at.name)) a.removeAttribute(at.name);
    for (const at of [...b.attributes]) if (at.name !== 'disabled' && a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
    if (a.tagName === 'INPUT') { if (a !== activeSlider && a !== document.activeElement && a.value !== b.getAttribute('value')) a.value = b.getAttribute('value'); return; }
    const ac = a.childNodes; const bc = b.childNodes;
    if (ac.length !== bc.length) { a.innerHTML = b.innerHTML; rebind(a); return; }
    for (let i = 0; i < ac.length; i++) {
      if (ac[i].nodeType !== bc[i].nodeType || (ac[i].nodeType === 1 && ac[i].tagName !== bc[i].tagName)) { a.innerHTML = b.innerHTML; rebind(a); return; }
      morph(ac[i], bc[i]);
    }
  }

  function structSig(order, byId, banner) {
    return JSON.stringify([banner, dashboard?.gateways?.length || 0, activeGw, order.map((id) => {
      const d = byId[id];
      return d && [d.id, d.title, d.icon, d.color, d.type, d.gw, d.lic?.state, d.lic?.control, d.widgets.map((w) => [w.id, w.kind, w.label, w.locked, w.unit, w.min, w.max, w.step, w.low, w.high, w.onText, w.offText, w.cmd, w.fb, w.toggleMs, window.AlertPoints?.html(d, w)])];
    })]);
  }

  /** Cập nhật hiệu ứng icon theo trạng thái chạy/dừng + tốc độ quay (không dựng lại icon). */
  function syncCardState(cardEl, d) {
    const st = devState(d);
    cardEl.classList.toggle('is-off', !st.on);
    const svg = cardEl.querySelector('.dev-ic .ic');
    if (svg) { svg.classList.toggle('on', st.on); svg.style.setProperty('--spin', `${st.spin}s`); }
  }

  function patchLive(host, order, byId) {
    const cards = new Map([...host.querySelectorAll('.dev-card')].map((c) => [c.dataset.id, c]));
    for (const id of order) {
      const d = byId[id]; if (!d || !isNear(d.id)) continue;   // thẻ ngoài tầm nhìn: để đó, cuộn tới mới vá
      const cardEl = cards.get(String(id));
      const box = cardEl?.querySelector('.dev-widgets');
      if (!box) continue;
      syncCardState(cardEl, d);
      d.widgets.forEach((w, i) => {
        const el = box.children[i]; if (!el) return;
        if (activeSlider && el.contains(activeSlider)) return;   // đang kéo: để nguyên
        // Dựng chuỗi HTML rẻ; parse + morph DOM mới đắt. Chuỗi y hệt lần trước (số liệu widget này không đổi) → bỏ qua hẳn.
        const html = widgetHtml(d, w).trim();
        if (el.__h === html) return;
        el.__h = html;
        const t = document.createElement('template');
        t.innerHTML = html;
        if (t.content.firstElementChild) morph(el, t.content.firstElementChild);
      });
    }
  }

  /* ---- Nhiều gateway: mỗi gateway một tab trên phần giám sát/điều khiển; giao diện (giải pháp) nạp theo gateway của tab đang chọn ---- */
  let activeGw = (() => { try { return LS.get('activeGw', '') || ''; } catch { return ''; } })();
  const gwList = () => (dashboard?.gateways || []).filter((g) => g.site && g.device).map((g) => ({ ...g, key: `${g.site}/${g.device}` }));
  /** Gateway được chủ chia sẻ cho mình: chỉ xem — nút bật/tắt, thanh đặt giá trị hiện thành số liệu. */
  const sharedGw = (gw) => Boolean(gw && gwList().some((x) => x.shared && x.site === gw.site && x.device === gw.device));
  const readOnlyGw = (gw) => Boolean(gw && gwList().some((x) => x.shared && !x.control && x.site === gw.site && x.device === gw.device));   // thành viên chỉ giám sát
  const viewOnly = (d) => (readOnlyGw(d.gw) ? { ...d, widgets: d.widgets.map((w) => (w.kind === 'toggle' ? { ...w, kind: 'status' } : w.kind === 'slider' ? { ...w, kind: 'kpi' } : w)) } : d);
  /** Tên hiển thị do chủ đặt; chưa đặt thì hiện ID (ID do hệ thống cấp, không đổi). */
  const gwName = (gw) => (gw && gwList().find((x) => x.site === gw.site && x.device === gw.device)?.name) || (gw ? gw.device : '');
  const gwState = {};   // base → 'online' | 'offline' | … (app.js báo khi nhận tin status)
  const isOn = (g) => gwState[g.base] === 'online';
  /** Chủ đã tự chọn tab thì giữ; chưa chọn thì mở gateway đang trực tuyến. */
  function currentGw() { const l = gwList(); return l.length ? (l.find((g) => g.key === activeGw) || l.find(isOn) || l.find((g) => g.key === autoKey) || l[0]) : null; }
  var autoKey = '';   // gateway hiện hành lần gần nhất đã báo cho app.js
  /** Gateway hiện hành đổi mà không qua bấm tab (có tin status, danh sách thiết bị vừa tải) → app.js tính lại nhãn trạng thái. */
  function syncActive() {
    const key = currentGw()?.key || '';
    if (key === autoKey) return false;
    autoKey = key;
    setTimeout(() => document.dispatchEvent(new Event('gw-active-changed')), 200);
    return true;
  }
  document.addEventListener('gw-status', (e) => {
    if (gwState[e.detail.base] === e.detail.status) return;
    gwState[e.detail.base] = e.detail.status;
    if (syncActive()) { lastSig = ''; scheduleRender(); }
    else { renderGwTabs(); renderGwLine(); }
  });
  /** Một dòng nhỏ dưới thanh chọn thay cho khối cảnh báo lớn (giao diện Đơn giản). */
  function renderGwLine() {
    const el = document.querySelector('.dev-head h2'); if (!el) return;
    const g = currentGw();
    const st = g ? gwState[g.base] : null;
    const text = !g ? 'Thiết bị' : st === 'online' ? `Trực tuyến${linkName(g.base) ? ` · ${linkName(g.base)}` : ''}` : st === 'updating' ? 'Đang cập nhật' : st === 'rebooting' ? 'Đang khởi động lại' : st === 'plc_fault' ? 'Mất liên lạc PLC' : st === 'connecting' ? 'Đang kết nối' : st === 'nodata' ? 'Không có dữ liệu · số liệu cũ' : 'Mất kết nối · số liệu cũ';
    const cls = st === 'online' ? 'gw-line on' : st && st !== 'offline' && st !== 'nodata' ? 'gw-line warn' : 'gw-line';
    if (el.className !== cls) el.className = cls;
    if (el.textContent !== text) el.textContent = text;
  }
  function renderGwTabs() {
    const el = $('#gw-tabs'); if (!el) return;
    const l = gwList();
    const cur = currentGw();
    window.PendingUpdates?.show(cur?.key);   // việc "chờ duyệt" của gateway đang chọn, trong mục Thông báo (pending-updates.js)
    if (l.length < 2) { if (!el.hidden) { el.hidden = true; el.innerHTML = ''; el.__h = ''; } return; }
    el.hidden = false;
    const html = `<div class="gw-row">` + l.map((g) => {
      const t = window.SolMulti?.title?.(g.solution) || '';
      return `<button type="button" role="tab" class="${g.key === cur.key ? 'on' : ''}${isOn(g) ? ' gw-on' : ''}" data-gw="${esc(g.key)}" title="${esc(g.key)}"><b>${esc(g.name || g.device)}</b><small>${esc(t || g.site)}</small>${g.key !== cur.key && window.PendingUpdates?.has(g.key) ? '<i class="gw-upd" title="Có việc chờ bạn duyệt"></i>' : ''}</button>`;
    }).join('') + '</div>';
    if (el.__h === html) return;   // mỗi gói telemetry gọi tới đây: không đổi thì không dựng lại DOM + gắn lại sự kiện
    el.__h = html; el.innerHTML = html;
    el.querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        activeGw = b.dataset.gw; try { LS.set('activeGw', activeGw); } catch { /* */ } lastSig = ''; render();
        document.dispatchEvent(new Event('gw-active-changed'));   // app.js: trạng thái kết nối theo gateway đang chọn
      };
    });
  }
  document.addEventListener('pending-updates-changed', () => renderGwTabs());
  let lastGwSig = '';
  function announceGw() {
    const g = currentGw();
    const sig = g ? `${g.key}|` + gwList().map((x) => `${x.key}:${x.solution || ''}:${x.base || ''}:${JSON.stringify([x.binds || {}, x.hidden || []])}`).join(',') : '';
    if (sig === lastGwSig) return;
    lastGwSig = sig;
    document.dispatchEvent(new CustomEvent('plc-gw-active', { detail: { gw: g, all: gwList() } }));
  }
  /**
   * Tab Cài đặt (thanh dưới cùng) = cài đặt RIÊNG TỪNG GATEWAY, vẽ thẳng trong trang (không cửa sổ / nút phụ): chọn gateway rồi
   * thông tin (tên, chức năng, địa chỉ), logic, cập nhật, hỗ trợ từ xa, Mạng 4G, báo mất, gỡ gateway.
   * Cài đặt tài khoản ở biểu tượng người dùng góc trên bên phải (tab ẩn `set`).
   * Các khung logic / cập nhật / hỗ trợ từ xa / 4G / báo mất do module riêng vẽ theo id; ở đây chỉ chuyển khung vào trang
   * và báo `plc-gw-scope` (window.GwScope = "site/device") để chúng chỉ hiện đúng gateway này.
   */
  let mountedGw = '';
  function closeGwModal() {
    const stash = $('#gw-stash');
    const cfg = document.getElementById('gw-cfg');
    ['gl-sec', 'plan-sec', 'gwal-sec', 'sh-sec', 'rs-sec', 'pk-sec', 'lost-sec'].forEach((id) => { const n = document.getElementById(id); if (n && cfg) { n.open = false; cfg.appendChild(n); } });
    const sim = document.getElementById('sim-sec'); if (sim && stash) stash.appendChild(sim);
    const host = $('#gwset-body'); if (host) host.innerHTML = '';
    mountedGw = ''; window.GwScope = null;
  }
  function openGwModal(key) {
    const g = gwList().find((x) => x.key === key); if (!g) return;
    closeGwModal();
    const devs = (dashboard?.devices || []).filter((d) => d.gw && d.gw.site === g.site && d.gw.device === g.device);
    const nw = devs.reduce((n, d) => n + d.widgets.length, 0);
    const m = document.createElement('div'); m.className = 'gw-m-page';
    // Các mục xếp từ trên xuống, mỗi mục mở rộng / thu hẹp (details); dữ liệu của mục chỉ tải khi mở (module nghe sự kiện toggle)
    const mk = (id, title, open) => {
      const d = document.createElement('details'); d.className = 'sec gw-sec'; d.open = Boolean(open); d.dataset.sec = id;
      d.innerHTML = `<summary>${title}</summary><div class="gw-sec-body"></div>`;
      m.appendChild(d); return d.querySelector('.gw-sec-body');
    };
    mk('info', 'Thông tin', true).innerHTML = '<div class="gw-m-info"></div>';
    const info = m.querySelector('.gw-m-info');
    const lan = g.lan && (g.lan.wifi || g.lan.eth) ? g.lan : null;
    const view = () => {
      const g2 = gwList().find((x) => x.key === key) || g;
      info.innerHTML = `
        <div class="gw-title"><b>${esc(g2.name || g2.device)}</b>
          ${g2.purpose ? `<small class="gw-about">${esc(g2.purpose)}</small>` : ''}
          ${g2.address ? `<small class="gw-about">📍 ${esc(g2.address)}</small>` : g2.shared ? '' : '<small class="gw-missing">Chưa có địa chỉ nơi lắp — bấm Sửa thông tin để tránh nhầm trạm.</small>'}
          <small>ID ${esc(g2.device)} · ${esc(g2.site)} · ${devs.length ? `${devs.length} thiết bị · ${nw} widget` : 'chưa có thiết bị'}${gwState[g2.base] === 'online' && linkName(g2.base) ? ` · đang trực tuyến qua ${linkName(g2.base)}` : ''}${g2.shared ? (readOnlyGw(g2) ? ' · được chia sẻ, chỉ xem' : ' · được chia sẻ, được điều khiển') : ''}</small>
          ${g2.lan?.active ? '<small class="gw-setup">🔧 Đang cài đặt tại chỗ (Wi-Fi cài đặt đang bật)</small>' : ''}
          ${lan ? `<small class="gw-lan">Trong mạng nội bộ: ${[lan.wifi ? `Wi-Fi ${esc(lan.wifi)}` : '', lan.eth ? `dây ${esc(lan.eth)}` : ''].filter(Boolean).join(' · ')}</small>` : ''}</div>
        <div class="gw-set-act">
          ${g2.shared ? '' : '<button type="button" class="fit gw-ren" title="Tên, chức năng, địa chỉ nơi lắp (ID không đổi)">✎ Sửa thông tin</button>'}
          ${g2.lan?.active ? '<button type="button" class="fit gw-setup-end">⏹ Kết thúc cài đặt</button>' : ''}
          ${g2.remoteSetup && !g2.lan?.active ? '<button type="button" class="fit gw-setup-begin" title="Thợ cài đặt không phải mở tủ nhấn BOOT">🔧 Mở cài đặt tại chỗ (10 phút)</button>' : ''}
          </div>`;
      info.querySelector('.gw-ren')?.addEventListener('click', () => editInfo(g2));
      info.querySelector('.gw-setup-begin')?.addEventListener('click', async (e) => {
        const b = e.currentTarget; b.disabled = true;
        const send = () => api('POST', '/api/v1/gateway/setup-begin', { gw: key });
        let r = await send();
        if (r.status === 401 && r.data?.error === 'step_up_required' && window.Ctl?.unlock && await window.Ctl.unlock(r.data)) r = await send();
        b.disabled = false;
        if (!r.ok) return toast(`Không mở được cài đặt. ${window.ErrText(r.data?.error, r.status)}`, true);
        toast('Đã gửi lệnh — thợ bắt Wi-Fi PLCIOT-… của board (hoặc mở https://<IP board>/m) trong 10 phút.');
        setTimeout(() => load().then(view).catch(() => {}), 4000);
      });
      info.querySelector('.gw-setup-end')?.addEventListener('click', async (e) => {
        const b = e.currentTarget; b.disabled = true;
        const r = await api('POST', '/api/v1/gateway/setup-end', { gw: key });
        b.disabled = false;
        if (!r.ok) return toast(`Không kết thúc được cài đặt. ${window.ErrText(r.data?.error, r.status)}`, true);
        toast('Đã gửi lệnh — board kết thúc cài đặt, về chạy bình thường (Wi-Fi cài đặt tắt).');
        setTimeout(() => load().then(view).catch(() => {}), 4000);
      });
    };
    const editInfo = (g2) => {
      const field = (label, name, value, max, hint) => `<label>${label}<input name="${name}" maxlength="${max}" value="${esc(value || '')}" placeholder="${esc(hint)}" autocomplete="off"></label>`;
      info.innerHTML = `<h2>Sửa thông tin</h2><form class="gw-form">
        ${field('Tên đầy đủ', 'name', g2.name, 80, 'VD: Trạm bơm số 2 – HTX Tân Phú')}
        ${field('Chức năng', 'purpose', g2.purpose, 200, 'VD: điều khiển 2 bơm tưới, đo mực nước bể')}
        ${field('Địa chỉ nơi lắp', 'address', g2.address, 200, 'VD: ấp 3, xã Tân Phú, huyện …, tỉnh …')}
        <small class="muted">Để phân biệt trạm và hỗ trợ kỹ thuật; người được chia sẻ gateway và quản trị viên xem được. Không lấy GPS. Không cần ghi họ tên, số điện thoại.</small>
        <div class="gw-set-act"><button type="submit" class="fit primary">Lưu</button><button type="button" class="fit gw-form-x">Huỷ</button></div></form>`;
      const form = info.querySelector('form');
      form.querySelector('.gw-form-x').onclick = view;
      form.onsubmit = async (e) => {
        e.preventDefault();
        const submit = form.querySelector('[type=submit]'); submit.disabled = true;
        const r = await api('PUT', `/api/gateways/${encodeURIComponent(g2.site)}/${encodeURIComponent(g2.device)}/info`, Object.fromEntries(new FormData(form)));
        submit.disabled = false;
        if (!r.ok) return toast(`Không lưu được. ${window.ErrText(r.data?.error, r.status)}`, true);
        toast('Đã lưu thông tin gateway.');
        lastSig = ''; await load();
        view();
      };
      form.querySelector('input').focus();
    };
    view();
    const moved = (id) => { const n = document.getElementById(id); if (n) m.appendChild(n); };
    if (g.shared) moved('gwal-sec');   // thành viên: gói, logic, firmware, hỗ trợ từ xa, data mạng, báo mất là việc của chủ
    else { moved('plan-sec'); moved('gwal-sec'); moved('gl-sec'); moved('sh-sec'); moved('rs-sec'); moved('pk-sec'); }
    const simSec = g.shared ? null : document.getElementById('sim-sec');
    if (simSec) { simSec.classList.remove('panel'); simSec.style.marginTop = '0'; simSec.querySelector('h2')?.remove(); mk('data', 'Data mạng', false).appendChild(simSec); }
    if (!g.shared) moved('lost-sec');
    mk('remove', 'Gỡ gateway', false).innerHTML = `<p class="muted">${g.shared ? 'Gateway được chia sẻ: gỡ khỏi tài khoản của bạn, bạn cũng thôi nhận cảnh báo của nó.' : 'Gỡ cả gateway khỏi tài khoản (kể cả gateway chưa có thiết bị). Thêm lại ở nút “Thêm bộ điều khiển”.'}</p>
          <div class="row"><button type="button" class="fit danger gw-rm">Gỡ gateway</button></div>`;
    m.querySelector('.gw-rm').onclick = async () => {
      const name = `${g.name || g.device} (${g.device})`;
      const n = devs.length;
      if (!await window.IosUI.confirm(g.shared ? `Gỡ gateway được chia sẻ ${name}?\nBạn cũng thôi nhận cảnh báo của nó. Muốn xem lại thì chủ phải mời lại.` : `Gỡ gateway ${name} khỏi tài khoản?\n${n ? `Toàn bộ ${n} thiết bị của gateway này sẽ bị gỡ cùng lúc (không gỡ lẻ từng thiết bị). ` : 'Gateway này chưa có thiết bị. '}Thêm lại ở nút “Thêm bộ điều khiển”.`)) return;
      const r = await api('DELETE', `/api/gateways/${encodeURIComponent(g.site)}/${encodeURIComponent(g.device)}`);
      if (!r.ok) return toast(`Không gỡ được gateway. ${window.ErrText(r.data?.error, r.status)}`, true);
      toast(`Đã gỡ gateway ${name}.`);
      closeGwModal(); await load();
    };
    $('#gwset-body').appendChild(m); mountedGw = key;
    window.GwScope = key;
    document.dispatchEvent(new CustomEvent('plc-gw-scope', { detail: { key } }));
  }
  window.GwSettings = { open: openGwModal, close: closeGwModal };
  /** Tab Cài đặt: luôn là gateway đang mở; ô chọn đổi chính gateway đang mở (vẽ khi tab đang hiện; telemetry vẽ lại không đụng tới trang). */
  function renderGwSettings() {
    const host = $('#gw-set-list'); const tab = $('#tab-gwset');
    if (!host || !tab || tab.hidden) return;
    const l = gwList();
    if (!l.length) {
      if (mountedGw) closeGwModal();
      if (host.__h !== 'none') { host.__h = 'none'; host.innerHTML = '<p class="muted">Chưa có bộ điều khiển nào. Thêm bằng mã kích hoạt hoặc link bên dưới.</p><div class="gw-pair"></div>'; window.PairCode?.activate(host.querySelector('.gw-pair')); }
      return;
    }
    const want = currentGw().key;
    const html = `<label class="gw-pick">Gateway<select>${l.map((g) => `<option value="${esc(g.key)}"${g.key === want ? ' selected' : ''}>${esc(g.name || g.device)} · ${esc(g.device)}${g.shared ? ' (chia sẻ)' : ''}</option>`).join('')}</select></label>`;
    if (host.__h !== html) {
      host.__h = html; host.innerHTML = `${html}<button type="button" class="fit gw-add">➕ Thêm bộ điều khiển</button><div class="gw-pair"></div>`;
      host.querySelector('.gw-add').onclick = () => window.PairCode?.activate(host.querySelector('.gw-pair'));
      host.querySelector('select').onchange = (e) => openPoint(e.target.value);
    }
    if (mountedGw !== want) openGwModal(want);
  }
  function render() { clearTimeout(renderQ); renderQ = 0; renderGrid(); renderGwLine(); renderGwTabs(); renderGwSettings(); announceGw(); syncActive(); const add = $('#dev-add'); if (add) add.hidden = Boolean(currentGw()?.shared); }
  // Telemetry nhiều gateway đến dồn (mỗi gói một lần vẽ): gộp lại tối đa ~6 lần/giây. App ở nền / lưới không hiện (tab khác)
  // thì không vẽ gì — chỉ đánh dấu, hiện lại thì vẽ một lần với số liệu mới nhất.
  var renderQ = 0, renderLate = false;   // var: render() có thể được gọi trước dòng này lúc khởi động
  const gridShown = () => { const h = $('#dev-grid'); return !!h && h.getClientRects().length > 0; };
  function scheduleRender() {
    if (document.hidden || !gridShown()) { renderLate = true; return; }
    if (!renderQ) renderQ = setTimeout(render, (dashboard?.devices?.length || 0) > 40 ? 700 : 150);
  }
  const catchUp = () => { if (renderLate && !document.hidden && gridShown()) { renderLate = false; render(); } };
  document.addEventListener('visibilitychange', catchUp);
  // Tab Thiết bị vừa hiện lại: lưới đổi cỡ từ 0 (ẩn) sang cỡ thật → ResizeObserver báo (không phụ thuộc viewport như IntersectionObserver)
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => catchUp());
    const watch = () => { const h = $('#dev-grid'); if (h) ro.observe(h); else setTimeout(watch, 500); };
    watch();
  }
  document.addEventListener('plc-sol-manifest', renderGwTabs);
  document.addEventListener('plc-ind-keys', () => { lastSig = ''; render(); });   // gắn/gỡ giao diện giải pháp → vẽ lại khung thiết bị (ẩn/hiện field trong sơ đồ)   // có tên giải pháp → cập nhật nhãn tab

  function renderGrid() {
    const host = $('#dev-grid');
    if (!host) return;
    const ctlHost = window.__indCtl;   // mục "Điều khiển" của giao diện mẫu đang mở (industry-engine.js)
    const noCtl = () => { if (ctlHost) { ctlHost.innerHTML = ''; ctlHost.hidden = true; ctlSig = ''; } };
    if (!lastSig) ctlSig = '';
    if (loadErr && !dashboard?.devices?.length) {
      noCtl();
      const why = ({ unauthorized: 'phiên đăng nhập hết hạn — hãy đăng nhập lại', session_revoked: 'phiên đã bị thu hồi — hãy đăng nhập lại', app_locked: 'ứng dụng đang khoá — mở khoá rồi thử lại', login_step_up_required: 'cần xác thực thêm — đăng nhập lại', network: 'không có kết nối mạng' })[loadErr.code] || (window.ErrInfo && window.ErrInfo(loadErr.code, loadErr.status).reason.replace(/\.$/, '').toLowerCase()) || `lỗi ${loadErr.code}`;
      // chỉ vẽ khi nội dung đổi: vẽ lại liên tục theo dữ liệu đến sẽ thay mất nút ngay giữa lúc ngón tay đang chạm → "bấm không ăn"
      if (host.dataset.err === why && $('#dev-relogin')) return;
      host.dataset.err = why;
      host.innerHTML = `<div class="dev-empty muted">Không tải được danh sách thiết bị (${esc(why)}).<br><button type="button" class="primary" id="dev-retry">Thử lại</button> <button type="button" id="dev-relogin">Đăng nhập lại</button></div>`;
      $('#dev-retry')?.addEventListener('click', () => { loadRetried = false; load().catch(() => {}); });
      $('#dev-relogin')?.addEventListener('click', () => { try { localStorage.removeItem('session'); } catch { /* */ } location.replace('login.html'); });
      lastSig = '';
      return;
    }
    if (!dashboard?.devices?.length) {
      noCtl();
      host.innerHTML = `<div class="dev-empty muted">Chưa có thiết bị.<br>Bấm <b>+ Thêm</b> để thêm thiết bị RS485 vào board.</div>`;
      lastSig = '';
      return;
    }
    const allOrder = dashboard.layout?.simple?.order || dashboard.devices.map((d) => d.id);
    // Gateway đang xem có giao diện giải pháp: số liệu đã nằm trong sơ đồ không lặp thành widget, đầu ra (bật/tắt, đặt giá trị) chuyển lên
    // mục "Điều khiển" của giao diện đó; thiết bị không còn widget nào thì không có thẻ ở lưới
    const ind = window.__indKeys;
    const isCtl = (w) => w.kind === 'toggle' || w.kind === 'slider';
    const pick = (keep) => Object.fromEntries(dashboard.devices.map(viewOnly)
      .map((d) => [d.id, ind ? { ...d, widgets: d.widgets.filter(keep) } : d])
      .filter(([, d]) => !ind || d.widgets.length));
    const byId = pick((w) => !(ctlHost && isCtl(w)) && !ind?.has(String(w.bind || '').toLowerCase()));
    const multiGw = gwList().length > 1, curKey = currentGw()?.key;
    const order = multiGw ? allOrder.filter((id) => byId[id] && gwKey(byId[id]) === curKey) : allOrder;   // chỉ thiết bị của gateway đang chọn
    const pl = dashboard.plan;
    const unreg = order.map((id) => byId[id]).filter((d) => d && isUnreg(d));
    const banner = unreg.length > 0
      ? unregBanner(unreg)
      : pl && pl.locked > 0 && !pl.perGateway
        ? `<div class="plan-banner" id="plan-banner">🔒 <span>Gói ${esc(pl.label || 'Miễn phí')} chỉ dùng ${pl.widgetLimit} widget — ${pl.locked} widget đang bị khoá (làm mờ, không cập nhật dữ liệu).</span><button type="button" class="primary" id="plan-up">Chat để nâng cấp</button></div>`
        : '';
    if (ctlHost && ind) {
      const ctlById = pick(isCtl);
      const ctlOrder = allOrder.filter((id) => ctlById[id] && !isUnreg(ctlById[id]) && (!multiGw || gwKey(ctlById[id]) === curKey));
      ctlHost.hidden = !ctlOrder.length;
      const cs = structSig(ctlOrder, ctlById, '');
      if (cs === ctlSig && ctlHost.querySelector('.dev-card')) patchLive(ctlHost, ctlOrder, ctlById);
      else { ctlSig = cs; paint(ctlHost, ctlOrder, ctlById, ctlOrder.length ? '<h3 class="ib-sub">Điều khiển</h3>' : ''); }
    }
    const sig = structSig(order, byId, banner);
    if (sig === lastSig && host.querySelector('.dev-card')) { patchLive(host, order, byId); return; }   // chỉ số liệu đổi: vá tại chỗ
    lastSig = sig;
    paint(host, order, byId, banner);
  }

  /** Dựng thẻ thiết bị vào một khung và gắn sự kiện (lưới thiết bị và mục "Điều khiển" của giao diện mẫu dùng chung). */
  function paint(host, order, byId, banner) {
    // Nhóm theo gateway: mỗi nhóm có tiêu đề (chỉ thông tin). Cài đặt riêng từng gateway: nút ⚙ (openGwModal)
    const groups = [];
    for (const id of order) {
      const d = byId[id]; if (!d) continue;
      const key = d.gw ? `${d.gw.site}/${d.gw.device}` : '';
      let g = groups.find((x) => x.key === key);
      if (!g) { g = { key, gw: d.gw, devs: [] }; groups.push(g); }
      g.devs.push(d);
    }
    // Chỉ dựng đợt đầu; dựng lại cùng gateway thì giữ đúng số thẻ đang có (không nhảy vị trí cuộn)
    const keep = host.__gw === activeGw ? host.querySelectorAll('.dev-card').length : 0;
    host.__gw = activeGw;
    let budget = window.MoreOnScroll ? Math.max(CARDS_STEP, keep) : Infinity;
    const rest = [];
    const first = groups.map((g) => [...g.devs.filter((d) => !isUnreg(d)).map((d) => () => cardHtml(d, false)), ...g.devs.filter(isUnreg).map((d) => () => unregCard(d))]
      .map((make) => { if (budget > 0) { budget--; return make(); } rest.push({ key: g.key, make }); return ''; }).join(''));
    // Nhãn mục cạnh nút Thêm: hiện tổng số thay vì lặp lại chữ "Thiết bị" của tiêu đề trang
    host.innerHTML = banner + groups.map((g, gi) => `
      <section class="gw-group" data-gw="${esc(g.key)}">
        <div class="gw-head"${g.gw ? '' : ' hidden'}><span class="gw-ic" aria-hidden="true">${window.PlcIcons ? window.PlcIcons.device('gear', { on: false }) : ''}</span>
          <div class="gw-title"><b>${esc(g.gw ? gwName(g.gw) : 'Thiết bị')}</b><small>${g.devs.length} thiết bị · ${g.devs.reduce((n, d) => n + d.widgets.length, 0)} widget${g.gw ? ` · ID ${esc(g.gw.device)}` : ''}${sharedGw(g.gw) ? (readOnlyGw(g.gw) ? ' · được chia sẻ, chỉ xem' : ' · được chia sẻ, được điều khiển') : ''}</small></div>${g.gw && !sharedGw(g.gw) ? `<button type="button" class="gw-bell" data-gw="${esc(g.key)}" data-title="${esc(gwName(g.gw))}" title="Cảnh báo của gateway" aria-label="Cảnh báo của gateway ${esc(gwName(g.gw))}">🔔</button>` : ''}</div>
        <div class="gw-cards">${first[gi]}</div>
      </section>`).join('') + (rest.length ? '<div class="more-sent"></div>' : '');

    host.__grow = () => {
      const added = rest.splice(0, CARDS_STEP);
      for (const r of added) {
        const box = [...host.querySelectorAll('.gw-group')].find((x) => x.dataset.gw === r.key)?.querySelector('.gw-cards');
        if (!box) continue;
        box.insertAdjacentHTML('beforeend', r.make());
        bind(host, box.lastElementChild);
      }
      const end = host.querySelector(':scope > .more-sent'); if (end && !rest.length) end.hidden = true;
      return added.length > 0;
    };
    const end = host.querySelector(':scope > .more-sent');
    if (end) window.MoreOnScroll(end, () => host.__grow());
    bind(host, host);
  }

  /** Gắn sự kiện cho các thẻ trong root (cả khung lúc dựng, hoặc một thẻ dựng thêm khi cuộn). */
  function bind(host, root) {
    if (watchCards) (root.matches?.('.dev-card[data-id]') ? [root] : root.querySelectorAll('.dev-card[data-id]')).forEach((c) => watchCards.observe(c));
    root.querySelectorAll('.dw.locked').forEach((el) => {
      el.onclick = () => window.PlanUi?.show('widget_locked');
      el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); window.PlanUi?.show('widget_locked'); } };
    });
    root.querySelector('#plan-up')?.addEventListener('click', () => window.PlanUi?.goUpgrade());
    root.querySelectorAll('.lic-buy').forEach((b) => { b.onclick = () => window.PlanUi?.goUpgrade(); });
    root.querySelectorAll('.dw-star').forEach((b) => {
      b.onclick = async () => {
        const want = b.dataset.crit !== '1';
        let r = await api('POST', `/api/devices/${b.dataset.dev}/critical`, { key: b.dataset.key, critical: want });
        if (r.status === 401 && r.data?.error === 'step_up_required' && window.Ctl?.unlock && await window.Ctl.unlock(r.data)) {
          r = await api('POST', `/api/devices/${b.dataset.dev}/critical`, { key: b.dataset.key, critical: want });
        }
        if (!r.ok) return toast(`Chưa đổi được đánh dấu. ${window.ErrText(r.data?.error, r.status)}`, true);
        dashboard = r.data.dashboard; render();
        toast(want ? 'Đã đánh dấu lệnh nguy hiểm: mỗi lần sẽ phải xác nhận.' : 'Đã bỏ đánh dấu.');
      };
    });
    // Thanh trượt: kéo chỉ ĐẶT giá trị chờ gửi; lệnh chỉ đi khi bấm nút "Gửi lệnh" (tránh gửi nhầm khi chạm/kéo)
    root.querySelectorAll('.dw-slider').forEach((sl) => {
      const box = sl.closest('.dw');
      const out = box.querySelector('output');
      const btn = box.querySelector('.dw-send');
      const info = box.querySelector('.dw-pendinfo');
      const find = () => {
        const dev = dashboard.devices.find((x) => x.id === sl.dataset.dev);
        return { dev, w: dev?.widgets?.find((x) => x.id === sl.dataset.wid) };
      };
      const cancelBtn = box.querySelector('.dw-cancel');
      const skey = `${sl.dataset.dev}|${sl.dataset.wid}`;
      let idle = null;
      const clearDirty = () => {
        clearTimeout(idle); delete sl.dataset.dirty; activeSlider = null; delete staged[skey];
        btn.disabled = true; btn.classList.remove('dirty'); if (info) info.textContent = '';
        box.classList.remove('pending');
      };
      const cancelDirty = () => { clearDirty(); render(); };       // bỏ giá trị chưa gửi, trả về số liệu thật
      if (cancelBtn) cancelBtn.onclick = () => { cancelDirty(); };
      if (staged[skey] !== undefined) {                           // dựng lại lưới khi đang có giá trị chưa gửi: giữ hẹn giờ quên
        clearTimeout(idle); idle = setTimeout(() => { const v = staged[skey]; cancelDirty(); toast(`Giá trị ${v} chưa gửi đã bị bỏ sau 60 giây. Thiết bị vẫn giữ giá trị cũ.`); }, PENDING_TTL_MS);
      }
      const grab = () => { activeSlider = sl; };
      sl.addEventListener('pointerdown', grab); sl.addEventListener('touchstart', grab, { passive: true });
      for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) sl.addEventListener(ev, () => { if (!sl.dataset.dirty) releaseSlider(sl); });
      const numin = box.querySelector('.dw-numin');
      // Dùng chung cho thanh trượt (chỉnh thô), ô nhập số và nút −/+ (chỉnh chính xác): kẹp trong khoảng, làm tròn theo bước, đồng bộ hai chiều.
      const stage = (raw, from) => {
        const { dev, w } = find();
        const lo = Number(sl.min), hi = Number(sl.max), st = Number(sl.step) || 1;
        let n = Number(raw);
        if (!Number.isFinite(n)) return;
        const lim = w?.cmd?.limits;
        const L = lim ? Math.max(lo, Number(lim.min)) : lo; const H = lim ? Math.min(hi, Number(lim.max)) : hi;
        const out_ = n < L || n > H;
        const fine = (from === 'num' || from === 'refresh') ? Math.min(st, 1) : st;   // gõ bàn phím: bước mịn (gõ 66 ra 66); kéo / −/+: theo bước widget
        n = Math.min(H, Math.max(L, Math.round((n - lo) / fine) * fine + lo));
        n = Math.round(n * 1e6) / 1e6;
        sl.value = String(n);
        if (numin && from !== 'num') numin.value = String(n);
        activeSlider = sl; sl.dataset.dirty = '1';
        if (out) out.textContent = String(n);
        const cur = Number(val(dev, w?.bind));
        const changed = !Number.isFinite(cur) || cur !== n;
        if (changed) staged[skey] = n; else delete staged[skey];
        btn.disabled = !changed; btn.classList.toggle('dirty', changed);
        box.classList.toggle('pending', changed);
        if (info) info.textContent = changed ? `Chưa gửi — thiết bị đang ở ${Number.isFinite(cur) ? cur : '?'}${w?.unit ? ' ' + w.unit : ''}, giá trị mới ${n}${w?.unit ? ' ' + w.unit : ''}${out_ ? ` (đã đưa về giới hạn ${L}–${H})` : ''}. Bấm “Gửi lệnh” để áp dụng hoặc “Huỷ”.` : '';
        clearTimeout(idle);
        // Quên thì bỏ, nhưng KHÔNG im lặng nhảy về số cũ: báo rõ cho người dùng.
        if (changed) idle = setTimeout(() => { const v = staged[skey]; cancelDirty(); toast(`Giá trị ${v} chưa gửi đã bị bỏ sau 60 giây. Thiết bị vẫn giữ giá trị cũ.`); }, PENDING_TTL_MS);
      };
      sl.oninput = () => stage(sl.value, 'slider');
      if (numin) {
        numin.addEventListener('focus', () => { activeSlider = sl; try { numin.select(); } catch { /* */ } });
        numin.addEventListener('input', () => { if (numin.value.trim() !== '' && Number.isFinite(Number(numin.value))) stage(numin.value, 'num'); });
        numin.addEventListener('change', () => { if (numin.value.trim() === '') { numin.value = sl.value; return; } stage(numin.value, 'refresh'); });   // rời ô: chuẩn hoá hiển thị
        numin.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); numin.blur(); } });
        numin.addEventListener('blur', () => { if (!sl.dataset.dirty) releaseSlider(sl); });
      }
      box.querySelectorAll('.dw-step').forEach((sb) => {
        sb.onclick = () => {
          const base = staged[skey] !== undefined ? staged[skey] : Number(val(find().dev, find().w?.bind));
          const b0 = Number.isFinite(base) ? base : Number(sl.value);
          stage(b0 + Number(sb.dataset.d) * (Number(sl.step) || 1), 'step');
        };
      });
      btn.onclick = () => {
        const { dev, w } = find();
        if (!w?.cmd?.key || !window.Ctl?.send || btn.disabled) return;
        const prev = live[lk(dev)]?.[w.bind];
        const next = staged[skey] !== undefined ? Number(staged[skey]) : Number(sl.value);
        // không cập nhật lạc quan: giá trị chỉ đổi khi gateway ack ok (xem applyWanted)
        clearDirty();
        cmdSet(dev, w, 'sending', { want: next, reached: 0, err: '' });
        btn.disabled = true; btn.textContent = 'Đang gửi…';
        window.Ctl.send({ child: dev.childId, key: w.cmd.key, v: next, gw: gwKey(dev) }).then((r) => {
          if (r?.ok) return trackAck(r.id, dev, w, prev);
          clearHold(dev, w);
          if (r?.error === 'cancelled') cmdClear(dev, w); else cmdSet(dev, w, 'failed', { err: window.ErrText(r?.error || 'network', r?.status), unsent: r?.error === 'server_unreachable' });
          live[lk(dev)] = { ...live[lk(dev)], [w.bind]: prev };
          render();
          if (r?.error === 'cancelled') return toast('Đã huỷ lệnh, thiết bị không thay đổi.');
          if (/^sub_|^widget_locked$|^license_/.test(r?.error || '')) window.PlanUi?.show(r.error);   // lỗi do gói: hộp giải thích + nút "Nâng gói"
          else toast(`Lệnh chưa được gửi, thiết bị không thay đổi. ${window.ErrText(r?.error || 'network', r?.status)}`, true);
        }).finally(() => { btn.textContent = 'Gửi lệnh'; });
      };
    });
    root.querySelectorAll('.dw-toggle').forEach((b) => {
      b.onclick = () => {
        const dev = dashboard.devices.find((x) => x.id === b.dataset.dev);
        const w = dev?.widgets?.find((x) => x.id === b.dataset.wid);
        if (!w?.cmd) return;
        if (inFlight(dev, w)) return;   // trạng thái chưa đổi nên bấm lại chỉ gửi trùng lệnh cũ
        const cur = Number(val(dev, w.bind)) === 1;
        const next = cur ? (w.cmd.off ?? 0) : (w.cmd.on ?? 1);
        const left = coolLeft(dev, w);
        if (left) return toast(`Chưa đổi được: thiết bị vừa ${cur ? 'bật' : 'tắt'}, chờ thêm ${secTxt(left)} (tối thiểu ${secTxt(w.toggleMs || left)} giữa 2 lần bật/tắt để bảo vệ tiếp điểm).`, true);
        if (typeof window.command === 'function' && w.cmd.a != null) {
          window.command(w.cmd.a, next);
        } else if (w.cmd.key != null && window.Ctl?.send) {
          // thiết bị con của hub: lệnh {child,key,v} đi /api/control/cmd (cùng xác thực bước hai), kết quả thật hiện qua telemetry
          b.disabled = true;
          // KHÔNG cập nhật lạc quan: nút giữ nguyên trạng thái cũ cho tới khi gateway báo đã ghi lệnh (ack ok → applyWanted).
          // Gateway không phản hồi / từ chối / gửi lỗi = lệnh không thành công, trạng thái điều khiển không đổi.
          const prev = live[lk(dev)]?.[w.bind];
          cmdSet(dev, w, 'sending', { want: Number(next), reached: 0, err: '' });
          render();
          window.Ctl.send({ child: dev.childId, key: w.cmd.key, v: next, gw: gwKey(dev) }).then((r) => {
            if (r?.ok) { setCool(dev, w, Number(w.toggleMs) || 0); return trackAck(r.id, dev, w, prev); }   // đã đổi trạng thái: đếm ngược như server
            if (r?.error === 'toggle_too_fast') setCool(dev, w, Number(r.waitMs) || Number(w.toggleMs) || 0);
            clearHold(dev, w);
            if (r?.error === 'cancelled') cmdClear(dev, w); else cmdSet(dev, w, 'failed', { err: window.ErrText(r?.error || 'network', r?.status), unsent: r?.error === 'server_unreachable' });
            live[lk(dev)] = { ...live[lk(dev)], [w.bind]: prev };
            render();
            if (r?.error === 'cancelled') return toast('Đã huỷ lệnh, thiết bị không thay đổi.');
            if (/^sub_|^widget_locked$|^license_/.test(r?.error || ""))window.PlanUi?.show(r.error);   // lỗi do gói: hộp giải thích + nút "Nâng gói"
            else toast(`Lệnh chưa được gửi, thiết bị không thay đổi. ${window.ErrText(r?.error || "network", r?.status)}`, true);
          }).finally(() => { b.disabled = false; });
        } else {
          toast('Thiết bị này chưa có đường điều khiển nên chưa gửi được lệnh.', true);   // không giả lập thành công
        }
      };
    });
  }

  let loadErr = null;
  let loadRetried = false;
  /* Mở app: hiện ngay danh sách lần trước (khung thẻ; số liệu sống vẫn chờ máy chủ), rồi thay bằng bản mới. Xoá khi đăng xuất. */
  const SNAP = 'plc.dash';
  const SNAP_AGE_MS = 7 * 86400e3;
  const snapOwner = (s) => String(s?.token || '').slice(-24);
  var snapOnly = false;   // đang hiện danh sách lưu sẵn, chưa có bản mới từ máy chủ
  function showSnapshot(s) {
    if (dashboard?.devices?.length) return;
    const c = LS.get(SNAP, null);
    if (!c || c.owner !== snapOwner(s) || Date.now() - c.at > SNAP_AGE_MS || !c.d?.devices?.length) return;
    dashboard = c.d; snapOnly = true;
    render();
    window.IosUI?.ready?.('devices');
  }
  // Lúc khởi động nhiều nơi cùng gọi load(): dùng chung một lần tải vừa bắt đầu
  let loading = null; let loadingAt = 0;
  function load() {
    if (loading && Date.now() - loadingAt < 1000) return loading;
    loadingAt = Date.now();
    const p = loadNow().finally(() => { if (loading === p) loading = null; });
    loading = p;
    return p;
  }
  async function loadNow() {
    const s = session();
    if (!s?.token ) {
      dashboard = { devices: [], layout: { simple: { order: [] } } };
      render();
      window.IosUI?.ready?.('devices');
      return;
    }
    const mode = 'simple';
    showSnapshot(s);
    let r;
    try { r = await api('GET', `/api/v1/ui/dashboard?mode=${mode}`); } catch { r = { ok: false, status: 0, data: { error: 'network' } }; }
    if (!r.ok) {
      // Không im lặng hiện "trống": báo rõ lý do + nút thử lại; thử lại tự động một lần (iOS hay mở app lúc mạng/phiên chưa sẵn sàng).
      loadErr = { code: r.data?.error || `http_${r.status || 0}`, status: r.status || 0 };
      if (!loadRetried) { loadRetried = true; setTimeout(() => { load().catch(() => {}); }, 1500); }
      else window.IosUI?.ready?.('devices');   // đã thử lại vẫn lỗi: mở ra để người dùng thấy lý do + nút thử lại
      // mất mạng: giữ danh sách đã lưu đang hiện; phiên hết hạn / bị từ chối: bỏ
      if (r.status === 401 || r.status === 403) { try { localStorage.removeItem(SNAP); } catch { /* */ } dashboard = null; }
      if (!dashboard?.devices?.length) { dashboard = { devices: [] }; snapOnly = false; }
      render();
      return;
    }
    loadErr = null; loadRetried = false;
    dashboard = r.data; snapOnly = false;
    try { LS.set(SNAP, { owner: snapOwner(s), at: Date.now(), d: r.data }); } catch { /* đầy bộ nhớ: bỏ qua */ }
    window.PlanUi?.update(null, dashboard.plan);
    render();
    window.IosUI?.ready?.('devices');
  }

  const TYPE_VI = { env: 'Môi trường', pump: 'Bơm', switch: 'Công tắc', relay: 'Rơ-le', energy: 'Điện năng', tank: 'Bồn chứa', motor: 'Động cơ', conveyor: 'Băng tải', sensor: 'Cảm biến', valve: 'Van', light: 'Đèn', fan: 'Quạt', di: 'Đầu vào số', do: 'Đầu ra số', inverter: 'Inverter', battery: 'Pin lưu trữ', 'grid-meter': 'Công tơ' };

  /** Nút "Thêm thiết bị": mở form thêm thiết bị RS485 nối vào board Waveshare (board-add.js). Không còn thêm bằng mã QR. */
  function openModal() { window.BoardAdd?.open(currentGw()?.key || ''); }


  /** MQTT: monitor từ d.*; conveyor legacy r[] vẫn đọc được. Type/UI từ dashboard server. */
  function onTelemetry(payload, base) {
    if (!payload || typeof payload !== 'object') return;
    const dd = payload.d || payload.data;   // `data` = tên trong giao thức Dynamic Discovery
    if (dd && typeof dd === 'object') {
      for (const [childId, obj] of Object.entries(dd)) {
        if (obj && typeof obj === 'object') {
          const k = `${base || dashboard?.telemetry?.topicBase || ''}|${childId}`;
          const fresh = { ...obj };
          for (const f of Object.keys(fresh)) {   // vừa gửi lệnh: giữ giá trị người dùng chọn cho tới khi gateway xác nhận (hoặc hết 3,5 giây)
            const h = hold.get(`${k}|${f}`);
            if (!h) continue;
            if (Date.now() > h.until || Number(fresh[f]) === h.v) hold.delete(`${k}|${f}`); else delete fresh[f];
          }
          live[k] = { ...live[k], ...fresh };
          const at = Number(payload.ts) < 1e11 ? Number(payload.ts) * 1000 : Number(payload.ts);   // gói giữ lại (retain) phát lại khi mở trang không phải số mới
          if (!(at > 1.5e12 && Date.now() - at > 5 * 60_000)) window.HistChart?.sample(base || dashboard?.telemetry?.topicBase || '', childId, obj);
        }
      }
      confirmCheck();
    }
    if (Array.isArray(payload.r) && dashboard?.devices) {
      for (const d of dashboard.devices) {
        if (d.type !== 'conveyor') continue;
        const r = payload.r;
        const count = (r[14] || 0) + (r[15] || 0) * 65536;
        live[lk(d)] = {
          ...live[lk(d)],
          count,
          runReq: r[6] || 0,
          runPct: r[8] === 1 ? 100 : 0,
          speed: 0,
        };
      }
    }
    scheduleRender();
  }

  /** Gateway publish <base>/config: server đã upsert → tải lại dashboard (debounce vì ingest ghi DB trước khi UI hỏi). */
  let cfgTimer = null;
  const gwLink = {};   // base gateway → kênh board đang dùng để lên server (board báo trong gói config)
  const LINK_NAME = { wifi: 'Wi-Fi', eth: 'dây mạng', '4g': '4G' };
  const linkName = (base) => LINK_NAME[gwLink[base]] || '';
  function onLink(kind, base) {
    if (gwLink[base] === kind) return;
    gwLink[base] = kind;
    renderGwLine(); renderGwSettings();   // nhãn trên cùng của app.js tự vẽ lại mỗi giây
  }
  function onConfig() {
    clearTimeout(cfgTimer);
    cfgTimer = setTimeout(() => { load().catch(() => {}); }, 1500);
  }

  document.addEventListener('plc-icstyle', () => { lastSig = ''; render(); renderSample(); });   // đổi kiểu/màu/chuyển động: vẽ lại ngay (cả thẻ mẫu ở Cài đặt)
  /** Thẻ mẫu ở Cài đặt → Kiểu hiển thị: đổi kiểu / màu / chuyển động là thấy thay đổi ngay, không cần sang tab Thiết bị. */
  function renderSample() {
    const host = document.getElementById('ic-live'); if (!host) return;
    const d = { id: 'sample', childId: '__sample', type: 'pump', icon: 'pump', title: 'Bơm mẫu', widgets: [
      { id: 's1', kind: 'tank', bind: 'level', label: 'Mức nước', unit: '%', min: 0, max: 100, low: 15, high: 90 },
      { id: 's2', kind: 'gauge', bind: 'flow', label: 'Lưu lượng', unit: 'L/phút', min: 0, max: 100, low: 15, high: 85 },
      { id: 's3', kind: 'toggle', bind: 'run', label: 'Bơm', onText: 'Chạy', offText: 'Dừng', cmd: { key: 'run' } }] };
    live[lk(d)] = { level: 62, flow: 48, run: 1 };
    host.innerHTML = cardHtml(d, true);
  }
  document.addEventListener('DOMContentLoaded', renderSample);

  /** Từ cảnh báo: chuyển sang gateway có cảnh báo, trả phần tử widget của cảm biến (hoặc thẻ gateway nếu không gắn cảm biến). */
  function openPoint(key, child, field) {
    if (!gwList().some((g) => g.key === key)) return null;
    activeGw = key; try { LS.set('activeGw', activeGw); } catch { /* */ }
    lastSig = ''; render();
    document.dispatchEvent(new Event('gw-active-changed'));
    const dev = dashboard.devices.find((d) => gwKey(d) === key && d.childId === child);
    const w = dev?.widgets.find((x) => x.bind === field) || dev?.widgets.find((x) => x.fb === field);
    const host = $('#dev-grid');
    // thẻ chưa dựng (còn ở dưới): dựng tới khi có
    for (const h of dev ? [window.__indCtl, host] : []) while (h?.__grow && !h.querySelector(`.dev-card[data-id="${dev.id}"]`) && h.__grow()) { /* */ }
    const cards = dev ? [window.__indCtl, host].map((h) => h?.querySelector(`.dev-card[data-id="${dev.id}"]`)).filter(Boolean) : [];
    const hit = w && cards.map((c) => c.querySelector(`.dw[data-wid="${w.id}"]`)).find(Boolean);
    // giao diện giải pháp: số liệu nằm trong sơ đồ, widget / lưới có thể không hiện → cuộn tới phần đang hiện
    return [hit, ...cards, host].find((el) => el?.getClientRects().length) || host;
  }

  window.DevicesUi = { fbName, load, onConfig, onTelemetry, onAck, openModal, openPoint, getDashboard: () => dashboard, catchUp, snapshotShown: () => snapOnly, render: () => render(), refresh: () => scheduleRender(),
    activeBase: () => currentGw()?.base || '', activeName: () => currentGw()?.name || currentGw()?.device || '',
    activeKey: () => currentGw()?.key || '', activeShared: () => Boolean(currentGw()?.shared), activeOwnKey: () => { const g = currentGw(); return g?.site && !g.shared ? `${g.site}/${g.device}` : ''; }, activeLink: () => linkName(currentGw()?.base), onLink };   // topic gốc gw/<mqttId> của tab gateway đang chọn

  document.addEventListener('DOMContentLoaded', () => {
    $('#dev-add')?.addEventListener('click', openModal);
    document.addEventListener('click', (e) => { const b = e.target.closest?.('.dev-set'); if (b) window.BoardAdd?.open(b.dataset.setGw, b.dataset.set); });   // uỷ quyền: thẻ được vá / dựng lại liên tục
    load();
  });
}());
