/**
 * CÀI ĐẶT GATEWAY TỪ XA bằng GatewayAdmin (app desktop của chủ hệ thống) — relay qua MQTT, dùng lại ĐÚNG API LAN của gateway.
 *
 *   GatewayAdmin ──HTTPS (ký bằng khoá máy)──▶ server ──gw/<mqttId>/rpc (server ký rpc1|…)──▶ gateway
 *                ◀──────────── {status, body} ◀── ghép các phần gw/<mqttId>/rpcr ◀──────────────┘
 *
 * Xác thực (không có màn hình đăng nhập — chỉ một người dùng app này):
 *   - Máy GatewayAdmin tự sinh khoá ECDSA P-256; khoá công khai được ĐĂNG KÝ QUA SSH trên VPS
 *     (`node scripts/remote-admin-key.js add <tên> <spki-base64url>`) → chỉ ai có SSH mới thêm được máy.
 *   - Mỗi yêu cầu ký: radm1|METHOD|/đường-dẫn|ts|nonce|sha256(thân) — header X-Radm-Key/Ts/Nonce/Sig; lệch giờ > 60 s
 *     hoặc nonce đã dùng → từ chối. Không có cookie/token để lộ.
 * Đồng ý của người dùng: chủ gateway BẬT "Cho phép hỗ trợ từ xa" trên webapp (mặc định TẮT) — server kiểm trước mỗi yêu cầu.
 * Giới hạn: chỉ các route trong ALLOWED (không có chạy/dừng gateway, đăng ký cloud, đổi mạng/Wi-Fi, OTA, PC quản trị, lease).
 * Nhật ký: mọi yêu cầu GHI (và đọc cấu hình) vào audit_log (`radmin_rpc`).
 *
 * Gói tin:
 *   rpc  (server → gateway): {"rid","ts","m","p","b":<base64 gzip thân | "">,"adm":<tên máy>,"sig"} — ký `rpc1|<mqttId>|<json>`
 *   rpcr (gateway → server): {"rid","i","n","st","z":<một phần base64 của gzip(thân trả lời)>} — chia phần ≤ 3000 ký tự
 *                            vì đường ingest chặn gói > 4 KB.
 */
import { migrateGatewayNames } from './gatewayNames.js';
import { gatewaysOfUser } from './mqttIds.js';
import { initShareTables, isShared } from './gatewayShares.js';
import { gatewayName } from './gatewayNames.js';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { audit, rateLimit, clientIp } from '@plciot/security';
import { publishSigned } from './controlPublisher.js';
import { signRpc } from './cmdSign.js';
import { createBoardQueue } from './boardQueue.js';
import { listTemplates } from './deviceLibrary.js';
import { pushToUser, appLink } from './webPush.js';
import { pushTitle } from './alertFormat.js';
import { gatewaySolution, gatewayBinds, gatewayFields, setOwnerBinds, gatewayHidden, setOwnerHidden, solutionPositions, solutionUi, solutionChoices, setGatewaySolution } from './gatewaySolution.js';
import { defaultSolution } from './solutions.js';
import { noteAdminAction } from './gatewayPackets.js';

const SKEW_MS = 60_000;
const NONCE_TTL_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = Number(process.env.RADMIN_RPC_TIMEOUT_MS || 25_000);
const RPC_RESEND_MS = Number(process.env.RADMIN_RPC_RESEND_MS || 6_000);
const MAX_REQ_B64 = 12_000;   // thân yêu cầu sau gzip+base64 (broker cho tối đa 16 KB một gói)
const MAX_PARTS = 256;        // trả lời tối đa ~360 KB base64 (cấu hình 1024 field ≈ 300 KB)

