'use strict';
/**
 * Chế độ màu do người dùng chọn: Tự động (theo máy) · Sáng (nền trắng) · Tối (nền đen). Lưu trên máy này.
 * CSS vẫn viết bằng @media (prefers-color-scheme) như cũ; khi người dùng ép một chế độ thì đổi điều kiện của chính các
 * luật đó thành "luôn đúng" / "luôn sai", nên không phải chép đôi bảng màu. Nạp SAU các <link rel=stylesheet>.
 */
(function () {
  const KEY = 'colorMode';
  const MODES = [{ id: 'auto', name: 'Tự động' }, { id: 'light', name: 'Sáng' }, { id: 'dark', name: 'Tối' }];
  const FEATURE = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi;
  const original = new WeakMap();   // luật @media → điều kiện gốc
  const get = () => { try { const v = localStorage.getItem(KEY); return MODES.some((m) => m.id === v) ? v : 'auto'; } catch { return 'auto'; } };

  function rewrite(rules, mode) {
    for (const r of rules) {
      if (r.media && r.cssRules) {
        if (!original.has(r)) original.set(r, r.media.mediaText);
        const src = original.get(r);
        const next = mode === 'auto' ? src : src.replace(FEATURE, (_, s) => (s.toLowerCase() === mode ? '(min-width: 0px)' : '(max-width: 0px)'));
        if (r.media.mediaText !== next) r.media.mediaText = next;
      }
      if (r.cssRules) rewrite(r.cssRules, mode);
    }
  }
  function apply() {
    const mode = get();
    for (const sheet of document.styleSheets) {
      try { rewrite(sheet.cssRules, mode); } catch { /* chưa tải xong hoặc khác nguồn */ }
    }
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.style.colorScheme = mode === 'auto' ? '' : mode;   // ô nhập, thanh cuộn của trình duyệt
    // màu thanh trạng thái: giữ bản gốc theo máy, ép thì cả hai thẻ cùng một màu
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
      if (!m.dataset.auto) m.dataset.auto = m.content;
      m.content = mode === 'auto' ? m.dataset.auto : (mode === 'dark' ? '#000000' : '#ffffff');
    });
  }
  function set(mode) {
    if (!MODES.some((m) => m.id === mode)) return;
    try { localStorage.setItem(KEY, mode); } catch { /* chế độ riêng tư */ }
    apply(); render();
    document.dispatchEvent(new Event('plc-icstyle'));   // thẻ / biểu đồ vẽ lại theo màu mới
  }
  function render() {
    const host = document.getElementById('color-mode');
    if (!host) return;
    const cur = get();
    host.innerHTML = MODES.map((m) => `<button type="button" data-mode="${m.id}"${m.id === cur ? ' class="sel"' : ''} aria-pressed="${m.id === cur}">${m.name}</button>`).join('');
    host.querySelectorAll('button').forEach((b) => { b.onclick = () => set(b.dataset.mode); });
  }
  apply();
  document.addEventListener('DOMContentLoaded', () => { apply(); render(); });
  window.addEventListener('load', apply);   // bảng kiểu nạp muộn
  window.addEventListener('storage', (e) => { if (e.key === KEY) { apply(); render(); } });
  if (document.readyState !== 'loading') render();
  window.PlcTheme = { get, set, apply };
}());
