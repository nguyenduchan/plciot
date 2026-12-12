/**
 * QUẢN LÝ 4G — server CHỈ CHUYỂN TIẾP (webapp xử lý: chọn lệnh, đọc kết quả, tính data đã dùng, gói cước, cảnh báo — webapp/sim-4g.js).
 *
 *   webapp → POST /api/v1/sim/send {gw, cmds:[…]} hoặc {gw, sms:{to,text}}  → server ký lệnh gửi board:
 *        sys modem_at  {id, cmds[]}      loạt lệnh AT CHỈ ĐỌC (board tự kiểm danh sách cho phép)
 *        sys modem_sms {id, to, text}    SMS tới đầu số nhà mạng 3 chữ số (board tự kiểm)
 *   board → gw/<id>/fwq {q:"sim", …}  (trả lời lệnh có id, hoặc báo hằng ngày) → server LƯU NGUYÊN VĂN
 *   webapp → GET /api/v1/sim/results?gw=  đọc lại; GET/PUT /api/v1/sim/store?gw=  kho JSON thô của webapp (gói cước, hiệu chỉnh…)
 * Server không hiểu nội dung: chỉ chủ gateway mới gửi / đọc được, giới hạn tần suất và kích thước, ghi nhật ký (audit). Chống lạm dụng nằm
 * ở đây (chủ + tần suất) và ở board (danh sách lệnh đọc, đầu số 3 chữ số) — xem docs/MODEM-4G.md.
 */
import crypto from 'node:crypto';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { notifyGateway } from './gatewayNotify.js';

const KEEP = 20;                  // kết quả giữ lại cho mỗi gateway
const BODY_MAX = 8 * 1024;        // một kết quả / kho JSON
const SEND_GAP_MS = 20_000;       // hai lệnh cho cùng gateway cách nhau tối thiểu (SMS có thể tính cước)
const lastSend = new Map();
const CHECK_SMS = { to: '191', text: 'KTTK' };

// Lệnh 4G chỉ gửi MỘT lần thì mất khi board đang rớt mạng đúng lúc đó (đọc modem lại làm đứt đường 4G; 4G chập chờn): giữ lệnh chờ,
// phát lại cùng id (ký lại, ts mới) mỗi RESEND_EVERY_MS tới khi board trả lời (ack / kết quả) hoặc quá RESEND_MAX_MS.
// Board nhớ id đã làm (doneAck) → chỉ trả lại ack cũ, không đọc modem / gửi SMS hai lần. RESEND_MAX_MS < 5 phút (hạn nhớ id của board).
const RESEND_EVERY_MS = 10_000;
const RESEND_MAX_MS = 4 * 60_000;
const pending = new Map();   // `${site}/${device}` → { id, sys, extra, until }
let resendTimer = null;
const clearPending = (site, device, id) => { const k = `${site}/${device}`; if (id && pending.get(k)?.id === id) pending.delete(k); };

