/**
 * SCRIPT LOGIC (Berry) của board Waveshare — docs/GATEWAY-SCRIPT.md.
 *
 *   Admin soạn script + testcase trên /admin-logic.html → KIỂM: chạy testcase bằng CHÍNH máy ảo + lớp giới hạn của firmware
 *   (packages/script-engine, trình chạy plc-script-test), với đúng bảng giới hạn thiết bị board đang có.
 *   LƯU: mỗi lần lưu là một phiên bản mới trong kho dùng chung (logic_scripts / logic_script_versions) — chọn lại bản cũ được.
 *   ĐỀ XUẤT: chỉ khi testcase đạt → gateway_script_proposals, push báo chủ trạm. Gỡ script cũng là một đề xuất.
 *   DUYỆT: chủ trạm xem trên webapp (mô tả, testcase, mã) → duyệt (xác thực như lệnh điều khiển) → server chạy lại testcase theo
 *   board lúc đó rồi gửi rpc PUT /api/script (ký, kèm mã duyệt "appr") qua Internet. Admin KHÔNG có đường nào ghi thẳng.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { callGateway } from './remoteAdmin.js';
import { currentLogic } from './gatewayLogic.js';
import { gatewaysOfUser } from './mqttIds.js';
import { CAP2_CALL, fwAtLeast, scriptMinFw } from './fwReq.js';
import { pushToGatewayUsers, appLink } from './webPush.js';

export const SCRIPT_CAP = 'script1';
export const SCRIPT_CAP2 = 'script2';   // hàm đợt 1 (docs/SCRIPT-FIRMWARE-FUNCTIONS.md)
const CAP2_MESSAGE = 'Script dùng hàm mà firmware trên board chưa có — cần cập nhật firmware.';

/** Script gọi hàm cần script2 trong khi board chưa báo năng lực đó → câu báo lỗi, còn lại ''. */
export function missingCap(src, caps) {
  if (caps?.includes(SCRIPT_CAP2)) return '';
  return CAP2_CALL.test(String(src || '').replace(/#.*$/gm, '')) ? CAP2_MESSAGE : '';
}
export const SCRIPT_SRC_MAX = 6000;
const TESTS_MAX = 8000;
const FUZZ_TICKS = 400;
const bin = () => process.env.SCRIPT_TEST_BIN || '/usr/local/bin/plc-script-test';

export function initScriptTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS logic_scripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS logic_script_versions (
      script_id INTEGER NOT NULL,
      ver INTEGER NOT NULL,
      src TEXT NOT NULL,
      tests TEXT NOT NULL DEFAULT '',
      note TEXT,
      tested_ok INTEGER NOT NULL DEFAULT 0,
      tested_gw TEXT,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (script_id, ver)
    );
    CREATE TABLE IF NOT EXISTS gateway_script_applies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      script_id INTEGER,
      ver INTEGER,
      rev INTEGER,
      applied_by TEXT,
      applied_at INTEGER NOT NULL,
      result TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_script_applies_gw ON gateway_script_applies (site, device, id);
    CREATE TABLE IF NOT EXISTS gateway_script_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      script_id INTEGER,
      ver INTEGER,
      name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      proposed_by TEXT,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT,
      decided_at INTEGER,
      result TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_script_props_gw ON gateway_script_proposals (site, device, id);
  `);
}

export class TestSyntaxError extends Error {}

/**
 * Testcase dạng chữ → lệnh cho trình chạy. Mỗi dòng:
 *   test <tên> · di1 = 1 · <thiết_bị.giá_trị> = 20 | lost | bad (ngoài dải) · online = 0 · time = 06:30 [thứ 1..7] | lost
 *   wait <giây> · expect do1 on|off · expect <thiết_bị.giá_trị> <số> · expect_reject <thiết_bị.giá_trị>
 */
export function parseTests(text, keys) {
  const out = [];
  let tests = 0, expects = 0, total = 0, inTest = false;
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) return;
    const fail = (m) => { throw new TestSyntaxError(`Testcase dòng ${i + 1}: ${m}`); };
    const known = (k) => (keys.has(k) ? k : fail(`"${k}" không có trong cấu hình board`));
    let m;
    if ((m = line.match(/^test\s+(.+)$/i))) { tests++; inTest = true; out.push(`TEST ${m[1].slice(0, 120)}`); return; }
    if (!inTest) fail('phải bắt đầu bằng "test <tên>"');
    if ((m = line.match(/^di([1-8])\s*=\s*([01])$/i))) out.push(`DI ${m[1]} ${m[2]}`);
    else if ((m = line.match(/^online\s*=\s*([01])$/i))) out.push(`ONLINE ${m[1]}`);
    else if (/^time\s*=\s*lost$/i.test(line)) out.push('CLOCK lost');
    else if ((m = line.match(/^time\s*=\s*([01]?\d|2[0-3]):([0-5]\d)(?:\s+([1-7]))?$/i))) out.push(`CLOCK ${Number(m[1])} ${Number(m[2])} ${m[3] || 1}`);
    else if ((m = line.match(/^wait\s+(\d+(?:\.\d+)?)\s*s?$/i))) {
      total += Number(m[1]);
      if (total > 20000) fail('tổng thời gian wait tối đa 20000 giây');
      out.push(`WAIT ${m[1]}`);
    } else if ((m = line.match(/^expect\s+do([1-8])\s+(on|off)$/i))) { expects++; out.push(`EXPECT_DO ${m[1]} ${m[2].toLowerCase() === 'on' ? 1 : 0}`); }
    else if ((m = line.match(/^expect_reject\s+(\S+)$/i))) { expects++; out.push(`EXPECT_REJECT ${known(m[1])}`); }
    else if ((m = line.match(/^expect\s+(\S+)\s+(-?\d+(?:\.\d+)?)$/i))) { expects++; out.push(`EXPECT_VAL ${known(m[1])} ${m[2]}`); }
    else if ((m = line.match(/^(\S+)\s*=\s*(-?\d+(?:\.\d+)?|lost|bad)$/i))) out.push(`VAL ${known(m[1])} ${m[2].toLowerCase()}`);
    else fail(`không hiểu "${line}"`);
  });
  return { lines: out, tests, expects };
}

const usableKey = (k) => typeof k === 'string' && k.length > 0 && k.length < 64 && !/\s/.test(k);

/** Chạy trình kiểm: → {ok, compile, tests:[{name,ok,fails,log}], memPeak, error?} */
export function runScriptTests({ src, tests, fields }) {
  const body = Buffer.from(String(src || ''), 'utf8');
  if (!body.length) return Promise.resolve({ ok: false, error: 'Script đang trống.' });
  if (body.length > SCRIPT_SRC_MAX) return Promise.resolve({ ok: false, error: `Script dài ${body.length} byte, tối đa ${SCRIPT_SRC_MAX}.` });
  if (String(tests || '').length > TESTS_MAX) return Promise.resolve({ ok: false, error: 'Phần testcase quá dài.' });
  const list = (fields || []).filter((f) => usableKey(f.Key));
  let parsed;
  try { parsed = parseTests(tests, new Set(list.map((f) => f.Key))); } catch (e) {
    if (e instanceof TestSyntaxError) return Promise.resolve({ ok: false, error: e.message });
    throw e;
  }
  if (!parsed.tests || !parsed.expects) return Promise.resolve({ ok: false, error: 'Cần ít nhất một testcase có dòng "expect" trước khi đẩy xuống board.' });
  const head = list.map((f) => `FIELD ${f.Key} ${f.W ? 1 : 0} ${f.Local ? 1 : 0} ${f.En === false ? 0 : 1} ${f.Min != null ? 1 : 0} ${Number(f.Min) || 0} ${f.Max != null ? 1 : 0} ${Number(f.Max) || 0}\n`).join('');
  const input = Buffer.concat([Buffer.from(`${head}SRC ${body.length}\n`), body, Buffer.from(`\nLOAD\n${parsed.lines.join('\n')}\nFUZZ ${FUZZ_TICKS} 7\nEND\n`)]);
  return new Promise((resolve) => {
    let out = '', done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const child = spawn(bin(), [], { stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ ok: false, error: 'Chạy testcase quá 15 giây — kiểm tra vòng lặp trong script.' }); }, 15_000);
    child.on('error', () => finish({ ok: false, error: 'Server chưa có trình chạy testcase (plc-script-test).' }));
    child.stdout.on('data', (d) => { out += d; if (out.length > 500_000) child.kill('SIGKILL'); });
    child.on('close', () => {
      try { finish(JSON.parse(out)); } catch { finish({ ok: false, error: 'Trình chạy testcase dừng bất thường — kiểm tra đệ quy trong script.' }); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const j = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

/** @param security controlApi: authorize(req) = mức xác thực như lệnh điều khiển (chủ trạm duyệt) */
export function mountLogicScripts(app, { db, admin, requireAuth, security }) {
  initScriptTables(db);
  const { requireAdminAny, writeGuard, limit, consentOf } = admin;
  const out = (res, st, b) => res.status(st).json(b);
  const devOf = (site, device) => db.prepare('SELECT site, device, mqtt_id FROM devices WHERE site = ? AND device = ?').get(String(site || ''), String(device || ''));
  const versionRow = (id, ver) => db.prepare('SELECT * FROM logic_script_versions WHERE script_id = ? AND ver = ?').get(Number(id), Number(ver));

  /** Gateway hợp lệ cho script: có thật, chủ cho phép hỗ trợ từ xa, firmware biết script. → {dev} | gửi lỗi, trả null */
  function gateway(res, site, device) {
    const dev = devOf(site, device);
    if (!dev?.mqtt_id) { out(res, 404, { error: 'gateway_not_found' }); return null; }
    if (!consentOf(dev.site, dev.device)) { out(res, 403, { error: 'radmin_not_allowed', message: 'Chủ trạm chưa bật "Hỗ trợ từ xa".' }); return null; }
    if (!currentLogic(db, dev.site, dev.device)?.caps?.includes(SCRIPT_CAP)) { out(res, 409, { error: 'script_unsupported', message: 'Board chưa chạy được script — cần cập nhật firmware.' }); return null; }
    return dev;
  }

  const capsOf = (dev) => currentLogic(db, dev.site, dev.device)?.caps;
  const fwOf = (site, device) => db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(site, device)?.version || '';
  /** Firmware tối thiểu script đòi hỏi so với board này: { min, why, current, ok }. */
  const fwNeed = (site, device, src) => {
    const need = scriptMinFw(src);
    if (!need) return null;
    const current = fwOf(site, device);
    return { ...need, current, ok: fwAtLeast(current, need.min) };
  };

  /** Chạy testcase theo board này; firmware thấp hơn mức script đòi hỏi / thiếu hàm thì không đạt. */
  async function testFor(dev, src, tests, fields) {
    const need = fwNeed(dev.site, dev.device, src);
    if (need && !need.ok) return { ok: false, minFw: need.min, error: `Script cần firmware ${need.min} trở lên (${need.why}); board đang chạy ${need.current}. Cập nhật firmware trước.` };
    const missing = missingCap(src, capsOf(dev));
    return missing ? { ok: false, error: missing } : { ...await runScriptTests({ src, tests, fields }), minFw: need?.min };
  }

  /** Đọc script đang chạy + bảng giới hạn thiết bị từ board. */
  async function readBoard(dev, label) {
    const r = await callGateway(dev.mqtt_id, { method: 'GET', path: '/api/script', label, mcu: true });
    const b = j(r.body, {});
    if (r.status !== 200 || !b.Ok) return { error: r.status === 504 ? 'gateway_timeout' : 'script_rejected', status: r.status === 504 ? 504 : 502, message: r.status === 504 ? 'Board không trả lời (đang mất mạng?).' : String(b.Err || r.status) };
    return { board: b };
  }

  /** Chỉ gọi sau khi chủ trạm duyệt: `appr` (nằm trong phần ký) ghi ai duyệt, board từ chối PUT không có nó. */
  async function writeBoard(dev, label, appr, body) {
    const r = await callGateway(dev.mqtt_id, { method: 'PUT', path: '/api/script', body: JSON.stringify(body), label, appr, mcu: true });
    const b = j(r.body, {});
    if (r.status === 200 && b.Ok) return { rev: Number(b.Rev) || 0 };
    if (r.status === 504) return { error: 'gateway_timeout', status: 504, message: 'Board không trả lời (đang mất mạng?).' };
    return { error: r.status === 409 ? 'script_rev_conflict' : 'script_rejected', status: r.status === 409 ? 409 : 422, message: String(b.Err || r.status) };
  }

  app.get('/api/v1/radmin/scripts', limit, requireAdminAny, (_req, res) => {
    res.json({
      scripts: db.prepare(`SELECT s.id, s.name, v.ver, v.tested_ok AS testedOk, v.created_at AS updatedAt, v.created_by AS updatedBy
        FROM logic_scripts s JOIN logic_script_versions v ON v.script_id = s.id AND v.ver = (SELECT MAX(ver) FROM logic_script_versions WHERE script_id = s.id)
        ORDER BY v.created_at DESC LIMIT 200`).all(),
    });
  });

  const nameOfScript = (id) => db.prepare('SELECT name FROM logic_scripts WHERE id = ?').get(id)?.name || `script ${id}`;
  const proposalsOf = (site, device) => db.prepare(`SELECT id, script_id AS scriptId, ver, name, note, proposed_by AS by, created_at AS createdAt,
      status, decided_by AS decidedBy, decided_at AS decidedAt, result FROM gateway_script_proposals WHERE site = ? AND device = ? ORDER BY id DESC LIMIT 10`).all(site, device);

  app.get('/api/v1/radmin/scripts/board', limit, requireAdminAny, async (req, res) => {
    const dev = gateway(res, req.query.site, req.query.device);
    if (!dev) return undefined;
    const r = await readBoard(dev, req.radmin.label);
    if (r.error) return out(res, r.status, { error: r.error, message: r.message });
    const history = db.prepare(`SELECT a.script_id AS scriptId, a.ver, a.rev, a.applied_by AS by, a.applied_at AS at, a.result, s.name
      FROM gateway_script_applies a LEFT JOIN logic_scripts s ON s.id = a.script_id WHERE a.site = ? AND a.device = ? ORDER BY a.id DESC LIMIT 20`).all(dev.site, dev.device);
    return res.json({ board: r.board, history, proposals: proposalsOf(dev.site, dev.device) });
  });

  app.get('/api/v1/radmin/scripts/:id', limit, requireAdminAny, (req, res) => {
    const s = db.prepare('SELECT id, name FROM logic_scripts WHERE id = ?').get(Number(req.params.id));
    if (!s) return out(res, 404, { error: 'script_not_found' });
    const versions = db.prepare('SELECT ver, src, tests, note, tested_ok AS testedOk, tested_gw AS testedGw, created_by AS by, created_at AS at FROM logic_script_versions WHERE script_id = ? ORDER BY ver DESC LIMIT 50').all(s.id);
    return res.json({ ...s, versions });
  });

  /** Kiểm: biên dịch + testcase + quét ngẫu nhiên, theo giới hạn thiết bị board đang có. */
  app.post('/api/v1/radmin/scripts/verify', limit, requireAdminAny, async (req, res) => {
    const dev = gateway(res, req.body?.site, req.body?.device);
    if (!dev) return undefined;
    const r = await readBoard(dev, req.radmin.label);
    if (r.error) return out(res, r.status, { error: r.error, message: r.message });
    return res.json(await testFor(dev, req.body?.src, req.body?.tests, r.board.Fields));
  });

  /** Lưu phiên bản mới (kèm kết quả kiểm nếu gateway trả lời): {id?, name, src, tests, note, site?, device?}. */
  app.post('/api/v1/radmin/scripts/save', limit, requireAdminAny, writeGuard, async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60), src = String(req.body?.src || ''), tests = String(req.body?.tests || '');
    if (!name || !src.trim() || Buffer.byteLength(src) > SCRIPT_SRC_MAX || tests.length > TESTS_MAX) return out(res, 400, { error: 'bad_request', message: `Cần tên và script (tối đa ${SCRIPT_SRC_MAX} byte).` });
    let id = Number(req.body?.id) || 0;
    if (id && !db.prepare('SELECT 1 FROM logic_scripts WHERE id = ?').get(id)) return out(res, 404, { error: 'script_not_found' });
    let testedOk = 0, testedGw = '', report = null;
    const dev = devOf(req.body?.site, req.body?.device);
    if (dev?.mqtt_id && consentOf(dev.site, dev.device)) {
      const r = await readBoard(dev, req.radmin.label);
      if (r.board) { report = await testFor(dev, src, tests, r.board.Fields); testedOk = report.ok ? 1 : 0; testedGw = `${dev.site}/${dev.device}`; }
    }
    const now = Date.now();
    const ver = db.transaction(() => {
      if (!id) id = Number(db.prepare('INSERT INTO logic_scripts (name, created_by, created_at) VALUES (?, ?, ?)').run(name, req.radmin.label, now).lastInsertRowid);
      else db.prepare('UPDATE logic_scripts SET name = ? WHERE id = ?').run(name, id);
      const next = (db.prepare('SELECT MAX(ver) AS v FROM logic_script_versions WHERE script_id = ?').get(id).v || 0) + 1;
      db.prepare('INSERT INTO logic_script_versions (script_id, ver, src, tests, note, tested_ok, tested_gw, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, next, src, tests, String(req.body?.note || '').slice(0, 200), testedOk, testedGw, req.radmin.label, now);
      return next;
    })();
    audit(db, 'script_save', { ip: clientIp(req), detail: `${req.radmin.label} script#${id} v${ver} "${name}" ${testedOk ? 'đạt' : 'chưa đạt'}` });
    return res.json({ ok: true, id, ver, testedOk: Boolean(testedOk), report });
  });

  /**
   * ĐỀ XUẤT cho chủ trạm: {site, device, id, ver, note} (một phiên bản ĐÃ LƯU, cả bản cũ để quay về) hoặc {site, device, remove: true, note}.
   * Testcase chạy lại theo board hiện tại, đạt mới gửi. Đề xuất cũ đang chờ → "superseded". KHÔNG ghi gì xuống board.
   */
  app.post('/api/v1/radmin/scripts/propose', limit, requireAdminAny, writeGuard, async (req, res) => {
    const dev = gateway(res, req.body?.site, req.body?.device);
    if (!dev) return undefined;
    const remove = req.body?.remove === true;
    const note = String(req.body?.note || '').trim().slice(0, 300);
    let v = null, report = null;
    if (!remove) {
      if (!note) return out(res, 400, { error: 'note_required', message: 'Viết mô tả cho chủ trạm: script này làm gì.' });
      v = versionRow(req.body?.id, req.body?.ver);
      if (!v) return out(res, 404, { error: 'script_not_found' });
      const r = await readBoard(dev, req.radmin.label);
      if (r.error) return out(res, r.status, { error: r.error, message: r.message });
      report = await testFor(dev, v.src, v.tests, r.board.Fields);
      if (!report.ok) return out(res, 422, { error: 'script_test_failed', message: report.error || report.compile || 'Testcase không đạt.', report });
    }
    const name = v ? nameOfScript(v.script_id) : '';
    const now = Date.now();
    const id = Number(db.transaction(() => {
      db.prepare(`UPDATE gateway_script_proposals SET status = 'superseded', decided_at = ? WHERE site = ? AND device = ? AND status = 'pending'`).run(now, dev.site, dev.device);
      return db.prepare(`INSERT INTO gateway_script_proposals (site, device, script_id, ver, name, note, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
        .run(dev.site, dev.device, v?.script_id ?? null, v?.ver ?? null, name, note, req.radmin.label, now).lastInsertRowid;
    })());
    audit(db, 'script_propose', { ip: clientIp(req), detail: `${req.radmin.label} ${dev.site}/${dev.device} #${id} ${v ? `script#${v.script_id} v${v.ver}` : 'gỡ script'}${note ? ` — ${note}` : ''}`.slice(0, 500) });
    pushToGatewayUsers(db, dev.site, dev.device, {
      t: remove ? 'Đề xuất gỡ script gateway' : 'Đề xuất script mới cho gateway', b: `${dev.site}/${dev.device}: ${note || 'gỡ script đang chạy'} — mở để xem và duyệt.`,
      tag: `${dev.site}/${dev.device}/script`, url: appLink('alm', dev.site, dev.device, 'upd'),
    }).catch(() => {});
    return res.json({ ok: true, id, report });
  });

  // ------------------------------------------------------------ chủ trạm (webapp)
  const userLimit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:script:${req.user?.id || 'na'}` });
  const mine = (req, gw) => gatewaysOfUser(db, req.user).find((g) => `${g.site}/${g.device}` === gw);
  const byOf = (req) => String(req.user.username || `user${req.user.id}`).slice(0, 40);
  const decide = (id, status, by, result = '') => db.prepare('UPDATE gateway_script_proposals SET status = ?, decided_by = ?, decided_at = ?, result = ? WHERE id = ?')
    .run(status, by, Date.now(), String(result).slice(0, 300), id);
  const pendingRow = (site, device, id) => db.prepare(`SELECT * FROM gateway_script_proposals WHERE id = ? AND site = ? AND device = ? AND status = 'pending'`).get(Number(id), site, device);
  const busy = new Set();   // gateway đang gửi xuống board (bấm duyệt hai lần)

  /** Script đang áp dụng + đề xuất chờ duyệt (kèm mã và testcase) + lịch sử của một gateway. */
  app.get('/api/v1/gateway-script', requireAuth, (req, res) => {
    const g = mine(req, String(req.query.gw || ''));
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const props = proposalsOf(g.site, g.device);
    const p = props.find((x) => x.status === 'pending');
    let pending = null;
    if (p) {
      const v = p.scriptId ? versionRow(p.scriptId, p.ver) : null;
      pending = { ...p, remove: !p.scriptId, src: v?.src || '', tests: v?.tests || '', fw: fwNeed(g.site, g.device, v?.src) };
    }
    const last = db.prepare(`SELECT script_id AS scriptId, ver, applied_at AS at FROM gateway_script_applies
      WHERE site = ? AND device = ? AND result IN ('ok', 'gỡ script') ORDER BY id DESC LIMIT 1`).get(g.site, g.device);
    const running = last?.scriptId ? { ...last, name: nameOfScript(last.scriptId), src: versionRow(last.scriptId, last.ver)?.src || '' } : null;
    res.json({ site: g.site, device: g.device, canDecide: !g.shared, running, pending, history: props.filter((x) => x.status !== 'pending').slice(0, 8) });
  });

  /** Chủ trạm DUYỆT: {gw, id}. Board phải đang online; mất mạng thì đề xuất vẫn chờ. */
  app.post('/api/v1/gateway-script/approve', requireAuth, userLimit, async (req, res) => {
    const g = mine(req, String(req.body?.gw || ''));
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const p = pendingRow(g.site, g.device, req.body?.id);
    if (!p) return out(res, 409, { error: 'script_not_pending' });
    const a = security.authorize(req);
    if (a.error) { audit(db, 'control_denied', { userId: req.user.id, ip: clientIp(req), detail: `script_approve ${a.reason || a.error}` }); return out(res, a.status || 401, a); }
    const key = `${g.site}/${g.device}`;
    if (busy.has(key)) return out(res, 409, { error: 'script_busy' });
    busy.add(key);
    try {
      const by = byOf(req);
      const log = (result) => audit(db, 'script_approve', { userId: req.user.id, ip: clientIp(req), detail: `${key} #${p.id} (${p.proposed_by}) → ${result}`.slice(0, 500) });
      const fail = (status, error, message, final = false) => {
        if (final) decide(p.id, 'failed', by, message);
        log(`lỗi ${error}: ${message}`);
        return out(res, status, { error, message });
      };
      const dev = devOf(g.site, g.device);
      if (!dev?.mqtt_id) return fail(404, 'gateway_not_found', 'Không tìm thấy gateway.');
      const r = await readBoard(dev, p.proposed_by);
      if (r.error) return fail(r.status, r.error, r.message);
      const v = p.script_id ? versionRow(p.script_id, p.ver) : null;
      if (p.script_id) {
        if (!v) return fail(404, 'script_not_found', 'Không còn phiên bản script này.', true);
        const report = await testFor(dev, v.src, v.tests, r.board.Fields);   // thiết bị có thể đã đổi từ lúc đề xuất
        if (!report.ok) return fail(422, 'script_test_failed', report.error || report.compile || 'Testcase không còn đạt với thiết bị hiện tại.', true);
      }
      if (!pendingRow(g.site, g.device, p.id)) return out(res, 409, { error: 'script_not_pending' });   // vừa có đề xuất mới / đã từ chối
      const appr = `${by}#script${p.id}-${crypto.randomBytes(3).toString('hex')}`;
      const w = await writeBoard(dev, p.proposed_by, appr, v ? { Rev: r.board.Rev, Src: v.src, Name: p.name, Id: String(v.script_id), Ver: v.ver } : { Rev: r.board.Rev, Src: '' });
      db.prepare('INSERT INTO gateway_script_applies (site, device, script_id, ver, rev, applied_by, applied_at, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(g.site, g.device, p.script_id, p.ver, w.rev ?? null, by, Date.now(), (w.error ? `${w.error}: ${w.message}` : v ? 'ok' : 'gỡ script').slice(0, 300));
      if (w.error) return fail(w.status, w.error, w.message, w.error === 'script_rejected');
      decide(p.id, 'applied', by, `rev ${w.rev}`);
      log(`rev ${w.rev}`);
      return res.json({ ok: true, rev: w.rev });
    } finally {
      busy.delete(key);
    }
  });

  /** Chủ trạm TỪ CHỐI: {gw, id}. Board giữ nguyên. */
  app.post('/api/v1/gateway-script/reject', requireAuth, userLimit, (req, res) => {
    const g = mine(req, String(req.body?.gw || ''));
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const p = pendingRow(g.site, g.device, req.body?.id);
    if (!p) return out(res, 409, { error: 'script_not_pending' });
    decide(p.id, 'rejected', byOf(req));
    audit(db, 'script_reject', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device} #${p.id} (${p.proposed_by})` });
    return res.json({ ok: true });
  });

  return { readBoard, writeBoard, testFor, fwNeed, busy };   // dùng chung với kịch bản (logicScenarios.js)
}
