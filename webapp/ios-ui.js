'use strict';
/**
 * Hộp thoại kiểu iPhone (UIAlertController) thay cho alert() / confirm() / prompt() của trình duyệt.
 * Mọi hàm trả Promise: `await IosUI.confirm(…)` → true/false, `await IosUI.prompt(…)` → chuỗi hoặc null (Huỷ), `await IosUI.alert(…)`.
 * Chữ: đoạn đầu (trước dòng trống) hoặc câu hỏi đầu tiên làm tiêu đề, phần còn lại là nội dung. Nhiều hộp thoại xếp hàng, hiện lần lượt.
 */
(function () {
  let queue = Promise.resolve();
  const DESTRUCT = /^\s*(xoá|xóa|gỡ|thu hồi|khoá|khóa|đăng xuất|báo mất|từ chối|tắt)/i;
  const LABELS = ['Xoá', 'Gỡ', 'Thu hồi', 'Khoá', 'Đăng xuất', 'Báo mất', 'Từ chối', 'Tắt'];

  function split(message) {
    const s = String(message ?? '').trim();
    const gap = s.indexOf('\n\n');
    if (gap > 0 && gap <= 90) return [s.slice(0, gap).trim(), s.slice(gap + 2).trim()];
    const m = /^([^\n]{1,80}?[?:])(?:\s+|$)([\s\S]*)$/.exec(s);
    if (m) return [m[1].trim(), m[2].trim()];
    return s.length <= 60 && !s.includes('\n') ? [s, ''] : ['', s];
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function open(kind, message, opts) {
    return new Promise((resolve) => {
      let [title, text] = split(message);
      if (opts.title) { title = opts.title; text = String(message ?? ''); }
      const destructive = opts.destructive ?? (kind === 'confirm' && DESTRUCT.test(title || text));
      const guessed = destructive ? LABELS.find((l) => (title || text).trim().toLowerCase().startsWith(l.toLowerCase())) : null;
      const back = el('div', 'ios-alert-back');
      const box = el('form', 'ios-alert');
      box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-modal', 'true'); box.noValidate = true;
      const body = el('div', 'ios-alert-body');
      if (title) { const h = el('h3', '', title); h.id = 'ios-alert-title'; box.setAttribute('aria-labelledby', h.id); body.append(h); }
      if (text) body.append(el('p', '', text));
      let input = null;
      if (kind === 'prompt') {
        input = el('input');
        input.type = opts.inputType || 'text';
        if (opts.inputMode) input.inputMode = opts.inputMode;
        if (opts.autocomplete) input.autocomplete = opts.autocomplete;
        input.value = opts.value ?? '';
        input.setAttribute('aria-label', title || text || 'Nhập');
        body.append(input);
      }
      const row = el('div', 'ios-alert-actions');
      const ok = el('button', destructive ? 'ios-destructive' : 'ios-default', opts.ok || guessed || 'OK');
      ok.type = 'submit';
      let cancel = null;
      if (kind !== 'alert') {
        cancel = el('button', 'ios-cancel', opts.cancel || 'Huỷ'); cancel.type = 'button';
        row.append(cancel);
      }
      row.append(ok);
      box.append(body, row); back.append(box);
      const before = document.activeElement;
      const none = kind === 'prompt' ? null : kind === 'confirm' ? false : undefined;
      const done = (v) => {
        document.removeEventListener('keydown', key, true);
        if (still()) back.remove(); else { back.classList.add('out'); setTimeout(() => back.remove(), 220); }   // mờ dần như UIAlertController
        try { before?.focus?.({ preventScroll: true }); } catch { /* phần tử đã bị vẽ lại */ }
        resolve(v);
      };
      const key = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(none); return; }
        if (e.key !== 'Tab') return;   // giữ tiêu điểm trong hộp thoại
        const f = [...box.querySelectorAll('input,button')];
        const i = f.indexOf(document.activeElement);
        e.preventDefault(); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
      };
      box.addEventListener('submit', (e) => { e.preventDefault(); done(kind === 'prompt' ? input.value : kind === 'confirm' ? true : undefined); });
      cancel?.addEventListener('click', () => done(none));
      document.addEventListener('keydown', key, true);
      document.body.append(back);
      // thao tác nguy hiểm: tiêu điểm vào Huỷ để lỡ bấm Enter không xoá
      if (input) { input.focus(); input.select(); } else (destructive && cancel ? cancel : ok).focus({ preventScroll: true });
    });
  }

  function show(kind, message, opts = {}) {
    const next = queue.then(() => open(kind, message, opts));
    queue = next.catch(() => {});
    return next;
  }

  /* ---------- Chuyển động ---------- */
  const SPRING = 'cubic-bezier(.32,.72,0,1)';
  function still() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  /**
   * Mở / thu một khối với chiều cao chạy mượt (DisclosureGroup). set(true|false) đặt trạng thái; khi thu, nội dung vẫn hiện
   * tới khi chiều cao co xong rồi mới đặt trạng thái đóng. Bấm tiếp khi đang chạy: kết thúc ngay lượt trước.
   */
  function morph(box, set, on) {
    box.iosEnd?.();
    if (still() || !box.animate || !box.offsetHeight) { set(on); return; }
    const from = box.offsetHeight;
    set(on);
    const to = box.offsetHeight;
    if (!on) { set(true); box.classList.add('ios-closing'); }
    box.classList.add('ios-morphing');
    const run = box.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 360, easing: SPRING, fill: 'forwards' });
    const end = () => {
      if (box.iosEnd !== end) return;
      box.iosEnd = null;
      if (!on) set(false);
      run.cancel();
      box.classList.remove('ios-morphing', 'ios-closing');
    };
    box.iosEnd = end;
    run.onfinish = end;
    setTimeout(end, 500);   // trang nền không chạy animation
  }
  /** Lắc ngang khi nhập sai. */
  function shake(node) {
    if (!node?.animate || !node.offsetHeight || still()) return;
    node.animate([0, -10, 9, -7, 5, -3, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 420, easing: 'ease-out' });
  }
  // mọi <details>: mở và thu đều có chuyển động
  document.addEventListener('click', (e) => {
    const head = e.target.closest?.('summary');
    const box = head?.parentElement;
    if (e.defaultPrevented || !box || box.tagName !== 'DETAILS' || e.target.closest('a,button,input,select')) return;
    e.preventDefault();
    const closing = box.classList.contains('ios-closing');
    morph(box, (v) => { box.open = v; }, closing || !box.open);
  });
  // chuyển trang trong webapp: trang mới đẩy vào từ phải, quay lại thì trượt ngược (UINavigationController)
  window.addEventListener('pagereveal', (e) => {
    if (!e.viewTransition) return;
    const nav = window.navigation?.activation;
    if (nav?.navigationType === 'reload') { e.viewTransition.skipTransition(); return; }
    const from = nav?.from?.url || '';
    const home = /\/(index\.html)?$/.test(window.location.pathname) && from && !/login/.test(from);
    const back = home || (nav?.navigationType === 'traverse' && nav.entry.index < nav.from?.index);
    if (back) {
      document.documentElement.dataset.nav = 'back';
      e.viewTransition.finished.finally(() => { delete document.documentElement.dataset.nav; });
    }
  });

  /* ---------- Màn đợi (#splash trong index.html) ---------- */
  const waiting = new Set(['app', 'devices']);
  let holding = null;   // đang giữ màn đợi tới khi nối được máy chủ
  function hideSplash() {
    const s = document.getElementById('splash');
    if (holding || !s || s.classList.contains('out')) return;
    s.classList.add('out');
    setTimeout(() => s.remove(), 400);
  }
  /** Báo một phần đã sẵn sàng ('app' = đã mở trang chính, 'devices' = đã có danh sách thiết bị); đủ cả thì mở màn đợi. */
  function ready(part) { waiting.delete(part); if (!waiting.size) hideSplash(); }
  window.addEventListener('load', () => setTimeout(hideSplash, 8000));   // mạng chậm / lỗi: không giữ màn đợi mãi

  /**
   * Giữ (hoặc dựng lại) màn đợi cho tới khi isReady() đúng. Sau SKIP_AFTER_MS vẫn chưa được thì hiện nút "Xem số liệu cũ"
   * để người dùng không bị nhốt ngoài app khi mất mạng.
   */
  const SKIP_AFTER_MS = 15000;
  function hold(isReady, { onSkip } = {}) {
    if (holding) { clearInterval(holding.timer); clearTimeout(holding.late); }
    let s = document.getElementById('splash');
    if (!s || s.classList.contains('out')) {
      s?.remove();
      s = document.createElement('div');
      s.id = 'splash';
      s.setAttribute('role', 'status');
      s.innerHTML = '<img src="icon.svg?v=3" alt="" width="76" height="76"><b>Giám sát PLC</b><i class="ios-spin" aria-hidden="true"></i><span></span><a href="index.html">Chờ lâu quá? Tải lại</a>';
      document.body.appendChild(s);
    }
    s.querySelector('span').textContent = 'Đang kết nối tới máy chủ…';
    s.querySelector('button')?.remove();
    const release = () => {
      clearInterval(holding.timer); clearTimeout(holding.late); holding = null;
      if (!waiting.size) hideSplash(); else setTimeout(hideSplash, 4000);   // danh sách thiết bị chậm: không chờ thêm mãi
    };
    holding = {
      timer: setInterval(() => { if (isReady()) release(); }, 200),
      late: setTimeout(() => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = 'Xem số liệu cũ';
        b.onclick = () => { release(); hideSplash(); onSkip?.(); };
        s.appendChild(b);
      }, SKIP_AFTER_MS),
    };
  }

  window.IosUI = {
    ready,
    hold,
    morph,
    shake,
    alert: (message, opts) => show('alert', message, opts),
    confirm: (message, opts) => show('confirm', message, opts),
    prompt: (message, value = '', opts = {}) => show('prompt', message, { ...opts, value }),
  };
}());
