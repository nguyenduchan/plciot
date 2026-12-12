'use strict';
/**
 * CÀI CẢNH BÁO NGAY Ở MỤC THIẾT BỊ (chỉ chủ gateway):
 *   Hộp Thêm / Sửa thiết bị → ngưỡng thấp / cao (hoặc bật / tắt) + mức của từng số đo (server so với telemetry — alertCalls.js setLimit)
 *   🔔 cạnh tên gateway   → mất kết nối, bảo mật, tên nơi lắp, gửi thử (việc của cả gateway, không thuộc thiết bị nào)
 * Người nhận, tạm tắt: Cài đặt gateway → Thành viên; kênh: cài đặt tài khoản (alert-settings.js).
 */
(() => {
  const LEVELS = [['urgent', 'Khẩn (đổ chuông)'], ['normal', 'Thường (một tin)'], ['light', 'Nhẹ (thông báo app)']];
  const ERR = { bad_value: 'Ngưỡng thấp phải nhỏ hơn ngưỡng cao.', not_owner: 'Chỉ chủ gateway đặt được cảnh báo.', rate_limited: 'Thao tác quá nhanh, chờ một phút rồi thử lại.', alerting_disabled: 'Máy chủ chưa bật cảnh báo.' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const api = (method, path, body) => window.Security.api(method, path, body);
  const errText = (code) => ERR[code] || window.ErrText?.(code) || 'Không lưu được, thử lại sau.';
  const levelSelect = (attr, value) => `<select ${attr} aria-label="Mức cảnh báo">${LEVELS.map(([v, t]) => `<option value="${v}"${v === (value || 'urgent') ? ' selected' : ''}>${t}</option>`).join('')}</select>`;
  const gwPath = (gw) => gw.split('/').map(encodeURIComponent).join('/');

  function sheet(title, html) {
    document.getElementById('lim-sheet')?.remove();
    const el = document.createElement('div');
    el.id = 'lim-sheet'; el.className = 'cam-help';
    el.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(title)}" style="max-height:85vh;overflow:auto"><h3>${esc(title)}</h3>${html}
      <p class="muted" data-msg></p><div class="row"><button type="button" class="primary" data-save>Lưu</button><button type="button" class="fit" data-close>Đóng</button></div></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('[data-close]')) el.remove(); });
    return { el, say: (t) => { el.querySelector('[data-msg]').textContent = t; }, save: el.querySelector('[data-save]') };
  }

  /* ---------- một thiết bị: khung "Cảnh báo" nằm trong hộp Thêm / Sửa thiết bị (board-add.js) ----------
     Trả về một nút DOM giữ nguyên qua các lần vẽ lại hộp (không mất số đang gõ); node.save() → '' hoặc câu báo lỗi. */
  const num = (v) => (v === null || v === undefined ? '' : v);
  function section(gw, child) {
    const node = document.createElement('div');
    node.innerHTML = '<label>🔔 Cảnh báo</label><p class="muted">Đang tải…</p>';
    let fields = []; let initial = [];
    const read = (i) => {
      const box = node.querySelector(`[data-f="${i}"]`);
      const when = box.querySelector('[data-when]')?.value;   // đầu vào bật/tắt: bật = cao hơn 0,5 · tắt = thấp hơn 0,5
      return {
        key: fields[i].key, level: box.querySelector('[data-level]').value,
        low: fields[i].onOff ? (when === 'off' ? '0.5' : '') : box.querySelector('[data-low]').value,
        high: fields[i].onOff ? (when === 'on' ? '0.5' : '') : box.querySelector('[data-high]').value,
      };
    };
    node.save = async () => {
      for (const [i, f] of fields.entries()) {
        const now = JSON.stringify(read(i));
        if (now === initial[i]) continue;
        const res = await api('PUT', `/api/alerts/limits/${gwPath(gw)}`, read(i));
        if (!res.ok) return `${f.label}: ${errText(res.body.error)}`;
        initial[i] = now;
      }
      return '';
    };
    (async () => {
      const r = await api('GET', `/api/alerts/limits/${gwPath(gw)}?child=${encodeURIComponent(child)}`);
      if (!r.ok) { node.innerHTML = `<label>🔔 Cảnh báo</label><p class="muted">${esc(errText(r.body.error))}</p>`; return; }
      fields = r.body.fields || [];
      node.innerHTML = `<label>🔔 Cảnh báo</label>${fields.map((f, i) => `<div data-f="${i}" style="margin-bottom:10px"><b>${esc(f.label)}${f.unit ? ` (${esc(f.unit)})` : ''}</b>
        ${f.onOff ? `<label>Báo khi</label><select data-when>${[['', 'Không báo'], ['on', 'Bật'], ['off', 'Tắt']].map(([v, t]) => `<option value="${v}"${v === (f.high !== null ? 'on' : f.low !== null ? 'off' : '') ? ' selected' : ''}>${t}</option>`).join('')}</select>`
    : `<div class="row"><div><label>Báo khi thấp hơn</label><input type="number" step="any" inputmode="decimal" data-low value="${num(f.low)}" placeholder="${f.gwLow === null ? '' : f.gwLow}"></div>
        <div><label>Báo khi cao hơn</label><input type="number" step="any" inputmode="decimal" data-high value="${num(f.high)}" placeholder="${f.gwHigh === null ? '' : f.gwHigh}"></div></div>`}
        <label>Mức</label>${levelSelect('data-level', f.level)}</div>`).join('') || '<p class="muted">Thiết bị này chỉ có đầu ra, không có gì để báo.</p>'}`;
      initial = fields.map((_, i) => JSON.stringify(read(i)));
    })();
    return node;
  }

  /* ---------- cả gateway: mất kết nối, bảo mật ---------- */
  async function openGateway(gw, title) {
    const r = await api('GET', '/api/alerts/settings');
    const g = r.ok ? (r.body.gateways || []).find((x) => `${x.site}/${x.device}` === gw) : null;
    if (!g?.owner) { window.alert(errText(r.ok ? 'not_owner' : r.body.error)); return; }
    const c = g.settings;
    const s = sheet(`🔔 Cảnh báo · ${title}`, `
      <label>Tên nơi lắp (hiện trong cảnh báo)<input data-k="station" maxlength="40" value="${esc(c?.station || g.name || '')}"></label>
      <label class="al-check"><input type="checkbox" data-k="offline"${!c || c.offline ? ' checked' : ''}> <span>Gateway mất kết nối (mất điện, mất mạng)</span></label>
      <label>Mất kết nối quá (phút)<input data-k="delay" type="number" min="1" max="60" value="${c?.offlineDelayMin || 5}"></label>
      <label>Mức${levelSelect('data-k="offlineLevel"', c?.offlineLevel)}</label>
      <label class="al-check"><input type="checkbox" data-k="security"${c?.security ? ' checked' : ''}> <span>Cảnh báo bảo mật</span></label>
      <label>Mức${levelSelect('data-k="securityLevel"', c?.securityLevel)}</label>
      ${c && g.enabled ? '<div class="row"><button type="button" data-test>Gửi thử</button></div>' : ''}
      <p class="muted">Cảnh báo của từng thiết bị: bấm ⚙ trên thiết bị (Sửa thiết bị). Người nhận: Cài đặt gateway → Thành viên; kênh gửi: biểu tượng người dùng → Cảnh báo.</p>`);
    const f = (k) => s.el.querySelector(`[data-k="${k}"]`);
    s.save.onclick = async () => {
      s.save.disabled = true;
      const res = await api('POST', `/api/alerts/${gwPath(gw)}/settings`, {
        station: f('station').value, keys: c?.keys || [], levels: c?.levels || {}, offline: f('offline').checked, offlineDelayMin: Number(f('delay').value),
        offlineLevel: f('offlineLevel').value, security: f('security').checked, securityLevel: f('securityLevel').value,
      });
      if (res.ok) s.el.remove(); else { s.say(errText(res.body.error)); s.save.disabled = false; }
    };
    s.el.querySelector('[data-test]')?.addEventListener('click', async () => {
      if (!await window.IosUI.confirm('Gửi cảnh báo thử tới mọi người nhận qua các kênh đang bật?')) return;
      const res = await api('POST', `/api/alerts/${gwPath(gw)}/test`, {});
      s.say(res.ok ? 'Đã gửi thử.' : errText(res.body.error));
    });
  }

  window.AlertLimits = { section };
  // uỷ quyền: thẻ được vá / dựng lại liên tục
  document.addEventListener('click', (e) => {
    const g = e.target.closest?.('.gw-bell');
    if (g) openGateway(g.dataset.gw, g.dataset.title);
  });
})();
