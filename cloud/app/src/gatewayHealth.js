/**
 * SỨC KHOẺ BOARD (kiểu health-manager của telematics). Board tự đo (gateway-mcu/src/health.cpp) và CHỈ gửi khi vượt ngưỡng / đổi mức,
 * và MỖI NGÀY một bản tổng hợp trung bình / min / max (dù không vượt ngưỡng), qua gw/<id>/fwq:
 *   {q:"hl", ref, ts, k, lv, v, th, t, s:{…}}
 *   k   heap (RAM trong trống) · block (khối liền lớn nhất) · psram · fs (bộ nhớ flash LittleFS) · stack (stack task còn dư ít nhất)
 *       · dev (thiết bị Modbus / RS485 không phản hồi: v = số thiết bị lỗi, t = tên các thiết bị) — chỉ ADMIN thấy (người dùng không nhận thông báo nào về sức khoẻ board)
 *       · gap (task im lâu so với hạn watchdog) · temp (nhiệt độ chip) · crash (khởi động lại bất thường / lặp)
 *       · cpu0 / cpu1 (tải CPU từng nhân) · nvs · sig (sóng Wi-Fi / 4G, dBm) · drops (rớt cloud / giờ) · mbe (lỗi đọc thiết bị gián đoạn, %) · mbl (đọc chậm, ms)
 *         · load (chu kỳ đọc / chu kỳ đặt, %) · queue (hàng đợi gửi đầy, %) · time (đồng hồ chưa đồng bộ, phút)
 *       · live (mẫu dày khi admin đang debug, chỉ giữ trong RAM server — op health.live)
 *       · day (tổng hợp 1 ngày: a:{heap|block|psram|fs|stack|gap|temp: [trung bình, min, max]}, không có lv)
 *   lv  ok (hết vượt ngưỡng) · warn · crit      v  giá trị đo      th  ngưỡng bị vượt      t  chi tiết chữ (vd. tên task)
 *   s   ảnh chụp các số đo ({hf,hb,hm,pf,fu,sf,sn,gp,gn,tc,up,rb,cc}) — mọi bản tin đều kèm để server có bối cảnh
 * Server giữ trạng thái hiện tại theo (gateway, loại) + nhật ký đổi mức, và đề ra HƯỚNG XỬ LÝ (adviceFor) cho admin.
 * LOG CHI TIẾT khi vượt ngưỡng (board không bật debug nên phải gửi đủ dữ liệu để phân tích + sửa): ngay sau bản tin warn / crit, board gửi
 *   {q:"hl", k:"dump", ref, i, last, d}  — d là một mảnh văn bản của MỘT tài liệu JSON {fw,k,lv,v,th,t,s,wd,mem,ev,err,con}; ref trùng bản tin đổi mức.
 *   Server ghép các mảnh theo ref (mất mảnh / quá hạn 10 phút thì bỏ), lưu vào gateway_health_dumps và tự rút ra nhận định (analyzeDump).
 * Chỉ để chẩn đoán / lập kế hoạch sửa, không cảnh báo người dùng.
 */
const KEEP = 400, KEEP_DAYS = 90;
const RATE_MAX = 60, RATE_MS = 10 * 60_000;
const rate = new Map();
// MẪU LIVE (k:"live"): board gửi dày hơn khi admin đang debug (op health.live). Chỉ giữ trong RAM server, không ghi DB.
const LIVE_KEEP = 240, LIVE_MIN_GAP_MS = 2000;
const live = new Map();
// Lỗi sức khoẻ board CHỈ báo cho admin (trang Gateway → Kết nối); người dùng không thấy, không nhận cảnh báo (quyết định 2026-12-13).
// Mảnh log chi tiết đang ghép: `${site}/${device}/${ref}` → {at, parts: Map(i → text), lastIdx}
const DUMP_PART_MAX = 4000, DUMP_TOTAL_MAX = 40_000, DUMP_WAIT_MS = 10 * 60_000, DUMP_PENDING_MAX = 40, DUMP_KEEP = 20, DUMP_RATE_MAX = 14;
const dumpPending = new Map();
const dumpRate = new Map();

export const HEALTH_KINDS = Object.freeze({
  dev: 'Thiết bị không phản hồi', heap: 'RAM trong trống', block: 'Khối RAM liền lớn nhất', psram: 'PSRAM trống', fs: 'Bộ nhớ flash (LittleFS) đã dùng',
  stack: 'Stack task còn dư ít nhất', gap: 'Task im lâu (so với hạn watchdog)', temp: 'Nhiệt độ chip', crash: 'Khởi động lại bất thường',
  cpu0: 'Tải CPU nhân 0', cpu1: 'Tải CPU nhân 1', nvs: 'Bộ nhớ cấu hình (NVS) đã dùng', sig: 'Sóng đường đang dùng (Wi-Fi / 4G)', drops: 'Số lần rớt cloud trong 1 giờ',
  mbe: 'Lỗi đọc thiết bị gián đoạn', mbl: 'Thiết bị đọc chậm', load: 'Chu kỳ đọc so với chu kỳ đặt', queue: 'Hàng đợi gửi dữ liệu đầy', time: 'Đồng hồ chưa đồng bộ',
});
const LEVELS = new Set(['ok', 'warn', 'crit']);
const UNIT = { dev: 'thiết bị', heap: 'B', block: 'B', psram: '%', fs: '%', stack: 'B', gap: '%', temp: '°C', crash: 'lần liền', cpu0: '%', cpu1: '%', nvs: '%', sig: 'dBm', drops: 'lần/giờ', mbe: '%', mbl: 'ms', load: '%', queue: '%', time: 'phút' };

