'use strict';
/**
 * Giao diện PC ngang (phòng điều khiển) cho MỌI giải pháp — chỉ thêm lớp pc.css + thanh công cụ trên đầu trang.
 *   • PC (có chuột: hover + pointer:fine) LUÔN giao diện ngang, bất kể cỡ cửa sổ; điện thoại LUÔN giao diện dọc (khoá hướng dọc nếu hệ điều hành cho); ?pc=0 tắt, ?pc=1 bật lại (nhớ trong localStorage 'pc-ui')
 *   • đồng hồ, cỡ chữ (zoom 85–175 %), thu gọn thanh bên, toàn màn hình (F), MÀN TREO (W): ẩn thanh bên, giữ màn hình sáng
 * Không đụng dữ liệu / điều khiển: mọi thứ khác là app.js / devices.js như trên điện thoại.
 */
(function () {
  const root = document.documentElement;
  const KEY = 'pc-ui';
  const ZOOMS = [0.85, 1, 1.15, 1.3, 1.5, 1.75];
  const mq = matchMedia('(hover:hover) and (pointer:fine)');
  let pref = { mode: 'auto', zoom: 1, rail: false };
  try { pref = { ...pref, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* mặc định */ }
  const q = new URLSearchParams(location.search).get('pc');
  if (q === '0' || q === '1') pref.mode = q === '0' ? 'off' : 'auto';
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(pref)); } catch { /* không có */ } };
  save();

  let wake = null; let tools = null; let clockT = null;
  const on = () => mq.matches && pref.mode !== 'off';

  async function keepAwake(yes) {
    try {
      if (yes && 'wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
      else if (!yes && wake) { await wake.release(); wake = null; }
    } catch { /* không bắt buộc */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && root.classList.contains('pc-wall')) keepAwake(true); });

  function setWall(yes) {
    root.classList.toggle('pc-wall', yes);
    if (yes) {
      document.querySelector('#nav button[data-tab="dash"]')?.click();
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    keepAwake(yes);
    paint();
  }
  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && root.classList.contains('pc-wall')) setWall(false); paint(); });

  const clockText = () => {
    const d = new Date();
    return { t: d.toLocaleTimeString('vi-VN', { hour12: false }), d: d.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' }) };
  };
  function tick() {
    const c = clockText(); const b = tools?.querySelector('.pc-clock b'); const s = tools?.querySelector('.pc-clock small');
    if (b) { b.textContent = c.t; s.textContent = c.d; }
  }

  function paint() {
    root.style.setProperty('--pc-zoom', String(pref.zoom));
    root.classList.toggle('pc-rail', pref.rail);
    if (!tools) return;
    tools.querySelector('.pc-zoom').textContent = `${Math.round(pref.zoom * 100)}%`;
    tools.querySelector('[data-pc="rail"]').classList.toggle('on', pref.rail);
    tools.querySelector('[data-pc="wall"]').classList.toggle('on', root.classList.contains('pc-wall'));
    tools.querySelector('[data-pc="full"]').classList.toggle('on', Boolean(document.fullscreenElement));
    const ui = tools.querySelector('[data-pc="ui"]'); const pcOn = on();
    ui.textContent = pcOn ? '📱' : '🖥'; ui.title = ui.ariaLabel = pcOn ? 'Về giao diện điện thoại' : 'Giao diện PC';
  }
  const step = (dir) => {
    const i = ZOOMS.findIndex((z) => Math.abs(z - pref.zoom) < 0.01);
    pref.zoom = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? 1 : i) + dir))];
    save(); paint();
  };

  function build() {
    if (tools) return;
    const host = document.querySelector('.hdr-r');
    if (!host) return;
    tools = document.createElement('span');
    tools.id = 'pc-tools';
    tools.innerHTML = `<span class="pc-clock" aria-live="off"><b></b><small></small></span>
      <button type="button" data-pc="zm" title="Chữ nhỏ hơn" aria-label="Chữ nhỏ hơn">A−</button><span class="pc-zoom"></span><button type="button" data-pc="zp" title="Chữ lớn hơn" aria-label="Chữ lớn hơn">A+</button>
      <button type="button" data-pc="rail" title="Thu gọn / mở rộng thanh bên" aria-label="Thu gọn thanh bên">◧</button>
      <button type="button" data-pc="full" title="Toàn màn hình (F)" aria-label="Toàn màn hình">⛶</button>
      <button type="button" data-pc="wall" title="Màn treo: ẩn thanh bên, giữ màn hình sáng (W)" aria-label="Màn treo">📺</button>
      <button type="button" data-pc="ui" title="Về giao diện điện thoại" aria-label="Về giao diện điện thoại">📱</button>`;
    host.prepend(tools);
    tools.addEventListener('click', (e) => {
      const k = e.target.closest('button')?.dataset.pc;
      if (k === 'zm') step(-1);
      else if (k === 'zp') step(1);
      else if (k === 'rail') { pref.rail = !pref.rail; save(); paint(); }
      else if (k === 'full') toggleFull();
      else if (k === 'wall') setWall(!root.classList.contains('pc-wall'));
      else if (k === 'ui') { pref.mode = on() ? 'off' : 'auto'; save(); apply(); }
    });
    tick(); clockT = setInterval(tick, 1000);
    paint();
  }

  function apply() {
    const yes = on();
    root.classList.toggle('pc', yes);
    root.classList.toggle('pc-dev', mq.matches);   // máy có chuột: thanh công cụ (zoom, toàn màn hình…) luôn có, kể cả khi xem giao diện điện thoại
    if (mq.matches) build();
    if (!yes) { root.classList.remove('pc-wall'); keepAwake(false); }
    else build();
    paint();
  }

  document.addEventListener('keydown', (e) => {
    if (!root.classList.contains('pc') || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const k = e.key.toLowerCase();
    if (k === 'f') toggleFull();
    else if (k === 'w') setWall(!root.classList.contains('pc-wall'));
    else if (k === 'escape' && root.classList.contains('pc-wall')) setWall(false);
    else if (k >= '1' && k <= '5') document.querySelectorAll('#nav button[data-tab]')[Number(k) - 1]?.click();
  });

  const back = document.createElement('button');
  back.id = 'pc-back'; back.type = 'button'; back.textContent = '🖥 Giao diện PC';
  back.onclick = () => { pref.mode = 'auto'; save(); apply(); };
  window.addEventListener('DOMContentLoaded', () => { document.body.appendChild(back); apply(); });
  mq.addEventListener?.('change', apply);
  // điện thoại: khoá hướng dọc (chỉ có tác dụng khi app cài / toàn màn hình; trình duyệt thường từ chối thì bỏ qua — giao diện vẫn là dọc)
  if (!mq.matches) { try { screen.orientation?.lock?.('portrait')?.catch(() => {}); } catch { /* không hỗ trợ */ } }
  window.addEventListener('beforeunload', () => clearInterval(clockT));
})();
