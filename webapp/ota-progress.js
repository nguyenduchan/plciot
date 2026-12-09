'use strict';
/*
 * Thanh tiến độ cập nhật firmware (server: mcuOta.js → /api/v1/ota/progress). Dùng chung cho tab gateway (pending-updates.js) và
 * Lịch sử hệ thống (system-history.js): nơi dùng đặt phần tử [data-otap="site/device"] rồi gọi OtaProgress.watch(gw, progress).
 * Phần TẢI là số thật (từng đoạn board đã ghi); phần cài đặt / tự kiểm không đo được nên thanh chạy qua lại kèm số giây đã trôi.
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api, unlock, LS } = S;
  const esc = (t) => S.escHtml(String(t ?? ''));

  const css = document.createElement('style');
  css.textContent = `
    .otap-bar{height:10px;border-radius:6px;background:rgba(127,127,127,.25);overflow:hidden;margin:8px 0 4px}
    .otap-bar i{display:block;height:100%;border-radius:6px;background:#3b82f6;transition:width .8s linear}
    .otap-bar.run i{width:35%;animation:otap-run 1.4s ease-in-out infinite}
    .otap-bar.done i{background:#22c55e}.otap-bar.bad i{background:#e5484d}
    @keyframes otap-run{0%{margin-left:-35%}100%{margin-left:100%}}
    .otap-t{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:14px}
    .otap-n{opacity:.75;font-size:13px;margin-top:2px}.otap-w{color:#d97706;font-size:13px;margin-top:6px}
    .otap-step{font-size:12px;opacity:.75;margin-top:6px}.otap-step b{opacity:1;text-decoration:underline}`;
  document.head.appendChild(css);

  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : `${Math.round(n / 1024)} KB`);
  const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)} phút ${s % 60} giây` : `${s} giây`);
  const bar = (cls, pct) => `<div class="otap-bar ${cls}" role="progressbar" aria-valuemin="0" aria-valuemax="100"${pct == null ? '' : ` aria-valuenow="${pct}"`}><i${pct == null ? '' : ` style="width:${pct}%"`}></i></div>`;
  const STEPS = ['Chờ board', 'Tải về', 'Cài, khởi động lại', 'Tự kiểm tra'];
  const steps = (n) => `<div class="otap-step">${STEPS.map((s, i) => (i === n ? `<b>${i + 1}. ${s}</b>` : `${i + 1}. ${s}`)).join(' → ')}</div>`;
  const head = (a, b) => `<div class="otap-t"><b>${a}</b><span>${b || ''}</span></div>`;

  function html(p, canApprove) {
    const cancel = canApprove ? '<div style="margin-top:8px"><button type="button" class="fit" data-otac="1">Hủy cập nhật</button></div>' : '';
    if (p.phase === 'waiting') return head('Đã cho phép, chờ board bắt đầu tải…') + bar('run') + steps(0) + cancel;
    if (p.phase === 'cancelled') {
      const pct = p.size ? Math.min(99, Math.floor((p.done * 100) / p.size)) : 0;
      return head(`Đã hủy tải ${esc(p.to)}`, pct ? `dừng ở ${pct}%` : '') + bar('', pct) + '<div class="otap-n">Yêu cầu cập nhật vẫn được giữ, bản đang chạy không đổi. Tiếp tục sẽ tải lại từ đầu.</div>'
        + '<div style="margin-top:8px"><button type="button" class="primary fit" data-otax="1">Tiếp tục cập nhật</button></div>';
    }
    if (p.phase === 'download') {
      const pct = p.size ? Math.min(99, Math.floor((p.done * 100) / p.size)) : 0;
      const speed = p.stalled ? 'tạm ngừng, chờ board nối lại' : p.bps ? `${(p.bps / 1024).toFixed(1)} KB/s` : 'đang đo tốc độ…';
      const eta = p.etaSec != null ? ` · còn khoảng ${dur(p.etaSec)}` : '';
      return head(`Đang tải ${pct}%`, `${kb(p.done)} / ${kb(p.size)}`) + bar('', pct) + `<div class="otap-n">${speed}${eta}</div>` + steps(1) + cancel;
    }
    if (p.phase === 'install') {
      const slow = p.sec > 180;
      return head(p.rebooting ? 'Đang khởi động lại bản mới…' : 'Đã tải xong, đang kiểm chữ ký và cài…', `${dur(p.sec)}`) + bar('run')
        + `<div class="otap-n">${slow ? 'Lâu hơn bình thường — board chưa báo phiên bản mới. Bản mới lỗi thì board tự quay về bản cũ.' : 'Các đầu ra được TẮT khi khởi động lại.'}</div>` + steps(2);
    }
    if (p.phase === 'check') {
      const pct = Math.min(99, Math.floor((p.sec * 100) / p.of));
      return head(`Đã chạy ${esc(p.to)}, đang tự kiểm tra`, `${pct}%`) + bar('', pct) + '<div class="otap-n">Kiểm tra mạng, đường cập nhật và I/O; không đạt thì tự quay về bản cũ.</div>' + steps(3);
    }
    if (p.phase === 'done') return head(`Cập nhật xong: ${esc(p.to)}`, '100%') + bar('done', 100);
    return head(`Cập nhật ${esc(p.to)} không thành công`) + bar('bad', 100) + `<div class="otap-n">Board đã tự quay về bản ${esc(p.from || 'cũ')}. Xem lý do trong Cài đặt → Lịch sử hệ thống.</div>`;
  }

  const watched = new Map();   // gw → { p, canApprove }
  let timer = 0, polling = false;
  const targets = (gw) => [...document.querySelectorAll('[data-otap]')].filter((el) => el.dataset.otap === gw);
  function paint(gw) {
    const w = watched.get(gw); if (!w?.p) return;
    const h = html(w.p, w.canApprove);
    for (const el of targets(gw)) if (el.__h !== h) { el.__h = h; el.innerHTML = h; }
  }

  const schedule = (ms) => { clearTimeout(timer); timer = watched.size ? setTimeout(poll, ms) : 0; };
  async function poll() {
    if (polling) return;
    polling = true; timer = 0;
    try {
      if (document.hidden) return;
      for (const [gw, w] of [...watched]) {
        const r = await api('GET', `/api/v1/ota/progress?gw=${encodeURIComponent(gw)}`);
        if (!r.ok) continue;
        const p = r.body.progress;
        const stop = !p || p.phase === 'done' || p.phase === 'failed' || p.phase === 'cancelled';
        const ended = !p || (stop && w.p?.phase !== p.phase);
        w.p = p; w.canApprove = r.body.canApprove;
        paint(gw);
        if (stop) watched.delete(gw);
        if (ended) document.dispatchEvent(new Event('ota-progress-ended'));
      }
    } finally { polling = false; schedule(3000); }
  }

  document.addEventListener('click', async (e) => {
    const c = e.target.closest('button[data-otac]');
    if (c) {
      const gw = c.closest('[data-otap]')?.dataset.otap; if (!gw) return;
      if (!await window.IosUI.confirm('Hủy cập nhật firmware đang tải?\n\nBản đang chạy giữ nguyên. Yêu cầu cập nhật vẫn được giữ, bạn có thể bấm Tiếp tục sau (tải lại từ đầu).')) return;
      c.disabled = true;
      const r = await api('POST', '/api/v1/ota/cancel', { gw });
      if (!r.ok) { c.disabled = false; return window.IosUI.alert(S.errText(r.body.error)); }
      watched.set(gw, { p: { phase: 'cancelled', done: 0, size: 0 }, canApprove: true });
      poll();
      return;
    }
    const b = e.target.closest('button[data-otax]'); if (!b) return;
    const gw = b.closest('[data-otap]')?.dataset.otap; if (!gw) return;
    b.disabled = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await api('POST', '/api/v1/ota/approve', { gw });
      if (r.status === 401 && r.body.error === 'step_up_required') {
        LS.del('ctl');
        if (!attempt && await unlock({ ...r.body, title: 'Xác nhận cho phép cập nhật firmware' })) continue;
      } else if (!r.ok) window.IosUI.alert(S.errText(r.body.error));
      break;
    }
    b.disabled = false;
    watched.set(gw, { p: { phase: 'waiting' }, canApprove: true });
    paint(gw);
    poll();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && watched.size) poll(); });

  window.OtaProgress = {
    watch(gw, p) {
      const w = watched.get(gw);
      if (w) { paint(gw); return; }
      if (p.phase === 'done' || p.phase === 'failed' || p.phase === 'cancelled') { for (const el of targets(gw)) el.innerHTML = html(p, true); return; }
      watched.set(gw, { p, canApprove: true });
      paint(gw);
      if (!timer && !polling) schedule(500);
    },
  };
})();