export function initGatewayHealthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_health_state (
      site TEXT NOT NULL, device TEXT NOT NULL, kind TEXT NOT NULL,
      level TEXT NOT NULL, value REAL, threshold REAL, detail TEXT,
      since INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY (site, device, kind)
    );
    CREATE TABLE IF NOT EXISTS gateway_health_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, board_at INTEGER,
      kind TEXT NOT NULL, level TEXT NOT NULL, value REAL, threshold REAL, detail TEXT, snap TEXT, fw TEXT, ref TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_health_events ON gateway_health_events(site, device, id);
    CREATE TABLE IF NOT EXISTS gateway_health_daily (
      site TEXT NOT NULL, device TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, agg TEXT NOT NULL, fw TEXT,
      PRIMARY KEY (site, device, day)
    );
    CREATE TABLE IF NOT EXISTS gateway_health_dumps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, ref TEXT NOT NULL,
      kind TEXT, level TEXT, fw TEXT, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_health_dumps ON gateway_health_dumps(site, device, ref);
    CREATE TABLE IF NOT EXISTS gateway_health_snap (
      site TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, snap TEXT NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
}

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '') || null;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const SNAP_KEYS = ['hf', 'hb', 'hm', 'pf', 'fu', 'sf', 'sn', 'gp', 'gn', 'tc', 'up', 'rb', 'cc', 'c0', 'c1', 'fk', 'tk', 'nv', 'sg', 'lk', 'dr', 'me', 'ml', 'lo', 'qb', 'tu', 'go', 'gt', 'bk'];
function cleanSnap(s) {
  if (!s || typeof s !== 'object') return null;
  const o = {};
  for (const k of SNAP_KEYS) {
    if (k === 'sn' || k === 'gn' || k === 'rb' || k === 'lk' || k === 'go' || k === 'gt' || k === 'bk') { const t = text(s[k], 40); if (t) o[k] = t; } else { const n = num(s[k]); if (n != null) o[k] = n; }
  }
  return Object.keys(o).length ? o : null;
}

const AGG_KEYS = ['heap', 'block', 'psram', 'fs', 'stack', 'gap', 'temp', 'cpu0', 'cpu1', 'lat', 'load'];
function cleanAgg(a) {
  if (!a || typeof a !== 'object') return null;
  const o = {};
  for (const k of AGG_KEYS) {
    const v = a[k];
    if (Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x)))) o[k] = v.map((x) => Math.round(Number(x)));
  }
  return Object.keys(o).length ? o : null;
}