/** Route gateway (LAN API) được phép gọi từ xa: [method, path]. Đổi mạng / Wi-Fi / chạy-dừng / OTA… để sau (cần tự quay lại khi mất kết nối). */
export const ALLOWED = [
  ['GET', '/api/state'], ['GET', '/api/config'], ['PUT', '/api/config'], ['GET', '/api/config-message'],
  ['POST', '/api/write'], ['POST', '/api/device'],
  // Chương trình logic: chỉ ĐỌC qua đây. Đổi = GatewayAdmin gửi đề xuất (text) → chủ trạm duyệt trên webapp → gatewayLogic.js mới gửi PUT
  // (kèm mã duyệt "appr" trong phần được ký — board không nhận PUT /api/offline từ xa nếu thiếu). Thử mất mạng (đóng/ngắt DO thật): chỉ tại chỗ.
  ['GET', '/api/offline'],
  ['GET', '/api/network'], ['GET', '/api/wifi'],
  ['GET', '/api/events'], ['GET', '/api/ota'],
  ['GET', '/api/mobile'], ['PUT', '/api/mobile'],   // board Waveshare: bật lại trang cài đặt điện thoại cho kỹ thuật viên (tắt khi chạy thật)
  // board Waveshare: cài đặt hiện trường CÙNG kỹ thuật viên (docs/MOBILE-SETUP.md) — board chỉ cho sửa khi trang cài đặt điện thoại đang bật;
  // ghi thử / bật-tắt DO / hoàn tất lắp đặt: chỉ tại chỗ (không có ở đây)
  ['GET', '/api/m/state'], ['POST', '/api/m/catalog'], ['PUT', '/api/m/port'], ['POST', '/api/m/device'], ['POST', '/api/m/remove'],
  ['POST', '/api/m/dio'], ['POST', '/api/m/probe'], ['POST', '/api/m/regs'],   // xem nhật ký + trạng thái cập nhật; nạp firmware từ xa KHÔNG có ở đây (chủ trạm duyệt trên webapp, board tự tải)
];
export const isAllowed = (m, p) => ALLOWED.some(([am, ap]) => am === m && ap === p);

