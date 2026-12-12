/**
 * Giải pháp (kiểu giao diện) theo GATEWAY — mapping 1-1 webapp ↔ gateway:
 *   admin chọn giải pháp lúc phát mã ghép cặp (hoặc đổi sau trên trang Gateway) → lưu ở đây →
 *   (1) kit/config trả cho gateway có `solution` → GatewayApp hiện đúng giao diện của giải pháp đó;
 *   (2) user quét QR của gateway mà chưa đặt giải pháp → webapp của user tự map cùng giải pháp (xem adoptSolution).
 * Bảng riêng (không đụng bảng hardware_devices của gói security). Chuỗi rỗng / 'basic' = bản cơ bản.
 */
const ID_RE = /^[a-z][a-z0-9_]{0,23}$/;

export const cleanSolution = (v) => {
  const s = String(v ?? '').trim();
  return s === '' || s === 'basic' ? '' : (ID_RE.test(s) ? s : null);   // null = sai định dạng
};

export function migrateGatewaySolutions(db) {
  db.exec('CREATE TABLE IF NOT EXISTS gateway_solutions (site TEXT NOT NULL, device TEXT NOT NULL, solution TEXT NOT NULL DEFAULT \'\', PRIMARY KEY (site, device))');
  const cols = new Set(db.prepare("PRAGMA table_info('gateway_solutions')").all().map((c) => c.name));
  for (const c of ['binds', 'hidden']) if (!cols.has(c)) db.exec(`ALTER TABLE gateway_solutions ADD COLUMN ${c} TEXT`);
}

/* ---------- Gắn thiết bị của gateway vào vị trí của giao diện mẫu: { <mã chỉ số>: "<thiết bị>.<field>" }. Chỉ đổi cách hiển thị. ---------- */
export function gatewayBinds(db, site, device) {
  try { migrateGatewaySolutions(db); return JSON.parse(db.prepare('SELECT binds FROM gateway_solutions WHERE site = ? AND device = ?').get(site, device)?.binds || '{}'); } catch { return {}; }
}

/* ---------- Mục của giao diện mẫu chủ gateway đã ẨN: "m:<chỉ số>", "d:<thiết bị mẫu>", "b:<khối>". Chỉ đổi cách hiển thị (cảnh báo vẫn chạy). ---------- */
export function gatewayHidden(db, site, device) {
  try { migrateGatewaySolutions(db); return JSON.parse(db.prepare('SELECT hidden FROM gateway_solutions WHERE site = ? AND device = ?').get(site, device)?.hidden || '[]'); } catch { return []; }
}
const HIDDEN_RE = /^[mdb]:[^\u0000-\u001f]{1,80}$/;
export function setOwnerHidden(db, site, device, solution, hidden) {
  if (!solution) return { error: 'no_solution', status: 409 };
  if (!Array.isArray(hidden) || hidden.length > 200 || hidden.some((k) => typeof k !== 'string' || !HIDDEN_RE.test(k))) return { error: 'invalid_hidden', status: 400 };
  const clean = [...new Set(hidden)].sort();
  migrateGatewaySolutions(db);
  db.prepare('INSERT INTO gateway_solutions (site, device, solution, hidden) VALUES (?, ?, ?, ?) ON CONFLICT(site, device) DO UPDATE SET hidden = excluded.hidden')
    .run(site, device, solution, JSON.stringify(clean));
  return { ok: true, hidden: clean };
}

/** Vị trí gắn được của một giao diện: mọi chỉ số đọc trực tiếp (chỉ số tính bằng công thức thì không). */
export const solutionSlots = (solution) => (solutionUi(solution)?.spec?.metrics || []).filter((m) => !m.expr)
  .map((m) => ({ id: m.id, label: m.label || m.id, unit: m.unit || '', keys: (m.keys || [m.id]).map((k) => String(Array.isArray(k) ? k[0] : k)) }));

/**
 * ITEM của giao diện mẫu chia theo THIẾT BỊ MẪU (spec.demo) cho chủ gateway gắn phần cứng: mọi chỉ số đọc trực tiếp + field thô của khối
 * thang máy / bản đồ. Item không thiết bị mẫu nào gửi → xếp vào thiết bị mẫu đầu tiên (không bỏ sót item nào).
 */
