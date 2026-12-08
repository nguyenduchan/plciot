'use strict';
/**
 * Thanh trượt chỉnh NHỊP LƯU cho từng khoảng tuổi dữ liệu (docs/BILLING.md). Dùng ở trang Gói dịch vụ và form cấp gói.
 *   ranges = [{key, label, includedSec, min, max}] (GET /api/gateway-plans)
 *   PlanRanges.sliders(host, ranges, values, onChange) → { values() }   kéo sang phải = lưu dày hơn
 *   PlanRanges.describe(ranges, values)                                  mô tả một dòng
 */
(function () {
  const STEPS = 1000;
  const every = (s) => {
    if (s % 86400 === 0) return `${s / 86400} ngày`;
    if (s % 3600 === 0) return `${s / 3600} giờ`;
    if (s % 60 === 0) return `${s / 60} phút`;
    return s > 60 ? `${Math.floor(s / 60)} phút ${s % 60} giây` : `${s} giây`;
  };
  const grid = (s) => (s < 120 ? 1 : s < 600 ? 10 : s < 7200 ? 60 : s < 21600 ? 600 : 3600);
  const secAt = (r, pos) => {
    const raw = r.max * (r.min / r.max) ** (pos / STEPS);
    const g = grid(raw);
    return Math.min(r.max, Math.max(r.min, Math.round(raw / g) * g));
  };
  const posOf = (r, sec) => (r.max === r.min ? 0 : Math.round((STEPS * Math.log(sec / r.max)) / Math.log(r.min / r.max)));

  function sliders(host, ranges, values, onChange) {
    const state = {};
    host.textContent = '';
    for (const r of ranges) {
      const v = Number(values?.[r.key]);
      state[r.key] = v >= r.min && v <= r.max ? v : r.includedSec;
      const box = document.createElement('label');
      box.style.cssText = 'display:grid;gap:2px;margin:0 0 6px';
      const text = document.createElement('span');
      const input = document.createElement('input');
      input.type = 'range'; input.min = '0'; input.max = String(STEPS); input.value = String(posOf(r, state[r.key]));
      input.style.cssText = 'width:100%;margin:0';
      const show = () => { text.textContent = `${r.label}: mỗi ${every(state[r.key])}${state[r.key] === r.includedSec ? ' (đã gồm)' : ''}`; };
      input.addEventListener('input', (e) => { e.stopPropagation(); state[r.key] = secAt(r, Number(input.value)); show(); onChange?.(); });
      show();
      box.append(text, input);
      host.appendChild(box);
    }
    return { values: () => ({ ...state }) };
  }

  const describe = (ranges, values) => ranges.map((r) => `${r.label.toLowerCase()} mỗi ${every(values?.[r.key] || r.includedSec)}`).join(' · ');

  window.PlanRanges = { sliders, describe, every };
}());
