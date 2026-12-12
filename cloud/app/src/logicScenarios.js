/**
 * KỊCH BẢN điều khiển của từng gateway — docs/GATEWAY-LOGIC.md, mục "Kịch bản".
 *
 *   Board chỉ có MỘT chương trình chung, nên mỗi kịch bản là MỘT trong hai: bảng logic HOẶC một phiên bản script (board Waveshare).
 *   Quản trị viên soạn và lưu cho đúng gateway (/admin-logic.html). Chủ trạm CHỌN trên webapp (Cài đặt → Logic điều khiển gateway)
 *   rồi xác nhận như lệnh điều khiển — đó chính là bước duyệt. Bản gốc ở server; webapp chỉ giữ bản sao để xem.
 *   Áp dụng:
 *     bảng logic → gửi bảng (giữ hẹn giờ / cài đặt tự động của chủ trạm) rồi GỠ script đang có;
 *     script     → bỏ luật "khi mất mạng" của bảng (giữ điều kiện, liên động, tự tắt, hẹn giờ) rồi nạp script.
 */
import crypto from 'node:crypto';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { parseLogic, formatLogic, describeLogic, LogicError, sortOuts } from './logicDsl.js';
import { currentLogic, mergeOwnerTimers, sendProgram } from './gatewayLogic.js';
import { SCRIPT_CAP } from './logicScripts.js';

