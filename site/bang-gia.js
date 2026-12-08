'use strict';
/** Giá khi chỉnh nhịp lưu: công thức ở máy chủ (cloud/app/src/planQuote.js), trang chỉ hỏi /bang-gia.json. Thanh trượt như webapp/plan-ranges.js. */
document.addEventListener('DOMContentLoaded', async () => {
  const form = document.getElementById('custom-form');
  const price = document.getElementById('custom-price');
  const usage = document.getElementById('custom-usage');
  if (!form || !price || !usage) return;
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

  const ask = async (query) => { try { return await (await fetch(`bang-gia.json${query}`)).json(); } catch { return null; } };
  const list = await ask('');
  if (!list?.ranges) { usage.textContent = 'Chưa tải được bảng giá, thử lại sau.'; return; }
  const select = form.elements.plan;
  for (const p of list.plans.filter((x) => x.history)) {
    const o = document.createElement('option'); o.value = p.id; o.textContent = `${p.label} (${p.tags} điểm)`; select.appendChild(o);
  }
  let seq = 0; let timer = null;
  const run = async () => {
    const mine = ++seq;
    const r = await ask(`?${new URLSearchParams({ plan: select.value, ...picker.values() })}`);
    if (mine !== seq) return;
    if (!r?.price) { price.textContent = '—'; usage.textContent = 'Chưa tính được giá, thử lại sau.'; return; }
    price.textContent = `${r.price.toLocaleString('vi-VN')}đ một lần`;
    usage.textContent = `${r.extra ? `Gồm ${r.extra.toLocaleString('vi-VN')}đ trả thêm. ` : 'Không phải trả thêm. '}Đã gồm sao lưu dữ liệu.`;
  };
  const picker = sliders(document.getElementById('custom-ranges'), list.ranges, {}, () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  select.addEventListener('change', run);
  form.addEventListener('submit', (e) => e.preventDefault());
  run();
});
