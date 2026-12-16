'use strict';
/* Giám sát server, kill switch, chặn MQTT; đơn vị (partner API) ẩn khỏi tab, mở bằng ?tab=tenants. Chỉ admin. */
(function () {
  const $ = (s) => document.querySelector(s);
  let session = null;
  try { session = JSON.parse(localStorage.getItem('session')); } catch {}
  if (!session?.token ) { location.replace('admin-login.html'); return; }
  const base = session.apiBase || location.origin;

  const ERR = {
    forbidden: 'Không có quyền admin.',
    unauthorized: 'Phiên hết hạn.',
    step_up_required: 'Cần xác nhận vân tay / Authenticator.',
    reauth_required: 'Đăng nhập lại trước khi thao tác.',
    tenant_exists: 'Đơn vị đã tồn tại.',
    invalid_tenant_id: 'Id tenant không hợp lệ.',
    tenant_required: 'Cần tenant id.',
    invalid_site_or_device: 'Nhà máy/thiết bị chỉ gồm chữ, số, _ và -',
    rate_limited: 'Thao tác quá nhanh.',
    admin_network_denied: 'Mạng này không được phép thao tác quản trị (cần IP cho phép, CF Access hoặc SSH tunnel).',
    device_id_required: 'Trình duyệt chưa có mã thiết bị. Mở lại trang trên HTTPS và thử lại.',
    device_proof_required: 'Cần chữ ký thiết bị (HTTPS + trình duyệt hỗ trợ). Thử lại trên đúng PC nhà.',
    device_proof_invalid: 'Chữ ký thiết bị không khớp — không dùng được máy giả / UUID copy.',
    unknown_flag: 'Cờ không hợp lệ.',
    open_required: 'Thiếu open true/false.',
    login_paused: 'Đăng nhập đang tạm dừng.',
    remote_control_paused: 'Điều khiển từ xa đang tạm dừng.',
    partner_api_paused: 'Partner API đang tạm dừng.',
  };

  function msg(text, cls) { const m = $('#msg'); m.textContent = text || ''; m.className = cls || ''; }
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function deviceIdHeader() {
    try {
      const id = localStorage.getItem('devId') && JSON.parse(localStorage.getItem('devId'));
      return id ? { 'X-Device-Id': String(id) } : {};
    } catch { return {}; }
  }

  async function api(path, method = 'GET', body, retried) {
    let ctlTok = null;
    try { ctlTok = JSON.parse(localStorage.getItem('ctl'))?.token; } catch {}
    let payload = body ? { ...body } : undefined;
    let devHeaders = deviceIdHeader();
    // Mọi ghi admin: ký device-proof (chống giả PC nhà bằng copy UUID)
    const needProof = method !== 'GET' && method !== 'HEAD' && window.SecurityDevice?.proof;
    if (needProof) {
      try {
        const uid = session.userId || (JSON.parse(localStorage.getItem('session') || '{}').userId);
        const d = await window.SecurityDevice.proof(uid || 'admin', path);
        payload = { ...(payload || {}), publicKey: d.publicKey, deviceProof: d.deviceProof };
        devHeaders = { 'X-Device-Id': d.deviceId };
      } catch (e) {
        if (path.includes('home-pc') || path.includes('/ops/')) throw new Error('device_proof_required');
      }
    }
    const r = await fetch(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${session.token}`,
        ...devHeaders,
        ...(ctlTok ? { 'X-Control-Token': ctlTok } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && data.error === 'step_up_required' && !retried && window.Ctl) {
      try { localStorage.removeItem('ctl'); } catch {}
      if (await window.Ctl.unlock(data)) return api(path, method, body, true);
    }
    if (!r.ok) throw new Error(ERR[data.error] || (window.ErrText ? window.ErrText(data.error, r.status) : (data.error || `Lỗi ${r.status}`)));
    return data;
  }

  const TABS = ['monitor', 'tenants', 'policy'];
  function showTab(name) {
    if (!TABS.includes(name)) name = 'monitor';
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    TABS.forEach((t) => $(`#tab-${t}`)?.classList.toggle('hidden', t !== name));
    window.DeepLink?.params({ tab: name });
    if (name === 'monitor') loadMonitor();
    if (name === 'tenants') loadTenants();
    if (name === 'policy') loadPolicy();
  }

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) showTab(b.dataset.tab);
  });

  let monTimer = null;
  function fmtUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${s % 60}s`;
  }

  async function loadMonitor() {
    try {
      const j = await api('/api/admin/ops/monitor');
      const c = j.counts || {};
      const s = j.server || {};
      const pulse = j.live?.ingestOpen ? 'pulse' : 'pulse bad';
      $('#mon-stats').innerHTML = [
        [c.users, 'Người dùng'],
        [c.activeUsers, 'Đang hoạt động'],
        [c.devices, 'Thiết bị'],
        [c.activeBlocks, 'Blocks'],
        [c.denies1h, 'Deny/1h'],
        [c.securityFails24h, 'Fail/24h'],
      ].map(([n, l]) => `<div class="stat"><b>${esc(n ?? 0)}</b><span>${esc(l)}</span></div>`).join('');
      $('#mon-server').innerHTML =
        `<span class="${pulse}"></span>Process OK · uptime <b>${esc(fmtUptime(s.uptimeSec))}</b>`
        + ` · RSS ${esc(s.memoryMb?.rss)} MB · heap ${esc(s.memoryMb?.heap)} MB · Node ${esc(s.node)} · pid ${esc(s.pid)}`;
      const cfg = j.config || {};
      $('#mon-cfg').textContent =
        `Env: REGISTRATION_OPEN=${cfg.registrationEnv}; AUTO_GRANT=${cfg.subscribeAutoGrant}; `
        + `INGEST_KNOWN=${cfg.ingestRequireKnown}; RATE_LIMIT_API=${cfg.rateLimitApi}. `
        + `Reject cửa sổ hiện tại: ${JSON.stringify(j.live?.rejectWindow || {})}`;
      $('#mon-flags').innerHTML = (j.flags || []).map((f) => {
        const tag = f.open
          ? '<span class="tag ok">ĐANG BẬT</span>'
          : '<span class="tag bad">ĐÃ TẮT</span>';
        const src = f.source === 'manual' ? 'thủ công' : 'env';
        return `<div class="flag-row" data-flag="${esc(f.key)}">
          <div class="meta"><b>${esc(f.label)}</b>
            <span class="help">${tag} · nguồn ${esc(src)}${f.danger ? ' · nhạy cảm' : ''}
              ${f.updatedAt ? ' · ' + new Date(f.updatedAt).toLocaleString() : ''}</span>
          </div>
          <div class="acts">
            <button type="button" data-flag-set="${esc(f.key)}" data-open="${f.open ? '0' : '1'}" class="${f.open ? 'danger' : 'primary'}">${f.open ? 'Tắt' : 'Bật'}</button>
            ${f.source === 'manual' ? `<button type="button" data-flag-reset="${esc(f.key)}">Về env</button>` : ''}
          </div>
        </div>`;
      }).join('') || '<p class="help">Không có cờ.</p>';
      $('#mon-attack-stats').innerHTML = [
        [c.denies24h, 'MQTT deny 24h'],
        [c.denies1h, 'MQTT deny 1h'],
        [c.securityFails24h, 'Auth/control fail'],
        [c.blockedDevices, 'Thiết bị bị chặn'],
        [c.disabledUsers, 'Người dùng bị khoá'],
      ].map(([n, l]) => `<div class="stat"><b>${esc(n ?? 0)}</b><span>${esc(l)}</span></div>`).join('');
      const ips = j.security?.topIps || [];
      $('#mon-top-ips').innerHTML = ips.length
        ? `<table><tr><th>IP nghi ngờ</th><th>Lần (24h)</th></tr>${
          ips.map((r) => `<tr><td><code>${esc(r.ip)}</code></td><td>${esc(r.n)}</td></tr>`).join('')
        }</table>`
        : '<p class="help">Chưa thấy IP fail đáng kể (24h).</p>';
      const reasons = j.security?.byDenyReason || [];
      $('#mon-deny-reasons').innerHTML = reasons.length
        ? `<table><tr><th>Lý do deny MQTT</th><th>Số</th></tr>${
          reasons.map((r) => `<tr><td>${esc(r.reason)}</td><td>${esc(r.n)}</td></tr>`).join('')
        }</table>`
        : '<p class="help">Chưa có deny MQTT 24h.</p>';
      const audits = j.security?.recentAudit || [];
      $('#mon-audit').innerHTML = `<table><tr><th>Thời gian</th><th>Sự kiện</th><th>Người dùng</th><th>IP</th><th>Chi tiết</th></tr>${
        audits.map((e) => {
          const bad = /fail|denied|unauthorised|rate_limited|pair_fail/.test(e.event);
          return `<tr>
            <td>${new Date(e.ts).toLocaleString()}</td>
            <td>${bad ? `<span class="tag bad">${esc(e.event)}</span>` : esc(e.event)}</td>
            <td>${esc(e.userId ?? '')}</td>
            <td><code>${esc(e.ip || '')}</code></td>
            <td>${esc(e.detail || '')}</td>
          </tr>`;
        }).join('')
      }</table>`;
      const denies = j.security?.recentDenies || [];
      $('#mon-denies').innerHTML = `<table><tr><th>Thời gian</th><th>Lý do</th><th>Nơi</th><th>Kind</th></tr>${
        denies.map((e) => `<tr>
          <td>${new Date(e.ts).toLocaleString()}</td>
          <td>${esc(e.reason)}</td>
          <td>${esc([e.tenantId, e.site, e.device].filter(Boolean).join('/'))}</td>
          <td>${esc(e.kind || '')}</td>
        </tr>`).join('')
      }</table>`;
      if (monTimer) clearInterval(monTimer);
      monTimer = setInterval(() => {
        if (!$('#tab-monitor')?.classList.contains('hidden') && window.innerHeight) loadMonitor();
      }, 30000);
    } catch (e) { msg(e.message, 'err'); }
  }

  $('#mon-refresh')?.addEventListener('click', () => loadMonitor());

  $('#mon-flags')?.addEventListener('click', async (e) => {
    const set = e.target.closest('[data-flag-set]');
    const reset = e.target.closest('[data-flag-reset]');
    try {
      if (set) {
        const open = set.dataset.open === '1';
        const key = set.dataset.flagSet;
        if (!open && key === 'login_open'
          && !await window.IosUI.confirm('Tắt đăng nhập sẽ khoá OTP/Passkey cho mọi người (kể cả bạn). Chỉ bật lại được qua Console nếu còn session, hoặc SSH. Tiếp tục?')) {
          return;
        }
        await api(`/api/admin/ops/flags/${encodeURIComponent(key)}`, 'PATCH', { open });
        msg(open ? 'Đã bật.' : 'Đã tắt.', 'ok');
        loadMonitor();
      } else if (reset) {
        await api(`/api/admin/ops/flags/${encodeURIComponent(reset.dataset.flagReset)}`, 'PATCH', { reset: true });
        msg('Đã về mặc định env.', 'ok');
        loadMonitor();
      }
    } catch (err) { msg(err.message, 'err'); }
  });

  async function loadTenants() {
    try {
      const j = await api('/api/admin/ops/tenants');
      $('#ten-list').innerHTML = j.tenants.map((t) => `
        <div class="row-card" data-tid="${esc(t.id)}" data-pick data-who-none>
          <div><b>${esc(t.id)}</b> — ${esc(t.name || '')}
            <div class="help">${t.devices || 0} thiết bị · API key ${t.hasApiKey ? '✓' : '—'}</div>
          </div>
          <span class="who-hint">Bấm để chọn đơn vị này ▸</span>
          <div class="acts who-acts">
            <button type="button" data-act="trot">Rotate API key</button>
          </div>
        </div>`).join('');
      window.AdminWho.pickList($('#ten-list'));
    } catch (e) { msg(e.message, 'err'); }
  }

  $('#t-add')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/ops/tenants', 'POST', {
        id: $('#t-id').value.trim(), name: $('#t-name').value.trim(),
      });
      const c = $('#t-cred');
      c.classList.add('show');
      c.textContent = `API key (một lần):\n${r.apiKey}`;
      msg('Đã tạo đơn vị.', 'ok'); loadTenants();
    } catch (e) { msg(e.message, 'err'); }
  });

  $('#ten-list')?.addEventListener('click', async (e) => {
    const row = e.target.closest('.row-card');
    if (!row) return;
    const id = row.dataset.tid;
    const act = e.target.dataset.act;
    try {
      if (act === 'trot') {
        const r = await api(`/api/admin/ops/tenants/${encodeURIComponent(id)}/rotate-key`, 'POST', {});
        const c = $('#t-cred');
        c.classList.add('show');
        c.textContent = `API key mới:\n${r.apiKey}`;
        msg('Đã xoay API key.', 'ok');
      }
    } catch (err) { msg(err.message, 'err'); }
  });

  async function loadPolicy() {
    try {
      const j = await api('/api/admin/ops/policy');
      const c = j.config || {};
      $('#pol-cfg').innerHTML = `
        <div>Thiết bị đã biết: <code>${esc(c.requireKnown)}</code> · Gói còn hạn: <code>${esc(c.requireActiveSub)}</code></div>
        <div>Payload tối đa: <code>${esc(c.maxPayloadBytes)}</code> byte · Flood: <code>${esc(c.flood?.max)}</code> msg / ${esc(c.flood?.windowMs / 1000)}s</div>
        <div>Auto-block sau <code>${esc(c.autoBlock?.n)}</code> deny / ${esc((c.autoBlock?.windowMs || 0) / 1000)}s, hết hạn block ${esc((c.autoBlock?.ttlMs || 0) / 3600000)}h</div>`;
      $('#pol-blocks').innerHTML = (j.blocks || []).map((b) => `
        <div class="row-card" data-pick ${b.site && b.device ? `data-who-gw="${esc(`${b.site}/${b.device}`)}"` : 'data-who-none'}>
          <div><span class="tag bad">${esc(b.scope)}</span> <span class="tag mut">${esc(b.mode)}</span>
            <b>${esc([b.tenant_id, b.site, b.device, b.topic_prefix].filter(Boolean).join(' / '))}</b>
            <div class="help">${esc(b.reason)} · ${b.expires_at ? ('hết ' + new Date(b.expires_at).toLocaleString()) : 'vĩnh viễn'} · bởi ${esc(b.created_by)}</div>
          </div>
          <span class="who-hint">Bấm để chọn ▸</span><div class="acts who-acts"><button type="button" data-unblk="${esc(b.id)}">Gỡ chặn</button></div>
        </div>`).join('') || '<p class="help">Chưa có block thủ công.</p>';
      window.AdminWho.pickList($('#pol-blocks'));
      $('#pol-events').innerHTML = `<table><tr><th>Thời gian</th><th>Lý do</th><th>Nơi</th><th>Kind</th></tr>${
        (j.recentDenies || []).map((e) => `<tr>
          <td>${new Date(e.ts).toLocaleString()}</td>
          <td>${esc(e.reason)}</td>
          <td>${esc([e.tenantId, e.site, e.device].filter(Boolean).join('/'))}</td>
          <td>${esc(e.kind || '')}</td>
        </tr>`).join('')
      }</table>`;
    } catch (e) { msg(e.message, 'err'); }
  }

  /* Chặn một thiết bị: xem đúng thiết bị rồi mới có nút. Phạm vi rộng hơn (site / đơn vị / chủ đề) không gắn một thiết bị. */
  let blockWho = null;
  function blockReset() {
    blockWho = null; window.AdminWho.clear($('#p-who'));
    const one = $('#p-scope').value === 'device';
    $('#p-check').hidden = !one; $('#p-add').hidden = one;
  }
  ['#p-scope', '#p-tenant', '#p-site', '#p-dev', '#p-topic'].forEach((s) => $(s)?.addEventListener('input', blockReset));
  $('#p-check')?.addEventListener('click', async () => {
    blockReset();
    const site = $('#p-site').value.trim(); const device = $('#p-dev').value.trim();
    if (!site || !device) return msg('Nhập Nhà máy và Thiết bị.', 'err');
    msg('');
    blockWho = await window.AdminWho.gateway($('#p-who'), { site, device });
    $('#p-add').hidden = !blockWho;
    return undefined;
  });
  blockReset();
  $('#p-add')?.addEventListener('click', async () => {
    const what = blockWho ? window.AdminWho.line(blockWho) : `Phạm vi ${$('#p-scope').value}: ${[$('#p-tenant').value, $('#p-site').value, $('#p-topic').value].map((x) => x.trim()).filter(Boolean).join(' / ')}`;
    if (!await window.IosUI.confirm(`Thêm chặn?\n\n${what}`)) return;
    try {
      await api('/api/admin/ops/policy/blocks', 'POST', {
        scope: $('#p-scope').value,
        tenantId: $('#p-tenant').value.trim() || undefined,
        site: $('#p-site').value.trim() || undefined,
        device: $('#p-dev').value.trim() || undefined,
        topicPrefix: $('#p-topic').value.trim() || undefined,
        reason: $('#p-reason').value.trim() || 'manual',
        hard: $('#p-hard').checked,
      });
      msg('Đã thêm chặn.', 'ok');
      loadPolicy();
    } catch (e) { msg(e.message, 'err'); }
  });

  $('#pol-blocks')?.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-unblk]');
    if (!b) return;
    try {
      await api(`/api/admin/ops/policy/blocks/${encodeURIComponent(b.dataset.unblk)}`, 'DELETE');
      msg('Đã gỡ chặn.', 'ok');
      loadPolicy();
    } catch (err) { msg(err.message, 'err'); }
  });

  // boot
  api('/api/me').then((me) => {
    if (!me.dashboardAdmin) {
      msg('Console chỉ dành cho tài khoản trong ADMIN_DASHBOARD_USERS / ADMIN_USERNAMES.', 'err');
      return;
    }
    const q = new URLSearchParams(location.search);
    showTab(q.get('tab') || 'monitor');
  }).catch((e) => { msg(e.message, 'err'); });
})();