export function initSimTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sim_result (
      site TEXT NOT NULL, device TEXT NOT NULL, ts INTEGER NOT NULL,
      id TEXT, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sim_result ON sim_result(site, device, ts);
    CREATE TABLE IF NOT EXISTS sim_store (
      site TEXT NOT NULL, device TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
    CREATE TABLE IF NOT EXISTS sim_check (
      site TEXT NOT NULL, device TEXT NOT NULL, ts INTEGER NOT NULL, reply TEXT NOT NULL, days TEXT,
      PRIMARY KEY (site, device)
    );
    CREATE TABLE IF NOT EXISTS sim_check_log (
      site TEXT NOT NULL, device TEXT NOT NULL, ts INTEGER NOT NULL, reply TEXT NOT NULL, days TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sim_check_log ON sim_check_log(site, device, ts);
  `);
  // bản đang có trước khi có sổ: đưa vào làm mốc đầu để lần kiểm tra sau đã so được
  db.exec(`INSERT INTO sim_check_log (site, device, ts, reply, days)
    SELECT c.site, c.device, c.ts, c.reply, c.days FROM sim_check c
    WHERE NOT EXISTS (SELECT 1 FROM sim_check_log l WHERE l.site = c.site AND l.device = c.device)`);
}

const KEEP_CHECKS = 20;
/** Các lần nhà mạng trả lời KTTK (cũ trước) — webapp so hai lần để biết board đo thấp hơn nhà mạng bao nhiêu. */
function logCheck(db, dev, ts, reply, days) {
  db.prepare('INSERT INTO sim_check_log (site, device, ts, reply, days) VALUES (?, ?, ?, ?, ?)').run(dev.site, dev.device, ts, reply, days);
  db.prepare(`DELETE FROM sim_check_log WHERE site = ? AND device = ? AND ts NOT IN
    (SELECT ts FROM sim_check_log WHERE site = ? AND device = ? ORDER BY ts DESC LIMIT ${KEEP_CHECKS})`).run(dev.site, dev.device, dev.site, dev.device);
}
const parseDays = (t) => { try { return JSON.parse(t || '[]'); } catch { return []; } };
export function simCheckOf(db, site, device) {
  const r = db.prepare('SELECT ts, reply, days FROM sim_check WHERE site = ? AND device = ?').get(site, device);
  const history = db.prepare('SELECT ts, reply, days FROM sim_check_log WHERE site = ? AND device = ? ORDER BY ts').all(site, device)
    .map((x) => ({ ts: x.ts, reply: x.reply, days: parseDays(x.days) }));
  return { last: r ? { ts: r.ts, reply: r.reply, days: parseDays(r.days) } : null, history };
}

function save(db, dev, id, bodyObj, now) {
  const body = JSON.stringify(bodyObj);
  if (body.length > BODY_MAX) return;
  db.prepare('INSERT INTO sim_result (site, device, ts, id, body) VALUES (?, ?, ?, ?, ?)').run(dev.site, dev.device, now, id || null, body);
  db.prepare(`DELETE FROM sim_result WHERE site = ? AND device = ? AND ts NOT IN
    (SELECT ts FROM sim_result WHERE site = ? AND device = ? ORDER BY ts DESC LIMIT ${KEEP})`).run(dev.site, dev.device, dev.site, dev.device);
}

/** mcuOta.onFwRequest: board gửi fwq {q:"sim", …} — lưu nguyên văn, không hiểu nội dung. */
export function simIngest(db, dev, q, now = Date.now()) {
  const id = typeof q.id === 'string' && q.id.length <= 40 ? q.id : '';
  const { q: _q, ...rest } = q;
  clearPending(dev.site, dev.device, id);
  if (q.sms && typeof q.sms.reply === 'string' && q.sms.text === CHECK_SMS.text) {   // trả lời KTTK: giữ bản mới nhất riêng (kết quả chung bị đẩy ra sau 20 lần board báo)
    const reply = q.sms.reply.slice(0, 600);
    const days = JSON.stringify(Array.isArray(q.days) ? q.days.slice(-16) : []);
    db.prepare(`INSERT INTO sim_check (site, device, ts, reply, days) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET ts = excluded.ts, reply = excluded.reply, days = excluded.days`).run(dev.site, dev.device, now, reply, days);
    logCheck(db, dev, now, reply, days);
  }
  save(db, dev, id, rest, now);
}

/** mqttIngest: ack của lệnh modem_*: thành công thì đợi kết quả ở fwq; board TỪ CHỐI (không bật modem, bận, không cho phép) thì lưu lỗi để webapp biết. */
export function simNoteAck(db, dev, buf, now = Date.now()) {
  let a; try { a = JSON.parse(Buffer.from(buf).toString('utf8')); } catch { return; }
  const id = String(a?.id || '');
  if (!id.startsWith('sm-')) return;
  if (a.err !== 'replayed_cmd') clearPending(dev.site, dev.device, id);   // board đã nhận (ok) hoặc từ chối: ngừng phát lại
  if (a.ok !== false) return;
  if (a.err === 'replayed_cmd') return;   // bản sao của lệnh đang chạy (gói phát lại khi board nối lại): kết quả thật sẽ về qua fwq, đừng ghi đè bằng lỗi
  save(db, dev, id, { err: String(a.err || 'rejected').slice(0, 60) }, now);
}

export function mountSimRelay(app, { db, requireAuth }) {
  const out = (res, st, b) => res.status(st).json(b);
  const limit = rateLimit({ windowMs: 60_000, max: 60, keyFn: (req) => `${clientIp(req)}:sim:${req.user?.id || 'na'}` });
  const own = (req, gw) => {
    const g = gatewaysOfUser(db, req.user).find((x) => `${x.site}/${x.device}` === String(gw));
    return g && !g.shared ? g : null;   // chỉ chủ gateway (người được chia sẻ chỉ xem giám sát)
  };
  const isMcu = (g) => String(db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device)?.version || '').startsWith('mcu');

  app.post('/api/v1/sim/send', requireAuth, limit, (req, res) => {
    // TẮT (quyết định 2026-12-09): đọc modem / SMS làm đứt đường 4G vài chục giây → mất điều khiển + giám sát. Webapp chỉ hiện thông tin board tự báo (fwq q:"sim").
    // Muốn bật lại: SIM_REMOTE_QUERY=true (chỉ để thử, không dùng trên gateway chạy thật).
    if (process.env.SIM_REMOTE_QUERY !== 'true') return out(res, 410, { error: 'sim_query_disabled' });
    const g = own(req, req.body?.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    if (!isMcu(g)) return out(res, 400, { error: 'not_mcu' });
    const cmds = req.body?.cmds; const sms = req.body?.sms;
    const key = `${g.site}/${g.device}`;
    let sys; let extra;
    if (Array.isArray(cmds) && !sms) {
      if (cmds.length < 1 || cmds.length > 8 || !cmds.every((c) => typeof c === 'string' && /^AT\+[A-Za-z]{2,12}\??$/.test(c))) return out(res, 400, { error: 'bad_cmds' });
      sys = 'modem_at'; extra = { cmds };
    } else if (sms && !cmds) {
      if (!/^\d{3}$/.test(String(sms.to)) || !/^[A-Za-z0-9 ]{1,24}$/.test(String(sms.text))) return out(res, 400, { error: 'bad_sms' });
      sys = 'modem_sms'; extra = { to: String(sms.to), text: String(sms.text) };
    } else return out(res, 400, { error: 'bad_request' });
    return dispatch(req, res, g, sys, extra);
  });

  /** Gửi lệnh modem cho board (chờ phát lại tới khi board nhận). */
  function dispatch(req, res, g, sys, extra, gapMs = SEND_GAP_MS) {
    const key = `${g.site}/${g.device}`;
    const now = Date.now();
    const wait = (lastSend.get(key) || 0) + gapMs - now;
    if (wait > 0) return out(res, 429, { error: 'too_soon', retryAfterSec: Math.ceil(wait / 1000) });
    lastSend.set(key, now);
    if (lastSend.size > 5000) lastSend.clear();
    const id = `sm-${crypto.randomBytes(6).toString('hex')}`;
    notifyGateway(db, g.site, g.device, sys, { id, ...extra });
    pending.set(key, { id, sys, extra, until: now + RESEND_MAX_MS });
    if (!resendTimer) {
      resendTimer = setInterval(() => {
        const t = Date.now();
        for (const [k, p] of [...pending]) {
          if (t >= p.until) { pending.delete(k); continue; }
          const [site, device] = k.split('/');
          notifyGateway(db, site, device, p.sys, { id: p.id, ...p.extra });
        }
      }, RESEND_EVERY_MS);
      resendTimer.unref?.();
    }
    audit(db, 'sim_send', { userId: req.user.id, ip: clientIp(req), detail: `${key} ${sys} ${sys === 'modem_sms' ? `${extra.text} → ${extra.to}` : extra.cmds.join(' ')}` });
    res.json({ ok: true, id });
  }

  // Kiểm tra data thủ công: CHỈ một tin KTTK tới 191, người dùng bấm tuỳ ý (chỉ chặn bấm đúp trong SEND_GAP_MS). Board mất 4G ~1–2 phút khi làm việc này.
  app.post('/api/v1/sim/check', requireAuth, limit, (req, res) => {
    const g = own(req, req.body?.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    if (!isMcu(g)) return out(res, 400, { error: 'not_mcu' });
    return dispatch(req, res, g, 'modem_sms', { ...CHECK_SMS });
  });

  app.get('/api/v1/sim/check', requireAuth, limit, (req, res) => {
    const g = own(req, req.query.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    res.json(simCheckOf(db, g.site, g.device));
  });

  app.get('/api/v1/sim/results', requireAuth, limit, (req, res) => {
    const g = own(req, req.query.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const rows = db.prepare('SELECT ts, id, body FROM sim_result WHERE site = ? AND device = ? ORDER BY ts DESC LIMIT ?').all(g.site, g.device, KEEP);
    res.json({ mcu: isMcu(g), results: rows.map((r) => { let b = null; try { b = JSON.parse(r.body); } catch { /* bỏ */ } return { ts: r.ts, id: r.id || '', body: b }; }) });
  });

  app.get('/api/v1/sim/store', requireAuth, limit, (req, res) => {
    const g = own(req, req.query.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const r = db.prepare('SELECT body, updated_at FROM sim_store WHERE site = ? AND device = ?').get(g.site, g.device);
    let data = null; try { data = r ? JSON.parse(r.body) : null; } catch { data = null; }
    res.json({ data, updatedAt: r?.updated_at || null });
  });

  app.put('/api/v1/sim/store', requireAuth, limit, (req, res) => {
    const g = own(req, req.body?.gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const body = JSON.stringify(req.body?.data ?? null);
    if (body.length > BODY_MAX) return out(res, 413, { error: 'too_large' });
    db.prepare(`INSERT INTO sim_store (site, device, body, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`).run(g.site, g.device, body, Date.now());
    res.json({ ok: true });
  });
}
