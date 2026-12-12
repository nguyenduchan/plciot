'use strict';
/**
 * Thẻ nhận diện dùng chung cho các trang quản trị: chọn một người dùng / gateway → hiện TOÀN BỘ thông tin (kèm trực tuyến)
 * rồi mới hiện nút xử lý. API: /api/admin/identity/* (cloud/app/src/adminIdentity.js). Chữ chèn bằng textContent.
 *   AdminWho.user(host, {id|username})  ·  AdminWho.gateway(host, {site,device}|{hw})  → dữ liệu, hoặc null (không hiện nút).
 *   AdminWho.pickList(list): dòng có data-who-user / data-who-gw / data-who-hw / data-who-none; nút nằm trong .who-acts.
 */
(function () {
  const CSS = `
.who{display:grid;gap:8px;margin:6px 0;padding:10px 12px;border-radius:12px;box-shadow:inset 0 0 0 2px var(--acc,#0f766e);background:var(--card,var(--bg,#fff));font-size:13px;line-height:1.45;text-align:left;overflow-wrap:anywhere;cursor:default}
.who-top{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center}.who-top b{font-size:16px}
.who-pill{font-size:12px;font-weight:700;padding:2px 10px;border-radius:99px;background:#6b788522;color:var(--mut,#667)}
.who-pill.on{background:#16a34a22;color:var(--ok,#15803d)}.who-pill.bad{background:#dc262622;color:var(--bad,#c4262e)}
.who-kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:6px 12px}.who-kv small{display:block;opacity:.65}.who-kv span{font-weight:600}
.who .miss{color:var(--bad,#c4262e)}
.who-sub{display:grid;gap:2px;padding:8px 10px;border-radius:10px;box-shadow:0 0 0 1px var(--line,#ddd)}.who-sub small{color:var(--mut,#667)}
.who-vals{max-height:110px;overflow:auto;display:flex;flex-wrap:wrap;gap:4px}.who-vals span{padding:1px 7px;border-radius:6px;box-shadow:0 0 0 1px var(--line,#ddd);font-size:12px}
.who-err{margin:6px 0;color:var(--bad,#c4262e);font-size:13px}
[data-pick]{cursor:pointer}[data-pick].sel{cursor:default}
[data-pick] .who-acts{display:none!important}[data-pick].sel .who-acts{display:flex!important;flex-wrap:wrap;gap:6px}
.who-hint{font-size:12px;color:var(--acc,#0f766e);font-weight:600}[data-pick].sel .who-hint{display:none}
`;
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);

  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
  // users.created_at là chữ 'YYYY-MM-DD HH:MM:SS' giờ UTC (SQLite datetime), các mốc khác là mili giây
  const when = (t) => (t ? new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? `${String(t).replace(' ', 'T')}Z` : t).toLocaleString('vi-VN') : '—');
  const ago = (t) => { if (!t) return 'chưa có'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'vừa xong' : m < 90 ? `${m} phút trước` : m < 2880 ? `${Math.round(m / 60)} giờ trước` : `${Math.round(m / 1440)} ngày trước`; };
  const names = (list) => (list || []).map((u) => `${u.fullName ? `${u.fullName} · ` : ''}${u.username} (#${u.id})${u.disabled ? ' — đã khoá' : ''}`).join(', ');
  const lanText = (s) => { try { const l = JSON.parse(s); return [l.wifi && `Wi-Fi ${l.wifi}`, l.eth && `Ethernet ${l.eth}`].filter(Boolean).join(' · '); } catch { return s || ''; } };
  const gwTitle = (g) => g.name || g.label || '(chưa đặt tên)';
  const planText = (g) => {
    const p = g.plan; if (!p) return '';
    const until = p.lifetime ? ' (vĩnh viễn)' : p.active && p.expiresAt ? ` đến ${new Date(p.expiresAt).toLocaleDateString('vi-VN')}` : p.expiresAt && p.id === 'trial' ? ' (gói trước đã kết thúc)' : '';
    return `${p.label}${until}${p.launch ? ' (chuyển tiếp)' : ''} · ${g.usedTags ?? '?'}${p.tags != null && p.tags < 100000 ? ` / ${p.tags}` : ''} điểm cảm biến`;
  };
  const onlinePill = (g) => el('span', g.online ? '🟢 Trực tuyến' : `⚪ Ngoại tuyến · số liệu ${ago(g.telemetryAt)}`, `who-pill${g.online ? ' on' : ''}`);
  const kv = (rows) => {
    const box = el('div', null, 'who-kv');
    for (const [k, v, miss] of rows) { const d = el('div'); d.append(el('small', k), el('span', v || miss || '—', !v && miss ? 'miss' : '')); box.appendChild(d); }
    return box;
  };

  const factoryText = (f) => (f ? ['Chính hãng', f.model, f.rev && `đời ${f.rev}`, f.batch && `lô ${f.batch}`].filter(Boolean).join(' · ') : '');

  function gatewayCard(g) {
    const card = el('div', null, 'who');
    const top = el('div', null, 'who-top');
    top.append(el('span', 'GATEWAY', 'who-pill'), el('b', gwTitle(g)), el('code', `${g.site}/${g.device}`), onlinePill(g));
    if (g.locked) top.appendChild(el('span', '🔒 ĐANG KHOÁ', 'who-pill bad'));
    card.append(top, kv([
      ['Địa chỉ nơi lắp', g.address, 'chưa có địa chỉ'], ['Chức năng', g.purpose, 'chưa khai'], ['Gói cước', planText(g)],
      ['Chủ', names(g.owners), 'chưa có chủ'], ['Chia sẻ cho (chỉ xem)', names(g.sharedWith)],
      ['Loại · phiên bản', [g.kind === 'mcu' ? 'Board Waveshare' : g.kind === 'pc' ? 'Gateway PC' : '', g.version, g.apiLevel != null ? `api ${g.apiLevel}` : ''].filter(Boolean).join(' · ')],
      ['Số liệu mới nhất', g.telemetryAt ? `${ago(g.telemetryAt)} (${when(g.telemetryAt)})` : 'chưa có'], ['Kết nối server gần nhất', g.lastSeen ? ago(g.lastSeen) : 'chưa có'],
      ['Trạng thái báo về', g.status], ['Hỗ trợ từ xa', g.remoteSupport ? 'chủ đã cho phép' : 'chủ chưa bật'],
      ...(g.kind === 'mcu' || g.factory ? [['Xuất xưởng', factoryText(g.factory), 'không có chứng chỉ']] : []),
      ['Mã phần cứng', g.hw], ['ID MQTT', g.mqttId ? `${g.mqttId}${g.mqttStatus && g.mqttStatus !== 'active' ? ` (${g.mqttStatus})` : ''}` : ''],
      ['Tên trên tem', g.label], ['Ghi chú · profile', [g.note, g.profile].filter(Boolean).join(' · ')],
      ['Địa chỉ LAN', lanText(g.lan)], ['Sao lưu gần nhất', g.lastBackupAt ? ago(g.lastBackupAt * 1000) : ''], ['Đăng ký lần đầu', g.firstSeen ? when(g.firstSeen) : ''],
      ['Thiết bị', (g.devices || []).join(', ')],
    ]));
    const entries = Object.entries(g.values || {});
    if (entries.length) {
      const box = el('div'); box.appendChild(el('small', 'Giá trị hiện tại'));
      const vals = el('div', null, 'who-vals');
      for (const [dev, fields] of entries) for (const [k, v] of Object.entries(fields && typeof fields === 'object' ? fields : { '': fields })) vals.appendChild(el('span', `${dev}${k ? `.${k}` : ''} = ${typeof v === 'object' ? JSON.stringify(v) : v}`));
      box.appendChild(vals); card.appendChild(box);
    }
    return card;
  }

  function userCardEl(d) {
    const u = d.profile; const card = el('div', null, 'who');
    const top = el('div', null, 'who-top');
    const online = d.gateways.filter((g) => g.online).length;
    top.append(el('span', 'NGƯỜI DÙNG', 'who-pill'), el('b', u.fullName || u.username), el('code', u.fullName ? `${u.username} · #${u.id}` : `#${u.id}`), el('span', `${online}/${d.gateways.length} gateway trực tuyến`, `who-pill${online ? ' on' : ''}`));
    if (u.disabled) top.appendChild(el('span', 'ĐÃ KHOÁ', 'who-pill bad'));
    card.append(top, kv([
      ['Họ tên', u.fullName, 'chưa khai'], ['Địa chỉ', u.address, 'chưa khai'],
      ['Vai trò', u.role], ['Widget', u.widgets == null ? '' : `${u.widgets}${u.widgetLimit != null ? ` / ${u.widgetLimit}` : ''}`],
      ['Điều khiển từ xa', u.remoteControl == null ? '' : u.remoteControl ? 'bật' : 'tắt'], ['Đăng nhập gần nhất', u.lastLoginAt ? `${ago(u.lastLoginAt)}${u.lastLoginIp ? ` · ${u.lastLoginIp}` : ''}` : 'chưa có'],
      ['Bảo mật', `${u.passkeys ? `Face ID ${u.passkeys}` : 'chưa Face ID'} · ${u.totpEnabled ? 'Authenticator' : 'chưa Authenticator'}${u.setupComplete ? '' : ' · chưa thiết lập xong'}`],
      ['Tạo lúc', `${when(u.createdAt)}${u.createdBy ? ` bởi ${u.createdBy}` : ''}`], ['Đơn vị', u.tenantId], ['Ghi chú admin', u.note],
    ]));
    if (!d.gateways.length) card.appendChild(el('small', 'Chưa có gateway nào.'));
    for (const g of d.gateways) {
      const sub = el('div', null, 'who-sub');
      const head = el('div', null, 'who-top');
      head.append(el('b', gwTitle(g)), el('code', `${g.site}/${g.device}`), onlinePill(g));
      if (g.shared) head.appendChild(el('span', 'được chia sẻ, chỉ xem', 'who-pill'));
      sub.append(head, el('span', g.address ? `📍 ${g.address}` : '📍 chưa có địa chỉ', g.address ? '' : 'miss'),
        el('span', g.purpose ? `Chức năng: ${g.purpose}` : 'Chức năng: chưa khai', g.purpose ? '' : 'miss'),
        el('span', g.shared || !g.plan ? '' : `Gói cước: ${planText(g)}`),
        el('small', [g.version, (g.devices || []).length ? `Thiết bị: ${g.devices.join(', ')}` : ''].filter(Boolean).join(' · ')));
      card.appendChild(sub);
    }
    return card;
  }

  function hwCard(d) {
    const box = el('div');
    const head = el('div', null, 'who');
    const top = el('div', null, 'who-top');
    top.append(el('span', 'MÃ PHẦN CỨNG', 'who-pill'), el('b', d.hw));
    if (d.blocked) top.appendChild(el('span', '🔒 ĐANG KHOÁ', 'who-pill bad'));
    head.appendChild(top);
    if (!d.gateways.length) head.appendChild(el('span', '⚠ Mã này chưa gắn với gateway nào trên server. Đối chiếu lại từng ký tự trước khi xử lý.', 'miss'));
    box.appendChild(head);
    for (const g of d.gateways) box.appendChild(gatewayCard(g));
    return box;
  }

  async function fetchJson(path) {
    let token = '';
    try { token = JSON.parse(localStorage.getItem('session'))?.token || ''; } catch { /* chưa đăng nhập */ }
    const r = await fetch(path, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error({ user_not_found: 'Không có người dùng này.', gateway_not_found: 'Không tìm thấy gateway này.' }[j.error] || j.error || `Lỗi ${r.status}`); e.status = r.status; throw e; }
    return j;
  }

  const state = new WeakMap();   // host → {seq, timer}
  function clear(host) {
    const s = state.get(host); if (s) { clearInterval(s.timer); s.seq += 1; }
    host.textContent = '';
  }
  async function show(host, url, build) {
    clear(host);
    const s = state.get(host) || { seq: 0, timer: null }; state.set(host, s);
    const my = ++s.seq;
    host.appendChild(el('p', 'Đang tải thông tin…', 'who-hint'));
    let data;
    try { data = await fetchJson(url); } catch (e) {
      if (my === s.seq) { host.textContent = ''; host.appendChild(el('p', `Không tải được thông tin để đối chiếu: ${e.message}`, 'who-err')); }
      return null;
    }
    if (my !== s.seq) return null;
    host.textContent = ''; host.appendChild(build(data));
    // trạng thái trực tuyến tự cập nhật khi thẻ còn trên màn hình
    s.timer = setInterval(async () => {
      if (!host.isConnected || my !== s.seq) return clearInterval(s.timer);
      if (document.hidden) return undefined;
      try { const d = await fetchJson(url); if (my === s.seq) { host.textContent = ''; host.appendChild(build(d)); } } catch { /* giữ thẻ cũ */ }
      return undefined;
    }, 20000);
    return data;
  }

  const q = (o) => new URLSearchParams(o).toString();
  const user = (host, ref) => show(host, `/api/admin/identity/user?${q(ref.id ? { id: ref.id } : { username: ref.username })}`, userCardEl);
  const gateway = (host, ref) => show(host, `/api/admin/identity/gateway?${q(ref.hw ? { hw: ref.hw } : { site: ref.site, device: ref.device })}`, ref.hw ? hwCard : gatewayCard);

  /** Một dòng nhận diện để đưa vào hộp xác nhận. */
  function line(d) {
    if (!d) return '';
    if (d.profile) return `Người dùng ${d.profile.fullName ? `${d.profile.fullName} · ` : ''}${d.profile.username} (#${d.profile.id}) · ${d.gateways.length} gateway${d.profile.address ? `\nĐịa chỉ: ${d.profile.address}` : ''}`;
    if (d.gateways) return `Mã ${d.hw}${d.gateways.length ? `\n${d.gateways.map(line).join('\n')}` : ' (chưa gắn gateway nào)'}`;
    return `${gwTitle(d)} — ${d.site}/${d.device}\nChủ: ${names(d.owners) || 'chưa có chủ'}\nĐịa chỉ: ${d.address || 'chưa có'}\n${d.online ? 'Đang trực tuyến' : 'Ngoại tuyến'}`;
  }

  /** Danh sách: bấm một dòng → thẻ nhận diện, tải xong mới hiện nút (.who-acts) của đúng dòng đó. Mỗi lúc chọn một dòng. */
  function pickList(list, onPicked) {
    if (!list || list.dataset.pickBound) return;
    list.dataset.pickBound = '1';
    list.addEventListener('click', async (e) => {
      const row = e.target.closest('[data-pick]');
      // danh sách lồng nhau (gói cước nằm trong khung giấy phép): chỉ danh sách gần dòng nhất xử lý
      if (!row || row.parentElement.closest('[data-pick-bound]') !== list || e.target.closest('.who-acts,.who-host,button,input,select,a,label,summary')) return;
      const was = row.classList.contains('sel') || row.dataset.loading;
      list.querySelectorAll('[data-pick]').forEach((r) => { r.classList.remove('sel'); delete r.dataset.loading; delete r.who; r.querySelectorAll(':scope > .who-host').forEach((h) => { clear(h); h.remove(); }); });
      if (was) return;
      const host = el('div', null, 'who-host'); host.style.flexBasis = '100%'; host.style.gridColumn = '1 / -1';
      row.insertBefore(host, row.querySelector(':scope > .who-acts'));
      row.dataset.loading = '1';
      const d = row.dataset;
      let data = { none: true };
      if (d.whoUser) data = await user(host, { id: d.whoUser });
      else if (d.whoHw) data = await gateway(host, { hw: d.whoHw });
      else if (d.whoGw) { const [site, device] = d.whoGw.split('/'); data = await gateway(host, { site, device }); }
      if (!host.isConnected || !data) { delete row.dataset.loading; return; }
      delete row.dataset.loading; row.who = data; row.classList.add('sel');
      onPicked?.(row, data);
    });
  }

  window.AdminWho = { user, gateway, clear, line, pickList };
}());
