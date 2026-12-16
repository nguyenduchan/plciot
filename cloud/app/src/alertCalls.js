/**
 * CẢNH BÁO — docs/ALERTS.md. Kênh: thông báo app (web push), Telegram, Bark, app Android.
 *
 *  NGƯỜI NHẬN nằm trên server (alertPeople.js): mỗi tài khoản chỉ khai số của chính mình (xác nhận qua Telegram), chủ gateway chỉ
 *  mời tài khoản. Gateway chỉ gửi SỰ KIỆN (HTTPS ký khoá máy); số điện thoại gateway cũ còn gửi kèm bị BỎ QUA. "Dự phòng trên máy
 *  chủ" chỉ còn là công tắc để server tự báo khi gateway MẤT KẾT NỐI.
 *
 *  Chống báo giả: cảnh báo ngưỡng chờ ALERT_CONFIRM_SEC rồi mới gửi; giá trị đã về bình thường (server xem telemetry sống) thì huỷ.
 *  Cài đặt trên điện thoại (webapp, mọi loại gateway): alertWeb.js dùng bảng alert_web.
 *
 *  Hàng đợi nằm trong SQLite (khởi động lại không mất, không gửi đôi). Việc của nhiều sự kiện gửi SONG SONG (ALERT_SEND_PARALLEL
 *  mỗi kênh): kênh chậm không chặn kênh khác.
 *
 *  Ba mức (alertFormat.js): khẩn = đổ chuông, nhắc tới khi bấm "Đã nhận"; thường = một tin; nhẹ = chỉ web push (mqttIngest /
 *  pushAlerts đã gửi).
 */
import crypto from 'node:crypto';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewayAuth } from './gatewayLogic.js';
import { pushToGatewayUsers, pushToUser, appLink } from './webPush.js';
import { GW_WIDGET_TO_KIND, deviceOf } from './gatewayConfig.js';
import { mountAlertWeb } from './alertWeb.js';
import { createAlertPeople, initAlertPeopleTables, MAX_RECIPIENTS, ALERT_CONSENT_VERSION } from './alertPeople.js';
import { GRADES, formatAlert, pushTitle, stationName } from './alertFormat.js';
import { loadTelegram, initTelegramTables, createAlertTelegram } from './alertTelegram.js';
import { loadBark, initBarkTables, createAlertBark } from './alertBark.js';
import { loadAndroid, initAndroidTables, createAlertAndroid } from './alertAndroid.js';
import { initShareTables, isShared, mutedMembers, refreshShares } from './gatewayShares.js';
import { initServiceTables, createAlertServices, SERVICES } from './alertServices.js';

export { MAX_RECIPIENTS, ALERT_CONSENT_VERSION };

const STALE_MS = 15 * 60_000;           // sự kiện cũ hơn (gửi bù) → chỉ ghi, không gửi
const MASS_WINDOW_MS = 120_000;
const STATUS_DELAY = { offline: 300, plc_fault: 120, fault: 120 };   // giây
const OPEN_JOBS = "('queued','sending','waiting')";
const FREE = ['telegram', 'bark', 'android'];   // mọi kênh gửi
const FREE_SQL = FREE.map((c) => `'${c}'`).join(',');

const num = (v, d) => (Number.isFinite(Number(v)) && String(v ?? '') !== '' ? Number(v) : d);
export function alertConfig(env = process.env) {
  return {
    cooldownMs: num(env.ALERT_COOLDOWN_MIN, 30) * 60_000,
    massOffline: num(env.ALERT_MASS_OFFLINE, 5),
    massRatio: num(env.ALERT_MASS_RATIO_PCT, 60) / 100,
    confirmMs: num(env.ALERT_CONFIRM_SEC, 60) * 1000,
    parallel: Math.min(100, Math.max(1, Math.floor(num(env.ALERT_SEND_PARALLEL, 8)))),   // số yêu cầu gửi đang bay, tính riêng từng kênh
    tgEveryMs: Math.max(30, num(env.ALERT_TELEGRAM_REPEAT_SEC, 60)) * 1000,   // nhịp nhắc cảnh báo khẩn
    tgTimes: Math.min(60, Math.max(1, Math.floor(num(env.ALERT_TELEGRAM_TIMES, 15)))),   // tổng số tin mỗi người, 1 = không nhắc
    hysteresis: num(env.ALERT_HYSTERESIS_PCT, 2) / 100,
    remindMs: Math.max(0, num(env.ALERT_OFFLINE_REMIND_MIN, 60)) * 60_000,   // trạm còn mất kết nối: nhắc lại mỗi…; 0 = tắt
    silentMs: Math.max(0, num(env.ALERT_PHONE_SILENT_MIN, 60)) * 60_000,   // app Android không liên lạc quá…; 0 = tắt
    publicUrl: String(env.ALERT_PUBLIC_URL || env.WEBAPP_PUBLIC_URL || 'https://plc.dieukhientudong.net').replace(/\/$/, ''),
    secret: String(env.ALERT_DATA_KEY || env.APP_JWT_SECRET || ''),
  };
}

const REMIND = 'again-';