export function solutionPositions(solution) {
  const spec = solutionUi(solution)?.spec;
  if (!spec) return [];
  const slots = solutionSlots(solution);
  const blocks = [...(spec.overview || []), ...(spec.tabs || []).flatMap((t) => t.blocks || [])];
  const addRaw = (id, label) => { if (!slots.some((s) => s.keys.includes(id))) slots.push({ id, label, unit: '', keys: [id] }); };
  for (const b of blocks) {
    if (b.type === 'elevator') { addRaw(b.floor || 'floor', 'Tầng hiện tại'); addRaw(b.door || 'door', 'Cửa mở'); addRaw(b.load || 'load', 'Tải (%)'); addRaw(b.fault || 'fault', 'Lỗi'); }
    if (b.type === 'map') { addRaw(b.lat || 'lat', 'Vĩ độ'); addRaw(b.lon || 'lon', 'Kinh độ'); }
  }
  let demo = Object.entries(spec.demo?.devices || {});
  if (!demo.length) demo = [['d1', { title: 'Thiết bị', f: {} }]];
  const has = (d, s) => { const keys = new Set(Object.keys(d.f || {}).map((k) => k.toLowerCase())); return s.keys.some((k) => keys.has(k.toLowerCase())); };
  const orphans = slots.filter((s) => !demo.some(([, d]) => has(d, s)));
  return demo.map(([id, d], i) => ({ id, title: d.title || id, slots: [...slots.filter((s) => has(d, s)), ...(i === 0 ? orphans : [])].map((s) => ({ id: s.id, label: s.label, unit: s.unit })) }))
    .filter((p) => p.slots.length);
}

/** Giao diện chọn được cho một gateway (không kể "Cơ bản"). */
export const solutionChoices = () => (shellDirCtx ? listSolutions(shellDirCtx, 'webapp').filter((s) => s.id !== BASIC).map((s) => ({ id: s.id, title: s.title })) : []);

/** Các "thiết_bị.field" gateway đang khai (từ cấu hình gateway gửi lên). */
export function gatewayFields(db, site, device) {
  const out = [];
  try {
    const row = db.prepare('SELECT devices FROM gateway_configs WHERE site = ? AND device = ? ORDER BY updated_at DESC LIMIT 1').get(site, device);
    for (const c of row ? JSON.parse(row.devices) : []) {
      for (const f of c.fields || []) out.push({ ref: `${c.id}.${f.key}`, device: c.name || c.id, label: f.lbl || f.key, control: Boolean(f.writable) && f.widget === 'switch' });
    }
  } catch { /* gateway chưa gửi cấu hình */ }
  return out;
}

const REF_RE = /^[A-Za-z0-9_-]{1,48}\.[A-Za-z0-9_]{1,32}$/;

/** Chủ gateway lưu bảng gắn theo thiết bị mẫu (thay toàn bộ). Chỉ kiểm dạng của field: kênh DI/DO vừa tạo chưa kịp có trong cấu hình đã gửi lên. */
export function setOwnerBinds(db, site, device, solution, binds) {
  if (!solution) return { error: 'no_solution', status: 409 };
  if (!binds || typeof binds !== 'object' || Array.isArray(binds)) return { error: 'invalid_binds', status: 400 };
  const keys = new Set(solutionPositions(solution).flatMap((p) => p.slots.map((s) => `${p.id}/${s.id}`)));
  const clean = {};
  for (const [key, ref] of Object.entries(binds)) {
    if (ref === '' || ref == null) continue;
    if (!keys.has(key) || typeof ref !== 'string' || !REF_RE.test(ref)) return { error: 'invalid_binds', status: 400 };
    clean[key] = ref;
  }
  migrateGatewaySolutions(db);
  db.prepare('INSERT INTO gateway_solutions (site, device, solution, binds) VALUES (?, ?, ?, ?) ON CONFLICT(site, device) DO UPDATE SET binds = excluded.binds')
    .run(site, device, solution, JSON.stringify(clean));
  return { ok: true, binds: clean };
}

