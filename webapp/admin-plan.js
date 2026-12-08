'use strict';
/**
 * Form cấp / gia hạn GÓI THEO TAG cho MỘT gateway (PUT /api/admin/gateway-plans/:site/:device — cloud/app/src/billing.js).
 * Dùng chung cho chat hỗ trợ và trang Gateway; chỉ dựng sau khi đã chọn đúng gateway (thẻ AdminWho).
 *   AdminPlan.form(host, {site, device, who:()=>thẻ, notify(text,bad), onGranted(info), pay?(lựa chọn)})
 * Không thu tiền trong hệ thống: admin tự kiểm tra tiền về rồi mới cấp (docs/BILLING.md, docs/CHAT-COMPLIANCE.md).
 */
(function () {
  const ERR = { bad_plan: 'Gói không hợp lệ.', bad_months: 'Số tháng từ 1 đến 36.', bad_extra_tags: 'Tag thêm chỉ dùng cho gói Nhà máy.', gateway_not_found: 'Gateway chưa đăng ký trên server (không có tem).',
    reauth_required: 'Hãy đăng xuất rồi đăng nhập lại trước khi cấp gói.', step_up_required: 'Cần xác nhận bằng vân tay / Authenticator.', rate_limited: 'Thao tác quá nhanh, chờ một chút.', admin_network_required: 'Mạng này không được phép thao tác quản trị.' };
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  const vnd = (n) => `${Math.round(n).toLocaleString('vi-VN')}đ`;
  const day = (t) => new Date(t).toLocaleDateString('vi-VN');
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

  /** Tiền của một kỳ: đủ 12 tháng tính theo giá năm (yearMonths tháng). */
  function total(p, months, extra, yearMonths) {
    const month = p.vndMonth + extra * (p.extraTagVnd || 0);
    return Math.floor(months / 12) * month * yearMonths + (months % 12) * month;
  }

  async function form(host, o) {
    host.textContent = 'Đang tải bảng giá…';
    let c;
    try { c = await loadCatalog(); } catch (e) { host.textContent = e.message; return; }
    if (!host.isConnected) return;
    host.textContent = '';
    host.style.cssText = 'display:grid!important;gap:6px;width:100%';
    const field = (label, node) => { const l = el('label', label); l.style.cssText = 'display:grid;gap:2px;margin:0;font-size:12px'; node.style.margin = '0'; l.appendChild(node); return l; };
    const sel = el('select');
    for (const p of c.plans) { const opt = el('option', p.id === 'trial' ? `${p.label} (kết thúc gói trả phí)` : `${p.label} · ${p.tags} tag · ${vnd(p.vndMonth)}/tháng`); opt.value = p.id; sel.appendChild(opt); }
    const cur = o.who?.()?.plan;
    sel.value = cur && cur.active && cur.id !== 'trial' ? cur.id : 'basic';
    const months = el('input'); months.type = 'number'; months.min = '1'; months.max = '36'; months.value = '1'; months.inputMode = 'numeric';
    const extra = el('input'); extra.type = 'number'; extra.min = '0'; extra.value = '0'; extra.inputMode = 'numeric';
    const note = el('input'); note.maxLength = 200; note.placeholder = 'Phiếu thu, ngày chuyển khoản…'; note.autocomplete = 'off';
    const grid = el('div'); grid.style.cssText = 'display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(130px,1fr))';
    const fm = field('Số tháng', months); const fx = field('Tag thêm', extra);
    grid.append(field('Gói', sel), fm, fx, field('Ghi chú', note));
    const price = el('div', null, 'help'); price.style.margin = '0';
    const row = el('div'); row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    const go = el('button', null, 'primary fit'); go.type = 'button';
    row.appendChild(go);

    const choice = () => ({ plan: sel.value, months: Number(months.value) || 1, extraTags: sel.value === 'factory' ? Number(extra.value) || 0 : 0, note: note.value.trim() });
    const label = () => c.plans.find((p) => p.id === sel.value)?.label || sel.value;
    let payBtn = null;
    if (o.pay) {
      payBtn = el('button', '💳 Gửi hướng dẫn thanh toán', 'fit'); payBtn.type = 'button';
      payBtn.addEventListener('click', async () => { payBtn.disabled = true; try { await o.pay({ ...choice(), label: label() }); } finally { payBtn.disabled = false; } });
      row.appendChild(payBtn);
    }
    const sync = () => {
      const trial = sel.value === 'trial';
      fm.style.display = trial ? 'none' : 'grid'; fx.style.display = sel.value === 'factory' ? 'grid' : 'none';
      go.textContent = trial ? 'Kết thúc gói trả phí' : '✓ Cấp / gia hạn';
      if (payBtn) payBtn.hidden = trial;
      const ch = choice(); const p = c.plans.find((x) => x.id === sel.value);
      price.textContent = trial ? 'Gateway về gói Dùng thử ngay.' : `Giá tham khảo: ${vnd(total(p, ch.months, ch.extraTags, c.yearMonths))} cho ${ch.months} tháng. Cùng gói còn hạn thì cộng nối tiếp.`;
    };
    for (const n of [sel, months, extra]) n.addEventListener('input', sync);
    sync();

    go.addEventListener('click', async () => {
      const ch = choice();
      const what = ch.plan === 'trial' ? 'Kết thúc gói trả phí (về Dùng thử)?' : `Cấp gói “${label()}” × ${ch.months} tháng${ch.extraTags ? ` + ${ch.extraTags} tag` : ''}?\nChỉ bấm khi đã tự kiểm tra tiền về ngoài hệ thống.`;
      if (!await window.IosUI.confirm(`${what}\n\n${window.AdminWho.line(o.who?.())}`)) return;
      go.disabled = true;
      try {
        const r = await api(`/api/admin/gateway-plans/${encodeURIComponent(o.site)}/${encodeURIComponent(o.device)}`, 'PUT', ch);
        const until = r.plan.active && r.plan.expiresAt ? day(r.plan.expiresAt) : '';
        o.notify?.(ch.plan === 'trial' ? 'Đã kết thúc gói trả phí.' : `Đã cấp gói ${r.plan.label}${until ? ` đến ${until}` : ''}.`);
        await o.onGranted?.({ ...r, ended: ch.plan === 'trial', until });
      } catch (e) { o.notify?.(e.message, true); } finally { go.disabled = false; }
    });
    host.append(grid, price, row);
  }

  window.AdminPlan = { form };
}());