export function initAlertTables(db) {
  initAlertPeopleTables(db);
  initTelegramTables(db);
  initBarkTables(db);
  initAndroidTables(db);
  initServiceTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL, event_id TEXT NOT NULL,
      source TEXT NOT NULL, key TEXT NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL, station TEXT NOT NULL,
      created_at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, recipients_enc TEXT, closed_at INTEGER, round INTEGER NOT NULL DEFAULT 1,
      urgent INTEGER NOT NULL DEFAULT 1,
      cleared_at INTEGER,
      UNIQUE (site, device, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_alert_events_gw ON alert_events (site, device, created_at);
    CREATE TABLE IF NOT EXISTS alert_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL, recipient INTEGER NOT NULL, channel TEXT NOT NULL, attempt INTEGER NOT NULL,
      due_at INTEGER NOT NULL, state TEXT NOT NULL, provider TEXT, provider_ref TEXT, token_hash TEXT, deadline_at INTEGER,
      result TEXT, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_jobs_due ON alert_jobs (state, due_at);
    CREATE INDEX IF NOT EXISTS idx_alert_jobs_event ON alert_jobs (event_id);
    CREATE INDEX IF NOT EXISTS idx_alert_jobs_token ON alert_jobs (token_hash);
    CREATE TABLE IF NOT EXISTS alert_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL, channel TEXT NOT NULL, phone_hmac TEXT NOT NULL, ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_sends_ts ON alert_sends (ts);
    CREATE TABLE IF NOT EXISTS alert_web (
      site TEXT NOT NULL, device TEXT NOT NULL, owner_id INTEGER NOT NULL, data_enc TEXT, snooze_until INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
    CREATE TABLE IF NOT EXISTS alert_limits (
      site TEXT NOT NULL, device TEXT NOT NULL, key TEXT NOT NULL, owner_id INTEGER NOT NULL, low REAL, high REAL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device, key)
    );
    CREATE TABLE IF NOT EXISTS alert_fallback (
      site TEXT NOT NULL, device TEXT NOT NULL, owner_id INTEGER NOT NULL, data_enc TEXT NOT NULL,
      last_status TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
  const has = new Set(db.prepare('PRAGMA table_info(alert_events)').all().map((c) => c.name));
  if (!has.has('urgent')) db.exec('ALTER TABLE alert_events ADD COLUMN urgent INTEGER NOT NULL DEFAULT 1');
  if (!has.has('cleared_at')) db.exec('ALTER TABLE alert_events ADD COLUMN cleared_at INTEGER');   // người dùng đã tắt dòng cảnh báo dưới cảm biến
}

/* ---------- mật mã: người nhận chỉ nằm trên đĩa ở dạng AES-256-GCM ---------- */
const dataKey = (cfg, label) => Buffer.from(crypto.hkdfSync('sha256', cfg.secret, 'plciot-alert', label, 32));
export function seal(cfg, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', dataKey(cfg, 'seal'), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`;
}
export function unseal(cfg, text) {
  try {
    const raw = Buffer.from(String(text).slice(3), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', dataKey(cfg, 'seal'), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}
const phoneHmac = (cfg, phone) => crypto.createHmac('sha256', dataKey(cfg, 'phone')).update(phone).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ---------- chuẩn hoá đầu vào ---------- */
/** Chỉ số di động Việt Nam (chặn đầu số tính cước cao / quốc tế). → "09…" | null */
export function normalizePhone(raw) {
  let p = String(raw ?? '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('+84')) p = `0${p.slice(3)}`;
  else if (/^84\d{9}$/.test(p)) p = `0${p.slice(2)}`;
  return /^0[35789]\d{8}$/.test(p) ? p : null;
}

/** Chữ do người dùng đặt trước khi đưa vào tin: bỏ đường link, dãy số dài, ký tự lạ. */
export function cleanText(s, max = 40) {
  return String(s ?? '').replace(/(https?:\/\/|www\.)\S*/gi, ' ').replace(/\d{7,}/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N} .,:()%/_-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Chi tiết cho app Android: giữ nguyên ký hiệu đo (°C, <, =…) và dài hơn tin đẩy thường; vẫn bỏ đường dẫn, ký tự điều khiển. */
const appDetail = (ev) => (ev.key === 'test' ? '' : String(ev.text ?? '').replace(/(https?:\/\/|www\.)\S*/gi, ' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 300));

function typeText(ev) {
  if (ev.key.startsWith('sec.')) return 'cảnh báo bảo mật';
  if (ev.source === 'status') return ev.key === 'online' ? 'đã kết nối lại' : ev.key === 'offline' ? 'mất kết nối' : ev.key === 'plc_fault' ? 'lỗi kết nối PLC' : 'gateway báo lỗi';
  if (ev.key === 'test') return 'gửi thử';
  const onOff = /: đang (bật|tắt)$/.exec(ev.text || '');   // đầu vào bật/tắt: nói trạng thái, không nói "ngưỡng"
  if (onOff) return `tín hiệu đang ${onOff[1]}`;
  return ev.level === 'low' ? 'giá trị xuống dưới ngưỡng thấp' : 'giá trị vượt ngưỡng cao';
}

export function messages(ev) {
  const station = ev.station || ev.device;
  const type = typeText(ev);
  const detail = ev.source === 'gateway' && ev.key !== 'test' ? cleanText(ev.text, 100) : '';
  return { station, type, ...formatAlert({ detail, at: ev.created_at }) };
}

/* ---------- dịch vụ ---------- */
export function createAlertService(db, { env = process.env, telegram = loadTelegram(env), bark = loadBark(env), android = loadAndroid(env), log = console, notify = null, notifyUser = null, shares = () => refreshShares(db) } = {}) {
  initShareTables(db);
  const cfg = alertConfig(env);
  const inflight = new Map();   // id việc -> kênh: đang chờ nhà cung cấp trả lời
  const services = createAlertServices(db);
  const people = createAlertPeople(db, {
    env,
    crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v), hmac: (label, v) => crypto.createHmac('sha256', dataKey(cfg, `people-${label}`)).update(v).digest('hex'), normalizePhone, secretOk: () => cfg.secret.length >= 16 },
  });

  const ownerOf = (site, device) => db.prepare('SELECT h.claimed_by AS id FROM hardware_devices h JOIN users u ON u.id = h.claimed_by AND u.disabled = 0 WHERE h.site = ? AND h.device = ?').get(site, device)?.id ?? null;
  const enabled = () => Boolean(cfg.secret.length >= 16 && (telegram || bark || android));
  const tg = createAlertTelegram(db, { bot: telegram, people, consentVersion: ALERT_CONSENT_VERSION, log, ack: (userId, id, now) => ackBy(userId, id, now) });
  const barks = createAlertBark(db, { bark, crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v) }, consentVersion: ALERT_CONSENT_VERSION, secretOk: () => cfg.secret.length >= 16, openUrl: `${cfg.publicUrl}/#set` });
  const droid = createAlertAndroid(db, { android, crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v) }, consentVersion: ALERT_CONSENT_VERSION, secretOk: () => cfg.secret.length >= 16, publicUrl: cfg.publicUrl });
  const freeLinked = (userId) => Boolean((telegram && tg.chatOf(userId)) || barks.keyOf(userId) || droid.pushOf(userId));
  /* NGƯỜI CÓ GATEWAY TRONG TÀI KHOẢN (chủ, thành viên, được chia sẻ): mặc định nhận MỌI cảnh báo qua các kênh đã liên kết. */
  function accountUsers(site, device) {
    const base = 'SELECT u.id, u.username FROM users u WHERE u.disabled = 0 AND ((u.notify_site = ? AND u.notify_device = ?) OR u.id IN (SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by IS NOT NULL)';
    try { return db.prepare(`${base} OR u.id IN (SELECT user_id FROM user_devices WHERE site = ? AND gateway_device = ?))`).all(site, device, site, device, site, device); } catch { return db.prepare(`${base})`).all(site, device, site, device); }
  }
  const hasAccount = (userId, site, device) => accountUsers(site, device).some((a) => a.id === userId);
  /** Người nhận chủ đã mời (đứng trước) + người có gateway đã liên kết một kênh. */
  function audience(site, device) {
    const list = people.recipients(site, device);
    if (!telegram && !bark && !android) return list;
    const have = new Set([...list.map((r) => r.u), ...mutedMembers(db, site, device)]);
    return [...list, ...accountUsers(site, device).filter((a) => !have.has(a.id) && freeLinked(a.id)).map((a) => ({ u: a.id, name: a.username, auto: true }))];
  }
  /** Xem + "Đã nhận": quyền theo lời mời, hoặc là người của gateway (không phải chỉ được chia sẻ). */
  const mayAck = (userId, site, device) => Boolean(people.rights(userId, site, device)?.ack) || (hasAccount(userId, site, device) && !isShared(db, userId, site, device));
  const gatewayLabel = (site, device) => { try { return db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || device; } catch { return device; } };
  const tgTo = (list, c) => (c.telegram ? list.map((r, i) => (tg.chatOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const barkTo = (list, c) => (c.bark ? list.map((r, i) => (barks.keyOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const droidTo = (list, c) => (c.android ? list.map((r, i) => (droid.pushOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const freeTo = (list, c) => [...droidTo(list, c).map((i) => [i, 'android']), ...tgTo(list, c).map((i) => [i, 'telegram']), ...barkTo(list, c).map((i) => [i, 'bark'])];

  /** Mức theo cài đặt của chủ trên điện thoại; chưa phân loại (không có cài đặt / cài đặt cũ) → khẩn. */
  function gradeOf(site, device, key, source = 'gateway') {
    if (key === 'test') return 'urgent';
    const data = webSettings(site, device).data;
    if (!data?.levels) return 'urgent';
    const g = source === 'status' ? data.offlineLevel : key.startsWith('sec.') ? data.securityLevel : data.levels[key];
    return GRADES.includes(g) ? g : 'urgent';
  }
  /** Kênh chạy được trên gateway lúc này: máy chủ đã cấu hình + công tắc quản trị + chủ bật. */
  function channels(site, device) {
    const on = services.active(site, device);
    return { telegram: on.telegram ? telegram : null, bark: on.bark ? bark : null, android: on.android ? android : null };
  }

  /** Báo đẩy cho mọi người của gateway. */
  const tell = notify || ((site, device, title, body) => pushToGatewayUsers(db, site, device, { t: title, b: body, tag: `${site}/${device}/alert-call`, url: appLink('alm', site, device) }).catch((e) => log.error('[alert] push', e.message)));

  const tellUser = notifyUser || ((userId, title, body) => pushToUser(db, userId, { t: title, b: body, tag: 'alert-phone', url: appLink('set', 'acct', 'alerts') }).catch((e) => log.error('[alert] push', e.message)));
  /** Lượt nhắc "trạm vẫn mất kết nối": một tin mỗi lượt, không nhắc dồn, không đòi xác nhận. */
  const isReminder = (ev) => String(ev.event_id).startsWith(REMIND);

  /* giá trị sống mới nhất của các gateway đang có cảnh báo mở: biết sự cố còn hay đã hết */
  const values = new Map();   // "site/device/child.field" -> { v, ts }
  const watching = new Set();
  const refreshWatch = () => { watching.clear(); for (const r of db.prepare("SELECT DISTINCT site, device FROM alert_events WHERE state = 'open' AND source = 'gateway'").all()) watching.add(`${r.site}/${r.device}`); };
  /* Ngưỡng chủ gateway tự đặt trên webapp (mục Thiết bị): server so với telemetry, mọi loại gateway, không đụng cấu hình trên gateway. */
  const crossed = new Map();   // "site/device/child.field" -> 'low' | 'high' đang vượt
  function userLimits(site, device) {
    const owner = ownerOf(site, device);
    if (!owner) return new Map();
    return new Map(db.prepare('SELECT key, low, high FROM alert_limits WHERE site = ? AND device = ? AND owner_id = ?').all(site, device, owner).map((r) => [r.key, r]));
  }
  function observe(site, device, d, now = Date.now()) {
    if (!d || typeof d !== 'object') return;
    const limits = userLimits(site, device);
    if (!limits.size && !watching.has(`${site}/${device}`)) return;
    for (const [child, fields] of Object.entries(d)) {
      for (const [field, v] of Object.entries(fields || {})) {
        if (typeof v !== 'number') continue;
        values.set(`${site}/${device}/${child}.${field}`, { v, ts: now });
        const lim = limits.get(`${child}.${field}`);
        if (lim) judge(site, device, `${child}.${field}`, v, lim, now);
      }
    }
    if (values.size > 50_000) values.clear();
  }
  /** Vượt ngưỡng tự đặt → một cảnh báo; phải về trong ngưỡng (có vùng đệm) mới báo lại. */
  function judge(site, device, key, v, lim, now) {
    const id = `${site}/${device}/${key}`;
    const was = crossed.get(id) || null;
    const pad = (edge) => Math.abs(edge) * cfg.hysteresis;
    let level = lim.high != null && v > lim.high ? 'high' : lim.low != null && v < lim.low ? 'low' : null;
    if (!level && was === 'high' && lim.high != null && v > lim.high - pad(lim.high)) level = 'high';
    if (!level && was === 'low' && lim.low != null && v < lim.low + pad(lim.low)) level = 'low';
    if (level) crossed.set(id, level); else crossed.delete(id);
    if (!level || level === was) return;
    const [child, field] = [key.slice(0, key.indexOf('.')), key.slice(key.indexOf('.') + 1)];
    const dev = deviceOf(db, { site, gateway: device, childId: child });
    const f = dev?.fields?.find((x) => x.key === field);
    const reading = isOnOff(dev, f) ? `đang ${level === 'high' ? 'bật' : 'tắt'}`
      : `${Math.round(v * 1000) / 1000}${f?.unit ? ` ${f.unit}` : ''} (${level === 'high' ? `cao hơn ${lim.high}` : `thấp hơn ${lim.low}`})`;
    const text = `${dev?.name || child} · ${f?.lbl || field}: ${reading}`;
    const r = gatewayAlert(site, device, { key, level, text }, now, now);
    if (r && !r.error && !r.duplicate) tell(site, device, 'Cảnh báo ngưỡng', text);
  }

  /** Đầu vào bật / tắt (DI): giá trị 0–1 không đơn vị, hoặc tiếp điểm phản hồi của một đầu ra. */
  const isOnOff = (dev, f) => Boolean(f) && ((f.min === 0 && f.max === 1 && !f.unit) || Boolean(dev?.fields?.some((x) => x.fb === f.key)));

  /** Các số đo của một thiết bị con đặt được ngưỡng (không gồm đầu ra điều khiển, trạng thái bật/tắt, chữ). */
  const NUMERIC = new Set(['gauge', 'tank', 'line', 'bar', 'sparkline', 'ring', 'kpi']);
  function limitFields(site, device, child) {
    const dev = deviceOf(db, { site, gateway: device, childId: child });
    const own = userLimits(site, device);
    const levels = webSettings(site, device).data?.levels || {};
    return (dev?.fields || []).filter((f) => !f.writable && NUMERIC.has(GW_WIDGET_TO_KIND[f.widget] || f.widget)).map((f) => {
      const key = `${child}.${f.key}`;
      return { key, label: f.lbl || f.key, unit: f.unit || '', low: own.get(key)?.low ?? null, high: own.get(key)?.high ?? null, gwLow: f.low ?? null, gwHigh: f.high ?? null, level: levels[key] || 'urgent', onOff: isOnOff(dev, f) };
    });
  }
  /** Chủ đặt / bỏ ngưỡng của một số đo; đặt xong là loại đó được chọn gửi ở "Báo khi nào". */
  function setLimit(site, device, input, now = Date.now()) {
    const owner = ownerOf(site, device);
    if (!owner) return { error: 'gateway_unclaimed', status: 409 };
    if (cfg.secret.length < 16) return { error: 'alerting_disabled', status: 503 };
    const key = String(input?.key || '');
    const i = key.indexOf('.');
    const field = i < 1 ? null : limitFields(site, device, key.slice(0, i)).find((f) => f.key === key);
    if (!field) return { error: 'bad_key', status: 400 };
    const side = (x) => (x === null || x === undefined || String(x).trim() === '' ? null : Number(x));
    const low = side(input.low); const high = side(input.high);
    if ([low, high].some((x) => x !== null && !(Math.abs(x) < 1e12)) || (low !== null && high !== null && low >= high)) return { error: 'bad_value', status: 400 };
    // loại này còn được chọn gửi khi còn ngưỡng (tự đặt, hoặc ngưỡng khai sẵn trên gateway)
    const off = low === null && high === null && field.gwLow === null && field.gwHigh === null;
    if (low === null && high === null) db.prepare('DELETE FROM alert_limits WHERE site = ? AND device = ? AND key = ?').run(site, device, key);
    else {
      db.prepare(`INSERT INTO alert_limits (site, device, key, owner_id, low, high, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(site, device, key) DO UPDATE SET owner_id = excluded.owner_id, low = excluded.low, high = excluded.high, updated_at = excluded.updated_at`).run(site, device, key, owner, low, high, now);
    }
    crossed.delete(`${site}/${device}/${key}`);
    const old = webSettings(site, device).data;
    const data = old || { station: '', security: false, offline: true, offlineDelayMin: 5, keys: [] };
    const keys = data.keys.filter((k) => k !== key);
    const saved = saveWeb(site, device, { ...data, keys: off ? keys : [...keys, key], levels: { ...(data.levels || {}), ...(off ? {} : { [key]: input.level }) }, offlineLevel: data.offlineLevel, securityLevel: data.securityLevel }, now);
    return saved.error ? saved : { ok: true };
  }
  function limitsOf(site, device, key) {
    const i = key.indexOf('.');
    if (i < 1) return null;
    try {
      const f = deviceOf(db, { site, gateway: device, childId: key.slice(0, i) })?.fields?.find((x) => x.key === key.slice(i + 1)) || null;
      const own = userLimits(site, device).get(key);
      return own ? { ...f, ...(own.low != null ? { low: own.low } : {}), ...(own.high != null ? { high: own.high } : {}) } : f;
    } catch { return null; }
  }
  /** 'cleared' = đã về trong ngưỡng (có vùng đệm); 'active' = còn vượt; 'unknown' = không đủ dữ liệu (coi như còn). */
  function condition(ev) {
    if (ev.source !== 'gateway' || ev.key === 'test' || ev.key.startsWith('sec.')) return 'unknown';
    const last = values.get(`${ev.site}/${ev.device}/${ev.key}`);
    const lim = limitsOf(ev.site, ev.device, ev.key);
    const edge = ev.level === 'low' ? lim?.low : lim?.high;
    if (!last || last.ts < ev.created_at || !Number.isFinite(edge)) return 'unknown';
    const pad = Math.abs(edge) * cfg.hysteresis;
    return (ev.level === 'low' ? last.v >= edge + pad : last.v <= edge - pad) ? 'cleared' : 'active';
  }

  const snoozed = (site, device, now) => (db.prepare('SELECT snooze_until AS u FROM alert_web WHERE site = ? AND device = ?').get(site, device)?.u || 0) > now;

  function addJob(eventId, recipient, channel, attempt, dueAt, now) {
    db.prepare("INSERT INTO alert_jobs (event_id, recipient, channel, attempt, due_at, state, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)").run(eventId, recipient, channel, attempt, dueAt, now);
  }

  function closeEvent(id, state, reason, now) {
    db.prepare("UPDATE alert_jobs SET state = 'cancelled', updated_at = ? WHERE event_id = ? AND state IN " + OPEN_JOBS).run(now, id);
    db.prepare("UPDATE alert_events SET state = ?, reason = ?, recipients_enc = NULL, closed_at = ? WHERE id = ? AND state = 'open'").run(state, reason, now, id);
  }
  /** Hết việc: cảnh báo thường thì đóng; cảnh báo khẩn hết lượt nhắc mà chưa ai nhận thì báo mọi người kiểm tra tại chỗ. */
  function closeIfIdle(id, now) {
    const nagging = Boolean(db.prepare(`SELECT 1 FROM alert_jobs WHERE event_id = ? AND state IN ${OPEN_JOBS}`).get(id));   // còn tin đang chờ gửi / nhắc
    const ev = db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(id);
    if (!ev) return;
    const tried = db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state IN ('done','failed') LIMIT 1").get(id);
    const once = ev.key === 'test' || isReminder(ev);
    if (nagging && (!tried || !ev.urgent || once)) return;
    if (!tried || once) { closeEvent(id, 'done', null, now); return; }
    if (condition(ev) === 'cleared') { closeEvent(id, 'done', 'recovered', now); return; }
    // cảnh báo thường (một tin): không đòi xác nhận
    if (!ev.urgent && freeTo(unseal(cfg, ev.recipients_enc) || [], channels(ev.site, ev.device)).length) {
      closeEvent(id, 'done', null, now);
      if (!db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state = 'done' LIMIT 1").get(id)) tell(ev.site, ev.device, '⚠ Không gửi được cảnh báo', `${ev.station}: ${typeText(ev)}. Mở app để xem.`);
      return;
    }
    if (nagging) return;
    closeEvent(id, 'done', 'unconfirmed', now);
    tell(ev.site, ev.device, '🔴 Không ai xác nhận cảnh báo', `${ev.station}: ${typeText(ev)}. Đã nhắc hết lượt — hãy kiểm tra tại chỗ.`);
  }

  /** @returns {{ok:true,id:number,state:string,reason?:string,duplicate?:boolean}|{error:string,status:number}} */
  function createEvent({ site, device, eventId, source = 'gateway', key, level = 'high', text = '', station = '', ts, delayMs, grade, auto = false }, now = Date.now()) {
    if (!enabled()) return { error: 'alerting_disabled', status: 503 };
    if (!ownerOf(site, device)) return { error: 'gateway_unclaimed', status: 409 };
    const list = audience(site, device);
    const id = String(eventId || '').slice(0, 64);
    const k = String(key || '').replace(/[^\w.\-/]/g, '').slice(0, 80);
    const body = String(text || '').trim().slice(0, 300);
    if (!id || !k) return { error: 'bad_request', status: 400 };
    const same = db.prepare('SELECT id, state FROM alert_events WHERE site = ? AND device = ? AND event_id = ?').get(site, device, id);
    if (same) return { ok: true, id: same.id, state: same.state, duplicate: true };
    const lv = level === 'low' ? 'low' : 'high';
    if (k !== 'test') {
      const recent = db.prepare("SELECT id, state FROM alert_events WHERE site = ? AND device = ? AND key = ? AND level = ? AND created_at > ? AND state NOT IN ('cancelled','suppressed') ORDER BY id DESC").get(site, device, k, lv, now - cfg.cooldownMs);
      if (recent) return { ok: true, id: recent.id, state: recent.state, duplicate: true };
    }
    const stale = Number.isFinite(Number(ts)) && Number(ts) > 0 && now - Number(ts) > STALE_MS;
    const rank = GRADES.includes(grade) ? grade : gradeOf(site, device, k, source);
    const hot = rank === 'urgent';
    const free = freeTo(list, channels(site, device));
    // auto = server tự báo (chủ chưa chọn loại này): không có kênh nào thì chỉ còn web push
    const reason = stale ? 'stale' : k !== 'test' && snoozed(site, device, now) ? 'snoozed' : rank === 'light' || (auto && !free.length) ? 'push_only' : !list.length ? 'no_recipient' : !free.length ? 'no_channel' : null;
    // cảnh báo ngưỡng: chờ một lúc để bỏ báo giả do cảm biến chập chờn
    const wait = Number.isFinite(delayMs) ? delayMs : source === 'gateway' && k !== 'test' && !k.startsWith('sec.') ? cfg.confirmMs : 0;
    if (!reason && source === 'gateway') watching.add(`${site}/${device}`);
    return db.transaction(() => {
      const row = db.prepare(`INSERT INTO alert_events (site, device, event_id, source, key, level, text, station, created_at, state, reason, recipients_enc, closed_at, urgent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(site, device, id, source, k, lv, body, cleanText(station) || device, now, reason ? 'suppressed' : 'open', reason, reason ? null : seal(cfg, list), reason ? now : null, hot ? 1 : 0);
      const eid = Number(row.lastInsertRowid);
      if (!reason) {
        for (const [i, channel] of free) addJob(eid, i, channel, 1, now + wait, now);
      }
      return { ok: true, id: eid, state: reason ? 'suppressed' : 'open', ...(reason ? { reason } : {}) };
    })();
  }

  /** Rất nhiều gateway (cả số lượng lẫn TỶ LỆ) rớt cùng lúc: nghi lỗi máy chủ / mạng → gửi một tin, không nhắc dồn. */
  function massOutage(ev) {
    if (ev.source !== 'status' || ev.key !== 'offline' || cfg.massOffline <= 0) return false;
    const n = db.prepare("SELECT COUNT(DISTINCT site || '/' || device) AS n FROM alert_events WHERE source = 'status' AND key = 'offline' AND state != 'cancelled' AND created_at BETWEEN ? AND ?")
      .get(ev.created_at - MASS_WINDOW_MS, ev.created_at + MASS_WINDOW_MS).n;
    const total = db.prepare('SELECT COUNT(*) AS n FROM alert_fallback').get().n;
    return n >= cfg.massOffline && n >= total * cfg.massRatio;
  }

  async function runJob(job, now) {
    const ev = db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(job.event_id);
    if (!ev) { db.prepare("UPDATE alert_jobs SET state = 'cancelled', updated_at = ? WHERE id = ?").run(now, job.id); return; }
    // giá trị đã về bình thường trong lúc chờ → không làm phiền nữa
    if (condition(ev) === 'cleared') {
      const sent = db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state != 'queued'").get(ev.id);
      closeEvent(ev.id, sent ? 'done' : 'cancelled', 'recovered', now);
      return;
    }
    await runFree(job, ev, now);
  }

  /**
   * Cảnh báo khẩn: xếp tin (Telegram / Bark / app Android) kế tiếp cho người CÓ QUYỀN "Đã nhận" (người chỉ xem nhận một tin, vì họ không dừng được).
   * Dừng khi sự kiện đóng (đã nhận, sự cố hết, tạm tắt) hoặc đủ ALERT_TELEGRAM_TIMES tin. Mất kết nối diện rộng thì không dồn.
   */
  function nagFree(job, ev, now) {
    if (!ev.urgent || ev.key === 'test' || isReminder(ev) || job.attempt >= cfg.tgTimes || massOutage(ev)) return;
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    if (!who || !mayAck(who.u, ev.site, ev.device)) return;
    // qua 5 tin chưa ai nhận: báo đẩy một lần cho mọi người của gateway (cả người chưa liên kết Telegram)
    if (job.attempt === 5 && !db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND channel IN ('telegram','bark','android') AND attempt = 6").get(ev.id)) tell(ev.site, ev.device, '⚠ Chưa ai xác nhận cảnh báo', `${ev.station}: ${typeText(ev)}. Mở app để bấm "Đã nhận".`);
    addJob(ev.id, job.recipient, job.channel, job.attempt + 1, now + cfg.tgEveryMs, now);
  }

  /** Gửi một tin; cảnh báo khẩn nhắc dồn. Telegram kèm nút "Đã nhận", Bark đổ chuông khẩn. */
  async function runFree(job, ev, now) {
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    const still = who && (who.auto ? hasAccount(who.u, ev.site, ev.device) : people.isRecipient(ev.site, ev.device, who.u));   // rời / bị bỏ giữa chừng thì thôi
    const isBark = job.channel === 'bark';
    const to = !still ? null : isBark ? barks.keyOf(who.u) : job.channel === 'android' ? droid.pushOf(who.u) : tg.chatOf(who.u);
    const finish = (state, result) => {
      // app Android có thể báo "đã đổ chuông" trước khi lời gọi đẩy trả về: giữ kết quả đó
      db.prepare("UPDATE alert_jobs SET state = ?, result = CASE WHEN result = 'delivered' THEN result ELSE ? END, updated_at = ? WHERE id = ? AND state IN ('queued','sending')").run(state, result, now, job.id);
      closeIfIdle(ev.id, now);
    };
    const on = channels(ev.site, ev.device)[job.channel];
    if (!on || !to) { finish('skipped', on ? 'recipient_gone' : 'channel_off'); return; }
    db.prepare("UPDATE alert_jobs SET state = 'sending', provider = ?, updated_at = ? WHERE id = ?").run(job.channel, now, job.id);
    const m = messages(ev);
    const grade = ev.urgent === 0 ? 'normal' : 'urgent';
    const title = ev.source === 'status' && ev.key === 'online' ? '✅ Đã kết nối lại' : pushTitle(grade, ev.key === 'test' ? 'GỬI THỬ' : '');
    const lines = [job.attempt > 1 ? `Nhắc lần ${job.attempt}/${cfg.tgTimes}: chưa ai bấm "Đã nhận"` : '', `Trạm: ${stationName(m.station)}`, `Sự cố: ${m.type}`, m.fields.chitiet ? `Chi tiết: ${m.fields.chitiet}` : '', `Thời gian: ${m.fields.gio}`];
    const canAck = Boolean(ev.urgent) && mayAck(who.u, ev.site, ev.device);
    // token riêng cho lượt gửi, DB chỉ giữ hash. App Android cần token cả khi không có quyền nhận (để báo "đã đổ chuông"); quyền kiểm lại lúc bấm
    const token = job.channel === 'android' ? crypto.randomBytes(16).toString('base64url') : null;
    if (token) db.prepare('UPDATE alert_jobs SET token_hash = ? WHERE id = ?').run(sha256(token), job.id);
    const r = job.channel === 'android'
      ? await android.send(to, { type: 'alert', title, body: lines.filter(Boolean).join('\n'), urgent: ev.urgent ? '1' : '0', canAck: canAck ? '1' : '0', ref: token, url: `${cfg.publicUrl}${appLink('msg', ev.id)}`,
        // từng mục để app trình bày rõ trên màn chuông và danh sách tin
        event: String(ev.id), code: `CB${ev.id}`, attempt: String(job.attempt), station: m.station, gateway: gatewayLabel(ev.site, ev.device), fault: m.type, detail: appDetail(ev), time: m.fields.gio }, now)
      : isBark
      ? await bark.send(to, { title, body: [...lines, canAck ? 'Chạm để mở app và bấm "Đã nhận".' : ''].filter(Boolean).join('\n'), critical: Boolean(ev.urgent), group: `${ev.site}/${ev.device}`, url: `${cfg.publicUrl}${appLink('msg', ev.id)}` })
      : await telegram.send(to, [title, ...lines, `${cfg.publicUrl}${appLink('msg', ev.id)}`].filter(Boolean).join('\n'), canAck ? { reply_markup: { inline_keyboard: [[{ text: '✅ Đã nhận', callback_data: `ack:${ev.id}` }]] } } : {});
    if (r.gone) droid.unlink(who.u);   // app đã gỡ
    if (r.state !== 'accepted') log.error(`[alert] ${job.channel} job ${job.id}: ${r.state} ${r.error || ''}`);
    // bị chặn bot… thì thôi; quá nhịp (429) hay lỗi mạng thì tin sau vẫn đi. Có người bấm "Đã nhận" trong lúc gửi → không xếp thêm.
    if ((r.state !== 'rejected' || r.status === 429) && db.prepare("SELECT 1 FROM alert_jobs WHERE id = ? AND state = 'sending'").get(job.id)) nagFree(job, ev, now);
    finish(r.state === 'rejected' ? 'failed' : 'done', r.state === 'accepted' ? 'accepted' : r.error);
  }

  /** Chạy một việc nền, giữ chỗ trong hàng song song; lỗi của việc này không làm hỏng việc khác. */
  function track(job, work) {
    inflight.set(job.id, job.channel);
    return work().catch((e) => log.error(`[alert] job ${job.id}: ${e?.message || e}`)).finally(() => inflight.delete(job.id));
  }
  /**
   * Lấy thêm việc đến hạn cho các chỗ còn trống, cảnh báo khẩn trước.
   * Phần đầu của runJob (kiểm tra, ghi 'sending') chạy đồng bộ nên hai việc không bao giờ giành nhau.
   */
  function fill(now, seen, running) {
    for (const channel of FREE) {
      let free = cfg.parallel - [...inflight.values()].filter((c) => c === channel).length;
      if (free <= 0) continue;
      const due = db.prepare(`SELECT j.* FROM alert_jobs j LEFT JOIN alert_events e ON e.id = j.event_id
        WHERE j.state = 'queued' AND j.channel = ? AND j.due_at <= ? ORDER BY e.urgent DESC, j.due_at, j.id LIMIT ?`).all(channel, now, free + seen.size);
      for (const j of due) {
        if (free <= 0) break;
        // việc trước trong cùng lượt có thể đã đóng sự kiện
        if (seen.has(j.id) || inflight.has(j.id) || !db.prepare("SELECT 1 FROM alert_jobs WHERE id = ? AND state = 'queued'").get(j.id)) continue;
        seen.add(j.id);
        free -= 1;
        const p = track(j, () => runJob(j, now)).finally(() => running.delete(p));
        running.add(p);
      }
    }
  }

  /** Gọi định kỳ; các lượt được chạy chồng nhau, lượt sau lấp chỗ trống trong khi lượt trước còn chờ gửi. Xong khi việc lượt này mở đã xong. */
  async function tick(now = Date.now()) {
    refreshWatch();
    const seen = new Set();
    const running = new Set();
    fill(now, seen, running);
    while (running.size) {
      await Promise.race(running);
      fill(now, seen, running);
    }
  }

  /** Khởi động lại giữa lúc đang gửi: không biết đã gửi chưa → không gửi lại tin đó. */
  function recover(now = Date.now()) {
    refreshWatch();
    // việc của kênh không còn hỗ trợ: huỷ để sự kiện không treo
    const old = db.prepare(`SELECT DISTINCT event_id AS id FROM alert_jobs WHERE state IN ${OPEN_JOBS} AND channel NOT IN (${FREE_SQL})`).all();
    db.prepare(`UPDATE alert_jobs SET state = 'cancelled', updated_at = ? WHERE state IN ${OPEN_JOBS} AND channel NOT IN (${FREE_SQL})`).run(now);
    for (const e of old) closeIfIdle(e.id, now);
    for (const j of db.prepare("SELECT * FROM alert_jobs WHERE state = 'sending'").all()) {
      db.prepare("UPDATE alert_jobs SET state = 'done', result = 'unknown_restart' WHERE id = ?").run(j.id);
      const ev = db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(j.event_id);
      if (ev) nagFree(j, ev, now);   // không đứt chuỗi nhắc vì server khởi động lại
      closeIfIdle(j.event_id, now);
    }
  }

  /** Bật/tắt "dự phòng trên máy chủ" (tự báo khi mất kết nối). Tắt: on = false, hoặc recipients = [] (gateway bản cũ). */
  function setFallback(site, device, { on, recipients, station, offlineDelaySec } = {}, now = Date.now(), { whileOff = false } = {}) {
    if (on === false || (on !== true && Array.isArray(recipients) && !recipients.length)) {
      db.prepare('DELETE FROM alert_fallback WHERE site = ? AND device = ?').run(site, device);
      for (const e of db.prepare("SELECT id FROM alert_events WHERE site = ? AND device = ? AND source = 'status' AND state = 'open'").all(site, device)) closeEvent(e.id, 'cancelled', 'fallback_removed', now);
      return { ok: true, stored: 0 };
    }
    const owner = ownerOf(site, device);
    if (!owner) return { error: 'gateway_unclaimed', status: 409 };
    if (!whileOff && !enabled()) return { error: 'alerting_disabled', status: 503 };
    if (cfg.secret.length < 16) return { error: 'alerting_disabled', status: 503 };
    const delay = Math.min(3600, Math.max(60, num(offlineDelaySec, STATUS_DELAY.offline)));
    db.prepare(`INSERT INTO alert_fallback (site, device, owner_id, data_enc, last_status, updated_at) VALUES (?, ?, ?, ?, 'online', ?)
      ON CONFLICT(site, device) DO UPDATE SET owner_id = excluded.owner_id, data_enc = excluded.data_enc, last_status = 'online', updated_at = excluded.updated_at`)
      .run(site, device, owner, seal(cfg, { station: cleanText(station), delay }), now);
    return { ok: true, stored: people.recipients(site, device).length, offlineDelaySec: delay };
  }

  /**
   * Chủ chưa bật báo mất kết nối: có người đã liên kết một kênh thì vẫn theo dõi. Bắt đầu từ lúc thấy gateway
   * trực tuyến, nên gateway đã tắt từ trước không bị báo dồn.
   */
  function watchByDefault(site, device, text, now) {
    if ((!telegram && !bark && !android) || String(text).trim() !== 'online' || cfg.secret.length < 16) return;
    const owner = ownerOf(site, device);
    if (!owner || !accountUsers(site, device).some((a) => freeLinked(a.id))) return;
    db.prepare("INSERT OR IGNORE INTO alert_fallback (site, device, owner_id, data_enc, last_status, updated_at) VALUES (?, ?, ?, ?, 'online', ?)")
      .run(site, device, owner, seal(cfg, { station: cleanText(webSettings(site, device).data?.station || gatewayLabel(site, device)), delay: STATUS_DELAY.offline, auto: true }), now);
  }

  /** Trạng thái gateway từ MQTT (mqttIngest). Chỉ có tác dụng khi chủ đã bật dự phòng. */
  function onStatus(site, device, text, now = Date.now()) {
    const row = db.prepare('SELECT * FROM alert_fallback WHERE site = ? AND device = ?').get(site, device);
    if (!row) { watchByDefault(site, device, text, now); return; }
    if (ownerOf(site, device) !== row.owner_id) { setFallback(site, device, { on: false }, now); return; }   // đổi chủ / mất chủ
    const s = String(text).trim();
    if (s === row.last_status) return;
    db.prepare('UPDATE alert_fallback SET last_status = ? WHERE site = ? AND device = ?').run(s, site, device);
    if (s === 'offline') db.prepare('UPDATE alert_fallback SET updated_at = ? WHERE site = ? AND device = ?').run(now, site, device);   // mốc bắt đầu đợt mất kết nối
    const open = db.prepare("SELECT id, key FROM alert_events WHERE site = ? AND device = ? AND source = 'status' AND state = 'open'").all(site, device);
    if (s === 'online') {
      for (const e of open) {
        const sent = db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state != 'queued'").get(e.id);
        closeEvent(e.id, sent ? 'done' : 'cancelled', 'back_online', now);
      }
      if (row.last_status === 'offline') tellBack(site, device, row, now);   // SAU khi đóng, kẻo tin "đã kết nối lại" vừa tạo bị huỷ luôn
      return;
    }
    if (!(s in STATUS_DELAY)) return;
    const data = unseal(cfg, row.data_enc);
    if (!data) return;
    createEvent({ site, device, eventId: `st-${s}-${now}`, source: 'status', key: s, text: s, station: data.station, ...(data.auto ? { auto: true, grade: 'normal' } : {}), delayMs: (s === 'offline' ? data.delay : STATUS_DELAY[s]) * 1000 }, now);
  }

  /** Có kết nối trở lại: báo qua các kênh, CHỈ khi đợt mất kết nối này đã thực sự gửi tin "mất kết nối" đi. */
  function tellBack(site, device, row, now) {
    const sent = db.prepare(`SELECT 1 FROM alert_events e JOIN alert_jobs j ON j.event_id = e.id
      WHERE e.site = ? AND e.device = ? AND e.source = 'status' AND e.key = 'offline' AND e.created_at >= ? AND j.state IN ('done','sending') LIMIT 1`).get(site, device, row.updated_at);
    const data = sent && unseal(cfg, row.data_enc);
    if (!data) return;
    createEvent({ site, device, eventId: `st-online-${now}`, source: 'status', key: 'online', text: 'online', station: data.station, grade: 'normal', delayMs: 0, ...(data.auto ? { auto: true } : {}) }, now);
  }

  /** Trạm chủ đã bật báo mất kết nối mà vẫn chưa có lại: nhắc mỗi cfg.remindMs, tới khi có lại hoặc đang tạm tắt. */
  function remindOffline(now = Date.now()) {
    if (cfg.remindMs <= 0) return 0;
    let count = 0;
    for (const row of db.prepare("SELECT * FROM alert_fallback WHERE last_status = 'offline'").all()) {
      const data = unseal(cfg, row.data_enc);
      if (!data || data.auto || ownerOf(row.site, row.device) !== row.owner_id || snoozed(row.site, row.device, now)) continue;
      const last = db.prepare("SELECT state, created_at FROM alert_events WHERE site = ? AND device = ? AND source = 'status' AND key = 'offline' ORDER BY id DESC LIMIT 1").get(row.site, row.device);
      if (!last || last.state === 'open' || now - last.created_at < cfg.remindMs) continue;
      const r = createEvent({ site: row.site, device: row.device, eventId: `${REMIND}${now}`, source: 'status', key: 'offline', text: 'offline', station: data.station, delayMs: 0 }, now);
      if (r.error || r.duplicate) continue;
      count += 1;
      tell(row.site, row.device, '⚠ Trạm vẫn mất kết nối', `${data.station || gatewayLabel(row.site, row.device)}: chưa có lại, hãy kiểm tra tại chỗ.`);
    }
    return count;
  }

  /**
   * App Android định kỳ báo còn liên lạc được. Im quá cfg.silentMs (mất mạng, tắt máy, app bị hệ điều hành tắt) → báo một lần
   * cho chính người đó qua kênh khác và cho chủ các gateway họ đang nhận cảnh báo.
   */
  let judgingSince = null;
  async function checkSilentPhones(now = Date.now()) {
    if (cfg.silentMs <= 0 || !android) return 0;
    judgingSince ??= now;
    if (now - judgingSince < cfg.silentMs) return 0;   // server vừa chạy lại: chờ máy kịp báo, không kết luận vội
    const gone = droid.takeSilent(now, cfg.silentMs);
    const minutes = Math.round(cfg.silentMs / 60_000);
    for (const p of gone) {
      const mine = `Điện thoại ${p.phone} đã hơn ${minutes} phút không liên lạc được: có thể không đổ chuông. Kiểm tra mạng, pin rồi mở app.`;
      const theirs = `Máy nhận cảnh báo của "${p.username}" đã hơn ${minutes} phút không liên lạc được.`;
      const send = async (userId, body) => {
        const title = '⚠ Điện thoại nhận cảnh báo mất liên lạc';
        await tellUser(userId, title, body);
        const chat = telegram && tg.chatOf(userId);
        if (chat) await telegram.send(chat, `${title}\n${body}`);
        const key = bark && barks.keyOf(userId);
        if (key) await bark.send(key, { title, body, critical: false, group: 'phone', url: `${cfg.publicUrl}${appLink('set', 'acct', 'alerts')}` });
      };
      const owners = new Set();
      for (const g of db.prepare('SELECT site, device, claimed_by AS owner FROM hardware_devices WHERE claimed_by IS NOT NULL').all()) {
        if (g.owner !== p.userId && !owners.has(g.owner) && audience(g.site, g.device).some((a) => a.u === p.userId)) owners.add(g.owner);
      }
      try {
        await send(p.userId, mine);
        for (const owner of owners) await send(owner, theirs);
      } catch (e) { log.error('[alert] phone', e.message); }
    }
    return gone.length;
  }

  /** Người của gateway bấm "Đã nhận" trên app. */
  function ack(site, device, id, now = Date.now()) {
    if (!db.prepare("SELECT 1 FROM alert_events WHERE id = ? AND site = ? AND device = ? AND state = 'open'").get(id, site, device)) return { error: 'not_open', status: 409 };
    closeEvent(id, 'acked', 'app', now);
    return { ok: true };
  }

  /** "Tắt cảnh báo này" dưới cảm biến: ẩn cảnh báo của điểm đo đó cho tới khi có cảnh báo mới; cái còn mở thì tính là đã nhận. */
  function clear(site, device, id, now = Date.now()) {
    const ev = db.prepare('SELECT key FROM alert_events WHERE id = ? AND site = ? AND device = ?').get(id, site, device);
    if (!ev) return { error: 'not_found', status: 404 };
    const where = 'site = ? AND device = ? AND key = ? AND id <= ? AND cleared_at IS NULL';
    for (const r of db.prepare(`SELECT id FROM alert_events WHERE ${where} AND state = 'open'`).all(site, device, ev.key, id)) closeEvent(r.id, 'acked', 'app', now);
    db.prepare(`UPDATE alert_events SET cleared_at = ? WHERE ${where}`).run(now, site, device, ev.key, id);
    return { ok: true };
  }

  /** Bấm "Đã nhận" ngay trong Telegram: chỉ người nhận còn quyền xác nhận trên gateway đó. */
  function ackBy(userId, id, now = Date.now()) {
    const ev = db.prepare('SELECT site, device FROM alert_events WHERE id = ?').get(id);
    if (!ev || !mayAck(userId, ev.site, ev.device)) return { error: 'forbidden', status: 403 };
    const r = ack(ev.site, ev.device, id, now);
    if (r.ok) audit(db, 'alert_ack', { userId, detail: `${ev.site}/${ev.device} #${id} telegram` });
    return r;
  }

  /** Nút "Đã nhận" trên thông báo app Android. Token của bất kỳ lượt nào trong sự kiện còn mở đều dùng được; quyền kiểm lại lúc bấm. */
  function tokenAck(token, channel, now = Date.now()) {
    const job = db.prepare('SELECT * FROM alert_jobs WHERE token_hash = ? AND channel = ?').get(sha256(String(token)), channel);
    const ev = job && db.prepare('SELECT * FROM alert_events WHERE id = ?').get(job.event_id);
    if (!ev) return { error: 'not_found', status: 404 };
    if (ev.state !== 'open') return { error: 'not_open', status: 409 };
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    if (!who || !mayAck(who.u, ev.site, ev.device)) return { error: 'forbidden', status: 403 };
    const r = ack(ev.site, ev.device, ev.id, now);
    if (r.ok) audit(db, 'alert_ack', { userId: who.u, detail: `${ev.site}/${ev.device} #${ev.id} ${channel}` });
    return r;
  }
  /** App báo đã đổ chuông: ghi vào kết quả của lượt gửi. */
  function androidReceived(token, now = Date.now()) {
    const done = db.prepare("UPDATE alert_jobs SET result = 'delivered', updated_at = ? WHERE token_hash = ? AND channel = 'android'").run(now, sha256(String(token)));
    return done.changes ? { ok: true } : { error: 'not_found', status: 404 };
  }

  /** Tạm tắt cảnh báo (bảo trì). minutes = 0: bật lại. */
  function snooze(site, device, minutes, now = Date.now()) {
    const owner = ownerOf(site, device);
    if (!owner) return { error: 'gateway_unclaimed', status: 409 };
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 0 || m > 1440) return { error: 'bad_minutes', status: 400 };
    const until = m ? now + m * 60_000 : 0;
    db.prepare(`INSERT INTO alert_web (site, device, owner_id, snooze_until, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET owner_id = excluded.owner_id, snooze_until = excluded.snooze_until, updated_at = excluded.updated_at`).run(site, device, owner, until, now);
    if (m) for (const e of db.prepare("SELECT id FROM alert_events WHERE site = ? AND device = ? AND state = 'open' AND key != 'test'").all(site, device)) closeEvent(e.id, 'cancelled', 'snoozed', now);
    return { ok: true, snoozeUntil: until };
  }

  /* ---------- cài đặt trên điện thoại (mọi loại gateway) ---------- */
  function webSettings(site, device) {
    const row = db.prepare('SELECT * FROM alert_web WHERE site = ? AND device = ?').get(site, device);
    if (!row || row.owner_id !== ownerOf(site, device)) return { data: null, snoozeUntil: 0 };
    return { data: row.data_enc ? unseal(cfg, row.data_enc) : null, snoozeUntil: row.snooze_until };
  }

  const cleanKeys = (list) => (Array.isArray(list) ? list : []).map((k) => String(k).replace(/[^\w.\-]/g, '').slice(0, 80)).filter(Boolean).slice(0, 100);
  const cleanGrade = (g) => (GRADES.includes(g) ? g : 'urgent');
  const cleanLevels = (o) => Object.fromEntries(Object.entries(o).slice(0, 100).map(([k, g]) => [cleanKeys([k])[0], cleanGrade(g)]).filter(([k]) => k));

  /** Chủ chọn báo CÁI GÌ (người nhận quản ở alertPeople). Số nhập tay của bản cũ không còn được ghi lại. */
  function saveWeb(site, device, input, now = Date.now()) {
    const owner = ownerOf(site, device);
    if (!owner) return { error: 'gateway_unclaimed', status: 409 };
    if (cfg.secret.length < 16) return { error: 'alerting_disabled', status: 503 };
    const old = webSettings(site, device).data;
    const data = {
      station: cleanText(input?.station), security: input?.security === true, keys: cleanKeys(input?.keys),
      // không gửi levels (app cũ) → giữ phân loại đang lưu; chưa từng phân loại thì mọi cảnh báo là khẩn
      ...(input?.levels && typeof input.levels === 'object' ? { levels: cleanLevels(input.levels), offlineLevel: cleanGrade(input.offlineLevel), securityLevel: cleanGrade(input.securityLevel) }
        : old?.levels ? { levels: old.levels, offlineLevel: old.offlineLevel, securityLevel: old.securityLevel } : {}),
      offline: input?.offline === true, offlineDelayMin: Math.min(60, Math.max(1, num(input?.offlineDelayMin, 5))),
    };
    db.prepare(`INSERT INTO alert_web (site, device, owner_id, data_enc, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site, device) DO UPDATE SET snooze_until = CASE WHEN alert_web.owner_id = excluded.owner_id THEN alert_web.snooze_until ELSE 0 END,
        owner_id = excluded.owner_id, data_enc = excluded.data_enc, updated_at = excluded.updated_at`).run(site, device, owner, seal(cfg, data), now);
    if (data.offline) setFallback(site, device, { on: true, station: data.station, offlineDelaySec: data.offlineDelayMin * 60 }, now, { whileOff: true });
    else if (old?.offline) setFallback(site, device, { on: false }, now);
    return { ok: true, stored: people.recipients(site, device).length, sending: enabled() };
  }

  /** Cảnh báo gateway gửi qua MQTT (board, GatewayApp, gateway mua sẵn): gửi theo cài đặt trên điện thoại. */
  function gatewayAlert(site, device, alert, ts, now = Date.now()) {
    const { data } = webSettings(site, device);
    // cảnh báo chủ chọn → theo mức đã cài; còn lại vẫn tới người có gateway một tin thường, không nhắc lại
    const chosen = Boolean(data) && (alert.key.startsWith('sec.') ? data.security === true : data.keys.includes(alert.key));
    if (!chosen && !ownerOf(site, device)) return null;
    const r = createEvent({ site, device, eventId: `w-${alert.key}-${alert.level}-${Number(ts) || now}`.slice(0, 64), key: alert.key, level: alert.level, text: alert.text, station: data?.station || gatewayLabel(site, device), ts, ...(chosen ? {} : { auto: true, grade: 'normal' }) }, now);
    return chosen || !r.error ? r : null;
  }

  /** Xoá dữ liệu của gateway đã đổi chủ + lịch sử quá hạn. */
  function purge(now = Date.now()) {
    people.purge(now);
    shares();
    for (const r of db.prepare('SELECT site, device, owner_id FROM alert_limits').all()) if (ownerOf(r.site, r.device) !== r.owner_id) db.prepare('DELETE FROM alert_limits WHERE site = ? AND device = ?').run(r.site, r.device);
    for (const r of db.prepare('SELECT site, device, owner_id FROM alert_web').all()) if (ownerOf(r.site, r.device) !== r.owner_id) db.prepare('DELETE FROM alert_web WHERE site = ? AND device = ?').run(r.site, r.device);
    for (const r of db.prepare('SELECT site, device, owner_id FROM alert_fallback').all()) if (ownerOf(r.site, r.device) !== r.owner_id) setFallback(r.site, r.device, { on: false }, now);
    const keep = now - num(env.AUDIT_RETENTION_DAYS, 365) * 86_400_000;
    db.prepare("DELETE FROM alert_jobs WHERE event_id IN (SELECT id FROM alert_events WHERE created_at < ? AND state != 'open')").run(keep);
    db.prepare("DELETE FROM alert_events WHERE created_at < ? AND state != 'open'").run(keep);
    db.prepare('DELETE FROM alert_sends WHERE ts < ?').run(now - 2 * 86_400_000);
  }

  /** Dự phòng mất kết nối do chủ / gateway bật (không tính theo dõi mặc định). */
  const ownerFallback = (site, device) => {
    const row = db.prepare('SELECT data_enc FROM alert_fallback WHERE site = ? AND device = ?').get(site, device);
    return Boolean(row) && !unseal(cfg, row.data_enc)?.auto;
  };

  /** Cho gateway hiển thị: kênh nào bật, ai nhận (tên tài khoản, không có số) + vài sự kiện gần nhất. */
  function info(site, device) {
    const events = db.prepare('SELECT id, key, level, text, created_at AS at, state, reason, round FROM alert_events WHERE site = ? AND device = ? ORDER BY id DESC LIMIT 10').all(site, device)
      .map((e) => ({ ...e, results: db.prepare(`SELECT recipient, channel, attempt, state, result FROM alert_jobs j WHERE event_id = ?
        AND id = (SELECT MAX(id) FROM alert_jobs WHERE event_id = j.event_id AND recipient = j.recipient AND channel = j.channel) ORDER BY id`).all(e.id) }));
    const c = channels(site, device);
    // voice luôn false: GatewayApp bản đã phát hành còn đọc trường này (thiếu thì lỗi)
    const listed = people.list(site, device).map(({ username, state }) => ({ username, state, voice: false, verified: true }));
    return { ok: true, people: listed, enabled: enabled(), telegram: Boolean(c.telegram), bark: Boolean(c.bark), android: Boolean(c.android), fallback: ownerFallback(site, device), events };
  }

  /** Cho chủ trên webapp: từng kênh (chủ bật?, máy chủ có đang phục vụ?). */
  const channelList = (mine) => {
    const sys = services.switches();
    const have = { telegram: Boolean(telegram), bark: Boolean(bark), android: Boolean(android) };
    return { list: SERVICES.map((id) => ({ id, on: mine[id], available: have[id] && sys[id] })) };
  };
  const serviceView = (site, device) => channelList(services.prefs(site, device));
  const userServiceView = (userId) => channelList(services.userPrefs(userId));

  return { refreshShares: shares, audience, mayAck, cfg, services, serviceView, userServiceView, enabled, gradeOf, createEvent, tick, recover, setFallback, onStatus, remindOffline, checkSilentPhones, purge, info, observe, ack, clear, snooze, webSettings, saveWeb, gatewayAlert, userLimits, limitFields, setLimit, people, telegram: tg, bark: barks, android: droid, tokenAck, androidReceived };
}

/* ---------- server ---------- */
let active = null;
/** Gọi từ mqttIngest cho mọi bản tin status; chưa gắn dịch vụ (test khác) thì bỏ qua. */
export function alertOnStatus(site, device, text, now) {
  try { active?.onStatus(site, device, text, now); } catch (e) { console.error('[alert] status', e.message); }
}

/** Mức của một cảnh báo (để web push dùng đúng tiêu đề chuẩn). */
export function alertGrade(site, device, key) {
  try { return active?.gradeOf(site, device, key) || 'normal'; } catch { return 'normal'; }
}

export function alertObserve(site, device, d, now) {
  try { active?.observe(site, device, d, now); } catch (e) { console.error('[alert] observe', e.message); }
}
export function alertOnGatewayAlert(site, device, alert, raw, now) {
  try {
    let ts; try { ts = JSON.parse(raw).ts; } catch { /* không có giờ gốc */ }
    return active?.gatewayAlert(site, device, alert, ts, now)?.id || 0;   // mã tin trong lịch sử, cho đường link của web push
  } catch (e) { console.error('[alert] gateway', e.message); return 0; }
}

/**
 * Route gateway (ký bằng khoá máy): body { site, device, pubkey, ts, sig, payload }, payload = CHUỖI JSON;
 * kind ký = "alert-<op>-<sha256 hex của payload>" nên chữ ký gắn với đúng nội dung (người nhận, sự kiện).
 */
export function mountAlertCalls(app, { db, requireAuth = null, service = createAlertService(db), start = true } = {}) {
  active = service;
  if (requireAuth) mountAlertWeb(app, { db, requireAuth, service });
  if (start) setImmediate(() => { try { service.refreshShares(); } catch (e) { console.error('[alert] share', e.message); } });
  const limit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:gw-alert` });
  const reply = (res, r) => res.status(r.error ? r.status || 400 : 200).json(r);
  const route = (op, handle) => app.post(`/api/v1/gateway/alert/${op}`, limit, (req, res) => {
    const raw = typeof req.body?.payload === 'string' ? req.body.payload : '';
    const g = raw && raw.length <= 8192 ? gatewayAuth(db, req.body, `alert-${op}-${sha256(raw)}`) : null;
    if (!g) return reply(res, { error: 'not_allowed', status: 403 });
    let p;
    try { p = JSON.parse(raw); } catch { return reply(res, { error: 'bad_request', status: 400 }); }
    return reply(res, handle(g, p || {}, req));
  });

  route('send', (g, p, req) => {
    const r = service.createEvent({ ...g, eventId: p.eventId, key: p.k, level: p.lv, text: p.txt, station: p.station, ts: p.ts });
    if (r.ok && !r.duplicate) audit(db, 'alert_call', { ip: clientIp(req), detail: `${g.site}/${g.device} ${String(p.k || '').slice(0, 40)} → ${r.state}` });
    service.tick().catch((e) => console.error('[alert] tick', e.message));
    return r;
  });
  route('fallback', (g, p, req) => {
    const r = service.setFallback(g.site, g.device, p);
    if (r.ok) audit(db, 'alert_fallback', { ip: clientIp(req), detail: `${g.site}/${g.device}: báo mất kết nối ${r.offlineDelaySec ? 'bật' : 'tắt'}` });
    return r;
  });
  route('info', (g) => service.info(g.site, g.device));

  const limitApp = rateLimit({ windowMs: 60_000, max: 60, keyFn: (req) => `${clientIp(req)}:alert-android` });
  // app Android: không có phiên đăng nhập; xác thực bằng mã liên kết một lần, khoá thiết bị hoặc token của lượt gửi
  // gạch nối chứ không gạch chéo: "cb/android/ack" trùng route /api/alerts/:site/:device/ack (đòi đăng nhập)
  const android = (path, handle) => app.post(`/api/alerts/cb/android-${path}`, limitApp, async (req, res) => {
    const r = await handle(req.body || {});
    if (path === 'register' && r.ok) audit(db, 'alert_android_link', { userId: r.userId, detail: 'liên kết app Android' });
    const { userId: _user, status: _status, ...body } = r;
    res.status(r.error ? r.status : 200).json(body);
  });
  android('register', (b) => service.android.register(b));
  android('test', (b) => service.android.testByKey(b.key));
  android('refresh', (b) => service.android.refresh(b));
  android('unlink', (b) => service.android.unlinkByKey(b.key));
  android('received', (b) => service.androidReceived(b.ref));
  android('ack', (b) => service.tokenAck(b.ref, 'android'));

  if (start) {
    service.recover();
    service.telegram.startPolling();
    setInterval(() => service.tick().catch((e) => console.error('[alert] tick', e.message)), 2000).unref?.();
    setInterval(() => {
      try { service.remindOffline(); } catch (e) { console.error('[alert] remind', e.message); }
      service.checkSilentPhones().catch((e) => console.error('[alert] phone', e.message));
    }, 60_000).unref?.();
    setInterval(() => { try { service.purge(); } catch (e) { console.error('[alert] purge', e.message); } }, 3600_000).unref?.();
  }
  return service;
}
