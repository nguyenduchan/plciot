'use strict';
/*
 * Phiên bản & cập nhật (server: mcuOta.js): phiên bản đang chạy, nâng / hạ bản, khởi động lại board.
 * Sự kiện (ai duyệt, ai cài đặt từ xa, tự quay về bản cũ…) KHÔNG hiện ở đây: đưa sang mục Thông báo (notif.js, window.SystemEvents);
 * cảnh báo bảo mật của board đã nằm trong danh sách cảnh báo của mục đó.
 * Board Waveshare chỉ cài bản mới sau khi CHỦ TRẠM bấm "Cho phép cập nhật" (cần Face ID / TOTP như điều khiển).
 */
(function () {
  const S = window.Security; if (!S) return;
  const { api, unlock, LS } = S;
  // Nhiều mô-đun (mục này + nút vàng "Logic mới") hỏi cùng một địa chỉ trong lúc nạp trang → dùng chung kết quả trong 2 giây, đỡ chạm giới hạn 429.
  if (!S.getShared) {
    const memo = new Map();
    S.getShared = (path, ttl = 2000) => {
      const h = memo.get(path); if (h && Date.now() - h.t < ttl) return h.p;
      const p = api('GET', path); memo.set(path, { t: Date.now(), p }); return p;
    };
  }
  const sec = document.getElementById('sh-sec'); const body = document.getElementById('sh-body'); const msgEl = document.getElementById('sh-msg');
  if (!sec || !body) return;
  S.addErrors({
    forbidden_gateway: 'Gateway này không thuộc tài khoản của bạn.',
    not_mcu: 'Gateway PC tự cập nhật qua phần mềm gateway (nút Cập nhật trên máy).',
    no_release: 'Chưa có bản firmware mới trên máy chủ.',
    already_latest: 'Gateway đã chạy bản mới nhất — không cần cập nhật.',
  });
  const esc = (t) => S.escHtml(String(t ?? ''));
  const msg = (t, bad) => { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = bad ? 'var(--bad,#c33)' : ''; } };
  const when = (ts) => (ts ? new Date(ts).toLocaleString('vi-VN') : '—');
  const TYPE = {
    logic_propose: 'Đề xuất đổi logic', logic_approve: 'Duyệt logic', logic_reject: 'Từ chối logic', logic_timer: 'Hẹn giờ', logic_user: 'Cài đặt tự động', logic_changed: 'Logic gateway đổi', rpc_badsig: 'Cài đặt từ xa sai chữ ký',
    ota_approve: 'Duyệt cập nhật', ota_cancel: 'Hủy cập nhật', gateway_setup_end: 'Kết thúc cài đặt tại chỗ', setup_end: 'Kết thúc cài đặt tại chỗ', setup_done: 'KTV hoàn tất cài đặt', ota_relay: 'Chuyển lệnh cập nhật qua gateway PC', ota_mqtt: 'Tải firmware qua MQTT', gateway_reboot: 'Khởi động lại từ xa', reboot_remote: 'Board khởi động lại từ xa', radmin_rpc: 'Cài đặt từ xa', radmin_consent_on: 'Bật hỗ trợ từ xa', radmin_consent_off: 'Tắt hỗ trợ từ xa',
    gateway_lost_report: 'Báo mất', ota_rollback: 'Quay về bản cũ', ota_badsig: 'Firmware sai chữ ký', ota_denied: 'Từ chối cập nhật',
    pc_paired: 'Ghép PC quản trị', pc_pair_request: 'PC lạ xin ghép', login_fail: 'Đăng nhập sai', safe_mode: 'Chế độ an toàn', factory_reset: 'Xoá cấu hình',
  };

  async function withStepUp(method, path, payload, title = 'Xác nhận cho phép cập nhật firmware') {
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

  const names = new Map();   // "site/device" → tên hiển thị
  /** Bản trên máy chủ cũ hơn bản đang chạy? (chỉ ở đây mới đổi được; tab gateway chỉ báo bản mới hơn) */
  const older = (next, now) => {
    const n = (v) => (/(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')) || []).slice(1).map(Number);
    const x = n(next), y = n(now);
    for (let i = 0; i < 3 && x.length && y.length; i++) if (x[i] !== y[i]) return x[i] < y[i];
    return false;
  };
  function card(h) {
    const kind = h.kind === 'mcu' ? 'Waveshare' : 'Gateway PC';
    const key = `${h.site}/${h.device}`;
    // đang tải / cài / vừa xong: thanh tiến độ (ota-progress.js) thay cho nút duyệt
    const upd = h.progress && window.OtaProgress
      ? `<div style="border:1px solid var(--line,#444);border-radius:10px;padding:10px;margin:8px 0" data-otap="${esc(key)}"></div>`
      : h.updateAvailable && h.release && h.pending
      // đã cho phép, board đang tải/cài: KHÔNG hiện lại nút (tránh duyệt hai lần); trang tự làm mới tới khi board báo bản mới
      ? `<div style="border:1px solid var(--line,#444);border-radius:10px;padding:10px;margin:8px 0">
          <b>Đang cập nhật firmware lên ${esc(h.release.version)}</b>
          <div class="muted" style="margin:6px 0">${esc(h.pending.by || 'Bạn')} đã cho phép lúc ${esc(when(h.pending.at))}. Gateway đang tự tải và cài, sẽ tự khởi động lại (~20 giây) rồi báo phiên bản mới — trang tự cập nhật.</div>
        </div>`
      : h.updateAvailable && h.release
      ? `<div style="border:1px solid var(--line,#444);border-radius:10px;padding:10px;margin:8px 0">
          <b>${older(h.release.version, h.version) ? 'Đổi firmware' : 'FIRMWARE'}: ${esc(h.version || '?')} → ${esc(h.release.version)}</b> <span class="muted">${esc(when(h.release.builtAt && Date.parse(h.release.builtAt)))}</span>
          ${h.release.notes ? `<div class="muted" style="white-space:pre-wrap;margin:6px 0">${esc(h.release.notes)}</div>` : ''}
          <div class="muted" style="margin:6px 0">Gateway chỉ cài sau khi bạn cho phép (hủy giữa chừng được); trước khi khởi động lại các đầu ra được TẮT; bản mới không chạy ổn thì tự quay về bản cũ.</div>
          ${older(h.release.version, h.version) ? '<div style="color:var(--bad,#e5484d);font-weight:700;margin:6px 0">Đây là bản CŨ HƠN bản đang chạy, có thể mất tính năng đang dùng (ví dụ script).</div>' : ''}
          <button class="${older(h.release.version, h.version) ? '' : 'primary '}fit" data-ota="${esc(`${h.site}/${h.device}`)}" data-old="${older(h.release.version, h.version) ? 1 : ''}">${older(h.release.version, h.version) ? 'Cài firmware cũ hơn' : 'Cho phép cập nhật firmware'}</button>
        </div>`
      : '';   // đã chạy đúng bản trên máy chủ: không hiện mục firmware
    const reboot = h.kind === 'mcu'
      ? `<div style="margin:6px 0"><button class="fit" data-reboot="${esc(`${h.site}/${h.device}`)}">Khởi động lại board</button>
          <span class="muted"> — gỡ kẹt từ xa (vd. không tải được bản mới); các đầu ra được TẮT trong ~20 giây.</span></div>`
      : '';
    return `<div style="border-top:1px solid var(--line,#333);padding:10px 0">
      <div><b>${esc(names.get(`${h.site}/${h.device}`) || h.device)}</b> <span class="muted">· ID ${esc(h.device)} · ${kind} · phiên bản ${esc(h.version || '—')} · liên lạc lần cuối ${esc(when(h.lastSeen))}</span></div>
      ${upd}
      ${reboot}
    </div>`;
  }

  const DECIDED = { applied: 'đã áp dụng', rejected: 'đã từ chối', failed: 'lỗi', superseded: 'bị thay bằng đề xuất mới' };
  /** Lịch sử đề xuất logic offline / script (đã xử lý) → sự kiện. */
  const decided = (list, label) => (list || []).map((h) => ({
    ts: h.decidedAt || h.createdAt, type: `${label(h)}: ${DECIDED[h.status] || h.status}`, alert: h.status === 'failed',
    text: [h.note, `đề xuất: ${h.by}`, h.decidedBy ? `quyết định: ${h.decidedBy}` : '', h.result].filter(Boolean).join(' · '),
  }));

  /** Mọi sự kiện của mọi gateway (cập nhật, cài đặt từ xa, logic offline, script), cho mục Thông báo và tab Cảnh báo. */
  let events = [];
  window.SystemEvents = {
    list: () => events,
    async load() {
      const g = await S.getShared('/api/v1/remote-support');
      if (!g.ok) return false;
      const gws = g.body.gateways || [];
      const per = await Promise.all(gws.map(async (x) => {
        const q = `?gw=${encodeURIComponent(`${x.site}/${x.device}`)}`;
        const [h, l, sc] = await Promise.all(['system-history', 'gateway-logic', 'gateway-script'].map((p) => S.getShared(`/api/v1/${p}${q}`)));
        const list = [
          ...(h.ok ? (h.body.events || []).slice(0, 60) : []),
          ...(l.ok ? decided(l.body.history, () => 'Logic offline') : []),
          ...(sc.ok ? decided(sc.body.history, (e) => (e.scriptId ? `Script "${e.name}" v${e.ver}` : 'Gỡ script')) : []),
        ];
        return list.map((e) => ({ at: e.ts, site: x.site, device: x.device, name: x.name || x.device, label: TYPE[e.type] || e.type, text: e.text, alert: Boolean(e.alert) }));
      }));
      events = per.flat().sort((x, y) => y.at - x.at).slice(0, 200);
      return true;
    },
  };

  let pollT = 0;
  async function load(quiet) {
    if (!quiet) body.innerHTML = '<span class="muted">Đang tải…</span>';
    const g = await S.getShared('/api/v1/remote-support');
    if (!g.ok) { body.textContent = ''; return msg(S.errText(g.body.error), true); }
    const gws = (g.body.gateways || []).filter(inScope);
    for (const x of gws) names.set(`${x.site}/${x.device}`, x.name || '');
    if (!gws.length) { body.innerHTML = '<span class="muted">Chưa có gateway nào.</span>'; return; }
    const hs = await Promise.all(gws.map((x) => S.getShared(`/api/v1/system-history?gw=${encodeURIComponent(`${x.site}/${x.device}`)}`)));
    body.innerHTML = hs.filter((h) => h.ok).map((h) => card(h.body)).join('');
    for (const h of hs) if (h.ok && h.body.progress) window.OtaProgress?.watch(`${h.body.site}/${h.body.device}`, h.body.progress);
    // còn gateway đang chờ cài: hỏi lại mỗi 15 s (khi mục đang mở) để ẩn mục cập nhật ngay khi board báo phiên bản mới
    clearTimeout(pollT);
    if (hs.some((h) => h.ok && h.body.pending)) pollT = setTimeout(() => { if (sec.open) load(true); }, 15000);
    body.querySelectorAll('[data-ota]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.ota;
      if (!await window.IosUI.confirm(`Cho phép gateway ${gw} cập nhật firmware?${b.dataset.old ? '\n\nCHÚ Ý: đây là bản CŨ HƠN.' : ''}\n\nGateway sẽ tự tải bản đó, kiểm chữ ký nhà phát triển rồi cài; bạn hủy giữa chừng được. Các đầu ra (bơm, van…) được TẮT trong lúc khởi động lại (~20 giây).`)) return;
      b.disabled = true;
      const r = await withStepUp('POST', '/api/v1/ota/approve', { gw });
      b.disabled = false;
      if (!r.ok) return msg(S.errText(r.body.error), true);
      msg(`Đã cho phép ${gw} cập nhật lên ${r.body.version} — gateway sẽ tự cài trong vài phút.`);
      setTimeout(load, 1500);
    }));
    body.querySelectorAll('[data-reboot]').forEach((b) => b.addEventListener('click', async () => {
      const gw = b.dataset.reboot;
      if (!await window.IosUI.confirm(`Khởi động lại gateway ${gw}?

Các đầu ra (bơm, van…) được TẮT, board khởi động lại khoảng 20 giây rồi chạy lại chương trình logic.`)) return;
      b.disabled = true;
      const r = await withStepUp('POST', '/api/v1/gateway/reboot', { gw }, 'Xác nhận khởi động lại gateway');
      b.disabled = false;
      if (!r.ok) return msg(S.errText(r.body.error), true);
      msg(`Đã gửi lệnh khởi động lại ${gw} — board sẽ trở lại sau khoảng 20–30 giây.`);
      setTimeout(load, 30000);
    }));
  }
  sec.addEventListener('toggle', () => { if (sec.open) load(); });
  document.addEventListener('plc-gw-scope', () => { if (sec.open) load(); });
  document.addEventListener('ota-progress-ended', () => { if (sec.open) setTimeout(() => load(true), 2500); });
})();
