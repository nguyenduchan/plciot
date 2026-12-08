'use strict';
/**
 * Form cấp / đổi GÓI MUA VĨNH VIỄN cho MỘT gateway (PUT /api/admin/gateway-plans/:site/:device — cloud/app/src/billing.js).
 * Dùng chung cho chat hỗ trợ và trang Gateway; chỉ dựng sau khi đã chọn đúng gateway (thẻ AdminWho).
 *   AdminPlan.form(host, {site, device, who:()=>thẻ, notify(text,bad), onGranted(info), pay?(lựa chọn)})
 * Không thu tiền trong hệ thống: admin tự kiểm tra tiền về rồi mới cấp (docs/BILLING.md, docs/CHAT-COMPLIANCE.md).
 */
(function () {
  const ERR = { bad_plan: 'Gói không hợp lệ.', bad_store: 'Nhịp lưu không hợp lệ cho gói này.', gateway_not_found: 'Gateway chưa đăng ký trên server (không có tem).', owner_mismatch: 'Hai gateway phải cùng một chủ.', no_paid_plan: 'Gateway này không có gói trả phí để chuyển.', target_has_plan: 'Gateway thay thế đã có gói trả phí.',
    reauth_required: 'Hãy đăng xuất rồi đăng nhập lại trước khi cấp gói.', step_up_required: 'Cần xác nhận bằng vân tay / Authenticator.', rate_limited: 'Thao tác quá nhanh, chờ một chút.', admin_network_required: 'Mạng này không được phép thao tác quản trị.' };
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  const vnd = (n) => `${Math.round(n).toLocaleString('vi-VN')}đ`;
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };

  async function api(path, method = 'GET', body, retried) {
    const ctl = read('ctl')?.token;
    const r = await fetch(path, { method, cache: 'no-store', headers: { Authorization: `Bearer ${read('session')?.token || ''}`, ...(ctl ? { 'X-Control-Token': ctl } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && j.error === 'step_up_required' && !retried && window.Ctl) {
      try { localStorage.removeItem('ctl'); } catch { /* */ }
      if (await window.Ctl.unlock(j)) return api(path, method, body, true);
    }
    if (!r.ok) throw new Error(ERR[j.error] || j.error || `Lỗi ${r.status}`);
    return j;
  }

  let catalog = null;
  const loadCatalog = async () => { if (!catalog) catalog = await api('/api/gateway-plans'); return catalog; };

  async function form(host, o) {
    host.textContent = 'Đang tải bảng giá…';
    let c;
    try { c = await loadCatalog(); } catch (e) { host.textContent = e.message; return; }
    if (!host.isConnected) return;
    host.textContent = '';
    host.style.cssText = 'display:grid!important;gap:6px;width:100%';
    const field = (label, node) => { const l = el('label', label); l.style.cssText = 'display:grid;gap:2px;margin:0;font-size:12px'; node.style.margin = '0'; l.appendChild(node); return l; };
    const sel = el('select');
    for (const p of c.plans) { const opt = el('option', p.id === 'trial' ? `${p.label} (kết thúc gói trả phí)` : `${p.label} · ${p.tags} điểm · ${vnd(p.price)}`); opt.value = p.id; sel.appendChild(opt); }
    const cur = o.who?.()?.plan;
    sel.value = cur && cur.active && [...sel.options].some((x) => x.value === cur.id) ? cur.id : 'basic';
    const store = el('div'); store.style.cssText = 'grid-column:1/-1;font-size:12px';
    const kept = cur?.history ? { storeSec: cur.storeMs / 1000, ...Object.fromEntries((cur.tierSecs || []).map((v, i) => [`t${i + 1}Sec`, v])) } : {};
    let timer = null;
    const picked = window.PlanRanges.sliders(store, c.ranges, kept, () => { clearTimeout(timer); timer = setTimeout(() => sync(), 200); });
    const note = el('input'); note.maxLength = 200; note.placeholder = 'Phiếu thu, ngày chuyển khoản…'; note.autocomplete = 'off';
    const grid = el('div'); grid.style.cssText = 'display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(130px,1fr))';
    grid.append(field('Gói', sel), field('Ghi chú', note), store);
    const price = el('div', null, 'help'); price.style.margin = '0';
    const row = el('div'); row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    const go = el('button', null, 'primary fit'); go.type = 'button';
    row.appendChild(go);

    const stored = () => Boolean(c.plans.find((p) => p.id === sel.value)?.history);
    const choice = () => ({ plan: sel.value, ...(stored() ? picked.values() : {}), note: note.value.trim() });
    const label = () => c.plans.find((p) => p.id === sel.value)?.label || sel.value;
    let amount = null; let seq = 0;
    let payBtn = null;
    if (o.pay) {
      payBtn = el('button', '💳 Gửi hướng dẫn thanh toán', 'fit'); payBtn.type = 'button';
      payBtn.addEventListener('click', async () => { payBtn.disabled = true; try { await o.pay({ ...choice(), label: label() }); } finally { payBtn.disabled = false; } });
      row.appendChild(payBtn);
    }
    const sync = async () => {
      const trial = sel.value === 'trial';
      store.style.display = stored() ? 'block' : 'none';
      go.textContent = trial ? 'Kết thúc gói trả phí' : '✓ Cấp gói';
      if (payBtn) payBtn.hidden = trial;
      const mine = ++seq; amount = null;
      if (trial) { price.textContent = 'Gateway về gói Miễn phí (chỉ điều khiển) ngay. Lịch sử đã lưu còn được giữ tạm.'; return; }
      const { note: _note, ...q } = choice();
      try {
        const r = await api(`/api/gateway-plans/quote?${new URLSearchParams(q)}`);
        if (mine !== seq) return;
        amount = r.price;
        price.textContent = `Giá một lần, vĩnh viễn theo gateway: ${vnd(r.price)}.${stored() ? ' Đã gồm sao lưu.' : ''}${r.extra ? ` Gồm ${vnd(r.extra)} trả thêm cho nhịp lưu.` : ''} Cấp gói mới thay gói đang có.`;
      } catch (e) { if (mine === seq) price.textContent = e.message; }
    };
    sel.addEventListener('input', sync);
    sync();

    go.addEventListener('click', async () => {
      const ch = choice();
      const what = ch.plan === 'trial' ? 'Kết thúc gói trả phí (về Miễn phí)?' : `Cấp gói “${label()}” vĩnh viễn${amount != null ? ` — ${vnd(amount)}` : ''}${ch.storeSec ? ` (${window.PlanRanges.describe(c.ranges, ch)})` : ''}?\nChỉ bấm khi đã tự kiểm tra tiền về ngoài hệ thống.`;
      if (!await window.IosUI.confirm(`${what}\n\n${window.AdminWho.line(o.who?.())}`)) return;
      go.disabled = true;
      try {
        const r = await api(`/api/admin/gateway-plans/${encodeURIComponent(o.site)}/${encodeURIComponent(o.device)}`, 'PUT', ch);
        o.notify?.(ch.plan === 'trial' ? 'Đã kết thúc gói trả phí.' : `Đã cấp gói ${r.plan.label}.`);
        await o.onGranted?.({ ...r, ended: ch.plan === 'trial' });
      } catch (e) { o.notify?.(e.message, true); } finally { go.disabled = false; }
    });
    host.append(grid, price, row);
    if (cur?.active && !cur.launch && cur.id !== 'trial') warranty(host, o);
  }

  /** Bảo hành: chuyển gói đang có sang gateway thay thế của cùng chủ, không thu tiền. */
  async function warranty(host, o) {
    const base = `/api/admin/gateway-plans/${encodeURIComponent(o.site)}/${encodeURIComponent(o.device)}`;
    let list = [];
    try { list = (await api(`${base}/replacements`)).gateways; } catch { return; }
    if (!list.length || !host.isConnected) return;
    const box = el('div'); box.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center';
    const sel = el('select'); sel.style.margin = '0';
    for (const g of list) { const opt = el('option', `${g.name || '(chưa đặt tên)'} · ${g.device} · ${g.plan.label}`); opt.value = `${g.site}/${g.device}`; sel.appendChild(opt); }
    const btn = el('button', 'Hỏng trong bảo hành: chuyển gói', 'fit'); btn.type = 'button';
    btn.addEventListener('click', async () => {
      const [toSite, toDevice] = sel.value.split('/');
      if (!await window.IosUI.confirm(`Chuyển gói (miễn phí, bảo hành) sang: ${sel.selectedOptions[0].textContent}?\nGateway cũ về Miễn phí, lịch sử không chuyển theo.\n\nTừ: ${window.AdminWho.line(o.who?.())}`)) return;
      btn.disabled = true;
      try {
        await api(`${base}/transfer`, 'POST', { toSite, toDevice });
        o.notify?.(`Đã chuyển gói sang ${toDevice}.`);
        box.remove();
      } catch (e) { o.notify?.(e.message, true); btn.disabled = false; }
    });
    box.append(sel, btn);
    host.append(box);
  }

  window.AdminPlan = { form };
}());