/** `fields` = các "thiết_bị.field" gateway đang khai. Vị trí hoặc field lạ → lỗi; giá trị rỗng = bỏ gắn (nhận theo tên field như cũ). */
export function setGatewayBinds(db, site, device, binds, fields, base) {
  const solution = gatewaySolution(db, site, device);
  if (!solution) return { error: 'no_solution', status: 409 };
  if (!binds || typeof binds !== 'object' || Array.isArray(binds)) return { error: 'invalid_binds', status: 400 };
  const slots = new Set([...solutionSlots(solution).map((s) => s.id), ...solutionPositions(solution).flatMap((p) => p.slots.map((s) => `${p.id}/${s.id}`))]);
  const known = new Set(fields), clean = {}, before = gatewayBinds(db, site, device);
  // `base` = bảng người sửa đã thấy: chủ trạm vừa đổi trên webapp thì không ghi đè, tải lại rồi làm
  const canon = (o) => JSON.stringify(Object.entries(o || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  if (base !== undefined && canon(base) !== canon(before)) return { error: 'binds_changed', status: 409 };
  for (const [slot, ref] of Object.entries(binds)) {
    if (ref === '' || ref == null) continue;
    if (!slots.has(slot) || !(known.has(ref) || Object.values(before).includes(ref))) return { error: 'invalid_binds', status: 400 };
    clean[slot] = ref;
  }
  const json = JSON.stringify(clean), changed = json !== JSON.stringify(before);
  if (changed) db.prepare('UPDATE gateway_solutions SET binds = ? WHERE site = ? AND device = ?').run(json, site, device);
  return { ok: true, binds: clean, changed };
}

export function gatewaySolution(db, site, device) {
  try { migrateGatewaySolutions(db); return db.prepare('SELECT solution FROM gateway_solutions WHERE site = ? AND device = ?').get(site, device)?.solution || ''; } catch { return ''; }
}

/** Móc của server: giải pháp của gateway vừa ĐỔI → dựng lại bundle webapp của người dùng gateway đó (để webapp đổi giao diện theo). */
let onSolutionChanged = null;
export const setSolutionChangedHook = (fn) => { onSolutionChanged = fn; };

export function setGatewaySolution(db, site, device, solution) {
  migrateGatewaySolutions(db);
  const s = cleanSolution(solution);
  if (s === null) return { error: 'invalid_solution', status: 400 };
  const before = gatewaySolution(db, site, device);
  if (!s) db.prepare('DELETE FROM gateway_solutions WHERE site = ? AND device = ?').run(site, device);
  else db.prepare('INSERT INTO gateway_solutions (site, device, solution) VALUES (?, ?, ?) ON CONFLICT(site, device) DO UPDATE SET binds = CASE WHEN solution = excluded.solution THEN binds ELSE NULL END, hidden = CASE WHEN solution = excluded.solution THEN hidden ELSE NULL END, solution = excluded.solution').run(site, device, s);
  if (before !== s) { try { onSolutionChanged?.(db, site, device, s); } catch (e) { console.error('solution changed hook', e.message); } }
  return { ok: true, solution: s, changed: before !== s };
}


export function allGatewaySolutions(db) {
  try { migrateGatewaySolutions(db); return new Map(db.prepare('SELECT site, device, solution FROM gateway_solutions').all().map((r) => [`${r.site}/${r.device}`, r.solution])); } catch { return new Map(); }
}

/* ---------- Giao diện của giải pháp dạng DỮ LIỆU cho gateway: solutions/<thư mục>/gateway/ui.json ----------
 * Kit (enroll / config / pair) kèm `ui` để GatewayApp (một bản dùng chung, không build riêng) vẽ đúng giao diện của giải pháp. */
import fs from 'node:fs';
import path from 'node:path';
import { folderOf, solutionDir, BASIC, listSolutions } from './solutions.js';

let shellDirCtx = process.env.WEBAPP_SRC || process.env.SHELL_DIR || '';
export const setSolutionsContext = (shellDir) => { shellDirCtx = shellDir; };
const uiCache = new Map();   // đường dẫn → { mtime, ui }

export function solutionUi(solution) {
  const id = cleanSolution(solution);
  if (!id || !shellDirCtx) return null;
  const folder = folderOf(shellDirCtx, id, 'gateway');   // thư mục gateway riêng: giải pháp có thể chỉ có webapp hoặc chỉ có gateway
  if (folder === BASIC) return null;
  const file = path.join(solutionDir(shellDirCtx, folder), 'gateway', 'ui.json');
  try {
    const st = fs.statSync(file);
    const hit = uiCache.get(file);
    if (hit && hit.mtime === st.mtimeMs) return hit.ui;
    const ui = JSON.parse(fs.readFileSync(file, 'utf8'));
    uiCache.set(file, { mtime: st.mtimeMs, ui });
    return ui;
  } catch { return null; }
}
