'use strict';
/*
 * Ô chọn phiên bản firmware (bản mới nhất + các bản LTS) kèm update log, dùng chung cho Cài đặt → Phiên bản & cập nhật (system-history.js)
 * và tab "Cập nhật firmware" (pending-updates.js). Danh sách + lý do không chọn được do server quyết (choices — mcuOta.js).
 */
(function () {
  const S = window.Security; if (!S) return;
  const esc = (t) => S.escHtml(String(t ?? ''));
  const store = new Map();    // "site/device" → { choices, running }
  const picked = new Map();   // "site/device" → phiên bản đang chọn trong ô

  const choiceOf = (gw) => {
    const x = store.get(gw);
    if (!x) return null;
    return x.choices.find((c) => c.version === picked.get(gw)) || x.choices[0] || null;
  };
  const label = (c) => `${c.version}${c.latest ? ' · Mới nhất' : ''}${c.lts ? ' · LTS (ổn định)' : ''}${c.current ? ' · đang chạy' : ''}`;
  const list = (title, items) => (items?.length ? `<div style="margin-top:6px"><b>${title}</b><ul style="margin:2px 0 0;padding-left:18px">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>` : '');

  /** Update log của một bản. */
  const log = (c) => list('Tính năng mới', c.added) + list('Đã sửa', c.fixed)
    || `<div class="muted" style="margin-top:6px;white-space:pre-wrap">${esc(c.notes || 'Chưa có mô tả thay đổi cho bản này.')}</div>`;

  function detail(gw, open) {
    const c = choiceOf(gw);
    if (!c) return '';
    const date = c.builtAt ? new Date(c.builtAt).toLocaleDateString('vi-VN') : '';
    const body = `${date ? `<div class="muted">Phát hành ${esc(date)}</div>` : ''}${log(c)}`;
    const act = c.current ? '<div class="muted" style="margin-top:6px">Gateway đang chạy bản này.</div>'
      : c.blocked ? `<div style="color:var(--bad,#e5484d);margin-top:6px">${esc(c.blocked)}</div>`
        : `${c.older ? '<div style="color:var(--bad,#e5484d);font-weight:700;margin-top:6px">Đây là bản CŨ HƠN bản đang chạy, các tính năng thêm sau bản này sẽ không còn.</div>' : ''}
          <div class="muted" style="margin:6px 0">Gateway chỉ cài sau khi bạn cho phép (hủy giữa chừng được); trước khi khởi động lại các đầu ra được TẮT; bản mới không chạy ổn thì tự quay về bản cũ.</div>
          <button type="button" class="${c.older ? '' : 'primary '}fit" data-fw-ok="${esc(gw)}">${c.older ? 'Cài bản cũ hơn' : 'Cho phép cập nhật firmware'}</button>`;
    return `${open ? body : `<details style="margin-top:4px"><summary>Xem thay đổi</summary>${body}</details>`}${act}`;
  }

  function html(gw, choices, running, { open = true } = {}) {
    if (!choices?.length) return '';
    store.set(gw, { choices, running });
    const sel = choiceOf(gw);
    return `<div data-fw-box="${esc(gw)}" data-open="${open ? 1 : ''}">
      <label style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0"><b>Phiên bản</b>
        <select data-fw-sel="${esc(gw)}" style="flex:1;min-width:0">${choices.map((c) => `<option value="${esc(c.version)}"${c === sel ? ' selected' : ''}>${esc(label(c))}</option>`).join('')}</select></label>
      ${running && !choices.some((c) => c.current) ? `<div class="muted">Đang chạy: ${esc(running)}</div>` : ''}
      <div data-fw-detail>${detail(gw, open)}</div></div>`;
  }

  document.addEventListener('change', (e) => {
    const el = e.target.closest?.('[data-fw-sel]');
    if (!el) return;
    const gw = el.dataset.fwSel;
    picked.set(gw, el.value);
    const box = el.closest('[data-fw-box]');
    box.querySelector('[data-fw-detail]').innerHTML = detail(gw, Boolean(box.dataset.open));
  });

  window.FwSelect = {
    html,
    choice: choiceOf,
    /** Câu hỏi xác nhận trước khi cho phép cài bản đang chọn. */
    confirmText: (name, c, running) => `Cho phép ${name} cài FIRMWARE ${c.version}${running ? ` (đang chạy ${running})` : ''}?${c.older ? '\n\nCHÚ Ý: đây là bản CŨ HƠN.' : ''}\n\nGateway sẽ tự tải bản đó, kiểm chữ ký nhà phát triển rồi cài; bạn hủy giữa chừng được. Các đầu ra (bơm, van…) được TẮT trong lúc khởi động lại (~20 giây); bản mới lỗi thì tự quay về bản cũ.`,
  };
})();
