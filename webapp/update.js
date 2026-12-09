'use strict';
/**
 * Lên bản mới khi đang giám sát: security/boot.js tải ngầm rồi báo `app-update-ready`; ở đây KHÔNG tải lại ngay mà hiện
 * thanh "Có bản mới" + nút Cập nhật. Tự áp dụng chỉ khi: vừa mở app và chưa chạm gì, hoặc rời app rồi quay lại và không
 * đang nhập liệu / mở hộp thoại. (Không tải lại lúc app đang ở nền: giữ nguyên luật khoá 60 giây của security/session.js.)
 * Cài đặt → Giao diện có nút "Kiểm tra cập nhật".
 */
(function () {
  const FRESH_MS = 8000;      // vừa mở app
  const AWAY_MS = 3000;       // rời app đủ lâu mới coi là "quay lại"
  const BUSY = '.ctl-modal:not([hidden]),.cf-back:not([hidden]),.mq:not([hidden]),.qs:not([hidden]),.cam-help:not([hidden]),#chat-view:not([hidden])';
  const $ = (id) => document.getElementById(id);
  let pending = null, touched = false, hiddenAt = 0;

  /** Lưu màn đang mở (tab dưới cùng, vị trí cuộn, các mục đang mở) rồi mới tải lại: app.js khôi phục ở lần dựng kế (showDash). Tab con của Cài đặt đã nhớ riêng (setTab). */
  function saveView() {
    try {
      const open = [...document.querySelectorAll('details[open][id], .set-fold.open[id]')].map((d) => d.id);
      sessionStorage.setItem('viewRestore', JSON.stringify({
        t: Date.now(), tab: document.querySelector('nav button.on')?.dataset.tab || '', y: Math.round(window.scrollY || 0), open,
      }));
    } catch { /* bộ nhớ phiên bị chặn: mở lại ở màn mặc định */ }
  }
  const applyNow = () => { saveView(); pending.apply(); };
  const busy = () => !!document.activeElement?.matches?.('input,textarea,select,[contenteditable="true"]') || !!document.querySelector(BUSY);
  const say = (text) => { const m = $('app-update-msg'); if (m) m.textContent = text; };

  function banner() {
    if (!pending || !document.body || $('update-bar')) return;
    const box = document.createElement('div');
    box.id = 'update-bar';
    box.setAttribute('role', 'status');
    box.innerHTML = '<span><b>Có bản mới</b><small>Bấm để dùng ngay, mất vài giây.</small></span><button type="button" class="go">Cập nhật</button><button type="button" class="later" aria-label="Để sau">✕</button>';
    box.querySelector('.go').addEventListener('click', applyNow);
    box.querySelector('.later').addEventListener('click', () => box.remove());
    document.body.appendChild(box);
  }
  function showPending() {
    banner();
    const b = $('app-update-check');
    if (b) b.textContent = 'Cập nhật ngay';
    say('Đã tải bản mới, chờ áp dụng.');
  }

  window.addEventListener('app-update-ready', (e) => {
    e.preventDefault();
    pending = e.detail;
    if (!touched && performance.now() < FRESH_MS) { pending.apply(); return; }
    if (document.body) showPending(); else document.addEventListener('DOMContentLoaded', showPending, { once: true });
  });
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, () => { touched = true; }, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const away = hiddenAt && Date.now() - hiddenAt >= AWAY_MS;
    hiddenAt = 0;
    if (pending && away && !busy()) setTimeout(applyNow, 0);   // sau trình xử lý khoá của session.js
  });

  document.addEventListener('DOMContentLoaded', () => {
    const btn = $('app-update-check');
    if (!btn) return;
    let version = '';
    try { version = JSON.parse(localStorage.getItem('session'))?.version || ''; } catch { /* */ }
    const v = $('app-version');
    if (v) v.textContent = version ? `Bản đang dùng: ${String(version).slice(0, 8)}` : '';
    btn.addEventListener('click', async () => {
      if (pending) { applyNow(); return; }
      btn.disabled = true; say('Đang kiểm tra…');
      const r = await window.AppUpdate?.check();
      btn.disabled = false;
      if (pending) return;
      say(r === 'latest' ? 'Bạn đang dùng bản mới nhất.' : r === 'busy' ? 'Đang tải bản mới…' : 'Chưa kiểm tra được. Xem lại mạng rồi thử lại.');
    });
  });
}());
