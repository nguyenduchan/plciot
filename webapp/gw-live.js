'use strict';
/*
 * Tổng quan LIVE của gateway đang chọn, ở đầu tab Thiết bị: CPU, RAM, flash, nhiệt độ, sóng, tần suất gửi, tốc độ dữ liệu.
 * Chỉ chủ gateway. Số liệu: POST /api/v1/gateway/live (cloud/app/src/gatewayLive.js). Chỉ hỏi khi khung đang hiện và đang mở —
 * thu gọn hoặc rời tab thì board tự về nhịp thường (đỡ tốn data 4G).
 */
(function () {
  const S = window.Security; if (!S) return;
  const box = document.getElementById('gw-live'); const tab = document.getElementById('tab-dash');
  if (!box || !tab) return;
  const POLL_MS = 5000;
  const KEY = 'gwLiveOpen';
  let open = true; try { open = localStorage.getItem(KEY) !== '0'; } catch { /* */ }
  let gw = ''; let data = null; let timer = 0; let busy = false; let last = ''; let failed = '';

  const css = document.createElement('style');
  css.textContent = `
    #gw-live .gl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;background:none;border:0;padding:0;margin:0;min-height:32px;color:inherit;font:inherit;text-align:left;cursor:pointer}
    #gw-live .gl-head b{font-size:16px}#gw-live .gl-head small{opacity:.65;font-size:12px}
    #gw-live .gl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:6px;margin-top:8px}
    #gw-live .gl-grid div{border:1px solid var(--line,#444);border-radius:10px;padding:8px;min-width:0}
    #gw-live .gl-grid small{display:block;opacity:.65;font-size:11px}
    #gw-live .gl-grid b{display:block;font-size:17px;font-variant-numeric:tabular-nums}
    #gw-live .gl-grid b.warn{color:#d97706}#gw-live .gl-grid b.bad{color:#e5484d}
    #gw-live .gl-note{opacity:.65;font-size:12px;margin:8px 0 0}
    #gw-live.gl-stale .gl-grid{opacity:.55}`;
  document.head.appendChild(css);

  const esc = (t) => S.escHtml(String(t ?? ''));
  const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} KB` : `${Math.round(n)} B`);
  const of = (part, total) => `${size(part).replace(/ [KM]?B$/, (u) => (u === size(total).slice(-u.length) ? '' : u))} / ${size(total)}`;   // cùng đơn vị thì ghi một lần
  const rate = (bytes, sec) => `${size(bytes / sec)}/s`;
  const perMin = (n, sec) => { const v = (n * 60) / sec; return v > 0 && v < 10 ? v.toFixed(1) : String(Math.round(v)); };
  const dur = (s) => (s < 3600 ? `${Math.max(1, Math.floor(s / 60))} phút` : s < 86400 ? `${Math.floor(s / 3600)} giờ ${Math.floor((s % 3600) / 60)} phút` : `${Math.floor(s / 86400)} ngày ${Math.floor((s % 86400) / 3600)} giờ`);
  const ago = (ms) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} giây trước` : `${dur(ms / 1000)} trước`);
  const level = (v, warn, bad) => (v >= bad ? 'bad' : v >= warn ? 'warn' : '');
  const low = (v, warn, bad) => (v <= bad ? 'bad' : v <= warn ? 'warn' : '');
  const tile = (label, value, sub, cls) => `<div><small>${esc(label)}</small><b class="${cls || ''}">${esc(value)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>`;
  const LINK = { wifi: 'Wi-Fi', '4g': '4G', eth: 'Dây mạng' };

  function healthTiles(s) {
    const out = [];
    if (s.c0 != null) out.push(tile('CPU', `${s.c0}/${s.c1 ?? 0}%`, 'nhân 0 / nhân 1', level(Math.max(s.c0, s.c1 || 0), 70, 90)));
    // Bộ nhớ: "còn trống / tổng". Firmware cũ chưa gửi tổng thì chỉ hiện phần có.
    const pct = (part, total) => `còn ${Math.round((100 * part) / total)}%`;
    if (s.hf != null) out.push(tile('RAM trống', s.ht ? of(s.hf, s.ht) : size(s.hf), s.ht ? pct(s.hf, s.ht) : '', low(s.hf, 24 * 1024, 16 * 1024)));
    if (s.pf != null) out.push(tile('PSRAM trống', s.pt ? of((s.pt * 1024 * s.pf) / 100, s.pt * 1024) : `${s.pf}%`, s.pt ? `còn ${s.pf}%` : '', low(s.pf, 25, 10)));
    if (s.fu != null) out.push(tile('Flash trống', s.tk ? of(s.fk * 1024, s.tk * 1024) : `${100 - s.fu}%`, s.tk ? pct(s.fk, s.tk) : '', level(s.fu, 81, 93)));
    if (s.nv != null) out.push(tile('Cấu hình trống', s.nt ? `${s.nt - s.nu} / ${s.nt}` : `${100 - s.nv}%`, s.nt ? `mục · còn ${100 - s.nv}%` : '', level(s.nv, 81, 96)));
    if (s.tc != null) out.push(tile('Nhiệt độ chip', `${s.tc} °C`, '', level(s.tc, 76, 86)));
    if (s.sg != null) out.push(tile('Sóng', `${s.sg} dBm`, LINK[s.lk] || s.lk || '', low(s.sg, s.lk === '4g' ? -95 : -75, s.lk === '4g' ? -105 : -85)));
    else if (s.lk) out.push(tile('Đường mạng', LINK[s.lk] || s.lk, ''));
    if (s.up != null) out.push(tile('Chạy liên tục', dur(s.up), s.dr ? `rớt ${s.dr} lần / giờ` : '', s.dr >= 10 ? 'bad' : s.dr >= 4 ? 'warn' : ''));
    return out;
  }

  function trafficTiles(d) {
    const t = d.traffic; const w = t.windowSec;
    const out = [
      tile('Gửi lên', rate(t.upBytes, w), `${perMin(t.upMsgs, w)} gói / phút`),
      tile('Nhận xuống', rate(t.downBytes, w), `${perMin(t.downMsgs, w)} gói / phút`),
      tile('Nhịp số liệu', t.telemetryEveryMs ? `${(t.telemetryEveryMs / 1000).toFixed(t.telemetryEveryMs < 10000 ? 1 : 0)} s` : '—', t.lastUpAt ? `gói cuối ${ago(d.now - t.lastUpAt)}` : 'chưa có gói'),
    ];
    if (d.today) {
      const links = Object.keys(LINK).filter((k) => d.today[k]);
      const total = links.reduce((n, k) => n + d.today[k][0] + d.today[k][1], 0);
      if (links.length) out.push(tile('Data hôm nay', size(total), links.map((k) => LINK[k]).join(' + ')));
    }
    return out;
  }

  function note(d) {
    if (!d.online) return `Gateway đang mất kết nối${d.seenAt ? ` · thấy lần cuối ${ago(d.now - d.seenAt)}` : ''}. Các số của board là lần báo gần nhất.`;
    if (!d.mcu) return '';
    if (d.liveError === 'unknown_op') return 'Firmware của board chưa gửi được số liệu live — cập nhật firmware để xem.';
    if (!d.health) return 'Đang chờ board gửi số liệu…';
    if (!d.health.live) return `Số liệu board lúc ${ago(d.now - d.health.at)}; đang chờ số liệu mới…`;
    return '';
  }

  function paint() {
    if (!gw || (!data && !failed)) { box.hidden = true; last = ''; return; }
    box.hidden = false;
    if (!data) {   // chưa lấy được lần nào: nói rõ thay vì để khung trống
      const err = `<b>Tình trạng gateway</b><p class="gl-note">Chưa lấy được số liệu (${esc(failed)}). Đang thử lại…</p>`;
      if (err !== last) { last = err; box.innerHTML = err; }
      return;
    }
    const d = data;
    const sub = !d.online ? 'mất kết nối' : d.health?.live ? `live · ${ago(d.now - d.health.at)}` : 'trực tuyến';
    let html = `<button type="button" class="gl-head" aria-expanded="${open}"><b>Tình trạng gateway</b><small>${esc(sub)} ${open ? '▲' : '▼'}</small></button>`;
    if (open) {
      const n = note(d);
      html += `<div class="gl-grid">${[...(d.health ? healthTiles(d.health.s) : []), ...trafficTiles(d)].join('')}</div>${n ? `<p class="gl-note">${esc(n)}</p>` : ''}`;
    }
    box.classList.toggle('gl-stale', !d.online);
    if (html === last) return;
    last = html; box.innerHTML = html;
    box.querySelector('.gl-head').onclick = () => {
      open = !open; try { localStorage.setItem(KEY, open ? '1' : '0'); } catch { /* */ }
      paint(); if (open) tick();
    };
  }

  /* "Thiết bị" là tab riêng do industry-engine.js dựng lúc chạy (tab-devs), dựng / gỡ lại khi đổi giao diện: đặt khung lên đầu tab đó.
     Chưa có tab đó thì tạm để ở trang đầu. */
  function place() {
    const devs = document.getElementById('tab-devs');
    if (devs) { if (devs.firstElementChild !== box) devs.prepend(box); return; }
    if (!box.isConnected) tab.insertBefore(box, document.getElementById('dev-panel'));
  }
  const visible = () => { const t = box.closest('.tab'); return !document.hidden && Boolean(t) && !t.hidden; };

  async function tick() {
    clearTimeout(timer);
    place();
    const key = window.DevicesUi?.activeOwnKey?.() || '';
    if (key !== gw) { gw = key; data = null; failed = ''; paint(); }
    // Thu gọn: chỉ hỏi một lần để có dòng tiêu đề, không giữ board gửi dày.
    if (gw && !busy && visible() && (open || !data)) {
      busy = true;
      const asked = gw;
      try {
        const r = await S.api('POST', '/api/v1/gateway/live', { gw: asked });   // {ok, status, body}
        if (asked === gw) {
          if (r.ok) { data = r.body; failed = ''; } else { failed = r.body?.error || `lỗi ${r.status}`; }   // lỗi: giữ số cũ
          paint();
        }
      } finally { busy = false; }
    }
    clearTimeout(timer);
    timer = setTimeout(tick, gw ? POLL_MS : 2000);
  }

  document.addEventListener('gw-active-changed', () => tick());
  document.addEventListener('plc-sol-dom', () => setTimeout(tick, 0));
  document.getElementById('nav')?.addEventListener('click', () => setTimeout(tick, 0));   // vừa mở tab Thiết bị: hỏi ngay
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  tick();
})();
