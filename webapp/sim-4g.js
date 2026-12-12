'use strict';
/*
 * Data mạng & gói cước 4G (Cài đặt gateway → Data mạng). CHỈ board Waveshare.
 *   - Byte qua 4G / dây / Wi-Fi theo ngày do board đo, gửi 15 phút một lần (cloud/app/src/netUsage.js, docs/NET-USAGE.md).
 *   - Còn lại / gói cước chỉ cho 4G (Wi-Fi / dây không giới hạn data).
 * Server chỉ chuyển tiếp (cloud/app/src/simRelay.js): webapp quyết định gửi lệnh AT / SMS gì, đọc kết quả, tính data đã dùng, gói cước và cảnh báo.
 *   - 4G đã dùng = byte board đếm theo NGÀY (đã gồm tiêu đề gói ước lượng; firmware cũ: × OVERHEAD); có tin nhà mạng báo còn lại thì lấy theo đó.
 *   - Gói cước (hạn mức, chu kỳ, giá, hạn dùng) do chủ trạm nhập, lưu ở kho JSON của gateway trên server.
 *   - Nội dung tin nhắn của nhà mạng (SMS 191) KHÔNG hiển thị trên webapp; chỉ hiển thị thông tin lấy từ lệnh AT (tín hiệu, SIM, IP) và bộ đếm byte của board.
 * Webapp KHÔNG gửi lệnh AT / SMS xuống modem (đọc modem làm đứt đường 4G vài chục giây, ảnh hưởng điều khiển và giám sát): chỉ hiện thông tin board tự báo.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api } = S;
  const sec = document.getElementById('sim-sec'); const body = document.getElementById('sim-body'); const msgEl = document.getElementById('sim-msg');
  if (!sec || !body) return;
  S.addErrors({
    too_soon: 'Vừa gửi lệnh cho gateway này — chờ vài chục giây rồi thử lại.',
    not_mcu: 'Chỉ board Waveshare có modem 4G.',
    bad_cmds: 'Lệnh không hợp lệ.', bad_sms: 'Tin nhắn không hợp lệ.', too_large: 'Dữ liệu quá lớn.',
  });
  const esc = (t) => S.escHtml(String(t ?? ''));
  const msg = (t, bad) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = bad ? 'var(--bad,#c33)' : ''; } };
  const DAY = 86_400_000;
  const OVERHEAD = 1.1;            // firmware cũ chỉ đếm byte trong luồng TLS: cộng ~10% tiêu đề TCP/IP + modem (bản mới đã tính sẵn)

  const css = document.createElement('style');
  css.textContent = `
    .sim-card{border-top:1px solid var(--line,#333);padding:12px 0}
    .sim-bar{height:12px;border-radius:7px;background:rgba(127,127,127,.25);overflow:hidden;margin:8px 0 4px}
    .sim-bar i{display:block;height:100%;border-radius:7px;background:#3b82f6}.sim-bar.warn i{background:#f59e0b}.sim-bar.bad i{background:#e5484d}
    .sim-row{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:14px}
    .sim-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:8px 0}
    .sim-grid div{border:1px solid var(--line,#444);border-radius:10px;padding:8px}.sim-grid b{display:block;font-size:18px}.sim-grid small{opacity:.7}
    .sim-net{width:100%;border-collapse:collapse;font-size:13px;margin:8px 0}.sim-net th,.sim-net td{border-bottom:1px solid var(--line,#444);padding:5px 4px;text-align:right;font-weight:400}
    .sim-net th:first-child{text-align:left}.sim-net td small{display:block;opacity:.65;font-size:11px}
    .sim-days{display:flex;align-items:flex-end;gap:2px;height:46px;margin:8px 0 2px}.sim-days i{flex:1;background:#3b82f6;border-radius:2px 2px 0 0;min-height:2px}
    .sim-warn{border:1px solid #f59e0b;border-radius:10px;padding:8px;margin:8px 0;color:#d97706}.sim-warn.bad{border-color:#e5484d;color:#e5484d}
    .sim-topup{border:1px solid var(--line,#444);border-radius:12px;padding:10px;margin:10px 0}.sim-topup.urgent{border-color:#e5484d}
    .sim-use{border:1px solid var(--line,#444);border-radius:14px;padding:12px;margin:10px 0}
    .sim-use .sim-big{font-size:24px;font-weight:700}.sim-use .sim-bar{position:relative;overflow:visible}
    .sim-use .sim-bar u{position:absolute;top:-4px;bottom:-4px;width:2px;margin-left:-1px;background:currentColor;opacity:.75}
    .sim-pace{display:inline-block;border-radius:999px;padding:4px 10px;font-size:13px;font-weight:600;margin:6px 0}
    .sim-pace.ok{background:#22c55e26;color:#16a34a}.sim-pace.warn{background:#f59e0b26;color:#d97706}.sim-pace.bad{background:#e5484d26;color:#e5484d}
    .sim-chart{width:100%;height:auto;display:block;margin:6px 0 2px;overflow:visible}.sim-chart text{font-size:10px;fill:currentColor;opacity:.65}
    .sim-chart .grid{stroke:currentColor;opacity:.15}.sim-chart .even{stroke:currentColor;opacity:.5;stroke-dasharray:5 4;fill:none}
    .sim-card .btns{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
    .sim-card form label{display:block;font-size:13px;margin:6px 0 2px;opacity:.8}.sim-card form input{width:100%;box-sizing:border-box}`;
  document.head.appendChild(css);

  const mb = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n > 0 && n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 10485760 && n > 0 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1048576)} MB`);
  const when = (ts) => (ts ? new Date(ts).toLocaleString('vi-VN') : '—');
  const vnDayN = (ms) => Math.floor((ms + 7 * 3_600_000) / DAY);                  // số ngày VN kể từ 1970 (khớp bộ đếm của board)
  const dayStr = (n) => new Date(n * DAY).toISOString().slice(0, 10);
  const dmy = (s) => (s ? s.split('-').reverse().join('/') : '—');

  /** Chu kỳ cước chứa hôm nay: số ngày bắt đầu / kết thúc (ngày chu kỳ > số ngày của tháng thì lấy ngày cuối tháng). */
  function cycleOf(cycleDay, now = Date.now()) {
    const d = Math.min(31, Math.max(1, Number(cycleDay) || 1));
    const t = new Date(now + 7 * 3_600_000);
    const at = (y, m) => Math.floor(Date.UTC(y, m, Math.min(d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate())) / DAY);
    let y = t.getUTCFullYear(); let m = t.getUTCMonth();
    const today = vnDayN(now);
    let start = at(y, m);
    if (start > today) { m -= 1; if (m < 0) { m = 11; y -= 1; } start = at(y, m); }
    let ny = y; let nm = m + 1; if (nm > 11) { nm = 0; ny += 1; }
    return { start, end: at(ny, nm), today };
  }

  // ---- đọc kết quả board gửi về
  const latest = (results, pick) => { for (const r of results) { const v = r.body && pick(r.body); if (v) return { ts: r.ts, v }; } return null; };
  function parseAt(r) {
    const info = {};
    for (const [cmd, textRaw] of Array.isArray(r) ? r : []) {
      const text = String(textRaw || ''); const c = String(cmd || '').toUpperCase(); let m;
      if (c.startsWith('AT+CSQ') && (m = /\+CSQ:\s*(\d+)/.exec(text))) { const q = Number(m[1]); if (q >= 0 && q <= 31) { info.csq = q; } }
      else if (c.startsWith('AT+SYSINFO') && (m = /\+SYSINFO:\s*(?:(\d+)\s*,\s*)?([A-Za-z0-9 _+-]{1,20})/.exec(text))) { info.net = m[2].trim(); info.lte = /LTE/i.test(info.net) && m[1] !== '0'; }
      else if (c.startsWith('AT+ICCID') && (m = /(\d{15,22})/.exec(text))) info.iccid = m[1];
      else if (c.startsWith('AT+CNUM') && (m = /,\s*"(\+?\d{8,15})"/.exec(text))) info.num = m[1];
      else if (c.startsWith('AT+CIP') && (m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text))) info.ip = m[1];
    }
    return info;
  }
  function simInfo(results) {
    // mới nhất trước: trường nào chưa có thì lấy ở gói cũ hơn
    const out = {}; let ts = 0;
    for (const r of results) {
      const b = r.body; if (!b) continue;
      const i = { ...(b.info || {}), ...parseAt(b.r) };
      for (const k of Object.keys(i)) if (i[k] !== '' && i[k] != null && out[k] == null) out[k] = i[k];
      ts = Math.max(ts, r.ts);
    }
    return Object.keys(out).length ? { ...out, ts } : null;
  }

  const dayOfTs = (t) => Math.floor((t + 7 * 3_600_000) / DAY);
  const countedFrom = (days, from) => (Array.isArray(days) ? days : []).filter((e) => Array.isArray(e) && e[0] >= from).reduce((a, e) => a + e[1], 0);

  /** Tin trả lời KTTK có thể liệt kê NHIỀU gói: "476MB (ST5K) … đến 00h00 ngày 10-12-2026. 920MB (12KIDMAX30) … ngày 04-01-2027." */
  function packsOf(reply) {
    const unit = { GB: 1073741824, MB: 1048576, KB: 1024 };
    const bytes = (n, u) => Number(n.replace(',', '.')) * unit[u.toUpperCase()];
    const text = String(reply || '');
    const out = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(GB|MB|KB)\s*\(([^)]{1,30})\)[^\n]*?(\d{2})-(\d{2})-(\d{4})/gi)]
      .map((m) => ({ remain: bytes(m[1], m[2]), name: m[3].trim(), until: `${m[6]}-${m[5]}-${m[4]}`, end: Date.parse(`${m[6]}-${m[5]}-${m[4]}T00:00:00+07:00`) }));
    if (out.length) return out;
    const one = /(\d+(?:[.,]\d+)?)\s*(GB|MB|KB)/i.exec(text);
    return one ? [{ remain: bytes(one[1], one[2]), name: '', until: '', end: 0 }] : [];
  }
  /** Gói chính trong tin: trùng tên gói chủ trạm nhập; không có thì gói hạn xa nhất. */
  function mainPack(packs, plan) {
    const norm = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const want = norm(plan?.planName);
    return packs.find((x) => want && norm(x.name) && (norm(x.name).includes(want) || want.includes(norm(x.name)))) || [...packs].sort((a, b) => b.end - a.end)[0] || null;
  }

  /** Board đo THẤP hơn nhà mạng tính (không thấy gói gửi lại, lưu lượng riêng của modem; mất phần đếm khi khởi động lại): hai lần nhà mạng
   *  báo trong cùng một đợt của gói (cùng tên, số còn lại không tăng) cho tỷ lệ thật = nhà mạng đã trừ ÷ board đo thêm. Chênh dưới CAL_MIN_MB
   *  thì chưa đủ tin (tin báo làm tròn MB). Hệ số là của board + SIM nên GIỮ qua chu kỳ cước: đợt mới chưa đủ số thì lấy đợt trước.
   *  Chỉ xét lần báo còn nằm trong số ngày server trả về (NET_DAYS), thiếu ngày thì board bị tính hụt → hệ số phồng lên. */
  const CAL_MIN_MB = 10; const CAL_MAX = 3; const NET_DAYS = 62;
  function calibrate(history, plan, net, now) {
    const oldest = dayOfTs(now) - NET_DAYS + 1;
    const list = (history || []).filter((r) => dayOfTs(r.ts) >= oldest).sort((x, y) => x.ts - y.ts)
      .map((r) => ({ ...r, pk: mainPack(packsOf(r.reply), plan) })).filter((r) => r.pk);
    const all = new Map(days4g(net));
    const snap = (r, d) => (Array.isArray(r.days) ? r.days : []).find((e) => e[0] === d)?.[1] || 0;   // bộ đếm của board đúng lúc báo
    for (let end = list.length - 1; end > 0;) {
      const b = list[end]; let i = end;
      while (i > 0 && list[i - 1].pk.name === b.pk.name && list[i - 1].pk.remain >= list[i].pk.remain) i -= 1;   // lùi tới khi đổi gói / nạp thêm
      const a = list[i]; end = i - 1;
      if (a === b) continue;
      const dayA = dayOfTs(a.ts); const dayB = dayOfTs(b.ts);
      const va = snap(a, dayA); const vb = snap(b, dayB);
      let board = vb - va;
      if (dayB > dayA) {
        board = Math.max(0, (all.get(dayA) || 0) - va) + vb;
        for (let d = dayA + 1; d < dayB; d += 1) board += all.get(d) || 0;
      }
      const carrier = a.pk.remain - b.pk.remain;
      if (carrier >= CAL_MIN_MB * 1048576 && board >= 1048576) return { factor: Math.min(CAL_MAX, Math.max(1, carrier / board)), carrier, board, from: a.ts, to: b.ts };
    }
    return null;
  }

  /** Data đã dùng trong chu kỳ. Mốc đo = hạn mức trừ số nhà mạng báo còn lại (trả lời KTTK) + byte board đếm thêm từ mốc đó;
   *  chưa có mốc thì chỉ ước tính từ byte board đếm. */
  const days4g = (net) => (net?.days || []).filter((x) => x['4g']).map((x) => [x.d, x['4g'][0] + x['4g'][1]]);

  function usageOf(results, plan, chk, net, now = Date.now()) {
    const fromNet = days4g(net);
    const rep = latest(results, (b) => Array.isArray(b.days) && b);
    const m = fromNet.length ? { ts: net.updatedAt, v: fromNet } : rep ? { ts: rep.ts, v: rep.v.days } : null;
    const OH = fromNet.length || rep?.v.ip ? 1 : OVERHEAD;
    const days = (m ? m.v : []).filter((e) => Array.isArray(e) && e.length === 2).map(([d, b]) => ({ d, b }));
    const cy = cycleOf(plan?.cycleDay || 1, now);
    const counted = countedFrom(m?.v, cy.start);
    const cal = calibrate(chk?.history, plan, net, now);
    const scale = OH * (cal?.factor || 1);   // byte board đếm → byte nhà mạng tính
    const quota = plan?.quotaMb > 0 ? plan.quotaMb * 1048576 : 0;
    const anchors = [];
    const last = chk?.last;
    if (quota && last && dayOfTs(last.ts) >= cy.start) {
      const pk = mainPack(packsOf(last.reply), plan);
      if (pk && pk.remain <= quota) anchors.push({ at: last.ts, used: quota - pk.remain, counted: countedFrom(last.days, cy.start), src: 'carrier' });
    }
    const a = anchors.sort((x, y) => y.at - x.at)[0] || null;
    if (!m && !a) return null;
    const used = a ? a.used + Math.max(0, counted - a.counted) * scale : counted * scale;
    // byte board đếm thêm KỂ TỪ lần nhà mạng báo (không phụ thuộc hạn mức / chu kỳ): trừ vào số "còn lại" nhà mạng báo
    let since = null;
    if (m && last && Array.isArray(last.days) && last.days.length) {
      const day = dayOfTs(last.ts);
      since = Math.max(0, countedFrom(m.v, day) - (last.days.find((e) => e[0] === day)?.[1] || 0)) * scale;
    }
    const cycleDays = Math.max(1, cy.end - cy.start); const elapsed = Math.min(cycleDays, Math.max(0.25, now / DAY - (cy.start - 7 / 24)));
    const recent = days.filter((x) => x.d > cy.today - 7);
    const avg = a || !recent.length ? used / elapsed : (recent.reduce((s2, x) => s2 + x.b, 0) * scale) / Math.min(7, recent.length);
    const daysLeft = Math.max(0, cy.end - cy.today);
    return {
      ts: m ? m.ts : a.at, cy, cycleDays, elapsed, daysLeft, used, quota, left: quota ? Math.max(0, quota - used) : null, pct: quota ? Math.round((used * 100) / quota) : null,
      avg, projected: used + avg * Math.max(0, cycleDays - elapsed), runOut: quota && avg > 0 ? Math.floor((quota - used) / avg) : null,
      src: a?.src || 'board', at: a?.at || 0, anchor: a, cal, since,
      days: days.filter((x) => x.d > cy.today - 14).map((x) => ({ d: x.d, b: x.b * scale })), counted, allDays: days, factor: scale,
    };
  }
  const times = (f) => f.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
  const calText = (u) => `× ${times(u.cal.factor)} (từ ${when(u.cal.from)} đến ${when(u.cal.to)} nhà mạng trừ ${mb(u.cal.carrier)}, board đo ${mb(u.cal.board)})`;
  const srcText = (u) => (u.src !== 'carrier' ? (u.cal ? `Ước tính từ byte board đếm ${calText(u)}. Bấm “Kiểm tra data với nhà mạng” để lấy số của nhà mạng.` : 'Ước tính từ byte board đếm, THƯỜNG THẤP hơn nhà mạng tính (TCP/IP do modem xử lý nên không đo trực tiếp được). Bấm “Kiểm tra data với nhà mạng” để chỉnh theo số của nhà mạng.')
    : !u.cal ? `Theo số nhà mạng báo lúc ${when(u.at)}, cộng phần board đếm thêm (phần này thường thấp hơn thực tế).`
      : `Theo số nhà mạng báo lúc ${when(u.at)}, cộng phần board đếm thêm ${calText(u)}.`);

  // ---- giao diện
  const state = new Map();   // gw → { results, store, name, mcu }

  function signal(i) {
    if (!i) return '<span class="muted">Chưa có thông tin SIM — board tự báo khi nối cloud và mỗi ngày một lần.</span>';
    const bars = i.csq == null ? '' : i.csq >= 20 ? 'tốt' : i.csq >= 12 ? 'khá' : i.csq >= 5 ? 'yếu' : 'rất yếu';
    return `<div class="sim-grid">
      <div><small>Mạng</small><b>${esc(i.net || '—')}</b><small>${i.lte === false ? 'không phải 4G' : ''}</small></div>
      <div><small>Sóng</small><b>${i.csq == null ? '—' : `${i.csq * 2 - 113} dBm`}</b><small>${bars}</small></div>
      <div><small>Số thuê bao</small><b style="font-size:15px">${esc(i.num || '—')}</b><small>ICCID ${esc(i.iccid || '—')}</small></div>
    </div><div class="muted" style="font-size:12px">Cập nhật ${esc(when(i.ts))}</div>`;
  }

  /** Biểu đồ cộng dồn trong chu kỳ: đường nét đứt = chia đều hạn mức theo ngày; đường màu = đã dùng thực; nét chấm = dự kiến tới cuối chu kỳ. */
  function paceChart(u, color) {
    const W = 320; const H = 130; const top = Math.max(u.quota, u.used, 1);
    const x = (d) => ((Math.min(u.cycleDays, d) / u.cycleDays) * W).toFixed(1);
    const y = (v) => (H - (Math.min(top, v) / top) * H).toFixed(1);
    // các điểm đã biết: đầu chu kỳ, từng ngày board đếm (khi chưa có mốc đo), mốc đo, hiện tại
    const pts = [[0, 0]];
    if (!u.anchor) { let sum = 0; for (const d of u.allDays.filter((z) => z.d >= u.cy.start && z.d < u.cy.today)) { sum += d.b * u.factor; pts.push([d.d - u.cy.start + 1, sum]); } }
    else { const at = u.anchor.at / DAY - (u.cy.start - 7 / 24); if (at > 0 && at < u.elapsed) pts.push([at, u.anchor.used]); }
    pts.push([u.elapsed, u.used]);
    const line = pts.map(([d, v]) => `${x(d)},${y(v)}`).join(' ');
    const end = Math.min(top, u.projected);
    const anchorX = Number(x(u.elapsed));
    return `<svg class="sim-chart" viewBox="0 -12 ${W} ${H + 28}" role="img" aria-label="Data đã dùng cộng dồn so với mức chia đều">
      <line class="grid" x1="0" y1="0" x2="${W}" y2="0"/><line class="grid" x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}"/><line class="grid" x1="0" y1="${H}" x2="${W}" y2="${H}"/>
      <line class="even" x1="0" y1="${H}" x2="${W}" y2="${y(u.quota)}"/>
      <polygon points="0,${H} ${line} ${x(u.elapsed)},${H}" fill="${color}" opacity=".18"/>
      <polyline points="${line}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/>
      <line x1="${x(u.elapsed)}" y1="${y(u.used)}" x2="${W}" y2="${y(end)}" stroke="${color}" stroke-width="2" stroke-dasharray="2 4"/>
      <line class="grid" x1="${x(u.elapsed)}" y1="0" x2="${x(u.elapsed)}" y2="${H}"/>
      <circle cx="${x(u.elapsed)}" cy="${y(u.used)}" r="4" fill="${color}"/>
      <text x="0" y="-4">${mb(top)}</text><text x="${W}" y="-4" text-anchor="end">- - - chia đều hạn mức</text>
      <text x="0" y="${H + 13}">${esc(dmy(dayStr(u.cy.start)).slice(0, 5))}</text><text x="${Math.min(W - 70, Math.max(70, anchorX))}" y="${H + 13}" text-anchor="middle">hôm nay</text><text x="${W}" y="${H + 13}" text-anchor="end">${esc(dmy(dayStr(u.cy.end - 1)).slice(0, 5))}</text>
    </svg>`;
  }

  /** TÓM TẮT đầu trang (kiểu trang usage): đã dùng / tổng, còn lại, trên hay dưới mức chia đều, biểu đồ cộng dồn.
   *  Chỉ hiện con số; nội dung tin nhắn nhà mạng nằm ở khung kiểm tra. */
  function summaryHtml(results, u, plan) {
    const boot = latest(results, (b) => (b.tx != null || b.rx != null) && b);
    const box = (t) => `<div class="sim-warn" style="color:inherit;border-color:var(--line,#555)">${t}</div>`;
    if (!u) return box('Chưa có số liệu data 4G. Board tự báo khi nối cloud, rồi 15 phút một lần.');
    const dayN = Math.min(u.cycleDays, Math.max(1, u.cy.today - u.cy.start + 1));
    const reset = `Ngày ${dayN} / ${u.cycleDays} · đặt lại sau ${u.daysLeft} ngày (${esc(dmy(dayStr(u.cy.end)))})`;
    if (!u.quota) return `<div class="sim-use"><div class="sim-big">Đã dùng ${mb(u.used)}</div><div class="muted">${reset}</div>${box('Nhập “Hạn mức data” ở mục <b>Gói cước</b> để xem còn lại và so với mức trung bình.')}</div>`;
    const even = (u.quota * u.elapsed) / u.cycleDays; const diff = u.used - even;
    const cls = u.used >= u.quota ? 'bad' : diff > u.quota * 0.1 ? 'bad' : diff > 0 ? 'warn' : 'ok';
    const color = { ok: '#3b82f6', warn: '#f59e0b', bad: '#e5484d' }[cls];
    const verdict = u.used >= u.quota ? 'Đã hết hạn mức' : `${diff > 0 ? '▲ Cao hơn' : '▼ Thấp hơn'} mức trung bình ${mb(Math.abs(diff))}`;
    return `<div class="sim-use">
      <div class="sim-row"><span><span class="sim-big">${mb(u.used)}</span> / ${mb(u.quota)}</span><span>Còn lại <b>${mb(u.left)}</b></span></div>
      <div class="sim-bar" title="Vạch đứng: mức chia đều tới hôm nay"><i style="width:${Math.min(100, u.pct)}%;background:${color}"></i><u style="left:${Math.min(100, (even * 100) / u.quota).toFixed(1)}%"></u></div>
      <div class="sim-row muted" style="font-size:12px"><span>Đã dùng ${u.pct}%</span><span>${reset}</span></div>
      <div class="sim-pace ${cls}">${verdict}</div>
      ${paceChart(u, color)}
      <div class="sim-grid">
        <div><small>Nên dùng tối đa</small><b>${mb((u.left || 0) / Math.max(1, u.daysLeft))}</b><small>mỗi ngày, tới hết chu kỳ</small></div>
        <div><small>Đang dùng trung bình</small><b>${mb(u.avg)}</b><small>mỗi ngày</small></div>
        <div><small>Dự kiến cuối chu kỳ</small><b>${mb(u.projected)}</b><small>${u.projected > u.quota ? 'vượt hạn mức' : 'trong hạn mức'}</small></div>
      </div>
      <div class="muted" style="font-size:12px">${esc(srcText(u))}${boot ? ` Từ lúc board khởi động: ↑ ${mb(boot.v.tx || 0)} ↓ ${mb(boot.v.rx || 0)}.` : ''}</div>
    </div>`;
  }

  function usageHtml(u, plan) {
    if (!u) return '<p class="muted">Chưa có số liệu data: board gửi bộ đếm khi nối cloud, rồi 15 phút một lần.</p>';
    const pct = u.pct == null ? null : Math.min(100, u.pct);
    const cls = u.pct == null ? '' : u.pct >= 100 ? 'bad' : u.pct >= 80 ? 'warn' : '';
    const max = Math.max(1, ...u.days.map((x) => x.b));
    const warn = u.pct != null && u.pct >= 100 ? '<div class="sim-warn bad"><b>Đã dùng hết hạn mức data.</b> Nạp thêm hoặc đổi gói, nếu không gateway sẽ mất kết nối 4G.</div>'
      : u.pct != null && u.pct >= 80 ? `<div class="sim-warn"><b>Đã dùng ${u.pct}% hạn mức.</b> Còn ${u.daysLeft} ngày đến hết chu kỳ${u.runOut != null && u.runOut < u.daysLeft ? `; theo mức dùng hiện tại sẽ hết sau khoảng ${Math.max(0, u.runOut)} ngày` : ''}.</div>` : '';
    const exp = plan?.expiresOn ? (() => { const d = Math.ceil((Date.parse(`${plan.expiresOn}T00:00:00+07:00`) - Date.now()) / DAY); return d <= 3 ? `<div class="sim-warn${d < 0 ? ' bad' : ''}">Gói ${d < 0 ? 'đã hết hạn' : `hết hạn sau ${d} ngày`} (${esc(dmy(plan.expiresOn))}) — gia hạn để không mất 4G.</div>` : ''; })() : '';
    return `${warn}${exp}
      <div class="sim-row"><b>${mb(u.used)}${u.quota ? ` / ${mb(u.quota)}` : ''}</b><span>${u.pct == null ? 'chưa nhập hạn mức' : `${u.pct}%`}</span></div>
      ${pct == null ? '' : `<div class="sim-bar ${cls}"><i style="width:${pct}%"></i></div>`}
      <div class="sim-grid">
        <div><small>Còn lại</small><b>${u.left == null ? '—' : mb(u.left)}</b></div>
        <div><small>Chu kỳ</small><b style="font-size:15px">${esc(dmy(dayStr(u.cy.start)))} → ${esc(dmy(dayStr(u.cy.end)))}</b><small>còn ${u.daysLeft} ngày</small></div>
        <div><small>Trung bình / ngày</small><b>${mb(u.avg)}</b></div>
        <div><small>Dự kiến hết chu kỳ</small><b>${mb(u.projected)}</b><small>${u.quota ? (u.projected > u.quota ? 'vượt hạn mức' : 'trong hạn mức') : ''}</small></div>
      </div>
      <div class="sim-days" title="Data mỗi ngày, 14 ngày gần nhất">${u.days.map((x) => `<i style="height:${Math.max(4, Math.round((x.b * 100) / max))}%" title="${esc(dmy(dayStr(x.d)))}: ${mb(x.b)}"></i>`).join('')}</div>
      <div class="muted" style="font-size:12px">${esc(srcText(u))} Số liệu tới ${esc(when(u.ts))}.</div>`;
  }

  /** Từng gói trong tin trả lời lần kiểm tra gần nhất. Board KHÔNG tự hỏi SMS (đứt 4G 1–2 phút): chỉ khi người dùng bấm. */
  function checkHtml(gw, chk, u, plan) {
    const btn = `<div class="btns"><button type="button" class="fit primary" data-check="${esc(gw)}"${checking.has(gw) ? " disabled" : ""}>${checking.has(gw) ? "Đang kiểm tra…" : "Kiểm tra data với nhà mạng"}</button></div>
      <p class="muted" style="font-size:12px;margin:0">Gateway mất kết nối 4G khoảng 1–2 phút khi kiểm tra. Gateway không tự kiểm tra: số này chỉ cập nhật khi bạn bấm.</p>`;
    const last = chk?.last;
    if (!last) return `<div class="sim-topup"><b>Nhà mạng báo</b><p class="muted" style="margin:6px 0">Chưa kiểm tra lần nào.</p>${btn}</div>`;
    // gói chính: còn lại = số nhà mạng báo trừ phần board đếm thêm từ lúc đó (các gói khác giữ số nhà mạng: không biết data trừ vào gói nào)
    const packs = packsOf(last.reply); const main = mainPack(packs, plan);
    const rows = packs.map((x) => {
      const spent = x === main && u?.since ? u.since : 0;
      return `<div class="sim-row"><span>${esc(x.name || 'Data')}: còn <b>${spent ? '≈ ' : ''}${mb(Math.max(0, x.remain - spent))}</b></span><span class="muted">${!x.until ? '' : x.end <= Date.now() ? 'đã hết hạn' : `đến ${esc(dmy(x.until))}`}</span></div>${
        spent ? `<div class="muted" style="font-size:12px">Nhà mạng báo ${mb(x.remain)}, trừ ${mb(spent)} board đếm thêm từ lúc đó.</div>` : ''}`;
    }).join('');
    return `<div class="sim-topup"><b>Nhà mạng báo lúc ${esc(when(last.ts))}</b>
      ${rows || '<p class="muted" style="margin:6px 0">Không đọc được số trong tin nhắn.</p>'}
      <details style="margin:6px 0"><summary>Tin nhắn nhà mạng (nguyên văn)</summary><pre style="white-space:pre-wrap;font-size:12px;margin:6px 0">${esc(last.reply)}</pre></details>${btn}</div>`;
  }
  const checking = new Set();

  const vnd = (n) => `${Number(n).toLocaleString('vi-VN')} đ`;
  const phoneFmt = (s) => String(s || '').replace(/^(\d{4})(\d{3})(\d+)$/, '$1 $2 $3');

  /** NẠP TIỀN / GIA HẠN: gom đủ thông tin để người dùng nạp đúng số, đúng gói. Hệ thống KHÔNG thanh toán hộ: nạp ở ứng dụng / trang của nhà mạng. */
  function topupHtml(gw, plan, info) {
    const p = plan || {};
    const phone = p.phone || info?.num || '';
    const exp = p.expiresOn ? Math.ceil((Date.parse(`${p.expiresOn}T00:00:00+07:00`) - Date.now()) / DAY) : null;
    const expTxt = exp == null ? '—' : exp < 0 ? `đã hết hạn ${-exp} ngày` : exp === 0 ? 'hết hạn hôm nay' : `còn ${exp} ngày`;
    const urgent = exp != null && exp <= 3;
    if (!phone && !p.planName && !p.priceVnd) {
      return '<div class="sim-topup"><b>Nạp tiền / gia hạn</b><p class="muted" style="margin:6px 0 0">Nhập <b>số điện thoại của SIM</b> và thông tin gói ở mục “Gói cước” bên dưới để xem đủ thông tin cần khi nạp tiền.</p></div>';
    }
    const url = /^https:\/\//i.test(p.topupUrl || '') ? p.topupUrl : '';
    return `<div class="sim-topup${urgent ? ' urgent' : ''}"><b>Nạp tiền / gia hạn</b>
      <div class="sim-grid">
        <div><small>Số điện thoại cần nạp</small><b style="font-size:20px;letter-spacing:.5px">${esc(phoneFmt(phone) || '—')}</b>${phone ? `<small><a href="#" data-copy="${esc(phone)}">Sao chép số</a></small>` : '<small>chưa nhập</small>'}</div>
        <div><small>Nhà mạng / gói</small><b style="font-size:15px">${esc(p.carrier || '—')}${p.planName ? ` · ${esc(p.planName)}` : ''}</b><small>${p.quotaMb ? `${mb(p.quotaMb * 1048576)} mỗi chu kỳ` : ''}</small></div>
        <div><small>Giá gói</small><b>${p.priceVnd ? vnd(p.priceVnd) : '—'}</b><small>${p.cycleDay ? `chu kỳ ngày ${esc(p.cycleDay)} hằng tháng` : ''}</small></div>
        <div><small>Hạn gói / SIM</small><b style="font-size:15px">${p.expiresOn ? esc(dmy(p.expiresOn)) : '—'}</b><small>${esc(expTxt)}</small></div>
      </div>
      ${urgent ? `<div class="sim-warn${exp < 0 ? ' bad' : ''}">Gói ${exp < 0 ? 'đã hết hạn' : 'sắp hết hạn'} — nạp / gia hạn để gateway không mất kết nối 4G.</div>` : ''}
      <div class="btns">${url ? `<a class="fit primary" style="padding:8px 14px;border-radius:10px;text-decoration:none" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Mở trang nạp tiền của nhà mạng</a>` : ''}</div>
      <p class="muted" style="font-size:12px;margin:0">Nạp tiền bằng ứng dụng / trang chính thức của nhà mạng hoặc điểm giao dịch, cho đúng số trên. Hệ thống không thanh toán hộ và không giữ thông tin thẻ.${url ? '' : ' Có thể nhập “Liên kết nạp tiền” ở mục Gói cước để có nút mở nhanh.'}</p>
    </div>`;
  }

  function planForm(gw, plan) {
    const p = plan || {};
    return `<details style="margin-top:8px"${p.quotaMb ? '' : ' open'}><summary>Gói cước${p.quotaMb ? '' : ' — nhập hạn mức để xem % đã dùng'}</summary>
      <form data-plan="${esc(gw)}">
        <label>Số điện thoại của SIM (số cần nạp tiền)</label><input name="phone" type="tel" inputmode="tel" maxlength="14" placeholder="09xx xxx xxx" value="${esc(p.phone || '')}">
        <label>Nhà mạng</label><input name="carrier" maxlength="30" value="${esc(p.carrier || 'Viettel')}">
        <label>Tên gói</label><input name="planName" maxlength="60" value="${esc(p.planName || '')}">
        <label>Hạn mức data mỗi chu kỳ (MB)</label><input name="quotaMb" type="number" min="1" inputmode="numeric" value="${esc(p.quotaMb || '')}">
        <label>Ngày bắt đầu chu kỳ (1–31)</label><input name="cycleDay" type="number" min="1" max="31" inputmode="numeric" value="${esc(p.cycleDay || 1)}">
        <label>Giá gói (đồng)</label><input name="priceVnd" type="number" min="0" inputmode="numeric" value="${esc(p.priceVnd || '')}">
        <label>Hạn dùng của gói / SIM</label><input name="expiresOn" type="date" value="${esc(p.expiresOn || '')}">
        <label>Liên kết nạp tiền của nhà mạng (tuỳ chọn, https://…)</label><input name="topupUrl" type="url" inputmode="url" maxlength="200" placeholder="https://" value="${esc(p.topupUrl || '')}">
        <label>Ghi chú</label><input name="note" maxlength="200" value="${esc(p.note || '')}">
        <div class="btns"><button type="submit" class="primary fit">Lưu gói cước</button></div>
      </form>
      <p class="muted" style="font-size:12px">Nạp tiền / gia hạn gói: dùng ứng dụng hoặc điểm giao dịch của nhà mạng. Hệ thống chỉ theo dõi, không nạp tiền hộ.</p>
    </details>`;
  }

  const LINKS = [['4g', '4G'], ['eth', 'Dây mạng'], ['wifi', 'Wi-Fi']];
  const sumOf = (days, k, i) => days.reduce((a, x) => a + (x[k]?.[i] || 0), 0);

  /** Byte qua từng đường mạng: hôm nay · hôm qua · chu kỳ này, và bảng theo ngày. */
  function netHtml(net, plan, now = Date.now()) {
    const days = net?.days || [];
    if (!days.length) return '<div class="sim-topup"><b>Dung lượng theo đường mạng</b><p class="muted" style="margin:6px 0 0">Chưa có số liệu. Board cần firmware mới (mcu-0.6.8 trở lên) và gửi 15 phút một lần.</p></div>';
    const cy = cycleOf(plan?.cycleDay || 1, now);
    const first4g = days.find((x) => x['4g'])?.d;
    const partial = first4g > cy.start ? ` Số 4G mới đo từ ${esc(dmy(dayStr(first4g)))} nên cột “Chu kỳ này” còn thiếu các ngày trước đó.` : '';
    const cols = [['Hôm nay', days.filter((x) => x.d === cy.today)], ['Hôm qua', days.filter((x) => x.d === cy.today - 1)], ['Chu kỳ này', days.filter((x) => x.d >= cy.start)]];
    const row = ([k, label]) => `<tr><th>${label}</th>${cols.map(([, d]) => `<td><b>${mb(sumOf(d, k, 0) + sumOf(d, k, 1))}</b><small>↑ ${mb(sumOf(d, k, 0))} ↓ ${mb(sumOf(d, k, 1))}</small></td>`).join('')}</tr>`;
    const perDay = [...days].reverse().slice(0, 31).map((x) => `<tr><th>${esc(dmy(dayStr(x.d)).slice(0, 5))}</th>${LINKS.map(([k]) => `<td>${x[k] ? mb(x[k][0] + x[k][1]) : '—'}</td>`).join('')}</tr>`).join('');
    return `<div class="sim-topup"><b>Dung lượng theo đường mạng</b>
      <table class="sim-net"><tr><th></th>${cols.map(([t]) => `<th>${t}</th>`).join('')}</tr>${LINKS.map(row).join('')}</table>
      <details><summary>Theo từng ngày</summary><table class="sim-net"><tr><th>Ngày</th>${LINKS.map(([, l]) => `<th>${l}</th>`).join('')}</tr>${perDay}</table></details>
      <p class="muted" style="font-size:12px;margin:6px 0 0">Dây mạng / Wi-Fi: đo mọi gói IP, gồm cả truy cập trong mạng nội bộ. 4G: board ước lượng, THƯỜNG THẤP hơn nhà mạng tính (không thấy gói gửi lại, lưu lượng riêng của modem; mất phần đếm khi board khởi động lại).${partial} Chu kỳ từ ${esc(dmy(dayStr(cy.start)))}. Cập nhật ${esc(when(net.updatedAt))}.</p></div>`;
  }

  /** Board có dùng 4G không: không thì ẩn phần SIM / gói cước. */
  const has4g = (s) => days4g(s.net).length > 0 || (s.results || []).length > 0 || !!s.chk?.last || !!s.store?.plan;

  function card(gw) {
    const s = state.get(gw); const store = s.store || {}; const u = usageOf(s.results, store.plan, s.chk, s.net);
    const head = `<div><b>${esc(s.name || gw.split('/')[1])}</b> <span class="muted">· ID ${esc(gw.split('/')[1])}${store.plan?.planName ? ` · ${esc(store.plan.carrier || '')} ${esc(store.plan.planName)}` : ''}</span></div>`;
    if (!has4g(s)) return `<div class="sim-card" data-sim="${esc(gw)}">${head}${netHtml(s.net, store.plan)}</div>`;
    return `<div class="sim-card" data-sim="${esc(gw)}">
      ${head}
      ${summaryHtml(s.results, u, store.plan)}
      ${netHtml(s.net, store.plan)}
      ${checkHtml(gw, s.chk, u, store.plan)}
      ${topupHtml(gw, store.plan, simInfo(s.results))}
      ${u ? `<details style="margin-top:8px"><summary>Chi tiết data theo ngày &amp; dự báo</summary>${usageHtml(u, store.plan)}</details>` : ''}
      ${signal(simInfo(s.results))}
      ${planForm(gw, store.plan)}
    </div>`;
  }

  function draw() {
    const gws = [...state.keys()].filter((g) => state.get(g).mcu);
    if (!state.size) return;
    body.innerHTML = gws.length ? gws.map(card).join('') : '<span class="muted">Chỉ gateway Waveshare có đo dung lượng mạng.</span>';
  }

  async function loadOne(gw) {
    const q = encodeURIComponent(gw);
    const [r, st, ck, nu] = await Promise.all([api('GET', `/api/v1/sim/results?gw=${q}`), api('GET', `/api/v1/sim/store?gw=${q}`), api('GET', `/api/v1/sim/check?gw=${q}`), api('GET', `/api/v1/net/usage?gw=${q}`)]);
    const cur = state.get(gw) || {};
    if (ck.ok) cur.chk = ck.body;
    if (nu.ok) cur.net = nu.body;
    if (r.ok) { cur.results = r.body.results || []; cur.mcu = r.body.mcu; }
    if (st.ok) cur.store = st.body.data || {};
    state.set(gw, cur);
    return cur;
  }

  async function load(quiet) {
    if (!quiet) body.innerHTML = '<span class="muted">Đang tải…</span>';
    const g = await S.getShared('/api/v1/remote-support');
    if (!g.ok) { body.textContent = ''; return msg(S.errText(g.body.error), true); }
    const gws = (g.body.gateways || []).filter(inScope);
    for (const x of gws) { const k = `${x.site}/${x.device}`; state.set(k, { ...(state.get(k) || {}), name: x.name || '', results: state.get(k)?.results || [], store: state.get(k)?.store || {}, mcu: false }); }
    await Promise.all(gws.filter((x) => !x.shared).map((x) => loadOne(`${x.site}/${x.device}`)));
    for (const k of [...state.keys()]) if (!gws.some((x) => `${x.site}/${x.device}` === k && !x.shared)) state.delete(k);
    draw();
  }

  async function saveStore(gw, patch) {
    const s = state.get(gw); const data = { ...(s.store || {}), ...patch };
    const r = await api('PUT', '/api/v1/sim/store', { gw, data });
    if (!r.ok) { msg(S.errText(r.body.error), true); return false; }
    s.store = data; return true;
  }

  body.addEventListener('click', async (e) => {
    const cb = e.target.closest('button[data-check]');
    if (cb) {
      const gw = cb.dataset.check;
      if (!await window.IosUI.confirm('Kiểm tra data với nhà mạng bằng tin nhắn.\n\nGateway sẽ MẤT KẾT NỐI 4G khoảng 1–2 phút: trong lúc đó không giám sát, không điều khiển từ xa được, và có thể bị báo mất kết nối. Chỉ làm khi không có việc quan trọng. Tiếp tục?')) return;
      const since = state.get(gw)?.chk?.last?.ts || 0;
      const r = await api('POST', '/api/v1/sim/check', { gw });
      if (!r.ok) return msg(r.body.error === "too_soon" ? "Vừa gửi yêu cầu, chờ khoảng 20 giây rồi bấm lại." : S.errText(r.body.error), true);
      checking.add(gw); msg('Đã gửi yêu cầu — chờ gateway nối lại và trả lời (1–3 phút).'); draw();
      const until = Date.now() + 5 * 60_000;
      (async function wait() {
        await loadOne(gw);
        const got = (state.get(gw)?.chk?.last?.ts || 0) > since;
        if (got || Date.now() > until) { checking.delete(gw); msg(got ? 'Đã nhận trả lời của nhà mạng.' : 'Chưa nhận được trả lời (gateway chưa nối lại hoặc nhà mạng chưa phản hồi).', !got); draw(); return; }
        setTimeout(wait, 4000);
      })();
      return;
    }
    const a = e.target.closest('a[data-copy]'); if (!a) return;
    e.preventDefault();
    try { await navigator.clipboard.writeText(a.dataset.copy); msg('Đã sao chép số điện thoại.'); } catch { msg(`Số điện thoại: ${a.dataset.copy}`); }
  });

  body.addEventListener('submit', async (e) => {
    const f = e.target; e.preventDefault();
    const gw = f.dataset.plan; if (!gw) return;
    const fd = Object.fromEntries(new FormData(f).entries());
    {
      const phone = String(fd.phone || '').replace(/[\s.\-()]/g, '');
      if (phone && !/^\+?\d{9,13}$/.test(phone)) return msg('Số điện thoại không hợp lệ (9–13 chữ số).', true);
      const topupUrl = String(fd.topupUrl || '').trim();
      if (topupUrl && !/^https:\/\/[^\s]+$/i.test(topupUrl)) return msg('Liên kết nạp tiền phải bắt đầu bằng https://', true);
      const plan = { phone, topupUrl, carrier: fd.carrier.trim(), planName: fd.planName.trim(), quotaMb: Number(fd.quotaMb) || null, cycleDay: Math.min(31, Math.max(1, Number(fd.cycleDay) || 1)), priceVnd: Number(fd.priceVnd) || null, expiresOn: fd.expiresOn || '', note: fd.note.trim() };
      if (await saveStore(gw, { plan })) { msg('Đã lưu gói cước.'); draw(); }
    }
  });

  // tab "Data mạng": mở là hiện ngay kết quả đã lưu (không phải bấm gì); nút chỉ để lấy số liệu mới
  document.addEventListener('plc-gw-scope', () => { state.clear(); load(); });

})();