export const SCENARIO_MAX = 20;
const EMPTY = { TzMin: 420, Do: [] };
const j = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export function initScenarioTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_scenarios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      program TEXT,
      script_id INTEGER,
      ver INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scenarios_gw ON gateway_scenarios (site, device, id);
  `);
}

/** Phần "bảo vệ + cài đặt của chủ trạm" của bảng logic: bỏ mọi luật tự chạy khi mất mạng, để script là chương trình duy nhất. */
export function protectionsOnly(program) {
  const keep = ['Ch', 'Out', 'Need', 'NeedHold', 'Block', 'MaxOnSec', 'Timer', 'Allow', 'User'];
  return {
    TzMin: program?.TzMin ?? 420,
    Do: (program?.Do || []).map((o) => ({ ...Object.fromEntries(Object.entries(o).filter(([k]) => keep.includes(k))), Mode: 'hold', DelaySec: 60 })),
  };
}

const textOf = (p) => formatLogic({ TzMin: p?.TzMin ?? 420, Do: sortOuts(p?.Do || []) });

/**
 * @param admin    mountRemoteAdmin (requireAdminAny, writeGuard, limit)
 * @param security controlApi: authorize(req) = mức xác thực như lệnh điều khiển
 * @param scripts  trả về của mountLogicScripts (readBoard, writeBoard, testFor, busy)
 */
export function mountLogicScenarios(app, { db, admin, requireAuth, security, scripts }) {
  initScenarioTables(db);
  const { requireAdminAny, writeGuard, limit } = admin;
  const out = (res, st, b) => res.status(st).json(b);
  const devOf = (site, device) => db.prepare('SELECT site, device, mqtt_id FROM devices WHERE site = ? AND device = ?').get(String(site || ''), String(device || ''));
  const kindOfGw = (site, device) => (String(db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(site, device)?.version || '').startsWith('mcu') ? 'mcu' : 'pc');
  const versionRow = (id, ver) => db.prepare('SELECT * FROM logic_script_versions WHERE script_id = ? AND ver = ?').get(Number(id), Number(ver));
  const rowsOf = (site, device) => db.prepare('SELECT * FROM gateway_scenarios WHERE site = ? AND device = ? ORDER BY name COLLATE NOCASE, id').all(site, device);
  const rowOf = (site, device, id) => db.prepare('SELECT * FROM gateway_scenarios WHERE id = ? AND site = ? AND device = ?').get(Number(id), site, device);
  const runningScript = (site, device) => {
    const last = db.prepare(`SELECT script_id AS scriptId, ver FROM gateway_script_applies
      WHERE site = ? AND device = ? AND result IN ('ok', 'gỡ script') ORDER BY id DESC LIMIT 1`).get(site, device);
    return last?.scriptId ? last : null;
  };

  /** Một kịch bản để hiển thị: bảng (kèm hàng khác bản đang chạy) hoặc mã script; active = đúng thứ board đang chạy. */
  function view(r, cur, running) {
    const base = { id: r.id, name: r.name, note: r.note, kind: r.kind, by: r.created_by, updatedAt: r.updated_at };
    if (r.kind === 'script') {
      const v = versionRow(r.script_id, r.ver);
      return { ...base, scriptId: r.script_id, ver: r.ver, src: v?.src || '', tests: v?.tests || '', fw: scripts.fwNeed(r.site, r.device, v?.src), active: Boolean(running && running.scriptId === r.script_id && running.ver === r.ver) };
    }
    const prog = mergeOwnerTimers(j(r.program, EMPTY), cur?.program);
    const rows = describeLogic(prog, cur?.names);
    // hàng khác = khác CÂU HIỂN THỊ: board báo chương trình với thứ tự trường / giá trị mặc định khác bản server dựng
    const now = new Map(describeLogic(cur?.program || EMPTY, cur?.names).map((x) => [x.id, JSON.stringify(x)]));
    return {
      ...base, rows, changed: rows.filter((x) => now.get(x.id) !== JSON.stringify(x)).map((x) => x.ch),
      active: Boolean(cur && !running && textOf(prog) === textOf(cur.program)),
    };
  }

  // ------------------------------------------------------------ quản trị viên
  app.get('/api/v1/radmin/scenarios', limit, requireAdminAny, (req, res) => {
    const dev = devOf(req.query.site, req.query.device);
    if (!dev) return out(res, 404, { error: 'gateway_not_found' });
    const cur = currentLogic(db, dev.site, dev.device), running = runningScript(dev.site, dev.device);
    return res.json({ scenarios: rowsOf(dev.site, dev.device).map((r) => view(r, cur, running)) });
  });

  /** Lưu (mới hoặc ghi đè theo id): {site, device, id?, name, note, kind:'logic', text} | {…, kind:'script', scriptId, ver}. Không gửi gì xuống board. */
  app.post('/api/v1/radmin/scenarios/save', limit, requireAdminAny, writeGuard, (req, res) => {
    const dev = devOf(req.body?.site, req.body?.device);
    if (!dev) return out(res, 404, { error: 'gateway_not_found' });
    const name = String(req.body?.name || '').trim().slice(0, 60), note = String(req.body?.note || '').trim().slice(0, 300);
    const kind = req.body?.kind;
    if (!name || !['logic', 'script'].includes(kind)) return out(res, 400, { error: 'bad_request', message: 'Cần tên kịch bản.' });
    let program = null, scriptId = null, ver = null;
    if (kind === 'logic') {
      try { program = JSON.stringify(parseLogic(String(req.body?.text || ''), { kind: kindOfGw(dev.site, dev.device) })); } catch (e) {
        if (e instanceof LogicError) return out(res, 400, { error: 'logic_syntax', message: e.message });
        throw e;
      }
    } else {
      const v = versionRow(req.body?.scriptId, req.body?.ver);
      if (!v) return out(res, 404, { error: 'script_not_found' });
      if (!v.tested_ok) return out(res, 422, { error: 'script_test_failed', message: 'Bản script này chưa đạt testcase.' });
      if (!currentLogic(db, dev.site, dev.device)?.caps?.includes(SCRIPT_CAP)) return out(res, 409, { error: 'script_unsupported', message: 'Gateway này chưa chạy được script.' });
      if (!note) return out(res, 400, { error: 'note_required', message: 'Viết mô tả cho chủ trạm: kịch bản này làm gì.' });
      scriptId = v.script_id; ver = v.ver;
    }
    const now = Date.now();
    let id = Number(req.body?.id) || 0;
    if (id) {
      if (!rowOf(dev.site, dev.device, id)) return out(res, 404, { error: 'scenario_not_found' });
      db.prepare('UPDATE gateway_scenarios SET name = ?, note = ?, kind = ?, program = ?, script_id = ?, ver = ?, created_by = ?, updated_at = ? WHERE id = ?')
        .run(name, note, kind, program, scriptId, ver, req.radmin.label, now, id);
    } else {
      if (rowsOf(dev.site, dev.device).length >= SCENARIO_MAX) return out(res, 409, { error: 'scenario_limit', message: `Tối đa ${SCENARIO_MAX} kịch bản mỗi gateway.` });
      id = Number(db.prepare('INSERT INTO gateway_scenarios (site, device, name, note, kind, program, script_id, ver, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(dev.site, dev.device, name, note, kind, program, scriptId, ver, req.radmin.label, now, now).lastInsertRowid);
    }
    audit(db, 'scenario_save', { ip: clientIp(req), detail: `${req.radmin.label} ${dev.site}/${dev.device} #${id} "${name}" (${kind})`.slice(0, 500) });
    return res.json({ ok: true, id });
  });

  app.post('/api/v1/radmin/scenarios/delete', limit, requireAdminAny, writeGuard, (req, res) => {
    const dev = devOf(req.body?.site, req.body?.device);
    const r = dev && rowOf(dev.site, dev.device, req.body?.id);
    if (!r) return out(res, 404, { error: 'scenario_not_found' });
    db.prepare('DELETE FROM gateway_scenarios WHERE id = ?').run(r.id);
    audit(db, 'scenario_delete', { ip: clientIp(req), detail: `${req.radmin.label} ${dev.site}/${dev.device} #${r.id} "${r.name}"`.slice(0, 500) });
    return res.json({ ok: true });
  });

  // ------------------------------------------------------------ chủ trạm (webapp)
  const userLimit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:scenario:${req.user?.id || 'na'}` });
  const mine = (req, gw) => gatewaysOfUser(db, req.user).find((g) => `${g.site}/${g.device}` === gw);

  app.get('/api/v1/gateway-scenarios', requireAuth, (req, res) => {
    const g = mine(req, String(req.query.gw || ''));
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const cur = currentLogic(db, g.site, g.device), running = runningScript(g.site, g.device);
    return res.json({ site: g.site, device: g.device, canApply: !g.shared, scenarios: rowsOf(g.site, g.device).map((r) => view(r, cur, running)) });
  });

  /** Ghi nhật ký nạp / gỡ script (cùng bảng với đề xuất script, để "script đang áp dụng" hiện đúng). */
  const logScript = (g, scriptId, ver, rev, by, result) => db.prepare('INSERT INTO gateway_script_applies (site, device, script_id, ver, rev, applied_by, applied_at, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(g.site, g.device, scriptId, ver, rev, by, Date.now(), String(result).slice(0, 300));

  async function applyLogic({ g, dev, r, cur, by, appr }) {
    let board = null;
    if (cur.caps.includes(SCRIPT_CAP)) {   // đọc trước khi đổi gì: board mất mạng thì không đổi nửa chừng
      const b = await scripts.readBoard(dev, by);
      if (b.error) return b;
      board = b.board;
    }
    const program = mergeOwnerTimers(j(r.program, EMPTY), cur.program);
    const sent = await sendProgram(db, { site: g.site, device: g.device, program, rev: cur.rev, label: by, appr });
    if (!sent.ok) return { error: sent.error, status: sent.status, message: sent.detail };
    if (board?.Src) {
      const w = await scripts.writeBoard(dev, by, appr, { Rev: board.Rev, Src: '' });
      logScript(g, null, null, w.rev ?? null, by, w.error ? `${w.error}: ${w.message}` : 'gỡ script');
      if (w.error) return { error: 'scenario_partial', status: 502, message: `Đã đổi bảng logic nhưng chưa gỡ được script (${w.message}). Bấm áp dụng lại.` };
    } else if (board && runningScript(g.site, g.device)) {
      logScript(g, null, null, board.Rev, by, 'gỡ script');   // board đã không còn script (nạp lại firmware, gỡ tại chỗ…): ghi lại cho khớp
    }
    return { rev: sent.rev };
  }

  async function applyScript({ g, dev, r, cur, by, appr }) {
    if (!cur.caps.includes(SCRIPT_CAP)) return { error: 'script_unsupported', status: 409, message: 'Gateway chưa chạy được script — cần cập nhật firmware.' };
    const v = versionRow(r.script_id, r.ver);
    if (!v) return { error: 'script_not_found', status: 404, message: 'Không còn phiên bản script này.' };
    const b = await scripts.readBoard(dev, by);
    if (b.error) return b;
    const report = await scripts.testFor(dev, v.src, v.tests, b.board.Fields);   // thiết bị có thể đã đổi từ lúc soạn
    if (!report.ok) return { error: 'script_test_failed', status: 422, message: report.error || report.compile || 'Testcase không đạt với thiết bị hiện tại.' };
    const program = protectionsOnly(cur.program);
    let sent = null;
    if (textOf(program) !== textOf(cur.program)) {
      sent = await sendProgram(db, { site: g.site, device: g.device, program, rev: cur.rev, label: by, appr });
      if (!sent.ok) return { error: sent.error, status: sent.status, message: sent.detail };
    }
    const name = db.prepare('SELECT name FROM logic_scripts WHERE id = ?').get(v.script_id)?.name || r.name;
    const w = await scripts.writeBoard(dev, by, appr, { Rev: b.board.Rev, Src: v.src, Name: name, Id: String(v.script_id), Ver: v.ver });
    logScript(g, v.script_id, v.ver, w.rev ?? null, by, w.error ? `${w.error}: ${w.message}` : 'ok');
    if (!w.error) return { rev: w.rev };
    if (!sent) return w;
    // script không nạp được → trả lại bảng logic cũ để board không mất luật khi mất mạng
    const back = await sendProgram(db, { site: g.site, device: g.device, program: cur.program, rev: sent.rev, label: by, appr });
    return back.ok ? w : { error: 'scenario_partial', status: 502, message: `Chưa nạp được script (${w.message}) và chưa trả lại được bảng logic cũ. Bấm áp dụng lại.` };
  }

  /** Chủ trạm CHỌN kịch bản: {gw, id}. Board phải đang online. */
  app.post('/api/v1/gateway-scenarios/apply', requireAuth, userLimit, async (req, res) => {
    const g = mine(req, String(req.body?.gw || ''));
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const r = rowOf(g.site, g.device, req.body?.id);
    if (!r) return out(res, 404, { error: 'scenario_not_found' });
    const a = security.authorize(req);
    if (a.error) { audit(db, 'control_denied', { userId: req.user.id, ip: clientIp(req), detail: `scenario_apply ${a.reason || a.error}` }); return out(res, a.status || 401, a); }
    const dev = devOf(g.site, g.device);
    const cur = currentLogic(db, g.site, g.device);
    if (!dev?.mqtt_id) return out(res, 404, { error: 'gateway_not_found' });
    if (!cur) return out(res, 409, { error: 'logic_unknown' });
    const key = `${g.site}/${g.device}`;
    if (scripts.busy.has(key)) return out(res, 409, { error: 'script_busy' });
    scripts.busy.add(key);
    try {
      const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
      const appr = `${by}#scn${r.id}-${crypto.randomBytes(3).toString('hex')}`;
      const done = await (r.kind === 'script' ? applyScript : applyLogic)({ g, dev, r, cur, by, appr });
      audit(db, 'scenario_apply', { userId: req.user.id, ip: clientIp(req), detail: `${key} #${r.id} "${r.name}" (${r.kind}) → ${done.error ? `lỗi ${done.error}: ${done.message || ''}` : `rev ${done.rev}`}`.slice(0, 500) });
      if (done.error) return out(res, done.status || 502, { error: done.error, message: done.message });
      return res.json({ ok: true, rev: done.rev });
    } finally {
      scripts.busy.delete(key);
    }
  });
}
