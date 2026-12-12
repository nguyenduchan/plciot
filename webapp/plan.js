'use strict';
/**
 * Gói dịch vụ trên webapp — TÍNH THEO GATEWAY (cloud/app/src/gatewayLicense.js):
 *   - Board Waveshare: miễn phí 2 thiết bị, chỉ dữ liệu trực tiếp (không lưu lịch sử trên máy chủ).
 *   - Gateway C#: chưa có giấy phép thì chỉ xem trực tiếp, không điều khiển.
 *   - Mua thêm theo thiết bị: tháng / năm / trọn đời gateway → lưu lịch sử (mặc định 1 mẫu/phút, 30 ngày).
 *   PlanUi.show(code)   hộp giải thích (thiết bị bị khoá / gateway chỉ xem) kèm nút "Xem gói"
 *   PlanUi.goUpgrade()  chuyển sang Cài đặt gateway → Gói dịch vụ (bảng chỉ hiện gateway đang mở)
 *   PlanUi.update(sub)  tải lại bảng giấy phép theo dữ liệu server
 * Không thanh toán trong app: khách chat, quản trị viên cấp giấy phép trên trang quản trị.
 */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const vnd = (n) => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`;
  const fmtMs = (ms) => (!ms ? '' : ms >= 60000 ? `${Math.round(ms / 60000)} phút` : `${Math.round(ms / 1000)} giây`);
  const fmtDate = (t) => new Date(t).toLocaleDateString('vi-VN');
  let sub = null; let username = '';
  let data = null;   // { gateways, prices }
  // Thời gian lưu lịch sử khách chọn ở ĐẦU phần Gói dịch vụ (áp cho bảng giá mọi gói). Tần suất lưu cố định 1 phút — không có bộ chọn.
  let keepDays = (() => { try { return Number(localStorage.getItem('planKeepDays')) || 30; } catch { return 30; } })();
  const options = () => data?.prices?.retentionOptions?.length ? data.prices.retentionOptions : (data?.prices ? [{ days: data.prices.licensed?.retentionDays || 30, month: data.prices.month, year: data.prices.year, lifetime: data.prices.lifetime }] : []);
  const chosen = () => options().find((o) => o.days === keepDays) || options()[0] || null;

  async function get(path, session) {
    try { const r = await fetch(`${session.apiBase || location.origin}${path}`, { headers: { Authorization: `Bearer ${session.token}` } }); return r.ok ? await r.json() : null; } catch { return null; }
  }

  /* ---------- Gói mua vĩnh viễn theo mỗi gateway ---------- */
  const keptOf = (p) => ({ storeSec: p.storeMs / 1000, ...Object.fromEntries((p.tierSecs || []).map((v, i) => [`t${i + 1}Sec`, v])) });
  let ranges = []; let picker = null; let chosenSecs = {};
  function planRow(g) {
    const p = g.plan;
    const over = !p.controlOnly && p.tags != null && g.usedTags > p.tags;
    const until = p.launch ? `đang dùng chuyển tiếp đến ${fmtDate(p.expiresAt)}` : p.lifetime ? 'vĩnh viễn theo gateway' : p.active ? `hết hạn ${fmtDate(p.expiresAt)}` : p.keepingHistory ? 'lịch sử cũ còn được giữ tạm' : '';
    const use = p.controlOnly ? `Chỉ điều khiển, tối đa ${p.tags} điểm`
      : `Đang dùng ${g.usedTags}${p.launch ? '' : ` / ${p.tags}`} điểm cảm biến${over ? ` — ${g.usedTags - p.tags} điểm bị khoá` : ''}`;
    return `<div class="plan-row${p.active ? ' cur' : ''}"><b>${esc(g.name || g.device)}</b> <span class="tag">${esc(p.label)}</span>
      <small style="display:block">${use} · ${p.history ? `lưu lịch sử vĩnh viễn (${window.PlanRanges.describe(ranges, keptOf(p))})` : 'không lưu lịch sử'}${until ? ` · ${until}` : ''}</small></div>`;
  }
  const features = (p) => [p.controlOnly ? `chỉ điều khiển, ${p.tags} điểm` : `giám sát + điều khiển, ${p.tags} điểm cảm biến`,
    p.history ? 'lưu lịch sử vĩnh viễn, cũ dần thì thưa dần' : 'không lưu lịch sử', p.members ? `${p.members} người dùng` : 'không giới hạn người dùng'].join(' · ');
  function storeBox(gp) {
    const stored = gp.plans.filter((p) => p.history);
    return `<details class="plan-row" id="plan-store"><summary><b>Chỉnh nhịp lưu và xem giá</b> (gói có lưu lịch sử)</summary>
      <label>Gói <select id="ps-plan">${stored.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('')}</select></label>
      <div id="ps-ranges"></div>
      <small id="ps-price" style="display:block">…</small>
      <small style="display:block">Kéo sang phải để lưu dày hơn. Chỉnh thưa đi không phải trả thêm, giá không thấp hơn giá gói. Giá đã gồm sao lưu dữ liệu.</small></details>`;
  }
  let quoteSeq = 0;
  async function quoteStore() {
    const out = document.getElementById('ps-price');
    let session = null; try { session = JSON.parse(localStorage.getItem('session')); } catch { /* */ }
    if (!out || !session?.token) return;
    const q = new URLSearchParams({ plan: document.getElementById('ps-plan').value, ...(chosenSecs = picker?.values() || {}) });
    const seq = ++quoteSeq;
    const r = await get(`/api/gateway-plans/quote?${q}`, session);
    if (seq !== quoteSeq) return;
    out.innerHTML = r ? `Giá một lần: <b>${vnd(r.price)}</b>${r.extra ? ` (gồm ${vnd(r.extra)} trả thêm cho nhịp lưu)` : ''}` : 'Chưa tính được giá.';
  }
  function renderPlans(host) {
    const gp = data.plans || { gateways: [], plans: [] };
    ranges = gp.ranges || [];
    const gateways = gp.gateways.filter(window.inScope).map(planRow).join('') || '<p class="help">Gateway này chưa có thông tin gói.</p>';
    const prices = `<details class="plan-row"><summary><b>Bảng giá gói</b> (mỗi gateway, mua một lần, chưa VAT)</summary>${gp.plans.map((p) => `<small style="display:block"><b>${esc(p.label)}: ${vnd(p.price)}</b> · ${features(p)}</small>`).join('')}<small style="display:block">1 điểm cảm biến = 1 giá trị đo hoặc 1 điểm điều khiển. Gói có lưu: ${window.PlanRanges.describe(ranges, {})}; đã gồm sao lưu. Vĩnh viễn theo gateway. Mua hoặc đổi gói: bấm "Chat để mua".</small></details>`;
    host.innerHTML = gateways + (window.IN_ANDROID_APP ? '' : prices + (gp.ranges ? storeBox(gp) : ''));
    const box = document.getElementById('ps-ranges');
    let timer = null;
    picker = box ? window.PlanRanges.sliders(box, ranges, chosenSecs, () => { clearTimeout(timer); timer = setTimeout(quoteStore, 200); }) : null;
    document.getElementById('plan-days-box')?.remove();
    quoteStore();
    window.dispatchEvent(new Event('plan-table-rendered'));
  }

  async function load() {
    let session = null; try { session = JSON.parse(localStorage.getItem('session')); } catch { /* */ }
    if (!session?.token) return;
    try {
      const r = await fetch(`${session.apiBase || location.origin}/api/gateway-licenses`, { headers: { Authorization: `Bearer ${session.token}` } });
      if (!r.ok) return;
      data = await r.json();
      if (data.prices && !data.prices.enabled) data.plans = await get('/api/gateway-plans', session);
      render();
      window.dispatchEvent(new Event('plan-prices'));
    } catch { /* không tải được: giữ bảng cũ */ }
  }

  const kindName = (k) => (k === 'mcu' ? 'Board Waveshare' : 'Gateway PC (C#)');
  const TERM = { month: 'tháng', year: 'năm', lifetime: 'trọn đời gateway' };

  function statusOf(g, p) {
    if (g.licensed) {
      const L = g.license;
      const until = L.term === 'lifetime' ? 'trọn đời gateway' : `hết hạn ${fmtDate(L.expiresAt)}`;
      return `Đã mua ${L.devices} thiết bị (${TERM[L.term] || L.term}, ${until}) + ${g.freeDevices} thiết bị miễn phí (không lưu cloud) · thiết bị đã mua lưu lịch sử ${g.retentionDays > 0 ? g.retentionDays + ' ngày' : 'không giới hạn'}${g.storeEveryMs ? `, mỗi ${fmtMs(g.storeEveryMs)} một mẫu` : ''}`;
    }
    const lapsed = g.license?.lapsedAt ? ' Giấy phép cũ đã hết hiệu lực.' : g.license && !g.license.active ? ' Giấy phép đã hết hạn.' : '';
    if (g.kind === 'mcu') return `Miễn phí ${g.freeDevices} thiết bị · chỉ dữ liệu trực tiếp (không lưu lịch sử)${g.control ? ' · có điều khiển' : ''}.${lapsed}`;
    return `Chưa có giấy phép · chỉ xem trực tiếp ${p?.unlicensed?.pc?.viewDevices ?? 2} thiết bị, chưa điều khiển, không lưu lịch sử.${lapsed}`;
  }

  /**
   * Gợi ý mua cho MỘT gateway theo số thiết bị đang dùng + thời gian lưu đang chọn:
   *  cần mua = thiết bị đang dùng − suất miễn phí (board 2, PC 0) − đã có giấy phép; so 3 cách trả, chỉ ra mốc hoà vốn
   *  (trả năm rẻ hơn tháng khi dùng ≥ year/month tháng; trọn đời rẻ hơn trả năm khi dùng ≥ lifetime/year năm).
   */
  function advice(g, o) {
    if (!o) return '';
    const extra = data?.prices?.freeWithLicense?.[g.kind] ?? 2;   // mua rồi được thêm chừng này thiết bị miễn phí
    const have = g.licensed ? g.paidDevices : 0;
    // Để GIÁM SÁT hết: số đã mua + extra ≥ đang dùng (PC phải mua ít nhất 1 mới điều khiển được). Để LƯU CLOUD hết: mua bằng số đang dùng.
    let watch = Math.max(0, g.usedDevices - extra - have);
    if (g.kind === 'pc' && !g.licensed && g.usedDevices > 0) watch = Math.max(watch, 1);
    if (!g.licensed && g.kind === 'mcu' && g.usedDevices <= g.freeDevices) watch = 0;
    const store = Math.max(0, g.usedDevices - have);
    const cost = (n) => `${vnd(n * o.month)}/tháng · <b>${vnd(n * o.year)}/năm</b> · ${vnd(n * o.lifetime)} trọn đời`;
    const parts = [];
    if (watch) parts.push(`để giám sát + điều khiển đủ ${g.usedDevices} thiết bị: mua thêm <b>${watch}</b> (${cost(watch)}) — mua bao nhiêu cũng được thêm ${extra} thiết bị miễn phí`);
    if (store && store !== watch) parts.push(`muốn LƯU CLOUD cả ${g.usedDevices} thiết bị: mua thêm <b>${store}</b> (${cost(store)}); thiết bị miễn phí chỉ có dữ liệu trực tiếp`);
    if (!parts.length) return '';
    const yBreak = o.month ? Math.ceil(o.year / o.month) : 0;
    const lBreak = o.year ? Math.round((o.lifetime / o.year) * 10) / 10 : 0;
    return `Gợi ý: ${parts.join('; ')}. Trả năm lợi hơn trả tháng nếu dùng từ ${yBreak} tháng; trọn đời lợi hơn trả năm nếu dùng trên ${lBreak} năm.`;
  }

  function render() {
    const host = document.getElementById('plan-table');
    if (!host) return;
    if (data?.prices && !data.prices.enabled) { renderPlans(host); return; }
    const p = data?.prices;
    const gws = (data?.gateways || []).filter(window.inScope);
    const rows = gws.length
      ? gws.map((g) => {
        const over = g.usedDevices > g.deviceLimit;
        return `<div class="plan-row${g.licensed ? ' cur' : ''}"><b>${esc(g.name || g.device)}</b> <span class="tag">${esc(kindName(g.kind))}</span>${g.licensed ? ' <span class="tag">có giấy phép</span>' : ''}
          <small>ID ${esc(g.device)} · đang dùng ${g.usedDevices}/${g.deviceLimit} thiết bị${over ? ` — ${g.usedDevices - g.deviceLimit} thiết bị bị khoá` : ''}</small>
          <small>${esc(statusOf(g, p))}</small>${(() => { const a = advice(g, chosen()); return a ? `<small class="plan-advice">💡 ${a}</small>` : ''; })()}</div>`;
      }).join('')
      : '<p class="help">Chưa có gateway nào. Thêm gateway trước, rồi quay lại đây để xem giấy phép.</p>';
    if (window.IN_ANDROID_APP) { host.innerHTML = rows.replace(/<small class="plan-advice">[\s\S]*?<\/small>/g, ''); return; }   // chỉ xem tình trạng, không giá
    const o = chosen();
    if (o) keepDays = o.days;
    const keepSel = options().length ? `<div class="plan-keep" style="margin:0 0 10px"><label><b>Thời gian lưu lịch sử</b> <select id="plan-keep">${options().map((x) => `<option value="${x.days}"${x.days === keepDays ? ' selected' : ''}>${x.days >= 365 ? Math.round(x.days / 365) + ' năm' : x.days + ' ngày'}</option>`).join('')}</select></label>
      <small class="help" style="display:block">Áp cho giá mọi gói bên dưới. Lưu ${fmtMs(p?.storeEveryMs || 60000)} một mẫu (giá trị trung bình); xem trực tiếp 1 giây/lần khi mở app — không cần chọn tần suất.</small></div>` : '';
    const price = p && o ? `<div class="plan-row"><b>Bảng giá — lưu ${o.days} ngày (mỗi thiết bị, chưa VAT)</b>
      <small>Theo tháng: <b>${vnd(o.month)}</b> · theo năm: <b>${vnd(o.year)}</b> · trọn đời gateway: <b>${vnd(o.lifetime)}</b></small>
      <small>Có giấy phép: lưu lịch sử ${o.days} ngày (mỗi ${fmtMs(p.storeEveryMs || 60000)} một mẫu), điều khiển, xuất báo cáo. Board Waveshare được miễn phí ${p.freeDevices?.mcu ?? 2} thiết bị (chỉ dữ liệu trực tiếp); gateway PC (C#) luôn cần giấy phép.</small>
      <small>Trọn đời = theo vòng đời gateway: gateway mất kết nối liên tục ${p.offlineExpireDays} ngày thì giấy phép hết hiệu lực; gateway hỏng được chuyển giấy phép sang máy mới ${p.transfersAllowed} lần.</small></div>` : '';
    host.innerHTML = keepSel + rows + price;
    let box = document.getElementById('plan-days-box');
    if (!box) { box = document.createElement('div'); box.id = 'plan-days-box'; host.insertAdjacentElement('afterend', box); }
    box.innerHTML = '<p class="help">Dữ liệu trực tiếp: 1 giây/lần khi đang mở app, 1 phút/lần khi không ai xem. Giá chỉ để tham khảo, chưa phải đơn đặt hàng; giấy phép chỉ được cấp sau khi bạn chat với quản trị viên và được xác nhận.</p>';
    window.dispatchEvent(new Event('plan-table-rendered'));
  }

  function reasonText(code) {
    if (code === 'widget_locked' && data?.prices && !data.prices.enabled) return 'Điểm này không nằm trong gói của gateway (vượt số điểm cảm biến, hoặc gói Miễn phí chỉ điều khiển). Đổi gói để dùng.';
    if (code === 'widget_locked') return 'Thiết bị này vượt số thiết bị được dùng trên gateway (board Waveshare miễn phí 2 thiết bị; thêm nữa cần giấy phép). Thiết bị bị khoá thì làm mờ, không cập nhật dữ liệu và không điều khiển được.';
    if (code === 'license_view_only') return 'Gateway này chưa có giấy phép nên chỉ xem dữ liệu trực tiếp, chưa điều khiển được.';
    return esc(window.ErrText ? window.ErrText(code) : code);
  }

  function goUpgrade() {
    document.getElementById('plan-sheet')?.remove();
    if (typeof window.showTab === 'function') window.showTab('gwset');
    const p = document.getElementById('plan-sec');
    if (p) {
      setTimeout(() => { p.open = true; }, 100);
      setTimeout(() => { p.scrollIntoView({ behavior: 'smooth', block: 'start' }); p.classList.add('plan-flash'); setTimeout(() => p.classList.remove('plan-flash'), 2200); }, 150);
    }
    load();
  }

  /** Mở khung chat với quản trị viên. KHÔNG tự gửi gì; không tạo đơn, không thanh toán. */
  function copyRequest() {
    document.getElementById('plan-sheet')?.remove();
    if (window.SupportChat) window.SupportChat.open();
  }

  function show(code) {
    document.getElementById('plan-sheet')?.remove();
    if (window.IN_ANDROID_APP) { window.alert(code === 'widget_locked' ? 'Thiết bị này đang bị khoá theo gói của gateway.' : 'Gói của gateway này chưa có chức năng đó.'); return; }
    const locked = code === 'widget_locked';
    const el = document.createElement('div');
    el.id = 'plan-sheet'; el.className = 'cam-help';
    el.innerHTML = `<div class="sheet" role="dialog" aria-label="${locked ? 'Thiết bị bị khoá' : 'Cần giấy phép'}">
      <h3>${locked ? '🔒 Thiết bị bị khoá' : 'Chưa thực hiện được'}</h3>
      <p>${reasonText(code)}</p>
      <p class="note">Cách xử lý:</p>
      <ol>
        <li>Bấm <b>Xem gói</b> để xem giấy phép từng gateway và bảng giá.</li>
        <li>Bấm <b>Chat để mua</b> để nhắn quản trị viên.</li>
        <li>Khi đã được cấp, tải lại trang là dùng được ngay.</li>
        ${locked ? '<li>Hoặc gỡ bớt thiết bị trên gateway đó.</li>' : ''}
      </ol>
      <div class="row"><button type="button" class="primary" id="ps-up">Xem gói</button><button type="button" class="fit" id="ps-copy">Chat để mua</button><button type="button" class="fit" id="ps-close">Đóng</button></div>
    </div>`;
    document.body.appendChild(el);
    el.addEventListener('click', (e) => { if (e.target === el) el.remove(); });
    el.querySelector('#ps-close').onclick = () => el.remove();
    el.querySelector('#ps-up').onclick = goUpgrade;
    el.querySelector('#ps-copy').onclick = copyRequest;
  }

  document.addEventListener('plc-gw-scope', () => { if (data) render(); else load(); });
  document.addEventListener('input', (e) => { if (e.target?.id === 'ps-plan') quoteStore(); });
  document.addEventListener('change', (e) => {
    if (e.target?.id !== 'plan-keep') return;
    keepDays = Number(e.target.value) || 30;
    try { localStorage.setItem('planKeepDays', String(keepDays)); } catch { /* */ }
    render();
    window.dispatchEvent(new Event('plan-prices'));
  });

  function update(s, _p, name) {
    sub = s || sub; if (name) username = name;
    load();
  }

  document.addEventListener('DOMContentLoaded', () => {
    const b = document.getElementById('plan-copy');
    if (b) { b.textContent = 'Chat để mua'; b.addEventListener('click', copyRequest); }
    render();
  });
  window.PlanUi = {
    show, goUpgrade, update, copyRequest, reload: load,
    get plans() { return []; },
    get licenses() { return data; },
    current: () => sub?.plan || 'free',
    currentLabel: () => 'Tính theo gateway',
    username: () => username,
    selectedDays: () => keepDays,
    chosenPrice: () => chosen(),
    setDays: () => {},
    allowedDays: [],
    priceOf: () => ({ q: null, widgets: null, days: 30 }),
    expiresAt: () => null,
  };
}());