/** mcuOta.onFwRequest: board gửi fwq {q:"hl", …}. Trả về true khi đã lưu. */
export function healthIngest(db, dev, q, now = Date.now()) {
  const kind = String(q?.k || '');
  const isSnap = kind === 'snap' || kind === 'day';
  if (!isSnap && kind !== 'live' && kind !== 'dump' && !HEALTH_KINDS[kind]) return false;
  const level = isSnap || kind === 'live' || kind === 'dump' ? 'ok' : String(q.lv || '');
  if (!LEVELS.has(level)) return false;
  const key = `${dev.site}/${dev.device}`;
  if (kind === 'live') {
    const snapL = cleanSnap(q.s);
    if (!snapL) return false;
    const arr = live.get(key) || [];
    if (arr.length && now - arr[arr.length - 1].at < LIVE_MIN_GAP_MS) return false;
    arr.push({ at: now, s: snapL });
    if (arr.length > LIVE_KEEP) arr.splice(0, arr.length - LIVE_KEEP);
    live.set(key, arr);
    if (live.size > 2000) live.delete(live.keys().next().value);
    return true;
  }
  if (kind === 'dump') return dumpIngest(db, dev, q, now);
  const r = rate.get(key) || { t: now, n: 0 };
  if (now - r.t > RATE_MS) { r.t = now; r.n = 0; }
  if (++r.n > RATE_MAX) return false;
  rate.set(key, r);
  if (rate.size > 20000) rate.clear();
  const ref = /^[0-9a-f]{8,24}$/.test(String(q.ref || '')) ? String(q.ref) : null;
  if (ref && db.prepare('SELECT 1 FROM gateway_health_events WHERE site = ? AND device = ? AND ref = ?').get(dev.site, dev.device, ref)) return false;
  const snap = cleanSnap(q.s);
  if (snap && (snap.up != null || q.boot)) {
    // Board khởi động lại (uptime nhỏ hơn lần trước) thì mọi mức warn/crit cũ (trừ sập lặp) đã lỗi thời: board chỉ báo khi ĐỔI mức nên sau khi lên lại
    // nó không nhắc "đã ổn" — sự cố mở mãi trên admin (vd. "thiết bị không phản hồi" tồn tại sau khi đã khai báo lại thiết bị). Còn lỗi thì board báo lại ngay.
    let prevUp = null;
    try { const last = db.prepare('SELECT snap FROM gateway_health_snap WHERE site = ? AND device = ? ORDER BY at DESC LIMIT 1').get(dev.site, dev.device); prevUp = last ? Number(JSON.parse(last.snap).up) : null; } catch { prevUp = null; }
    if (q.boot === 1 || q.boot === true || (Number.isFinite(prevUp) && snap.up != null && snap.up + 5 < prevUp)) {   // gói 'vừa khởi động' của board, hoặc uptime tụt
      // 'crash' chỉ xoá khi lần khởi động NÀY bình thường (lý do không phải panic / watchdog / brownout…); khởi động lại bất thường thì board tự báo mức mới.
      const rb = String(snap.rb || '');
      const keepCrash = !rb || /panic|wdt|watchdog|brown|crash|abort|exception|fault/i.test(rb);
      const stale = db.prepare("SELECT kind FROM gateway_health_state WHERE site = ? AND device = ? AND kind != ? AND level != 'ok'").all(dev.site, dev.device, kind).filter((r) => !(keepCrash && r.kind === 'crash'));
      const fwNow = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device)?.version || null;
      for (const r of stale) {
        db.prepare("UPDATE gateway_health_state SET level = 'ok', detail = 'đã ổn sau khi khởi động lại', since = ?, updated = ? WHERE site = ? AND device = ? AND kind = ?").run(now, now, dev.site, dev.device, r.kind);
        db.prepare("INSERT INTO gateway_health_events (site, device, at, board_at, kind, level, value, threshold, detail, snap, fw, ref) VALUES (?, ?, ?, NULL, ?, 'ok', NULL, NULL, 'đã ổn sau khi khởi động lại', NULL, ?, NULL)").run(dev.site, dev.device, now, r.kind, fwNow);
      }
    }
  }
  if (snap) db.prepare('INSERT OR REPLACE INTO gateway_health_snap (site, device, at, snap) VALUES (?, ?, ?, ?)').run(dev.site, dev.device, now, JSON.stringify(snap));
  if (kind === 'day') {
    const agg = cleanAgg(q.a);
    if (!agg) return Boolean(snap);
    const fwd = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device)?.version || null;
    db.prepare('INSERT OR REPLACE INTO gateway_health_daily (site, device, day, at, agg, fw) VALUES (?, ?, ?, ?, ?, ?)')
      .run(dev.site, dev.device, new Date(now).toISOString().slice(0, 10), now, JSON.stringify(agg), fwd);
    db.prepare('DELETE FROM gateway_health_daily WHERE site = ? AND device = ? AND at < ?').run(dev.site, dev.device, now - KEEP_DAYS * 86_400_000);
    return true;
  }
  if (isSnap) return Boolean(snap);
  const fw = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device)?.version || null;
  const ts = num(q.ts);
  const boardAt = ts && ts > 1_700_000_000 && ts * 1000 <= now + 86_400_000 ? Math.round(ts * 1000) : null;
  const value = num(q.v), th = num(q.th), detail = text(q.t, 160);
  const prev = db.prepare('SELECT level, since FROM gateway_health_state WHERE site = ? AND device = ? AND kind = ?').get(dev.site, dev.device, kind);
  const since = prev && prev.level === level ? prev.since : (boardAt ?? now);
  db.prepare(`INSERT INTO gateway_health_state (site, device, kind, level, value, threshold, detail, since, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(site, device, kind) DO UPDATE SET level = excluded.level, value = excluded.value, threshold = excluded.threshold,
      detail = excluded.detail, since = excluded.since, updated = excluded.updated`).run(dev.site, dev.device, kind, level, value, th, detail, since, now);
  db.prepare(`INSERT INTO gateway_health_events (site, device, at, board_at, kind, level, value, threshold, detail, snap, fw, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(dev.site, dev.device, now, boardAt, kind, level, value, th, detail, snap ? JSON.stringify(snap) : null, fw, ref);
  db.prepare(`DELETE FROM gateway_health_events WHERE site = ? AND device = ? AND (at < ? OR id NOT IN
      (SELECT id FROM gateway_health_events WHERE site = ? AND device = ? ORDER BY id DESC LIMIT ${KEEP}))`)
    .run(dev.site, dev.device, now - KEEP_DAYS * 86_400_000, dev.site, dev.device);
  return true;
}

const LATE_MS = 2 * 60_000;   // báo về chậm hơn lúc xảy ra quá ngần này = lỗi xảy ra khi gateway mất kết nối, board lưu lại rồi gửi bù
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v);
/** Chỉ giữ các khoá mong đợi, cắt độ dài chuỗi: log chi tiết do board gửi nên coi là dữ liệu không tin cậy. */
function sanitizeDump(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const o = {};
  for (const k of ['fw', 'k', 'lv', 't']) if (typeof d[k] === 'string') o[k] = clip(d[k], 160);
  for (const k of ['v', 'th']) if (Number.isFinite(Number(d[k]))) o[k] = Number(d[k]);
  for (const k of ['s', 'wd', 'mem']) if (d[k] && typeof d[k] === 'object') o[k] = d[k];
  for (const k of ['ev', 'err']) if (Array.isArray(d[k])) o[k] = d[k].slice(0, 30);
  if (typeof d.con === 'string') o.con = d.con.slice(0, 6000);
  return Object.keys(o).length ? o : null;
}

function dumpIngest(db, dev, q, now) {
  const ref = String(q.ref || '');
  if (!/^[0-9a-f]{8,24}$/.test(ref)) return false;
  const i = Number(q.i), part = typeof q.d === 'string' ? q.d : null;
  if (!Number.isInteger(i) || i < 0 || i > 40 || part == null || part.length > DUMP_PART_MAX) return false;
  const gk = `${dev.site}/${dev.device}`;
  for (const [k, v] of dumpPending) if (now - v.at > DUMP_WAIT_MS) dumpPending.delete(k);
  const key = `${gk}/${ref}`;
  let p = dumpPending.get(key);
  if (!p) {
    if (dumpPending.size >= DUMP_PENDING_MAX) return false;
    const r = dumpRate.get(gk) || { t: now, n: 0 };
    if (now - r.t > 10 * 60_000) { r.t = now; r.n = 0; }
    if (++r.n > DUMP_RATE_MAX) return false;
    dumpRate.set(gk, r);
    p = { at: now, parts: new Map(), lastIdx: -1 };
    dumpPending.set(key, p);
  }
  p.parts.set(i, part);
  if (q.last) p.lastIdx = i;
  if (p.lastIdx < 0) return true;
  for (let n = 0; n <= p.lastIdx; n++) if (!p.parts.has(n)) return true;   // còn thiếu mảnh: chờ
  dumpPending.delete(key);
  let text = '';
  for (let n = 0; n <= p.lastIdx; n++) text += p.parts.get(n);
  if (text.length > DUMP_TOTAL_MAX) return false;
  let body = null;
  try { body = sanitizeDump(JSON.parse(text)); } catch { body = null; }
  if (!body) return false;
  if (db.prepare('SELECT 1 FROM gateway_health_dumps WHERE site = ? AND device = ? AND ref = ?').get(dev.site, dev.device, ref)) return false;   // board gửi lại sau khởi động lại: đã có
  const fw = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device)?.version || null;
  db.prepare('INSERT INTO gateway_health_dumps (site, device, at, ref, kind, level, fw, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(dev.site, dev.device, now, ref, clip(body.k || null, 16), clip(body.lv || null, 8), fw, JSON.stringify(body));
  db.prepare(`DELETE FROM gateway_health_dumps WHERE site = ? AND device = ? AND (at < ? OR id NOT IN
      (SELECT id FROM gateway_health_dumps WHERE site = ? AND device = ? ORDER BY id DESC LIMIT ${DUMP_KEEP}))`)
    .run(dev.site, dev.device, now - KEEP_DAYS * 86_400_000, dev.site, dev.device);
  return true;
}

/** Nhận định tự động từ log chi tiết: chỉ ra chỗ nghi ngờ để admin / Claude sửa đúng việc. */
export function analyzeDump(d) {
  const out = [];
  const add = (level, text) => out.push({ level, text });
  if (!d) return out;
  const sn = d.s || {};
  if (sn.go) add('warn', `Task im lâu vì thao tác chặn: ${sn.go}. Đây là nguồn gây watchdog — rút ngắn hoặc chuyển sang task khác / chia nhỏ.`);
  if (sn.gt) add('info', `3 task sát hạn watchdog nhất: ${sn.gt}.`);
  if (sn.bk) add('info', `Thao tác chặn dài nhất trong cửa sổ đo: ${sn.bk}.`);
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  const bk = d.mem?.Internal?.Buckets;
  if (Array.isArray(bk)) {
    const total = bk.reduce((s, b) => s + (b.Bytes || 0), 0);
    const big = bk.find((b) => b.Max === '>4096');
    const small = bk.filter((b) => typeof b.Max === 'number' && b.Max <= 256);
    const smallBytes = small.reduce((s, b) => s + (b.Bytes || 0), 0), smallCount = small.reduce((s, b) => s + (b.Count || 0), 0);
    add('info', `RAM trong đang dùng ${kb(total)}; khối lớn (>4 KB) ${big ? `${big.Count} khối = ${kb(big.Bytes)} (${Math.round((100 * big.Bytes) / Math.max(total, 1))}%)` : '0'} — phần này chủ yếu là stack task + bộ đệm TLS / modem (không tự chuyển PSRAM được).`);
    if (smallCount > 450) add('warn', `${smallCount} khối nhỏ (≤256 B) = ${kb(smallBytes)}: nhiều String / nút JSON — kiểm tra đường cấp phát lặp lại (chuỗi tạm trong vòng lặp, danh sách field / thiết bị lớn).`);
    if (d.mem.Internal.FreeMax != null && d.mem.Internal.FreeMax < 14 * 1024) add('warn', `Khối trống liền lớn nhất chỉ ${kb(d.mem.Internal.FreeMax)} (bắt tay TLS cần ~17 KB): heap bị phân mảnh.`);
  }
  const ps = d.mem?.Psram?.Buckets;
  if (Array.isArray(ps) && ps.reduce((s, b) => s + (b.Bytes || 0), 0) > 4 * 1024 * 1024) add('warn', 'PSRAM đã dùng > 4 MB: có cấu trúc phình dần (hàng đợi, console, script, JSON cấu hình).');
  const cfg = d.mem?.Config;
  if (cfg?.Fields > 300) add('warn', `Cấu hình có ${cfg.Fields} field (~${kb(cfg.PackBytes || 0)} một bản sao, nhân với các bản sao ở kế hoạch đọc / cảnh báo): cân nhắc giảm field hoặc đưa tên vào bảng chuỗi dùng chung.`);
  const tasks = d.wd?.Tasks || {};
  for (const [name, t] of Object.entries(tasks)) {
    if (t.StackFree != null && t.StackFree < 1536) add('crit', `Task ${name} chỉ còn ${t.StackFree} B stack — tăng stack (consts.h) hoặc giảm biến cục bộ lớn.`);
    if (t.LimitMs && t.MaxGapMs / t.LimitMs >= 0.5) add('warn', `Task ${name} từng im ${t.MaxGapMs} ms / hạn ${t.LimitMs} ms (${Math.round((100 * t.MaxGapMs) / t.LimitMs)}%): có đoạn chặn lâu.`);
  }
  if (typeof d.s?.cc === 'number' && d.s.cc > 0) add('crit', `Đã khởi động lại bất thường ${d.s.cc} lần liên tiếp (lý do gần nhất: ${d.s.rb || '?'}).`);
  const con = typeof d.con === 'string' ? d.con : '';
  if (/HTTPS|TLS|mbedtls|x509/i.test(con)) add('warn', 'Console có dấu vết HTTPS / TLS gần thời điểm vượt ngưỡng — kiểm tra phiên TLS ngoài lúc cài đặt (mỗi phiên tạm ~58 KB RAM trong).');
  if (/OTA|firmware|cập nhật/i.test(con)) add('info', 'Console có dấu vết cập nhật firmware — vượt ngưỡng có thể chỉ là tạm thời trong lúc tải / nạp.');
  const errs = Array.isArray(d.err) ? d.err : [];
  if (errs.length) add('warn', `Nhật ký lỗi gần đây có ${errs.length} dòng (mới nhất: ${clip(String(errs[0]?.x || errs[0]?.text || JSON.stringify(errs[0])), 120)}).`);
  if (!out.length) add('info', 'Chưa thấy dấu hiệu rõ trong log đính kèm — xem console và sự kiện để đối chiếu.');
  return out;
}

/** Log chi tiết của một lần đổi mức (theo ref) + nhận định. */
export function healthDump(db, site, device, ref) {
  const r = db.prepare('SELECT at, ref, kind, level, fw, body FROM gateway_health_dumps WHERE site = ? AND device = ? AND ref = ?').get(site, device, ref);
  if (!r) return null;
  let dump = null; try { dump = JSON.parse(r.body); } catch { dump = null; }
  return { at: r.at, ref: r.ref, kind: r.kind, level: r.level, fw: r.fw, dump, findings: analyzeDump(dump) };
}

/** Hướng xử lý cho admin theo loại + mức (điều tra bằng debug `mem` / `mem.detail` / `log` / `console`, docs/REMOTE-ADMIN.md). */
export function adviceFor(kind, level, value, detail) {
  if (level === 'ok') return null;
  const crit = level === 'crit';
  switch (kind) {
    case 'dev': return `${Math.round(value ?? 0)} thiết bị không phản hồi${detail ? `: ${detail}` : ''}. Lỗi phía hiện trường (nguồn, dây, địa chỉ, tốc độ) — chủ trạm đã được báo kèm hướng dẫn kiểm tra; nếu nhiều thiết bị cùng lỗi một lúc, nghi cổng RS485 của board hoặc modem 4G đang chiếm cổng.`;
    case 'heap': return `RAM trong còn ${Math.round(value ?? 0)} B${crit ? ' — sắp tới ngưỡng tự khởi động lại (wdt:mem)' : ''}. Chạy debug mem + mem.detail: tìm nhóm cấp phát nhỏ lớn nhất; chuyển bộ đệm lớn sang PSRAM; kiểm tra không có phiên HTTPS ngoài lúc cài đặt.`;
    case 'block': return `Khối RAM liền lớn nhất chỉ ${Math.round(value ?? 0)} B (bắt tay TLS cần ~17 KB liền). Phân mảnh heap: giảm cấp phát nhỏ rải rác, gom bộ đệm cố định lúc khởi động; xem mem.detail.`;
    case 'psram': return `PSRAM còn ${Math.round(value ?? 0)}% — có thứ đang phình (hàng đợi gửi bù, console, script). Xem mem.detail (nhóm >4096 B) và dung lượng /backfill.`;
    case 'fs': return `Flash LittleFS đã dùng ${Math.round(value ?? 0)}%. Xoá log / hàng đợi gửi bù cũ, kiểm tra xoay vòng events.log / errors.log / backfill; đầy hẳn thì ghi cấu hình có thể hỏng.`;
    case 'stack': return `Task ${detail || '?'} chỉ còn ${Math.round(value ?? 0)} B stack — tràn stack gây panic. Tăng stack task đó ở consts.h hoặc giảm biến cục bộ lớn / đệ quy.`;
    case 'gap': return `Task ${detail || '?'} im ${Math.round(value ?? 0)}% hạn watchdog. Thao tác đang chặn nằm sau dấu “chặn:” (nếu có): https/mqtt-conn/dns = mạng, modbus = thiết bị chậm hoặc mất kết nối, store-save/flash = ghi flash, modem-at = modem, khoá cfg/bus = tranh chấp khoá, main-wait = hàng đợi main. Xem thêm “3 task sát hạn” và “thao tác chặn dài nhất” trong log chi tiết; lặp lại sẽ thành khởi động lại wdt:*.`;
    case 'temp': return `Chip ${Math.round(value ?? 0)} °C. Kiểm tra thông gió / nguồn / tải; nóng kéo dài làm board treo hoặc reset ngẫu nhiên.`;
    case 'crash': return `Khởi động lại bất thường${detail ? ` (${detail})` : ''}${crit ? ' LIÊN TIẾP — vòng lặp sập' : ''}. Lấy debug log + console ngay sau lần chạy lại, đối chiếu .elf của bản firmware để giải mã backtrace; nếu do bản mới thì quay về bản trước (loại bản lỗi ở admin-ota).`;
    case 'cpu0': case 'cpu1': return `CPU nhân ${kind === 'cpu0' ? 0 : 1} bận ${Math.round(value ?? 0)}%${detail ? ` (task nhiều nhất: ${detail})` : ''}. Tải cao kéo dài làm task trễ hạn, rồi watchdog khởi động lại. Xem gap / log chi tiết tìm task ngốn CPU; giảm tần suất đọc, số thiết bị hoặc việc nặng ở task đó.`;
    case 'nvs': return `NVS đã dùng ${Math.round(value ?? 0)}%${detail ? ` (${detail})` : ''}. Đầy thì không lưu được cấu hình / khoá máy. Xoá khoá không dùng hoặc tăng phân vùng NVS ở lần nạp USB kế tiếp.`;
    case 'sig': return `Sóng ${detail || ''} yếu (${Math.round(value ?? 0)} dBm) — dễ rớt cloud, trễ điều khiển. Dời ăng-ten / board gần router hoặc trạm, kiểm tra ăng-ten 4G; cân nhắc đổi sang dây hoặc 4G.`;
    case 'drops': return `Rớt kết nối cloud ${Math.round(value ?? 0)} lần trong 1 giờ — đường truyền chập chờn. Xem tab Kết nối (bảng rớt: lý do, đường đang dùng), kiểm tra sóng, router và 4G dự phòng.`;
    case 'mbe': return `Thiết bị ${detail || '?'} lỗi đọc gián đoạn ${Math.round(value ?? 0)}% (chưa tới mức không phản hồi). Nghi nhiễu RS485 / dây lỏng / thiếu điện trở cuối dây / nguồn thiết bị yếu: kiểm tra nối đất, xoắn đôi A/B, tốc độ baud, địa chỉ trạm.`;
    case 'mbl': return `Thiết bị ${detail || '?'} trả lời chậm (${Math.round(value ?? 0)} ms) — đường truyền đang xấu đi hoặc thiết bị quá tải. Giảm số thanh ghi đọc mỗi lần, giảm tần suất đọc, kiểm tra dây và baud.`;
    case 'load': return `Chu kỳ đọc dài nhất chiếm ${Math.round(value ?? 0)}% chu kỳ đặt${detail ? ` (${detail})` : ''} — board đọc không kịp (quá nhiều thiết bị / thiết bị chậm hoặc mất kết nối kéo dài chu kỳ). Tăng chu kỳ đọc, gom thanh ghi, tách bớt thiết bị sang gateway khác.`;
    case 'queue': return `Hàng đợi gửi đầy ${Math.round(value ?? 0)}%${crit ? ' — sắp mất dữ liệu (tin cũ bị bỏ)' : ''}. Cloud nhận chậm hoặc mất kết nối lâu: kiểm tra đường truyền, nhịp gửi và kích thước bản tin.`;
    case 'time': return `Đồng hồ chưa đồng bộ ${Math.round(value ?? 0)} phút dù đã có mạng — giờ lịch sử và hẹn giờ có thể sai. Kiểm tra NTP / DNS / chặn UDP 123; xem log SNTP.`;
    default: return null;
  }
}

const rowOut = (r) => ({ ...r, label: HEALTH_KINDS[r.kind] || r.kind, unit: UNIT[r.kind] || '', advice: adviceFor(r.kind, r.level, r.value, r.detail) });

export function healthOverview(db, site, device, limit = 40) {
  const n = Math.min(Math.max(Number(limit) || 40, 1), KEEP);
  const state = db.prepare(`SELECT kind, level, value, threshold, detail, since, updated FROM gateway_health_state WHERE site = ? AND device = ?`).all(site, device).map(rowOut);
  const events = db.prepare(`SELECT e.at, e.board_at AS boardAt, e.kind, e.level, e.value, e.threshold, e.detail, e.fw, e.ref,
      EXISTS (SELECT 1 FROM gateway_health_dumps d WHERE d.site = e.site AND d.device = e.device AND d.ref = e.ref) AS hasDump
      FROM gateway_health_events e WHERE e.site = ? AND e.device = ? ORDER BY e.id DESC LIMIT ?`)
    .all(site, device, n).map((r) => ({ ...rowOut(r), late: Boolean(r.boardAt && r.at - r.boardAt > LATE_MS) }));
  const s = db.prepare('SELECT at, snap FROM gateway_health_snap WHERE site = ? AND device = ?').get(site, device);
  let snap = null; try { snap = s ? JSON.parse(s.snap) : null; } catch { snap = null; }
  const daily = db.prepare('SELECT day, agg, fw FROM gateway_health_daily WHERE site = ? AND device = ? ORDER BY day DESC LIMIT 30').all(site, device)
    .map((r) => { let agg = null; try { agg = JSON.parse(r.agg); } catch { agg = null; } return { day: r.day, fw: r.fw, agg }; });
  const rank = { crit: 2, warn: 1, ok: 0 };
  const worst = state.reduce((m, x) => (rank[x.level] > rank[m] ? x.level : m), 'ok');
  const seen = db.prepare('SELECT MAX(last_seen) AS t FROM gateway_clients WHERE site = ? AND device = ?').get(site, device)?.t || null;
  return { worst, state, events, daily, snapshot: snap, snapshotAt: s?.at || null, lastSeen: seen, online: Boolean(seen && Date.now() - seen < 3 * 60_000) };
}

/** Cả đội gateway: các gateway đang có mục warn / crit (cho admin lập kế hoạch sửa theo mức độ + số lượng). */
export function healthFleet(db) {
  const rows = db.prepare(`SELECT site, device, kind, level, value, threshold, detail, since, updated FROM gateway_health_state WHERE level != 'ok'
      ORDER BY CASE level WHEN 'crit' THEN 0 ELSE 1 END, updated DESC LIMIT 500`).all().map((r) => ({ ...r, ...rowOut(r) }));
  const by = {};
  for (const r of rows) { (by[r.kind] ||= { kind: r.kind, label: HEALTH_KINDS[r.kind], crit: 0, warn: 0 })[r.level] += 1; }
  return { gateways: rows, byKind: Object.values(by).sort((a, b) => (b.crit - a.crit) || (b.warn - a.warn)) };
}

const OFFLINE_LABEL = 'Mất kết nối';
const OFFLINE_ADVICE = 'Gateway không gửi dữ liệu. Nếu board còn nối được (đèn LED, Wi-Fi) thì mở Debug để xem log; không thì nhờ chủ trạm kiểm tra nguồn và mạng, hoặc dùng 4G dự phòng.';

/** Gateway đang mất kết nối (cùng nguồn với cảnh báo "mất kết nối": alert_fallback, mốc bắt đầu = updated_at). */
function offlineNow(db) {
  try { return db.prepare("SELECT site, device, updated_at AS at FROM alert_fallback WHERE last_status = 'offline'").all(); } catch { return []; }
}

/**
 * Trang admin "Sự cố": sự cố sức khoẻ board + mất kết nối của MỌI gateway, hiện sẵn không cần chọn gateway (như mục Thông báo trên webapp).
 * status "open" = đang xảy ra; "history" = các lần đổi mức / mất kết nối trong `days` ngày gần đây (mới nhất trước). Lọc theo mức / loại làm ở trình duyệt.
 * `counts` luôn tính trên tập ĐANG MỞ để các nút lọc hiện số.
 */
export function healthIncidents(db, { status = 'open', days = 7, limit = 500 } = {}, { nameOf, ownersOf } = {}) {
  const now = Date.now();
  const lim = Math.min(Math.max(Number(limit) || 500, 1), 1000);
  const dd = Math.min(Math.max(Number(days) || 7, 1), 90);
  const memo = new Map();
  const who = (site, device) => {
    const k = `${site}/${device}`;
    if (!memo.has(k)) memo.set(k, { name: (nameOf ? nameOf(site, device) : '') || '', owners: ownersOf ? ownersOf(site, device) : [] });
    return memo.get(k);
  };
  const open = [];
  const lastDump = db.prepare(`SELECT e.ref FROM gateway_health_events e WHERE e.site = ? AND e.device = ? AND e.kind = ? AND e.ref IS NOT NULL
      AND EXISTS (SELECT 1 FROM gateway_health_dumps d WHERE d.site = e.site AND d.device = e.device AND d.ref = e.ref) ORDER BY e.id DESC LIMIT 1`);
  for (const r of db.prepare(`SELECT site, device, kind, level, value, threshold, detail, since, updated FROM gateway_health_state WHERE level != 'ok'
      ORDER BY CASE level WHEN 'crit' THEN 0 ELSE 1 END, since ASC LIMIT 1000`).all()) {
    const ref = lastDump.get(r.site, r.device, r.kind)?.ref || null;   // log chi tiết gần nhất của loại này (nếu có) để mở ngay từ danh sách
    open.push({ id: `h:${r.site}/${r.device}/${r.kind}`, source: 'health', ...rowOut(r), site: r.site, device: r.device, at: r.since, open: true, ref, hasDump: Boolean(ref), ...who(r.site, r.device) });
  }
  for (const r of offlineNow(db)) {
    open.push({ id: `o:${r.site}/${r.device}`, source: 'offline', site: r.site, device: r.device, kind: 'offline', label: OFFLINE_LABEL, level: 'crit',
      value: null, threshold: null, detail: '', unit: '', advice: OFFLINE_ADVICE, at: r.at, open: true, ...who(r.site, r.device) });
  }
  const counts = { crit: 0, warn: 0, total: open.length, gateways: new Set(open.map((x) => `${x.site}/${x.device}`)).size, byKind: {} };
  for (const x of open) { counts[x.level] += 1; counts.byKind[x.kind] = (counts.byKind[x.kind] || 0) + 1; }
  if (status !== 'history') {
    open.sort((a, b) => (a.level === b.level ? a.at - b.at : a.level === 'crit' ? -1 : 1));   // nguy kịch trước, cũ (kéo dài) trước
    return { status: 'open', now, counts, items: open.slice(0, lim) };
  }
  const since = now - dd * 86_400_000;
  const items = db.prepare(`SELECT e.id, e.site, e.device, e.at, e.board_at AS boardAt, e.kind, e.level, e.value, e.threshold, e.detail, e.fw, e.ref,
      EXISTS (SELECT 1 FROM gateway_health_dumps d WHERE d.site = e.site AND d.device = e.device AND d.ref = e.ref) AS hasDump
      FROM gateway_health_events e WHERE COALESCE(e.board_at, e.at) >= ? ORDER BY COALESCE(e.board_at, e.at) DESC LIMIT ?`).all(since, lim)
    .map((r) => ({ id: `e:${r.id}`, source: 'health', ...rowOut(r), site: r.site, device: r.device, at: r.boardAt || r.at, late: Boolean(r.boardAt && r.at - r.boardAt > LATE_MS), open: false, ...who(r.site, r.device) }));
  try {
    for (const r of db.prepare(`SELECT site, device, created_at AS at, closed_at AS closedAt, state, reason FROM alert_events
        WHERE source = 'status' AND key = 'offline' AND state != 'cancelled' AND created_at >= ? ORDER BY id DESC LIMIT ?`).all(since, lim)) {
      items.push({ id: `of:${r.site}/${r.device}/${r.at}`, source: 'offline', site: r.site, device: r.device, kind: 'offline', label: OFFLINE_LABEL, level: r.closedAt ? 'ok' : 'crit',
        value: null, threshold: null, detail: r.reason || '', unit: '', advice: r.closedAt ? '' : OFFLINE_ADVICE, at: r.at, closedAt: r.closedAt || null, open: false, ...who(r.site, r.device) });
    }
  } catch { /* chưa có bảng cảnh báo */ }
  items.sort((a, b) => b.at - a.at);
  return { status: 'history', now, days: dd, counts, items: items.slice(0, lim) };
}

/** Số sự cố đang mở (hiện trên thanh điều hướng admin). */
export function healthIncidentCount(db) {
  const c = { crit: 0, warn: 0 };
  for (const r of db.prepare("SELECT level, COUNT(*) AS n FROM gateway_health_state WHERE level != 'ok' GROUP BY level").all()) c[r.level] = r.n;
  c.crit += offlineNow(db).length;
  return { ...c, total: c.crit + c.warn };
}

/** Mẫu live gần nhất (sau mốc `since`, ms) — admin đang xem trang sức khoẻ. */
export function healthLive(site, device, since = 0) {
  const arr = live.get(`${site}/${device}`) || [];
  return { samples: arr.filter((x) => x.at > since).slice(-LIVE_KEEP), now: Date.now() };
}

export function resetHealthRate() { rate.clear(); live.clear(); dumpPending.clear(); dumpRate.clear(); }