export function initRemoteAdminTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_admin_keys (
      key_id TEXT PRIMARY KEY,
      spki TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen INTEGER,
      last_ip TEXT,
      disabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS remote_admin_consent (
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER,
      updated_at INTEGER,
      PRIMARY KEY (site, device)
    );
    CREATE TABLE IF NOT EXISTS remote_debug_consent (
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      until INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER,
      updated_at INTEGER,
      PRIMARY KEY (site, device)
    );
  `);
}

/** Chủ trạm bật debug phần cứng từ xa: KHÔNG tự tắt (tránh làm gián đoạn lúc quản trị đang quét / sửa); thay vào đó nhắc chủ trạm mỗi giờ. */
export const DEBUG_ON_UNTIL = 8_640_000_000_000_000;   // mốc "không hết hạn" (ngày lớn nhất JavaScript hiểu)
export const DEBUG_REMIND_MS = 60 * 60_000;

export const keyIdOf = (spki) => crypto.createHash('sha256').update(Buffer.from(spki, 'base64url')).digest('hex').slice(0, 16);

export function addAdminKey(db, label, spki) {
  crypto.createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' });   // khoá hỏng → ném lỗi
  const id = keyIdOf(spki);
  db.prepare(`INSERT INTO remote_admin_keys (key_id, spki, label, created_at, disabled) VALUES (?, ?, ?, ?, 0)
    ON CONFLICT(key_id) DO UPDATE SET label = excluded.label, disabled = 0`).run(id, spki, String(label).slice(0, 60), Date.now());
  return id;
}

export const radmMessage = (method, path, ts, nonce, bodyHashHex) => `radm1|${method}|${path}|${ts}|${nonce}|${bodyHashHex}`;

// ------------------------------------------------------------------ board đang mất kết nối?
// Bản tin status (retained + di chúc "offline" của broker) do mqttIngest báo vào. Board đã offline thì rpc chắc chắn không tới: trả lời
// ngay thay vì để người dùng nhìn "Đang tải…" hết hạn chờ. Vừa rớt vài giây thì vẫn chờ — 4G thường tự nối lại và nhận gói phát lại.
const OFFLINE_GRACE_MS = Number(process.env.RADMIN_OFFLINE_GRACE_MS || 10_000);
const offlineSince = new Map();   // mqttId → lúc thấy "offline" đầu tiên
let onBoardBack = null;   // hàng chờ cài đặt (boardQueue.js): board vừa báo sống
export function noteGatewayStatus(mqttId, text, now = Date.now()) {
  const s = String(text).trim();
  if (s === 'offline') { if (!offlineSince.has(mqttId)) offlineSince.set(mqttId, now); return; }
  offlineSince.delete(mqttId);
  if (s !== 'rebooting' && s !== 'updating') onBoardBack?.(mqttId);
}
export const isGatewayOffline = (mqttId, now = Date.now()) => offlineSince.has(mqttId) && now - offlineSince.get(mqttId) >= OFFLINE_GRACE_MS;

// ------------------------------------------------------------------ chờ trả lời từ gateway
const pending = new Map();   // rid → { mqttId, parts[], n, resolve, timer }

/** Gọi từ mqttIngest khi có gói gw/<mqttId>/rpcr. Gateway chỉ ghi được rpcr của CHÍNH nó (ACL) → kiểm mqttId khớp yêu cầu. */
export function onRpcReply(mqttId, buf) {
  let m;
  try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
  const p = pending.get(String(m?.rid || ''));
  if (!p || p.mqttId !== mqttId) return;
  const n = Number(m.n), i = Number(m.i);
  if (m.enc === 'b64') p.enc = 'b64';   // board Waveshare: base64 thường, không gzip
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS || !Number.isInteger(i) || i < 0 || i >= n || typeof m.z !== 'string') return;
  p.n = n; p.st = Number(m.st) || p.st; p.parts[i] = m.z;
  if (p.parts.filter((x) => typeof x === 'string').length < n) return;
  clearTimeout(p.timer); pending.delete(m.rid);
  try {
    const raw = Buffer.from(p.parts.join(''), 'base64');
    const body = (p.enc === 'b64' ? raw : zlib.gunzipSync(raw)).toString('utf8');
    p.resolve({ status: p.st || 200, body });
  } catch { p.resolve({ status: 502, body: JSON.stringify({ Ok: false, Err: 'bad_reply' }) }); }
}

/**
 * Gọi một route API LAN của gateway qua MQTT rpc. mcu = board Waveshare (không có gzip: thân base64 thường, "enc":"b64").
 * appr = mã duyệt của chủ trạm (bắt buộc với PUT /api/offline trên board) — nằm trong phần server ký.
 */
export async function callGateway(mqttId, { method, path, body, label, mcu = false, appr = '' }) {
  const rid = crypto.randomBytes(12).toString('hex');
  const b = body ? (mcu ? Buffer.from(body, 'utf8') : zlib.gzipSync(Buffer.from(body, 'utf8'))).toString('base64') : '';
  if (b.length > MAX_REQ_B64) return { status: 413, body: JSON.stringify({ Ok: false, Err: 'too_large' }) };
  const result = new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(rid); resolve({ status: 504, body: JSON.stringify({ Ok: false, Err: 'gateway_timeout' }) }); }, RPC_TIMEOUT_MS);
    pending.set(rid, { mqttId, parts: [], n: 0, st: 0, resolve, timer });
  });
  try {
    const msg = { rid, ts: Date.now(), m: method, p: path, b, adm: label };
    if (mcu) msg.enc = 'b64';
    if (appr) msg.appr = appr;
    const signed = signRpc(mqttId, msg);
    await publishSigned(mqttId, 'rpc', signed);
    // CHỐNG MẤT GÓI (board 4G đang nối lại thì yêu cầu rơi mất): phát lại ĐÚNG gói đã ký tới khi có trả lời. Board nhớ rid: không làm lại,
    // chỉ gửi lại trả lời. Chỉ board (mcu) — gateway PC nối dây ổn định.
    if (mcu) {
      const again = setInterval(() => {
        const p = pending.get(rid);
        if (!p) { clearInterval(again); return; }
        if (!p.n) publishSigned(mqttId, 'rpc', signed).catch((e) => console.error('rpc retry', e.message));   // chưa nhận phần trả lời nào
      }, RPC_RESEND_MS);
      result.finally(() => clearInterval(again));
    }
  } catch (e) {
    const p = pending.get(rid); if (p) { clearTimeout(p.timer); pending.delete(rid); }
    return { status: 503, body: JSON.stringify({ Ok: false, Err: 'mqtt_unavailable' }) };
  }
  return result;
}

// ------------------------------------------------------------------ route
export function mountRemoteAdmin(app, { db, requireAuth, requireAdmin = null, reauth = null }) {
  initRemoteAdminTables(db);
  const seen = new Map();   // nonce → hết hạn
  const limit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_RADMIN || 600), keyFn: (req) => `${clientIp(req)}:radmin` });
  const bad = (res, status, error) => res.status(status).json({ error });

  /** Chữ ký của máy GatewayAdmin đã đăng ký (không phải phiên đăng nhập). */
  function requireAdminKey(req, res, next) {
    const keyId = String(req.get('x-radm-key') || ''), ts = Number(req.get('x-radm-ts')), nonce = String(req.get('x-radm-nonce') || '');
    const sig = String(req.get('x-radm-sig') || '');
    if (!/^[0-9a-f]{16}$/.test(keyId) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !sig) return bad(res, 401, 'radmin_unsigned');
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > SKEW_MS) return bad(res, 401, 'radmin_clock');
    for (const [k, exp] of seen) if (exp < now) seen.delete(k);
    if (seen.has(nonce)) return bad(res, 401, 'radmin_replay');
    const row = db.prepare('SELECT * FROM remote_admin_keys WHERE key_id = ? AND disabled = 0').get(keyId);
    if (!row) return bad(res, 401, 'radmin_unknown_key');
    const hash = crypto.createHash('sha256').update(req.rawBody || Buffer.alloc(0)).digest('hex');
    let ok = false;
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(row.spki, 'base64url'), format: 'der', type: 'spki' });
      ok = crypto.verify('sha256', Buffer.from(radmMessage(req.method, req.path, ts, nonce, hash), 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
    } catch { ok = false; }
    if (!ok) return bad(res, 401, 'radmin_bad_sig');
    seen.set(nonce, now + NONCE_TTL_MS);
    db.prepare('UPDATE remote_admin_keys SET last_seen = ?, last_ip = ? WHERE key_id = ?').run(now, clientIp(req), keyId);
    req.radmin = { keyId, label: row.label };
    next();
  }

  /**
   * Hai cách vào các route quản trị logic: khoá máy GatewayAdmin (header x-radm-key) HOẶC phiên đăng nhập quản trị trên webapp
   * (Bearer, trang admin-logic.html — docs/ADMIN-WEB-LOGIC.md). Phiên web phải là admin dashboard; ghi (đề xuất) còn phải qua reauth.
   */
  function requireAdminAny(req, res, next) {
    if (req.get('x-radm-key')) return requireAdminKey(req, res, next);
    if (!requireAdmin) return bad(res, 401, 'radmin_unsigned');
    return requireAuth(req, res, (e) => {
      if (e) return next(e);
      return requireAdmin(req, res, () => { req.radmin = { keyId: 'web', label: `web:${req.user.username}`, web: true }; next(); });
    });
  }
  /** Chỉ phiên web cần xác thực lại khi ghi; khoá máy đã ký từng yêu cầu. */
  const writeGuard = (req, res, next) => (req.radmin?.web && reauth ? reauth(req, res, next) : next());

  const debugRemindAt = new Map();   // site/device → lúc nhắc kế tiếp (trong RAM; khởi động lại thì tính từ lúc đó)
  const consentOfRow = (site, device) => Boolean(db.prepare('SELECT enabled FROM remote_admin_consent WHERE site = ? AND device = ?').get(site, device)?.enabled);
  /** Nhắc chủ trạm mỗi giờ khi debug còn bật: không tự tắt, chủ tự tắt khi xong. */
  setInterval(() => {
    const now = Date.now();
    for (const r of db.prepare('SELECT site, device, updated_by AS by FROM remote_debug_consent WHERE until > ?').all(now)) {
      const key = `${r.site}/${r.device}`;
      if (!consentOfRow(r.site, r.device) || !r.by) continue;
      const at = debugRemindAt.get(key);
      if (at === undefined) { debugRemindAt.set(key, now + DEBUG_REMIND_MS); continue; }
      if (now < at) continue;
      debugRemindAt.set(key, now + DEBUG_REMIND_MS);
      pushToUser(db, r.by, { t: pushTitle('normal', 'Debug phần cứng đang bật'), b: `${gatewayName(db, r.site, r.device) || key}: quản trị vẫn có thể đọc / gửi lệnh tới phần cứng. Xong việc thì tắt: Cài đặt → Hỗ trợ từ xa → Debug phần cứng.`, tag: `${key}/debug`, url: appLink('gwset', r.site, r.device, 'remote') })
        .catch((e) => console.error('push debug remind', e.message));
    }
  }, 60_000).unref?.();

  const consentOf = (site, device) => Boolean(db.prepare('SELECT enabled FROM remote_admin_consent WHERE site = ? AND device = ?').get(site, device)?.enabled);

  /** Hạn debug còn lại (0 = tắt). Cần CẢ "Hỗ trợ từ xa" đang bật: tắt hỗ trợ là tắt luôn debug. */
  const debugUntil = (site, device) => {
    const until = db.prepare('SELECT until FROM remote_debug_consent WHERE site = ? AND device = ?').get(site, device)?.until || 0;
    return until > Date.now() && consentOf(site, device) ? until : 0;
  };

  app.get('/api/v1/radmin/debug', limit, requireAdminAny, (req, res) => {
    res.json({ until: debugUntil(String(req.query.site || ''), String(req.query.device || '')) });
  });

  /**
   * Một lệnh debug phần cứng (docs/REMOTE-ADMIN.md, mục "Chế độ debug"). Thân: {site, device, req:{Op, …}}. Chỉ board Waveshare; server gắn
   * mã "debug" vào gói rpc được ký khi chủ trạm đang bật. Mọi lệnh vào audit_log.
   */
  app.post('/api/v1/radmin/debug', limit, requireAdminAny, writeGuard, async (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || '');
    const cmd = req.body?.req;
    if (!cmd || typeof cmd !== 'object' || typeof cmd.Op !== 'string') return bad(res, 400, 'bad_request');
    const dev = db.prepare('SELECT site, device, mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device);
    if (!dev?.mqtt_id) return bad(res, 404, 'gateway_not_found');
    if (!debugUntil(dev.site, dev.device)) return bad(res, 403, 'debug_not_enabled');
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device);
    if (!String(cl?.version || '').startsWith('mcu')) return bad(res, 400, 'not_mcu');
    const body = JSON.stringify(cmd);
    const r = await callGateway(dev.mqtt_id, { method: 'POST', path: '/api/debug', body, label: String(req.radmin.label).replace(/^owner:/i, 'adm-owner:'), mcu: true, appr: 'debug' });
    noteAdminAction(db, { site: dev.site, device: dev.device, who: String(req.radmin.label).replace(/^owner:/i, 'adm-owner:'), text: `đọc / chẩn đoán phần cứng: ${cmd.Op}` });
    audit(db, 'radmin_debug', { ip: clientIp(req), detail: `${req.radmin.label} ${dev.site}/${dev.device} → ${r.status} ${body}`.slice(0, 500) });
    res.json({ status: r.status, body: r.body });
  });

  /** Danh sách gateway: chỉ gateway có MQTT id (đã đăng ký); Allowed = chủ đã cho phép. */
  app.get('/api/v1/radmin/gateways', limit, requireAdminAny, (req, res) => {
    // Số lượng rất lớn: KHÔNG liệt kê hết. Chỉ trả khi có từ khoá q (hoặc gw=site/device chính xác); tối đa `limit` (mặc định 30).
    const q = String(req.query.q || '').trim().toLowerCase();
    const exact = String(req.query.gw || '');
    const mcuOnly = req.query.kind === 'mcu';
    const lim = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    migrateGatewayNames(db);   // bảng tên hiển thị (idempotent)
    const base = `
      SELECT d.site, d.device, d.mqtt_id AS mqttId, g.version, g.last_seen AS lastSeen,
        COALESCE(c.enabled, 0) AS allowed, n.name AS name,
        (SELECT u.username FROM users u WHERE (u.notify_site = d.site AND u.notify_device = d.device)
           OR EXISTS (SELECT 1 FROM user_devices ud WHERE ud.user_id = u.id AND ud.site = d.site AND ud.gateway_device = d.device
             AND NOT EXISTS (SELECT 1 FROM gateway_shares s WHERE s.user_id = u.id AND s.site = d.site AND s.device = d.device)) LIMIT 1) AS owner
      FROM devices d
      LEFT JOIN gateway_clients g ON g.site = d.site AND g.device = d.device
      LEFT JOIN remote_admin_consent c ON c.site = d.site AND c.device = d.device
      LEFT JOIN gateway_names n ON n.site = d.site AND n.device = d.device
      WHERE d.mqtt_id IS NOT NULL AND d.mqtt_id != ''${mcuOnly ? " AND g.version LIKE 'mcu%'" : ''}`;
    const all = db.prepare(`SELECT * FROM (${base}) ORDER BY lastSeen IS NULL, lastSeen DESC`).all();
    const hay = (r) => `${r.site}/${r.device} ${r.owner || ''} ${r.name || ''} ${r.version || ''}`.toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    // khoá máy GatewayAdmin (đã tạm dừng) vẫn nhận danh sách đầy đủ như trước; phiên web phải tìm mới thấy
    const hit = req.radmin?.web ? all.filter((r) => (exact ? `${r.site}/${r.device}` === exact : terms.length > 0 && terms.every((t) => hay(r).includes(t)))) : all;
    res.json({ total: all.length, matched: hit.length, gateways: hit.slice(0, req.radmin?.web ? lim : 5000).map((r) => ({ ...r, allowed: Boolean(r.allowed), kind: String(r.version || '').startsWith('mcu') ? 'mcu' : 'pc' })) });
  });

  /** Gọi một route API LAN của gateway qua MQTT. Thân: {site, device, method, path, body}. */
  // Phiên web phải xác thực lại khi GHI (PUT/POST). Đọc thử trên thiết bị (catalog, probe) chỉ đọc → không cần.
  const READ_ONLY_POST = new Set(['/api/m/catalog', '/api/m/probe', '/api/m/regs']);
  const rpcGuard = (req, res, next) => {
    const m = String(req.body?.method || '').toUpperCase(), p = String(req.body?.path || '');
    return m === 'GET' || READ_ONLY_POST.has(p) ? next() : writeGuard(req, res, next);
  };
  app.post('/api/v1/radmin/rpc', limit, requireAdminAny, rpcGuard, async (req, res) => {
    const { site, device } = req.body || {};
    const method = String(req.body?.method || '').toUpperCase(), path = String(req.body?.path || '');
    const body = req.body?.body == null ? '' : String(req.body.body);
    if (!isAllowed(method, path)) return bad(res, 403, 'radmin_route_blocked');
    const dev = db.prepare('SELECT site, device, mqtt_id FROM devices WHERE site = ? AND device = ?').get(String(site || ''), String(device || ''));
    if (!dev?.mqtt_id) return bad(res, 404, 'gateway_not_found');
    if (!consentOf(dev.site, dev.device)) return bad(res, 403, 'radmin_not_allowed');
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device);
    const r = await callGateway(dev.mqtt_id, { method, path, body, label: String(req.radmin.label).replace(/^owner:/i, "adm-owner:"), mcu: String(cl?.version || '').startsWith('mcu') });
    if (method !== 'GET' || path === '/api/config') {
      audit(db, 'radmin_rpc', { ip: clientIp(req), detail: `${req.radmin.label} ${method} ${path} ${dev.site}/${dev.device} → ${r.status}`.slice(0, 500) });
    }
    res.json({ status: r.status, body: r.body });
  });

  // ---- người dùng (chủ gateway) bật/tắt "Cho phép hỗ trợ từ xa" — mặc định TẮT
  initShareTables(db);
  const owns = (user, site, device) => !isShared(db, user.id, site, device) && ((user.notify_site === site && user.notify_device === device)
    || Boolean(db.prepare('SELECT 1 FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? LIMIT 1').get(user.id, site, device)));

  app.get('/api/v1/remote-support', requireAuth, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const mine = db.prepare('SELECT DISTINCT site, gateway_device AS device FROM user_devices WHERE user_id = ?').all(u.id).filter((g) => !isShared(db, u.id, g.site, g.device));
    if (u.notify_site && u.notify_device && !isShared(db, u.id, u.notify_site, u.notify_device) && gatewaysOfUser(db, u).some((g) => g.site === u.notify_site && g.device === u.notify_device) && !mine.some((g) => g.site === u.notify_site && g.device === u.notify_device)) mine.unshift({ site: u.notify_site, device: u.notify_device });
    res.json({ gateways: mine.map((g) => ({ ...g, name: gatewayName(db, g.site, g.device), allowed: consentOf(g.site, g.device), debugUntil: debugUntil(g.site, g.device) })) });
  });

  app.put('/api/v1/remote-debug', requireAuth, (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || ''), on = Boolean(req.body?.on);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !owns(u, site, device)) return bad(res, 403, 'not_owner');
    if (on && !consentOf(site, device)) return bad(res, 403, 'radmin_not_allowed');
    const until = on ? DEBUG_ON_UNTIL : 0;
    if (on) debugRemindAt.set(`${site}/${device}`, Date.now() + DEBUG_REMIND_MS);
    db.prepare(`INSERT INTO remote_debug_consent (site, device, until, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET until = excluded.until, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(site, device, until, u.id, Date.now());
    audit(db, on ? 'radmin_debug_on' : 'radmin_debug_off', { userId: u.id, ip: clientIp(req), detail: `${site}/${device}` });
    res.json({ ok: true, until });
  });

  app.put('/api/v1/remote-support', requireAuth, (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || ''), on = Boolean(req.body?.allowed);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !owns(u, site, device)) return bad(res, 403, 'not_owner');
    db.prepare(`INSERT INTO remote_admin_consent (site, device, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(site, device, on ? 1 : 0, u.id, Date.now());
    if (!on) db.prepare('UPDATE remote_debug_consent SET until = 0 WHERE site = ? AND device = ?').run(site, device);
    audit(db, on ? 'radmin_consent_on' : 'radmin_consent_off', { userId: u.id, ip: clientIp(req), detail: `${site}/${device}` });
    res.json({ ok: true, allowed: on });
  });

  // ---- Chủ gateway thêm thiết bị RS485 vào board Waveshare từ webapp (giống trang /m khi nhấn BOOT): chỉ các route cài đặt thiết bị,
  // chỉ chủ (không phải người được chia sẻ), chỉ board Waveshare. Board vẫn tự từ chối khi cửa sổ cài đặt (BOOT) chưa mở.
  // Board mất kết nối: xem bản lưu, thay đổi vào hàng chờ và tự gửi khi board trở lại (boardQueue.js).
  const OWNER_M = new Set(['GET /api/m/state', 'POST /api/m/catalog', 'PUT /api/m/port', 'POST /api/m/device', 'POST /api/m/remove', 'POST /api/m/probe', 'POST /api/m/dio', 'POST /api/m/regs']);
  const OWNER_M_READ = new Set(['GET /api/m/state', 'POST /api/m/catalog', 'POST /api/m/probe', 'POST /api/m/regs']);
  const userOf = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const mqttOf = (site, device) => db.prepare('SELECT mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device)?.mqtt_id;
  const queue = createBoardQueue({
    db,
    offline: (site, device) => isGatewayOffline(mqttOf(site, device)),
    owns: (userId, site, device) => { const u = userOf(userId); return Boolean(u) && !u.disabled && owns(u, site, device); },
    rpc: async ({ site, device, userId, method, path, body }) => {
      const mqttId = mqttOf(site, device);
      if (!mqttId) return { status: 504, body: JSON.stringify({ Ok: false, Err: 'gateway_not_found' }) };
      const r = await callGateway(mqttId, { method, path, body, label: `owner:${userOf(userId)?.username}`, mcu: true });
      if (!OWNER_M_READ.has(`${method} ${path}`)) audit(db, 'owner_board_cfg', { userId, detail: `${method} ${path} ${site}/${device} → ${r.status}`.slice(0, 500) });
      return r;
    },
    templates: () => listTemplates(db).map(({ rev: _r, deleted: _d, updatedAt: _u, updatedBy: _b, ...t }) => t),
    notify: (userId, site, device, { done, failed }) => {
      const parts = [done ? `đã áp dụng ${done} thay đổi cài đặt` : '', failed ? `${failed} thay đổi KHÔNG áp dụng được — mở Cài đặt thiết bị để xem` : ''].filter(Boolean);
      pushToUser(db, userId, { t: pushTitle('normal', 'Cài đặt thiết bị'), b: `${gatewayName(db, site, device) || `${site}/${device}`}: ${parts.join(', ')}`, tag: `${site}/${device}/cfgq`, url: appLink('alm', site, device, 'events') })
        .catch((e) => console.error('push cfg queue', e.message));
    },
    audit: (userId, detail) => audit(db, 'owner_board_cfg', { userId, detail: detail.slice(0, 500) }),
  });
  onBoardBack = (mqttId) => {
    const g = db.prepare('SELECT site, device FROM devices WHERE mqtt_id = ?').get(mqttId);
    if (!g || !db.prepare('SELECT 1 FROM board_cfg_snapshots WHERE site = ? AND device = ?').get(g.site, g.device)) return;
    // chờ board đăng ký xong kênh nhận lệnh rồi mới gửi
    setTimeout(() => { queue.drain(g.site, g.device).catch((e) => console.error('[boardQueue]', e.message)); }, 3000).unref?.();
  };
  setInterval(() => { queue.tick().catch((e) => console.error('[boardQueue] tick', e.message)); }, 60_000).unref?.();

  app.post('/api/v1/gateway/m/cancel', limit, requireAuth, (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || '');
    const u = userOf(req.user.id);
    if (!u || !owns(u, site, device)) return bad(res, 403, 'not_owner');
    res.json({ ok: queue.cancel(site, device, u.id, req.body?.id) });
  });

  app.post('/api/v1/gateway/m', limit, requireAuth, async (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || '');
    const method = String(req.body?.method || '').toUpperCase(), path = String(req.body?.path || '');
    if (!OWNER_M.has(`${method} ${path}`)) return bad(res, 403, 'route_blocked');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !owns(u, site, device)) return bad(res, 403, 'not_owner');
    const dev = db.prepare('SELECT mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device);
    if (!dev?.mqtt_id) return bad(res, 404, 'gateway_not_found');
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(site, device);
    if (!String(cl?.version || '').startsWith('mcu')) return bad(res, 400, 'not_mcu');
    const body = req.body?.body == null ? '' : (typeof req.body.body === 'string' ? req.body.body : JSON.stringify(req.body.body));
    const r = await queue.handle({ site, device, userId: u.id, method, path, body });
    res.json({ status: r.status, body: r.body });
  });

  // ---- Chủ gateway gắn phần cứng thật vào các item của giao diện mẫu (webapp sol-bind.js). Chỉ đổi cách hiển thị.
  const solutionOf = (site, device) => gatewaySolution(db, site, device) || (defaultSolution() === 'basic' ? '' : defaultSolution());
  const ownerGw = (req, res, src) => {
    const site = String(src?.site || ''), device = String(src?.device || '');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !owns(u, site, device)) { bad(res, 403, 'not_owner'); return null; }
    return { site, device, u };
  };
  app.get('/api/v1/gateway/binds', limit, requireAuth, (req, res) => {
    const g = ownerGw(req, res, req.query); if (!g) return;
    const solution = solutionOf(g.site, g.device);
    res.json({ solution, title: solutionUi(solution)?.title || '', solutions: solutionChoices(), positions: solution ? solutionPositions(solution) : [], fields: gatewayFields(db, g.site, g.device), binds: gatewayBinds(db, g.site, g.device), hidden: gatewayHidden(db, g.site, g.device) });
  });
  app.put('/api/v1/gateway/solution', limit, requireAuth, (req, res) => {
    const g = ownerGw(req, res, req.body); if (!g) return;
    const want = String(req.body?.solution || '');
    if (want && !solutionChoices().some((s) => s.id === want)) return bad(res, 400, 'invalid_solution');
    const r = setGatewaySolution(db, g.site, g.device, want);
    if (r.error) return bad(res, r.status, r.error);
    if (r.changed) audit(db, 'gateway_solution_owner', { userId: g.u.id, ip: clientIp(req), detail: `${g.site}/${g.device} → ${want || 'basic'}` });
    res.json(r);
  });
  app.put('/api/v1/gateway/hidden', limit, requireAuth, (req, res) => {
    const g = ownerGw(req, res, req.body); if (!g) return;
    const r = setOwnerHidden(db, g.site, g.device, solutionOf(g.site, g.device), req.body?.hidden);
    if (r.error) return bad(res, r.status, r.error);
    res.json(r);
  });
  app.put('/api/v1/gateway/binds', limit, requireAuth, (req, res) => {
    const g = ownerGw(req, res, req.body); if (!g) return;
    const r = setOwnerBinds(db, g.site, g.device, solutionOf(g.site, g.device), req.body?.binds);
    if (r.error) return bad(res, r.status, r.error);
    audit(db, 'gateway_binds_owner', { userId: g.u.id, ip: clientIp(req), detail: `${g.site}/${g.device} → ${JSON.stringify(r.binds)}`.slice(0, 500) });
    res.json(r);
  });

  return { requireAdminKey, requireAdminAny, writeGuard, limit, consentOf, owns };   // owns, limit: hwProfiles.js dùng lại
}
