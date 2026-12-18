/**
 * Cách HIỂN THỊ của một trường do chủ gateway chọn ở Cài đặt thiết bị (webapp), lưu phía SERVER — board / gateway không cần biết, không đổi firmware.
 * Hiện có: `states` = nhãn các mã của trường MÃ TRẠNG THÁI (0 Dừng, 1 Chạy, 2 Lỗi…) → widget `state` + biểu đồ dòng thời gian nhiều màu
 * (webapp/history-chart.js). Khoá (site, device, child, key). Ghi đè lên `states` mà cấu hình gateway khai (nếu có).
 */
import { audit, clientIp } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { cleanStates } from './gatewayConfig.js';

const ready = new WeakSet();
export function migrateFieldDisplay(db) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS field_display (
    site TEXT NOT NULL,
    device TEXT NOT NULL,
    child TEXT NOT NULL,
    key TEXT NOT NULL,
    states TEXT NOT NULL,
    updated_by INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (site, device, child, key)
  )`);
  ready.add(db);
}

/** → { [key]: { states } } của một thiết bị con. */
export function fieldDisplayOf(db, site, device, child) {
  migrateFieldDisplay(db);
  const out = {};
  for (const r of db.prepare('SELECT key, states FROM field_display WHERE site = ? AND device = ? AND child = ?').all(site, device, child)) {
    try { const st = cleanStates(JSON.parse(r.states)); if (st) out[r.key] = { states: st }; } catch { /* dòng hỏng: bỏ */ }
  }
  return out;
}

/** Gộp cách hiển thị do chủ chọn vào danh sách field của thiết bị (không sửa mảng gốc). */
export function withFieldDisplay(db, site, device, child, fields) {
  let disp; try { disp = fieldDisplayOf(db, site, device, child); } catch { return fields; }
  if (!Object.keys(disp).length) return fields;
  return (fields || []).map((f) => (disp[f.key] ? { ...f, states: disp[f.key].states } : f));
}

/** states rỗng / không hợp lệ = xoá (quay về số đo thường). → states đã lưu hoặc null. */
export function setFieldStates(db, { site, device, child, key, states, userId = null }) {
  migrateFieldDisplay(db);
  const st = cleanStates(states);
  if (!st) { db.prepare('DELETE FROM field_display WHERE site = ? AND device = ? AND child = ? AND key = ?').run(site, device, child, key); return null; }
  db.prepare(`INSERT INTO field_display (site, device, child, key, states, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, device, child, key) DO UPDATE SET states = excluded.states, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(site, device, child, key, JSON.stringify(st), userId, Date.now());
  return st;
}

export function dropFieldDisplay(db, site, device) {
  try { migrateFieldDisplay(db); return db.prepare('DELETE FROM field_display WHERE site = ? AND device = ?').run(site, device).changes; } catch { return 0; }
}

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export function mountFieldDisplay(app, { db, requireAuth }) {
  migrateFieldDisplay(db);
  const ownerOf = (req, res) => {
    const site = String(req.params.site); const device = String(req.params.device);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !gatewaysOfUser(db, u).some((g) => g.site === site && g.device === device && !g.shared)) { res.status(403).json({ error: 'not_owner' }); return null; }
    return { site, device, u };
  };
  app.get('/api/gateways/:site/:device/children/:child/display', requireAuth, (req, res) => {
    const o = ownerOf(req, res); if (!o) return;
    res.json({ ok: true, fields: fieldDisplayOf(db, o.site, o.device, String(req.params.child)) });
  });
  // Chủ gateway đặt / xoá nhãn mã trạng thái của MỘT trường: body { key, states: [{ v, t, c? }] } (states rỗng = xoá).
  app.put('/api/gateways/:site/:device/children/:child/display', requireAuth, (req, res) => {
    const o = ownerOf(req, res); if (!o) return;
    const child = String(req.params.child); const key = String(req.body?.key ?? '');
    if (!ID.test(child) || !ID.test(key)) return res.status(400).json({ error: 'bad_key' });
    const states = setFieldStates(db, { site: o.site, device: o.device, child, key, states: req.body?.states, userId: o.u.id });
    audit(db, 'field_display_updated', { userId: o.u.id, ip: clientIp(req), detail: `${o.site}/${o.device}/${child}/${key}: ${states ? `${states.length} mã` : 'xoá'}` });
    res.json({ ok: true, key, states });
  });
}
