'use strict';
/*
 * Data 4G & gói cước (Cài đặt → tab Mạng 4G). CHỈ board Waveshare có modem 4G; Wi-Fi / dây không giới hạn data nên không quản lý.
 * Server chỉ chuyển tiếp (cloud/app/src/simRelay.js): webapp quyết định gửi lệnh AT / SMS gì, đọc kết quả, tính data đã dùng, gói cước và cảnh báo.
 *   - Data đã dùng = byte board đếm theo NGÀY (gói báo hằng ngày hoặc khi bấm Kiểm tra) × TCP_OVERHEAD, hiệu chỉnh được theo số nhà mạng báo.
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
  const OVERHEAD = 1.1;            // board chỉ đếm byte trong luồng TLS: cộng ~10% tiêu đề TCP/IP + modem

  const css = document.createElement('style');
  css.textContent = `
    .sim-card{border-top:1px solid var(--line,#333);padding:12px 0}
    .sim-bar{height:12px;border-radius:7px;background:rgba(127,127,127,.25);overflow:hidden;margin:8px 0 4px}
    .sim-bar i{display:block;height:100%;border-radius:7px;background:#3b82f6}.sim-bar.warn i{background:#f59e0b}.sim-bar.bad i{background:#e5484d}
    .sim-row{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:14px}
    .sim-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:8px 0}
    .sim-grid div{border:1px solid var(--line,#444);border-radius:10px;padding:8px}.sim-grid b{display:block;font-size:18px}.sim-grid small{opacity:.7}
    .sim-days{display:flex;align-items:flex-end;gap:2px;height:46px;margin:8px 0 2px}.sim-days i{flex:1;background:#3b82f6;border-radius:2px 2px 0 0;min-height:2px}
    .sim-warn{border:1px solid #f59e0b;border-radius:10px;padding:8px;margin:8px 0;color:#d97706}.sim-warn.bad{border-color:#e5484d;color:#e5484d}
    .sim-topup{border:1px solid var(--line,#444);border-radius:12px;padding:10px;margin:10px 0}.sim-topup.urgent{border-color:#e5484d}
    .sim-card .btns{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
    .sim-card form label{display:block;font-size:13px;margin:6px 0 2px;opacity:.8}.sim-card form input{width:100%;box-sizing:border-box}`;
  document.head.appendChild(css);

  const mb = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : `${Math.round(n / 1048576)} MB`);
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

  /** Tính data đã dùng / còn lại / dự báo từ bộ đếm ngày + gói cước + hiệu chỉnh. */
  function usageOf(results, plan, calib, now = Date.now()) {
    const m = latest(results, (b) => Array.isArray(b.days) && b.days);
    if (!m) return null;
    const days = m.v.filter((e) => Array.isArray(e) && e.length === 2).map(([d, b]) => ({ d, b }));
    const cy = cycleOf(plan?.cycleDay || 1, now);
    const counted = days.filter((x) => x.d >= cy.start).reduce((s, x) => s + x.b, 0);
    const useCal = calib && calib.cycleStart === cy.start;
    const used = useCal ? calib.usedBytes + Math.max(0, counted - calib.counted) * OVERHEAD : counted * OVERHEAD;
    const quota = plan?.quotaMb > 0 ? plan.quotaMb * 1048576 : 0;
    const cycleDays = cy.end - cy.start; const elapsed = Math.max(1, now / DAY - (cy.start * DAY - 7 * 3_600_000) / DAY);
    const recent = days.filter((x) => x.d > cy.today - 7);
    const avg = recent.length ? (recent.reduce((s, x) => s + x.b, 0) * OVERHEAD) / Math.min(7, recent.length) : used / elapsed;
    const daysLeft = Math.max(0, cy.end - cy.today);
    return {
      ts: m.ts, cy, cycleDays, daysLeft, used, quota, left: quota ? Math.max(0, quota - used) : null, pct: quota ? Math.round((used * 100) / quota) : null,
      avg, projected: used + avg * daysLeft, runOut: quota && avg > 0 ? Math.floor((quota - used) / avg) : null, calibrated: Boolean(useCal),
      days: days.filter((x) => x.d > cy.today - 14).map((x) => ({ d: x.d, b: x.b * OVERHEAD })), counted,
    };
  }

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

  /** TÓM TẮT đầu trang: đã dùng / tổng, còn lại, ngày thứ mấy của chu kỳ, hạn gói — từ gói cước chủ trạm nhập + byte board đếm.
   *  Webapp KHÔNG hiển thị nội dung tin nhắn (SMS) của nhà mạng: chỉ dữ liệu từ lệnh AT và bộ đếm của board. */
  function summaryHtml(results, u, plan) {
    const cy = cycleOf(plan?.cycleDay || 1);
    const cycleDays = Math.max(1, cy.end - cy.start); const dayN = Math.min(cycleDays, Math.max(1, cy.today - cy.start + 1)); const daysLeft = Math.max(0, cy.end - cy.today);
    const quota = plan?.quotaMb > 0 ? plan.quotaMb * 1048576 : 0;
    let used = u ? u.used : null; let src = u ? 'ước tính từ byte board đếm' : '';
    if (u?.calibrated) { src = 'đã hiệu chỉnh theo số nhà mạng báo'; }
    const pct = quota && used != null ? Math.min(100, Math.round((used * 100) / quota)) : null;
    const left = quota && used != null ? Math.max(0, quota - used) : null;
    const cls = pct == null ? '' : pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : '';
    const dayPct = Math.round((dayN * 100) / cycleDays);
    const boot = latest(results, (b) => (b.tx != null || b.rx != null) && b);
    let head;
    if (pct != null) head = `<div class="sim-row"><b style="font-size:20px">${mb(used)} / ${mb(quota)}</b><span>đã dùng ${pct}%</span></div><div class="sim-bar ${cls}"><i style="width:${pct}%"></i></div>`;
    else if (used != null) head = `<div class="sim-row"><b style="font-size:20px">Đã dùng ${mb(used)}</b><span>trong chu kỳ này</span></div><div class="sim-warn" style="color:inherit;border-color:var(--line,#555)">Nhập “Hạn mức data” ở mục <b>Gói cước &amp; hiệu chỉnh</b> để xem đã dùng bao nhiêu % / còn lại bao nhiêu.</div>`;
    else head = `<div class="sim-warn" style="color:inherit;border-color:var(--line,#555)">Chưa có số liệu data. Board tự báo khi nối cloud và mỗi ngày một lần.</div>`;
    const exp = plan?.expiresOn ? Math.ceil((Date.parse(`${plan.expiresOn}T00:00:00+07:00`) - Date.now()) / DAY) : null;
    return `<div class="sim-sum">${head}
      <div class="sim-grid">
        <div><small>Còn lại</small><b>${left == null ? '—' : mb(left)}</b><small>${esc(src)}</small></div>
        <div><small>Ngày trong chu kỳ</small><b>${dayN} / ${cycleDays}</b><small>còn ${daysLeft} ngày (hết ${esc(dmy(dayStr(cy.end - 1)))})</small></div>
        <div><small>Chu kỳ hiện tại</small><b style="font-size:15px">${esc(dmy(dayStr(cy.start)))} → ${esc(dmy(dayStr(cy.end - 1)))}</b><small>${plan?.cycleDay ? `bắt đầu ngày ${esc(plan.cycleDay)} hằng tháng` : 'theo tháng dương lịch (chưa chọn ngày)'}</small></div>
        <div><small>Hạn gói / SIM</small><b style="font-size:15px">${plan?.expiresOn ? esc(dmy(plan.expiresOn)) : '—'}</b><small>${exp == null ? 'chưa nhập' : exp < 0 ? 'đã hết hạn' : `còn ${exp} ngày`}</small></div>
      </div>
      <div class="sim-bar" title="Tiến độ chu kỳ"><i style="width:${dayPct}%;background:#8b5cf6"></i></div>
      <div class="muted" style="font-size:12px">Thanh tím: tiến độ thời gian của chu kỳ (${dayPct}%).${boot ? ` Từ lúc board khởi động: ↑ ${mb(boot.v.tx || 0)} ↓ ${mb(boot.v.rx || 0)}.` : ''}</div>
    </div>`;
  }

  function usageHtml(u, plan) {
    if (!u) return '<p class="muted">Chưa có số liệu data: board gửi bộ đếm khi nối cloud và mỗi ngày một lần.</p>';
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
      <div class="muted" style="font-size:12px">${u.calibrated ? 'Đã hiệu chỉnh theo số nhà mạng báo.' : `Ước tính từ byte board đếm (+${Math.round((OVERHEAD - 1) * 100)}% tiêu đề mạng); nhập số nhà mạng báo ở mục Gói cước để chính xác hơn.`} Số liệu tới ${esc(when(u.ts))}.</div>`;
  }

  /** DATA CÒN LẠI THEO NHÀ MẠNG (ước lượng): lấy số trong tin trả lời KTTK lần kiểm tra gần nhất rồi trừ byte board đếm từ lúc đó.
   *  Gói ngày hết lúc 00h00 → sang ngày mới số cũ không còn đúng. Board KHÔNG tự hỏi SMS (đứt 4G 1–2 phút): chỉ khi người dùng bấm. */
  const dayOfTs = (t) => Math.floor((t + 7 * 3_600_000) / DAY);
  function checkEstimate(chk, results) {
    const last = chk?.last; if (!last) return null;
    const m = /(\d+(?:[.,]\d+)?)\s*(GB|MB|KB)/i.exec(last.reply || '');
    if (!m) return { ts: last.ts, reply: last.reply, remain: null };
    const remain = Number(m[1].replace(',', '.')) * { GB: 1073741824, MB: 1048576, KB: 1024 }[m[2].toUpperCase()];
    const d0 = dayOfTs(last.ts);
    const sum = (days) => (Array.isArray(days) ? days : []).filter((e) => Array.isArray(e) && e[0] >= d0).reduce((s, e) => s + e[1], 0);
    const nowDays = latest(results, (b) => Array.isArray(b.days) && b.days);
    const since = Math.max(0, (nowDays ? sum(nowDays.v) : 0) - sum(last.days)) * OVERHEAD;
    return { ts: last.ts, reply: last.reply, remain, est: Math.max(0, remain - since), since, stale: dayOfTs(Date.now()) !== d0 };
  }
  function checkHtml(gw, chk, results) {
    const e = checkEstimate(chk, results);
    const wait = chk?.nextAt ? chk.nextAt - Date.now() : 0;
    const hhmm = chk?.nextAt ? new Date(chk.nextAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' }) : '';
    const hrs = Math.round((chk?.gapMs || 10_800_000) / 3_600_000);
    const btn = `<div class="btns"><button type="button" class="fit primary" data-check="${esc(gw)}"${wait > 0 || checking.has(gw) ? ' disabled' : ''}>${checking.has(gw) ? 'Đang kiểm tra…' : 'Kiểm tra data với nhà mạng'}</button></div>
      <p class="muted" style="font-size:12px;margin:0">${wait > 0 && !checking.has(gw) ? `Có thể kiểm tra lại sau ${esc(hhmm)}. ` : ''}Gateway mất kết nối 4G khoảng 1–2 phút khi kiểm tra; cách nhau tối thiểu ${hrs} giờ. Gateway không tự kiểm tra.</p>`;
    if (!e) return `<div class="sim-topup"><b>Data còn lại theo nhà mạng</b><p class="muted" style="margin:6px 0">Chưa kiểm tra lần nào.</p>${btn}</div>`;
    const val = e.remain == null ? '—' : e.stale ? mb(e.remain) : mb(e.est);
    const note = e.remain == null ? 'không đọc được số trong tin nhắn' : e.stale ? `số cũ của ngày ${esc(dmy(dayStr(dayOfTs(e.ts))))} — gói ngày đã hết hạn lúc 00h00, kiểm tra lại` : `ước lượng: nhà mạng báo ${mb(e.remain)} lúc ${esc(when(e.ts))}, trừ ${mb(e.since)} board đếm từ đó`;
    return `<div class="sim-topup"><b>Data còn lại theo nhà mạng (ước lượng)</b>
      <div class="sim-row"><b style="font-size:20px">${val}</b><span>${note}</span></div>
      <details style="margin:6px 0"><summary>Tin nhắn nhà mạng (nguyên văn)</summary><pre style="white-space:pre-wrap;font-size:12px;margin:6px 0">${esc(e.reply)}</pre></details>${btn}</div>`;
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
      return '<div class="sim-topup"><b>Nạp tiền / gia hạn</b><p class="muted" style="margin:6px 0 0">Nhập <b>số điện thoại của SIM</b> và thông tin gói ở mục “Gói cước &amp; hiệu chỉnh” bên dưới để xem đủ thông tin cần khi nạp tiền.</p></div>';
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

  function planForm(gw, plan, u) {
    const p = plan || {};
    return `<details style="margin-top:8px"${p.quotaMb ? '' : ' open'}><summary>Gói cước &amp; hiệu chỉnh${p.quotaMb ? '' : ' — nhập hạn mức để xem % đã dùng'}</summary>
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
      <form data-calib="${esc(gw)}">
        <label>Nhà mạng báo đã dùng trong chu kỳ này (MB) — hiệu chỉnh số ước tính${u ? ` (hiện ${Math.round(u.used / 1048576)} MB)` : ''}</label>
        <input name="usedMb" type="number" min="0" step="any" inputmode="decimal" required>
        <div class="btns"><button type="submit" class="fit">Hiệu chỉnh</button></div>
        <p class="muted" style="font-size:12px;margin:0">Xem số này trong ứng dụng của nhà mạng.</p>
      </form>
      <p class="muted" style="font-size:12px">Nạp tiền / gia hạn gói: dùng ứng dụng hoặc điểm giao dịch của nhà mạng. Hệ thống chỉ theo dõi, không nạp tiền hộ.</p>
    </details>`;
  }

  function card(gw) {
    const s = state.get(gw); const store = s.store || {}; const u = usageOf(s.results, store.plan, store.calib);
    return `<div class="sim-card" data-sim="${esc(gw)}">
      <div><b>${esc(s.name || gw.split('/')[1])}</b> <span class="muted">· ID ${esc(gw.split('/')[1])}${store.plan?.planName ? ` · ${esc(store.plan.carrier || '')} ${esc(store.plan.planName)}` : ''}</span></div>
      ${summaryHtml(s.results, u, store.plan)}
      ${checkHtml(gw, s.chk, s.results)}
      ${topupHtml(gw, store.plan, simInfo(s.results))}
      ${u ? `<details style="margin-top:8px"><summary>Chi tiết data theo ngày &amp; dự báo</summary>${usageHtml(u, store.plan)}</details>` : ''}
      ${signal(simInfo(s.results))}
      ${planForm(gw, store.plan, u)}
    </div>`;
  }

  function draw() {
    const gws = [...state.keys()].filter((g) => state.get(g).mcu);
    if (!state.size) return;
    body.innerHTML = gws.length ? gws.map(card).join('') : '<span class="muted">Không có gateway Waveshare. Quản lý 4G chỉ áp dụng cho board có modem 4G.</span>';
  }

  async function loadOne(gw) {
    const q = encodeURIComponent(gw);
    const [r, st, ck] = await Promise.all([api('GET', `/api/v1/sim/results?gw=${q}`), api('GET', `/api/v1/sim/store?gw=${q}`), api('GET', `/api/v1/sim/check?gw=${q}`)]);
    const cur = state.get(gw) || {};
    if (ck.ok) cur.chk = ck.body;
    if (r.ok) { cur.results = r.body.results || []; cur.mcu = r.body.mcu; }
    if (st.ok) cur.store = st.body.data || {};
    state.set(gw, cur);
    return cur;
  }

  async function load(quiet) {
    if (!quiet) body.innerHTML = '<span class="muted">Đang tải…</span>';
    const g = await S.getShared('/api/v1/remote-support');
    if (!g.ok) { body.textContent = ''; return msg(S.errText(g.body.error), true); }
    const gws = g.body.gateways || [];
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
      if (!r.ok) { const mins = Math.ceil((r.body.retryAfterSec || 0) / 60); return msg(r.body.error === 'too_soon' ? `Mới kiểm tra gần đây, chờ thêm khoảng ${mins} phút.` : S.errText(r.body.error), true); }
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
    const gw = f.dataset.plan || f.dataset.calib; if (!gw) return;
    const fd = Object.fromEntries(new FormData(f).entries());
    if (f.dataset.plan) {
      const phone = String(fd.phone || '').replace(/[\s.\-()]/g, '');
      if (phone && !/^\+?\d{9,13}$/.test(phone)) return msg('Số điện thoại không hợp lệ (9–13 chữ số).', true);
      const topupUrl = String(fd.topupUrl || '').trim();
      if (topupUrl && !/^https:\/\/[^\s]+$/i.test(topupUrl)) return msg('Liên kết nạp tiền phải bắt đầu bằng https://', true);
      const plan = { phone, topupUrl, carrier: fd.carrier.trim(), planName: fd.planName.trim(), quotaMb: Number(fd.quotaMb) || null, cycleDay: Math.min(31, Math.max(1, Number(fd.cycleDay) || 1)), priceVnd: Number(fd.priceVnd) || null, expiresOn: fd.expiresOn || '', note: fd.note.trim() };
      if (await saveStore(gw, { plan })) { msg('Đã lưu gói cước.'); draw(); }
    } else {
      const usedMb = Number(fd.usedMb);
      if (!Number.isFinite(usedMb) || usedMb < 0) return msg('Nhập số MB hợp lệ.', true);
      const s = state.get(gw); const plan = s.store?.plan; const cy = cycleOf(plan?.cycleDay || 1);
      const m = latest(s.results, (b) => Array.isArray(b.days) && b.days);
      if (!m) return msg('Chưa có số liệu từ board — chờ board tự báo.', true);
      const counted = m.v.filter((x) => x[0] >= cy.start).reduce((a, x) => a + x[1], 0);
      if (await saveStore(gw, { calib: { cycleStart: cy.start, usedBytes: Math.round(usedMb * 1048576), counted, at: Date.now() } })) { msg('Đã hiệu chỉnh.'); draw(); }
    }
  });

  // tab "Mạng 4G": mở là hiện ngay kết quả đã lưu (không phải bấm gì); nút chỉ để lấy số liệu mới
  document.addEventListener('plc-net-tab', () => load(state.size > 0));
  if (!sec.closest('.set-pane')?.hidden) load();
})();
