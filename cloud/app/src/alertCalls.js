/**
 * CẢNH BÁO — docs/ALERT-CALL-SMS.md. Gửi qua kênh miễn phí: thông báo app, Telegram, Bark, app Android.
 *
 *  ĐÃ BỎ khỏi sản phẩm (05/12/2026): cảnh báo bằng cuộc gọi tự động / SMS / Zalo. Phần mã đó nằm im, chỉ chạy khi đặt
 *  ALERT_PAID_CHANNELS=on (bộ test dùng; production không đặt). SMS gửi MÃ XÁC NHẬN số / đăng nhập không thuộc cảnh báo.
 *
 *  NGƯỜI NHẬN nằm trên server (alertPeople.js): mỗi tài khoản chỉ khai số của chính mình + OTP, chủ gateway chỉ mời tài khoản.
 *  Gateway chỉ gửi SỰ KIỆN (HTTPS ký khoá máy); số điện thoại gateway cũ còn gửi kèm bị BỎ QUA. "Dự phòng trên máy chủ" chỉ còn
 *  là công tắc để server tự báo khi gateway MẤT KẾT NỐI.
 *
 *  Chống báo giả: cảnh báo ngưỡng chờ ALERT_CONFIRM_SEC rồi mới gửi; giá trị đã về bình thường (server xem telemetry sống) thì huỷ.
 *  Không ai xác nhận mà sự cố còn đó → nhắc lại (ALERT_ROUNDS vòng, cách ALERT_REPEAT_MIN) và báo đẩy cho mọi người của gateway.
 *  Cài đặt trên điện thoại (webapp, mọi loại gateway): alertWeb.js dùng bảng alert_web.
 *
 *  Hàng đợi nằm trong SQLite (khởi động lại không mất, không gọi đôi). Gọi lần lượt từng người: không xác nhận → gọi lại 1 lần
 *  → người kế tiếp. Bấm phím 1 = đã nhận. SMS gửi ngay cho mọi người chọn SMS.
 *  Việc của nhiều sự kiện gửi SONG SONG (ALERT_SEND_PARALLEL mỗi kênh): nhà cung cấp chậm không chặn cả hàng, SMS không chặn cuộc gọi.
 *
 *  Tin nhắn (kênh 'sms' trong DB): có Zalo ZNS thì gửi Zalo trước; Zalo từ chối hoặc báo không tới → SMS nhà mạng,
 *  cùng một việc nên chỉ trừ một điểm và tính một lượt hạn mức. Không rõ Zalo đã gửi chưa (timeout) → không gửi thêm SMS.
 *
 *  Ba mức (alertFormat.js): khẩn = gọi điện KÈM SMS; thường = chỉ SMS, không nhắc lại; nhẹ = chỉ web push (miễn phí,
 *  mqttIngest/pushAlerts đã gửi). Kênh SMS tắt: mức thường vẫn gọi như cũ.
 */
import crypto from 'node:crypto';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewayAuth } from './gatewayLogic.js';
import { loadProviders, otpVoiceProvider, stringeeTalk, zaloData, zaloOtpSender, zaloOtpResult } from './alertProviders.js';
import { charge, refund as refundCharge, billingSummary } from './billing.js';
import { pushToUser, pushToGatewayUsers } from './webPush.js';
import { deviceOf } from './gatewayConfig.js';
import { mountAlertWeb } from './alertWeb.js';
import { createAlertPeople, initAlertPeopleTables, MAX_RECIPIENTS, ALERT_CONSENT_VERSION } from './alertPeople.js';
import { GRADES, formatAlert, noAccent, pushTitle, stationName } from './alertFormat.js';
import { loadTelegram, initTelegramTables, createAlertTelegram } from './alertTelegram.js';
import { loadBark, initBarkTables, createAlertBark } from './alertBark.js';
import { loadAndroid, initAndroidTables, createAlertAndroid } from './alertAndroid.js';
import { initShareTables, isShared, refreshShares } from './gatewayShares.js';
import { initServiceTables, createAlertServices, SERVICES, VIP_SERVICES } from './alertServices.js';

export { noAccent, MAX_RECIPIENTS, ALERT_CONSENT_VERSION };

const STALE_MS = 15 * 60_000;           // sự kiện cũ hơn (gửi bù) → chỉ ghi, không gọi
const ANSWER_WAIT_MS = 180_000;         // chờ callback của cuộc gọi
const RETRY_MS = 120_000;
const NEXT_MS = 10_000;
const ZALO_WAIT_MS = 180_000;           // chờ Zalo báo kết quả trước khi coi tin là đã gửi (còn kịp chuyển SMS)
const MASS_WINDOW_MS = 120_000;
const STATUS_DELAY = { offline: 300, plc_fault: 120, fault: 120 };   // giây
const OPEN_JOBS = "('queued','sending','waiting')";
const FREE = ['telegram', 'bark', 'android'];   // kênh miễn phí: không trừ điểm, cảnh báo khẩn được nhắc dồn

const num = (v, d) => (Number.isFinite(Number(v)) && String(v ?? '') !== '' ? Number(v) : d);
export function alertConfig(env = process.env) {
  return {
    cooldownMs: num(env.ALERT_COOLDOWN_MIN, 30) * 60_000,
    phoneHour: { voice: num(env.ALERT_PHONE_VOICE_PER_HOUR, 4), sms: num(env.ALERT_PHONE_SMS_PER_HOUR, 10) },
    gatewayDay: { voice: num(env.ALERT_GATEWAY_VOICE_PER_DAY, 20), sms: num(env.ALERT_GATEWAY_SMS_PER_DAY, 20) },
    totalDay: num(env.ALERT_TOTAL_PER_DAY, 200),
    massOffline: num(env.ALERT_MASS_OFFLINE, 5),
    massRatio: num(env.ALERT_MASS_RATIO_PCT, 60) / 100,
    confirmMs: num(env.ALERT_CONFIRM_SEC, 60) * 1000,
    rounds: Math.max(1, num(env.ALERT_ROUNDS, 3)),
    voiceChannels: Math.max(0, num(env.ALERT_VOICE_CHANNELS, 0)),   // số cuộc gọi đồng thời nhà cung cấp cho phép; 0 = không giới hạn
    parallel: Math.min(100, Math.max(1, Math.floor(num(env.ALERT_SEND_PARALLEL, 8)))),   // số yêu cầu gửi đang bay, tính riêng cuộc gọi và tin nhắn
    repeatMs: num(env.ALERT_REPEAT_MIN, 10) * 60_000,
    tgEveryMs: Math.max(30, num(env.ALERT_TELEGRAM_REPEAT_SEC, 60)) * 1000,   // Telegram miễn phí nên nhắc dồn, nhịp riêng
    tgTimes: Math.min(60, Math.max(1, Math.floor(num(env.ALERT_TELEGRAM_TIMES, 15)))),   // tổng số tin mỗi người, 1 = không nhắc
    hysteresis: num(env.ALERT_HYSTERESIS_PCT, 2) / 100,
    gateways: String(env.ALERT_GATEWAYS || '').split(',').map((s) => s.trim()).filter(Boolean),   // "*" hoặc "site/device,…"
    paidChannels: env.ALERT_PAID_CHANNELS === 'on',   // gọi / SMS / Zalo cho cảnh báo: mặc định tắt hẳn
    publicUrl: String(env.ALERT_PUBLIC_URL || env.WEBAPP_PUBLIC_URL || 'https://plc.dieukhientudong.net').replace(/\/$/, ''),
    secret: String(env.ALERT_DATA_KEY || env.APP_JWT_SECRET || ''),
  };
}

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

/** Chữ do người dùng đặt trước khi đọc / nhắn: bỏ đường link, dãy số dài, ký tự lạ. */
export function cleanText(s, max = 40) {
  return String(s ?? '').replace(/(https?:\/\/|www\.)\S*/gi, ' ').replace(/\d{7,}/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N} .,:()%/_-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Chi tiết cho app Android: giữ nguyên ký hiệu đo (°C, <, =…) và dài hơn tin nhắn; vẫn bỏ đường dẫn, ký tự điều khiển. */
const appDetail = (ev) => (ev.key === 'test' ? '' : String(ev.text ?? '').replace(/(https?:\/\/|www\.)\S*/gi, ' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 300));

function typeText(ev) {
  if (ev.key.startsWith('sec.')) return 'cảnh báo bảo mật';
  if (ev.source === 'status') return ev.key === 'offline' ? 'mất kết nối' : ev.key === 'plc_fault' ? 'lỗi kết nối PLC' : 'gateway báo lỗi';
  if (ev.key === 'test') return 'gửi thử';
  return ev.level === 'low' ? 'giá trị xuống dưới ngưỡng thấp' : 'giá trị vượt ngưỡng cao';
}

export function messages(ev, env = process.env, { sms = false } = {}) {
  const station = ev.station || ev.device;
  const type = typeText(ev);
  const detail = ev.source === 'gateway' && ev.key !== 'test' ? cleanText(ev.text, 100) : '';
  const out = formatAlert({ station, type, detail, grade: ev.urgent === 0 ? 'normal' : 'urgent', at: ev.created_at, code: `CB${ev.id || 0}`, test: ev.key === 'test' }, { smsTemplate: env.ALERT_SMS_TEMPLATE || '', withSms: sms });
  return { station, type, ...out };
}

/**
 * Kết quả cuộc gọi của eSMS (callback hoặc hỏi lại). SendStatus: 2 chờ gọi · 7 chờ báo cáo · 5 xong; SentResult 0 = gọi không được.
 * SentResult chỉ có nghĩa khi đã xong: lúc còn chờ eSMS cũng trả 0.
 */
export function voiceOutcome(q = {}) {
  const status = String(q.CallStatus || '');
  const done = String(q.SendStatus ?? '') === '5';
  const sent = String(q.SentResult ?? '');
  const answered = /answered/i.test(status) && !/no[ _]?answer/i.test(status);
  return {
    key: String(q.Ivr || ''),
    final: Boolean(status) || done,
    failed: done && sent === '0' && !answered,
    result: status || (done ? (sent === '0' ? 'send_failed' : sent === '1' ? 'answered' : 'ended') : ''),
  };
}

/* ---------- dịch vụ ---------- */
export function createAlertService(db, { env = process.env, providers = loadProviders(env), telegram = loadTelegram(env), bark = loadBark(env), android = loadAndroid(env), log = console, notify = null, shares = () => refreshShares(db) } = {}) {
  initShareTables(db);
  const cfg = alertConfig(env);
  const inflight = new Map();   // id việc -> kênh: đang chờ nhà cung cấp trả lời
  /** Kênh tin nhắn: Zalo nếu bật, không thì SMS nhà mạng. */
  const textChannel = () => providers.zalo || providers.sms;
  /** Đường gửi mã xác nhận số: Zalo (hỏng thì SMS) hoặc SMS; hoặc cuộc gọi đọc mã (ALERT_OTP_CHANNEL=voice + ALERT_ESMS_OTP_VOICE_TEMPLATE). */
  const otpVoice = otpVoiceProvider(env);
  const services = createAlertServices(db);
  function otpSender() {
    const sys = services.switches();
    const sms = sys.sms ? providers.sms : null;
    const otpZalo = sys.zalo ? zaloOtpSender(env, sms) : null;
    const channel = env.ALERT_OTP_CHANNEL === 'voice' ? 'voice' : otpZalo ? 'zalo' : 'sms';
    const ownVoice = ['dryrun', 'stringee'].includes(providers.voice?.name);   // hai loại này tự đọc được chữ; eSMS cần kịch bản mã riêng
    const p = channel === 'zalo' ? otpZalo : channel === 'sms' ? sms : !sys.voice ? null : ownVoice ? providers.voice : otpVoice;
    if (!p) return null;
    return {
      channel,
      send: (phone, code, requestId) => {
        const spoken = code.split('').join(' ');
        const text = channel !== 'voice' ? String(env.ALERT_OTP_SMS_TEMPLATE || 'Ma xac nhan cua ban la {code}').replace('{code}', code) : `Mã xác nhận của bạn là ${spoken}.`;
        const actions = channel === 'voice' && p.name === 'stringee' ? [stringeeTalk(env, text, { loop: 2 })] : undefined;
        return p.send({ phone, text, code, requestId, actions, vars: {}, values: channel === 'voice' ? [spoken] : undefined }).catch((e) => ({ state: 'unknown', error: e?.name || 'error' }));
      },
    };
  }
  const people = createAlertPeople(db, {
    env, otp: otpSender,
    crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v), hmac: (label, v) => crypto.createHmac('sha256', dataKey(cfg, `people-${label}`)).update(v).digest('hex'), normalizePhone, secretOk: () => cfg.secret.length >= 16 },
  });

  const ownerOf = (site, device) => db.prepare('SELECT h.claimed_by AS id FROM hardware_devices h JOIN users u ON u.id = h.claimed_by AND u.disabled = 0 WHERE h.site = ? AND h.device = ?').get(site, device)?.id ?? null;
  const enabled = () => Boolean(cfg.secret.length >= 16 && ((cfg.paidChannels && (providers.voice || textChannel())) || telegram || bark || android));
  /* Telegram: kênh miễn phí GỬI THÊM cho người nhận đã liên kết, không thay cuộc gọi / tin nhắn */
  const tg = createAlertTelegram(db, { bot: telegram, people, consentVersion: ALERT_CONSENT_VERSION, log, ack: (userId, id, now) => ackBy(userId, id, now) });
  const barks = createAlertBark(db, { bark, crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v) }, consentVersion: ALERT_CONSENT_VERSION, secretOk: () => cfg.secret.length >= 16, openUrl: `${cfg.publicUrl}/#set` });
  const droid = createAlertAndroid(db, { android, crypt: { seal: (v) => seal(cfg, v), unseal: (v) => unseal(cfg, v) }, consentVersion: ALERT_CONSENT_VERSION, secretOk: () => cfg.secret.length >= 16, publicUrl: cfg.publicUrl });
  const freeLinked = (userId) => Boolean((telegram && tg.chatOf(userId)) || barks.keyOf(userId) || droid.pushOf(userId));
  /* NGƯỜI CÓ GATEWAY TRONG TÀI KHOẢN (chủ, thành viên, được chia sẻ): mặc định nhận MỌI cảnh báo qua kênh miễn phí. Gọi / SMS / Zalo vẫn chỉ theo lời mời + lựa chọn của chủ. */
  function accountUsers(site, device) {
    const base = 'SELECT u.id, u.username FROM users u WHERE u.disabled = 0 AND ((u.notify_site = ? AND u.notify_device = ?) OR u.id IN (SELECT claimed_by FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by IS NOT NULL)';
    try { return db.prepare(`${base} OR u.id IN (SELECT user_id FROM user_devices WHERE site = ? AND gateway_device = ?))`).all(site, device, site, device, site, device); } catch { return db.prepare(`${base})`).all(site, device, site, device); }
  }
  const hasAccount = (userId, site, device) => accountUsers(site, device).some((a) => a.id === userId);
  /** Người nhận chủ đã mời (đứng trước, giữ thứ tự gọi) + người có gateway đã liên kết Telegram / Bark. */
  function audience(site, device) {
    const list = people.recipients(site, device);
    if (!telegram && !bark && !android) return list;
    const have = new Set(list.map((r) => r.u));
    return [...list, ...accountUsers(site, device).filter((a) => !have.has(a.id) && freeLinked(a.id)).map((a) => ({ u: a.id, name: a.username, voice: false, sms: false, auto: true }))];
  }
  /** Xem + "Đã nhận": quyền theo lời mời, hoặc là người của gateway (không phải chỉ được chia sẻ). */
  const mayAck = (userId, site, device) => Boolean(people.rights(userId, site, device)?.ack) || (hasAccount(userId, site, device) && !isShared(db, userId, site, device));
  const gatewayLabel = (site, device) => { try { return db.prepare('SELECT name FROM gateway_names WHERE site = ? AND device = ?').get(site, device)?.name || device; } catch { return device; } };
  const tgTo = (list, c) => (c.telegram ? list.map((r, i) => (tg.chatOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const barkTo = (list, c) => (c.bark ? list.map((r, i) => (barks.keyOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const droidTo = (list, c) => (c.android ? list.map((r, i) => (droid.pushOf(r.u) ? i : -1)).filter((i) => i >= 0) : []);
  const freeTo = (list, c) => [...droidTo(list, c).map((i) => [i, 'android']), ...tgTo(list, c).map((i) => [i, 'telegram']), ...barkTo(list, c).map((i) => [i, 'bark'])];
  const smsTo = (list, c) => (c.text ? list.map((r, i) => (r.sms ? i : -1)).filter((i) => i >= 0) : []);

  /** Mức theo cài đặt của chủ trên điện thoại; chưa phân loại (không có cài đặt / cài đặt cũ) → khẩn, không bỏ cuộc gọi. */
  function gradeOf(site, device, key, source = 'gateway') {
    if (key === 'test') return 'urgent';
    const data = webSettings(site, device).data;
    if (!data?.levels) return 'urgent';
    const g = source === 'status' ? data.offlineLevel : key.startsWith('sec.') ? data.securityLevel : data.levels[key];
    return GRADES.includes(g) ? g : 'urgent';
  }
  /** Chi phí do số điểm của chủ gateway chặn; ALERT_GATEWAYS (tuỳ chọn) còn giới hạn thêm khi đang chạy thử. */
  function allowed(site, device) {
    if (!cfg.paidChannels) return false;
    return !cfg.gateways.length || cfg.gateways.includes('*') || cfg.gateways.includes(`${site}/${device}`);
  }
  /** Kênh chạy được trên gateway lúc này: nhà cung cấp đã cấu hình + công tắc quản trị + chủ bật (kênh trả phí: chủ có VIP). */
  function channels(site, device, now = Date.now()) {
    const on = services.active(site, device, now);
    const paid = allowed(site, device);   // ALERT_GATEWAYS chỉ giới hạn kênh tốn tiền
    const voice = paid && on.voice ? providers.voice : null;
    const zalo = (paid && on.zalo && providers.zalo) || null;
    const sms = (paid && on.sms && providers.sms) || null;
    return { voice, zalo, sms, text: zalo || sms, telegram: on.telegram ? telegram : null, bark: on.bark ? bark : null, android: on.android ? android : null };
  }
  const reachable = (site, device) => allowed(site, device) || Boolean(telegram || bark || android);
  const jobRef = (job) => `alert-job-${job.id}`;
  /** Báo chủ gateway qua thông báo đẩy khi hết hoặc sắp hết điểm (mỗi 6 giờ một lần). */
  const warned = new Map();
  function warnPoints(userId, now) {
    const s = billingSummary(db, userId);
    if (s.points > s.lowPoints) return;
    const key = `${userId}/${s.points < 1 ? 'empty' : 'low'}`;
    if (now - (warned.get(key) || 0) < 6 * 3_600_000) return;
    warned.set(key, now);
    const b = s.points < 1 ? 'Hết điểm: cảnh báo KHÔNG còn được gọi / nhắn. Nạp thêm điểm để dùng tiếp.' : `Còn ${s.points} điểm gọi / nhắn.`;
    pushToUser(db, userId, { t: '⚠ Điểm SMS / gọi', b, tag: 'billing', url: '/#set' }).catch((e) => log.error('[alert] push', e.message));
  }

  /** Báo đẩy cho mọi người của gateway. */
  const tell = notify || ((site, device, title, body) => pushToGatewayUsers(db, site, device, { t: title, b: body, tag: `${site}/${device}/alert-call`, url: '/#set' }).catch((e) => log.error('[alert] push', e.message)));

  /* giá trị sống mới nhất của các gateway đang có cảnh báo mở: biết sự cố còn hay đã hết */
  const values = new Map();   // "site/device/child.field" -> { v, ts }
  const watching = new Set();
  const refreshWatch = () => { watching.clear(); for (const r of db.prepare("SELECT DISTINCT site, device FROM alert_events WHERE state = 'open' AND source = 'gateway'").all()) watching.add(`${r.site}/${r.device}`); };
  function observe(site, device, d, now = Date.now()) {
    if (!watching.has(`${site}/${device}`) || !d || typeof d !== 'object') return;
    for (const [child, fields] of Object.entries(d)) {
      for (const [field, v] of Object.entries(fields || {})) if (typeof v === 'number') values.set(`${site}/${device}/${child}.${field}`, { v, ts: now });
    }
    if (values.size > 50_000) values.clear();
  }
  function limitsOf(site, device, key) {
    const i = key.indexOf('.');
    if (i < 1) return null;
    try { return deviceOf(db, { site, gateway: device, childId: key.slice(0, i) })?.fields?.find((f) => f.key === key.slice(i + 1)) || null; } catch { return null; }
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
    // SMS thay cho tin Zalo hỏng còn chưa kịp gửi → hoàn điểm đã trừ
    for (const j of db.prepare("SELECT id FROM alert_jobs WHERE event_id = ? AND state = 'queued' AND result = 'zalo_failed'").all(id)) refundCharge(db, jobRef(j), now);
    db.prepare("UPDATE alert_jobs SET state = 'cancelled', updated_at = ? WHERE event_id = ? AND state IN " + OPEN_JOBS).run(now, id);
    db.prepare("UPDATE alert_events SET state = ?, reason = ?, recipients_enc = NULL, closed_at = ? WHERE id = ? AND state = 'open'").run(state, reason, now, id);
  }
  /** Hết việc: chưa ai xác nhận mà sự cố còn đó → nhắc lại vòng nữa; hết vòng thì đóng và báo mọi người. */
  function closeIfIdle(id, now) {
    const open = db.prepare(`SELECT channel FROM alert_jobs WHERE event_id = ? AND state IN ${OPEN_JOBS}`).all(id);
    if (open.some((j) => !FREE.includes(j.channel))) return;
    const nagging = open.length > 0;   // còn tin miễn phí nhắc dồn: không được đóng, nhưng vòng gọi / SMS vẫn chạy theo nhịp riêng
    const ev = db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(id);
    if (!ev) return;
    const tried = db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state IN ('done','failed') LIMIT 1").get(id);
    if (nagging && (!tried || !ev.urgent || ev.key === 'test')) return;
    if (!tried || ev.key === 'test') { closeEvent(id, 'done', null, now); return; }
    if (condition(ev) === 'cleared') { closeEvent(id, 'done', 'recovered', now); return; }
    const list = unseal(cfg, ev.recipients_enc) || [];
    const c = channels(ev.site, ev.device, now);
    const voice = c.voice ? list.findIndex((r) => r.voice) : -1;
    const sms = smsTo(list, c);
    // cảnh báo thường (đã nhắn, không gọi): không đòi xác nhận, không nhắc lại
    if (!ev.urgent && (c.text || (voice < 0 && !sms.length && freeTo(list, c).length))) {
      closeEvent(id, 'done', null, now);
      if (!db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state = 'done' LIMIT 1").get(id)) tell(ev.site, ev.device, '⚠ Không nhắn được cảnh báo', `${ev.station}: ${typeText(ev)}. Mở app để xem.`);
      return;
    }
    // chỉ có SMS (không có phím xác nhận): nhắc lại SMS; có cuộc gọi: chỉ gọi lại
    if (ev.round < cfg.rounds && (voice >= 0 || sms.length)) {
      db.prepare('UPDATE alert_events SET round = round + 1 WHERE id = ?').run(id);
      if (voice >= 0) addJob(id, voice, 'voice', 1, now + cfg.repeatMs, now);
      else for (const i of sms) addJob(id, i, 'sms', ev.round + 1, now + cfg.repeatMs, now);
      tell(ev.site, ev.device, '⚠ Chưa ai xác nhận cảnh báo', `${ev.station}: ${typeText(ev)}. Sẽ nhắc lại sau ${Math.round(cfg.repeatMs / 60000)} phút. Mở app để bấm "Đã nhận".`);
      return;
    }
    if (nagging) return;
    closeEvent(id, 'done', 'unconfirmed', now);
    tell(ev.site, ev.device, '🔴 Không ai xác nhận cảnh báo', `${ev.station}: ${typeText(ev)}. Đã nhắc hết lượt — hãy kiểm tra tại chỗ.`);
  }

  /** @returns {{ok:true,id:number,state:string,reason?:string,duplicate?:boolean}|{error:string,status:number}} */
  function createEvent({ site, device, eventId, source = 'gateway', key, level = 'high', text = '', station = '', ts, delayMs, grade, paid = true }, now = Date.now()) {
    if (!enabled()) return { error: 'alerting_disabled', status: 503 };
    if (!reachable(site, device)) return { error: 'gateway_not_enabled', status: 403 };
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
    const c = channels(site, device, now);
    const voice = paid && c.voice && (hot || !c.text) ? list.findIndex((r) => r.voice) : -1;
    const sms = paid ? smsTo(list, c) : [];
    const free = freeTo(list, c);
    const reason = stale ? 'stale' : k !== 'test' && snoozed(site, device, now) ? 'snoozed' : rank === 'light' ? 'push_only' : !paid && !free.length ? 'push_only' : !list.length ? 'no_recipient' : voice < 0 && !sms.length && !free.length ? 'no_channel' : null;
    // cảnh báo ngưỡng: chờ một lúc để bỏ báo giả do cảm biến chập chờn
    const wait = Number.isFinite(delayMs) ? delayMs : source === 'gateway' && k !== 'test' && !k.startsWith('sec.') ? cfg.confirmMs : 0;
    if (!reason && source === 'gateway') watching.add(`${site}/${device}`);
    return db.transaction(() => {
      const row = db.prepare(`INSERT INTO alert_events (site, device, event_id, source, key, level, text, station, created_at, state, reason, recipients_enc, closed_at, urgent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(site, device, id, source, k, lv, body, cleanText(station) || device, now, reason ? 'suppressed' : 'open', reason, reason ? null : seal(cfg, list), reason ? now : null, hot ? 1 : 0);
      const eid = Number(row.lastInsertRowid);
      if (!reason) {
        if (voice >= 0) addJob(eid, voice, 'voice', 1, now + wait, now);   // đứng trước: còn đúng 1 điểm thì ưu tiên gọi
        for (const i of sms) addJob(eid, i, 'sms', 1, now + wait, now);
        for (const [i, channel] of free) addJob(eid, i, channel, 1, now + wait, now);
      }
      return { ok: true, id: eid, state: reason ? 'suppressed' : 'open', ...(reason ? { reason } : {}) };
    })();
  }

  function overLimit(ev, channel, hmac, now) {
    const n = (sql, ...a) => db.prepare(`SELECT COUNT(*) AS n FROM alert_sends WHERE ${sql}`).get(...a).n;
    if (n('phone_hmac = ? AND channel = ? AND ts > ?', hmac, channel, now - 3_600_000) >= cfg.phoneHour[channel]) return 'limit_phone';
    if (n('site = ? AND device = ? AND channel = ? AND ts > ?', ev.site, ev.device, channel, now - 86_400_000) >= cfg.gatewayDay[channel]) return 'limit_gateway';
    if (n('ts > ?', now - 86_400_000) >= cfg.totalDay) return 'limit_total';
    return null;
  }

  /** Một cuộc gọi kết thúc mà chưa được xác nhận (hoặc bị từ chối): gọi lại / chuyển người kế tiếp. */
  function finishVoice(job, result, now, { retry = true, state = 'done', refund = false } = {}) {
    const r = db.prepare("UPDATE alert_jobs SET state = ?, result = ?, updated_at = ? WHERE id = ? AND state IN ('sending','waiting')").run(state, result, now, job.id);
    if (!r.changes) return;
    if (refund) refundCharge(db, jobRef(job));
    const ev = db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(job.event_id);
    if (!ev) return;
    const list = unseal(cfg, ev.recipients_enc) || [];
    if (retry && job.attempt < 2) addJob(ev.id, job.recipient, 'voice', job.attempt + 1, now + RETRY_MS, now);
    else {
      const next = list.findIndex((x, i) => i > job.recipient && x.voice);
      if (next >= 0) addJob(ev.id, next, 'voice', 1, now + NEXT_MS, now);
    }
    closeIfIdle(ev.id, now);
  }

  /** Rất nhiều gateway (cả số lượng lẫn TỶ LỆ) rớt cùng lúc: nghi lỗi máy chủ / mạng → không gọi, nhưng vẫn nhắn SMS và báo đẩy. */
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
    if (FREE.includes(job.channel)) { await runFree(job, ev, now); return; }
    if (job.channel === 'voice' && massOutage(ev)) {
      log.error(`[alert] nghi sự cố diện rộng: không gọi ${ev.site}/${ev.device}, chỉ nhắn / báo đẩy`);
      db.prepare("UPDATE alert_jobs SET state = 'skipped', result = 'mass_outage', updated_at = ? WHERE id = ?").run(now, job.id);
      tell(ev.site, ev.device, '⚠ Mất kết nối (nhiều nơi cùng lúc)', `${ev.station}: ${typeText(ev)}. Có thể mất điện / mạng khu vực — hãy kiểm tra.`);
      closeIfIdle(ev.id, now);
      return;
    }
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    // fallback = SMS nhà mạng gửi thay tin Zalo hỏng: đã trừ điểm và tính hạn mức ở lần gửi Zalo
    const fallback = job.channel === 'sms' && job.result === 'zalo_failed';
    const c = channels(ev.site, ev.device, now);
    let p = job.channel === 'voice' ? c.voice : fallback ? c.sms : c.text;
    if (!who) { closeEvent(ev.id, 'suppressed', 'data_unreadable', now); return; }
    if (!p) {   // vừa tắt dịch vụ / hết VIP: bỏ việc này, kênh khác vẫn chạy
      if (fallback) refundCharge(db, jobRef(job), now);
      db.prepare("UPDATE alert_jobs SET state = 'skipped', result = 'channel_off', updated_at = ? WHERE id = ?").run(now, job.id);
      if (db.prepare(`SELECT 1 FROM alert_jobs WHERE event_id = ? AND (state IN ${OPEN_JOBS} OR state IN ('done','failed'))`).get(ev.id)) closeIfIdle(ev.id, now);
      else closeEvent(ev.id, 'suppressed', 'channel_off', now);
      return;
    }
    // số lấy tại lúc gửi: đã rời / chặn / đổi số thì không gửi nữa
    const phone = people.sendPhone(ev.site, ev.device, who.u);
    if (!phone) {
      db.prepare("UPDATE alert_jobs SET state = 'sending', updated_at = ? WHERE id = ?").run(now, job.id);
      if (fallback) refundCharge(db, jobRef(job), now);
      if (job.channel === 'voice') finishVoice(job, 'recipient_gone', now, { retry: false, state: 'skipped' });
      else { db.prepare("UPDATE alert_jobs SET state = 'skipped', result = 'recipient_gone', updated_at = ? WHERE id = ?").run(now, job.id); closeIfIdle(ev.id, now); }
      return;
    }
    const to = { phone };
    const hmac = phoneHmac(cfg, to.phone);
    const limit = fallback ? null : overLimit(ev, job.channel, hmac, now);
    const token = crypto.randomBytes(16).toString('base64url');
    // ghi trạng thái TRƯỚC khi gửi: tắt giữa chừng thì khởi động lại không gửi đôi; callback tới sớm vẫn tìm thấy job
    db.prepare("UPDATE alert_jobs SET state = 'sending', provider = ?, token_hash = ?, deadline_at = ?, updated_at = ? WHERE id = ?").run(p.name, sha256(token), now + ANSWER_WAIT_MS, now, job.id);
    if (limit) {
      if (job.channel === 'voice') finishVoice(job, limit, now, { retry: false, state: 'skipped' });
      else { db.prepare("UPDATE alert_jobs SET state = 'skipped', result = ?, updated_at = ? WHERE id = ?").run(limit, now, job.id); closeIfIdle(ev.id, now); }
      return;
    }
    const owner = ownerOf(ev.site, ev.device);
    const paid = fallback ? { ok: true } : owner ? charge(db, owner, jobRef(job), now) : { ok: false, reason: 'no_owner' };
    if (!paid.ok) {
      db.prepare("UPDATE alert_jobs SET state = 'skipped', result = ?, updated_at = ? WHERE id = ?").run(paid.reason, now, job.id);
      closeIfIdle(ev.id, now);
      if (owner) warnPoints(owner, now);
      return;
    }
    if (owner) warnPoints(owner, now);
    if (!fallback) db.prepare('INSERT INTO alert_sends (site, device, channel, phone_hmac, ts) VALUES (?, ?, ?, ?, ?)').run(ev.site, ev.device, job.channel, hmac, now);
    const m = messages(ev, env, { sms: Boolean(c.text) });
    const send = async (via, kind) => {
      try {
        return await via.send({
          phone: to.phone, text: job.channel === 'voice' ? m.voice : m.sms, vars: { station: stationName(m.station), type: m.type, time: m.fields.gio, detail: m.fields.chitiet },
          data: kind === 'esms-zalo' ? zaloData({ ...m.fields, tram: stationName(m.station) }, env) : undefined,
          // Zalo và SMS thay thế phải khác RequestId, nếu trùng eSMS coi là đã gửi rồi
          requestId: `${kind === 'esms-zalo' ? 'alz' : 'al'}${job.id}-${job.attempt}-${ev.created_at}`.slice(0, 50),
          callbackUrl: `${cfg.publicUrl}/api/alerts/cb/${kind}/${token}`,
          ...(job.channel === 'voice' ? { answerUrl: `${cfg.publicUrl}/api/alerts/cb/stringee/answer/${token}` } : {}),
        });
      } catch (e) { return { state: 'unknown', error: e?.name || 'error' }; }
    };
    const zalo = job.channel === 'sms' && p === c.zalo;
    let r = await send(p, job.channel === 'voice' ? 'esms' : zalo ? 'esms-zalo' : 'esms-sms');
    if (zalo && r.state === 'rejected' && c.sms) {
      log.error(`[alert] ${p.name} job ${job.id}: ${r.error || 'rejected'} → gửi SMS`);
      p = c.sms;
      db.prepare('UPDATE alert_jobs SET provider = ? WHERE id = ?').run(p.name, job.id);
      r = await send(p, 'esms-sms');
    }
    const note = r.state === 'accepted' ? 'accepted' : r.error;
    if (r.state !== 'accepted') log.error(`[alert] ${p.name} ${job.channel} job ${job.id}: ${r.state} ${r.error || ''}`);
    if (job.channel !== 'voice') {
      if (r.state === 'rejected') refundCharge(db, jobRef(job));
      // Zalo đã nhận yêu cầu và còn SMS dự phòng: giữ việc mở một lúc để chờ báo kết quả
      const wait = r.state === 'accepted' && zalo && p === c.zalo && Boolean(c.sms);
      db.prepare("UPDATE alert_jobs SET state = ?, result = ?, provider_ref = ?, deadline_at = ?, updated_at = ? WHERE id = ? AND state = 'sending'")
        .run(r.state === 'rejected' ? 'failed' : wait ? 'waiting' : 'done', note, r.ref || null, now + (wait ? ZALO_WAIT_MS : ANSWER_WAIT_MS), now, job.id);
      closeIfIdle(ev.id, now);
    } else if (r.state === 'rejected') finishVoice(job, note, now, { retry: false, state: 'failed', refund: true });
    else db.prepare("UPDATE alert_jobs SET state = 'waiting', result = ?, provider_ref = COALESCE(provider_ref, ?), updated_at = ? WHERE id = ? AND state = 'sending'").run(note, r.ref || null, now, job.id);
  }

  /**
   * Cảnh báo khẩn: xếp tin miễn phí (Telegram / Bark) kế tiếp cho người CÓ QUYỀN "Đã nhận" (người chỉ xem nhận một tin, vì họ không dừng được).
   * Dừng khi sự kiện đóng (đã nhận, sự cố hết, tạm tắt) hoặc đủ ALERT_TELEGRAM_TIMES tin. Mất kết nối diện rộng thì không dồn.
   */
  function nagFree(job, ev, now) {
    if (!ev.urgent || ev.key === 'test' || job.attempt >= cfg.tgTimes || massOutage(ev)) return;
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    if (!who || !mayAck(who.u, ev.site, ev.device)) return;
    // qua 5 tin chưa ai nhận: báo đẩy một lần cho mọi người của gateway (cả người chưa liên kết Telegram)
    if (job.attempt === 5 && !db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND channel IN ('telegram','bark','android') AND attempt = 6").get(ev.id)) tell(ev.site, ev.device, '⚠ Chưa ai xác nhận cảnh báo', `${ev.station}: ${typeText(ev)}. Mở app để bấm "Đã nhận".`);
    addJob(ev.id, job.recipient, job.channel, job.attempt + 1, now + cfg.tgEveryMs, now);
  }

  /** Tin Telegram / Bark: không trừ điểm; cảnh báo khẩn nhắc dồn. Telegram kèm nút "Đã nhận", Bark đổ chuông khẩn. */
  async function runFree(job, ev, now) {
    const who = (unseal(cfg, ev.recipients_enc) || [])[job.recipient];
    const still = who && (who.auto ? hasAccount(who.u, ev.site, ev.device) : people.sendPhone(ev.site, ev.device, who.u));   // rời / bị bỏ giữa chừng thì thôi
    const isBark = job.channel === 'bark';
    const to = !still ? null : isBark ? barks.keyOf(who.u) : job.channel === 'android' ? droid.pushOf(who.u) : tg.chatOf(who.u);
    const finish = (state, result) => {
      // app Android có thể báo "đã đổ chuông" trước khi lời gọi đẩy trả về: giữ kết quả đó
      db.prepare("UPDATE alert_jobs SET state = ?, result = CASE WHEN result = 'delivered' THEN result ELSE ? END, updated_at = ? WHERE id = ? AND state IN ('queued','sending')").run(state, result, now, job.id);
      closeIfIdle(ev.id, now);
    };
    const on = channels(ev.site, ev.device, now)[job.channel];
    if (!on || !to) { finish('skipped', on ? 'recipient_gone' : 'channel_off'); return; }
    db.prepare("UPDATE alert_jobs SET state = 'sending', provider = ?, updated_at = ? WHERE id = ?").run(job.channel, now, job.id);
    const m = messages(ev, env);
    const grade = ev.urgent === 0 ? 'normal' : 'urgent';
    const title = pushTitle(grade, ev.key === 'test' ? 'GỬI THỬ' : '');
    const lines = [job.attempt > 1 ? `Nhắc lần ${job.attempt}/${cfg.tgTimes}: chưa ai bấm "Đã nhận"` : '', `Trạm: ${stationName(m.station)}`, `Sự cố: ${m.type}`, m.fields.chitiet ? `Chi tiết: ${m.fields.chitiet}` : '', `Thời gian: ${m.fields.gio}`];
    const canAck = Boolean(ev.urgent) && mayAck(who.u, ev.site, ev.device);
    // token riêng cho lượt gửi, DB chỉ giữ hash. App Android cần token cả khi không có quyền nhận (để báo "đã đổ chuông"); quyền kiểm lại lúc bấm
    const token = job.channel === 'android' ? crypto.randomBytes(16).toString('base64url') : null;
    if (token) db.prepare('UPDATE alert_jobs SET token_hash = ? WHERE id = ?').run(sha256(token), job.id);
    const r = job.channel === 'android'
      ? await android.send(to, { type: 'alert', title, body: lines.filter(Boolean).join('\n'), urgent: ev.urgent ? '1' : '0', canAck: canAck ? '1' : '0', ref: token, url: `${cfg.publicUrl}/#set`,
        // từng mục để app trình bày rõ trên màn chuông và danh sách tin
        event: String(ev.id), code: `CB${ev.id}`, attempt: String(job.attempt), station: m.station, gateway: gatewayLabel(ev.site, ev.device), fault: m.type, detail: appDetail(ev), time: m.fields.gio }, now)
      : isBark
      ? await bark.send(to, { title, body: [...lines, canAck ? 'Chạm để mở app và bấm "Đã nhận".' : ''].filter(Boolean).join('\n'), critical: Boolean(ev.urgent), group: `${ev.site}/${ev.device}`, url: `${cfg.publicUrl}/#set` })
      : await telegram.send(to, [title, ...lines, cfg.publicUrl].filter(Boolean).join('\n'), canAck ? { reply_markup: { inline_keyboard: [[{ text: '✅ Đã nhận', callback_data: `ack:${ev.id}` }]] } } : {});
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
  // hết kênh gọi: để cuộc gọi chờ trong hàng (gửi quá số kênh sẽ bị từ chối và mất lượt), tin nhắn vẫn đi
  const busyLines = () => cfg.voiceChannels > 0 && db.prepare("SELECT COUNT(*) AS n FROM alert_jobs WHERE channel = 'voice' AND state IN ('sending','waiting')").get().n >= cfg.voiceChannels;
  /**
   * Lấy thêm việc đến hạn cho các chỗ còn trống; cuộc gọi trước, cảnh báo khẩn trước.
   * Phần đầu của runJob (kiểm tra, trừ điểm, tính hạn mức, ghi 'sending') chạy đồng bộ nên hai việc không bao giờ giành nhau.
   */
  function fill(now, seen, running) {
    for (const channel of ['voice', 'sms', ...FREE]) {
      let free = cfg.parallel - [...inflight.values()].filter((c) => c === channel).length;
      if (free <= 0 || (channel === 'voice' && busyLines())) continue;
      const due = db.prepare(`SELECT j.* FROM alert_jobs j LEFT JOIN alert_events e ON e.id = j.event_id
        WHERE j.state = 'queued' AND j.channel = ? AND j.due_at <= ? ORDER BY e.urgent DESC, j.due_at, j.id LIMIT ?`).all(channel, now, free + seen.size);
      for (const j of due) {
        if (free <= 0 || (channel === 'voice' && busyLines())) break;
        // việc trước trong cùng lượt có thể đã đóng sự kiện
        if (seen.has(j.id) || inflight.has(j.id) || !db.prepare("SELECT 1 FROM alert_jobs WHERE id = ? AND state = 'queued'").get(j.id)) continue;
        seen.add(j.id);
        free -= 1;
        const p = track(j, () => runJob(j, now)).finally(() => running.delete(p));
        running.add(p);
      }
    }
  }

  /** Gọi định kỳ; các lượt được chạy chồng nhau, lượt sau lấp chỗ trống trong khi lượt trước còn chờ nhà cung cấp. Xong khi việc lượt này mở đã xong. */
  async function tick(now = Date.now()) {
    refreshWatch();
    const seen = new Set();
    const running = new Set();
    for (const j of db.prepare("SELECT * FROM alert_jobs WHERE state = 'waiting' AND deadline_at <= ?").all(now)) {
      if (j.channel === 'voice') {
        if (inflight.has(j.id)) continue;
        // hỏi lại kết quả cuộc gọi chạy nền, không chặn việc gửi
        const p = track({ id: j.id, channel: 'result' }, () => expireVoice(j, now)).finally(() => running.delete(p));
        running.add(p);
        continue;
      }
      // Zalo không báo gì: coi như đã gửi, không nhắn thêm SMS (tránh gửi đôi)
      db.prepare("UPDATE alert_jobs SET state = 'done', result = 'no_report', updated_at = ? WHERE id = ? AND state = 'waiting'").run(now, j.id);
      closeIfIdle(j.event_id, now);
    }
    fill(now, seen, running);
    while (running.size) {
      await Promise.race(running);
      fill(now, seen, running);
    }
  }

  /** Khởi động lại giữa lúc đang gửi: không biết đã gửi chưa → cuộc gọi chờ callback/hết hạn, tin nhắn không gửi lại. */
  function recover(now = Date.now()) {
    refreshWatch();
    db.prepare("UPDATE alert_jobs SET state = 'waiting', deadline_at = ? WHERE state = 'sending' AND channel = 'voice'").run(now + ANSWER_WAIT_MS);
    for (const j of db.prepare("SELECT * FROM alert_jobs WHERE state = 'sending' AND channel != 'voice'").all()) {
      db.prepare("UPDATE alert_jobs SET state = 'done', result = 'unknown_restart' WHERE id = ?").run(j.id);
      const ev = FREE.includes(j.channel) && db.prepare("SELECT * FROM alert_events WHERE id = ? AND state = 'open'").get(j.event_id);
      if (ev) nagFree(j, ev, now);   // không đứt chuỗi nhắc vì server khởi động lại
      closeIfIdle(j.event_id, now);
    }
  }

  const jobByToken = (token) => db.prepare("SELECT * FROM alert_jobs WHERE token_hash = ? AND channel = 'voice' AND state IN ('sending','waiting')").get(sha256(String(token)));

  /** Kết quả cuộc gọi. key '1' = đã nhận cảnh báo; final = cuộc gọi đã kết thúc; failed = nhà cung cấp báo gọi không được. */
  function voiceResult(token, outcome = {}, now = Date.now()) {
    const job = jobByToken(token);
    if (!job) return false;
    settleVoice(job, outcome, now);
    return true;
  }
  function settleVoice(job, { key = '', final = false, failed = false, result = '' } = {}, now) {
    if (String(key).trim() === '1') {
      db.prepare("UPDATE alert_jobs SET state = 'done', result = 'confirmed', updated_at = ? WHERE id = ?").run(now, job.id);
      closeEvent(job.event_id, 'acked', 'key', now);
    } else if (final) {
      const missed = failed || /no[ _]?answer/i.test(result);   // không tới được người nghe → hoàn điểm, gọi lại một lần
      // đã nghe máy mà không bấm phím (người lớn tuổi hay quên): không gọi lại ngay người đó, chuyển người kế tiếp
      finishVoice(job, cleanText(result, 40) || 'ended', now, { refund: missed, retry: missed || !/answered/i.test(result) });
    }
  }

  /** Nội dung cuộc gọi cho Stringee (SCCO), lấy lúc máy nhấc. null = cuộc gọi không còn hiệu lực. */
  function scco(token) {
    const job = jobByToken(token);
    const ev = job && db.prepare('SELECT * FROM alert_events WHERE id = ?').get(job.event_id);
    if (!ev) return null;
    return [
      stringeeTalk(env, `${messages(ev, env, { sms: Boolean(channels(ev.site, ev.device).text) }).voice} Bấm phím một để xác nhận.`, { loop: 2, bargeIn: true }),
      { action: 'input', eventUrl: `${cfg.publicUrl}/api/alerts/cb/stringee/input/${token}`, maxDigits: 1, timeOut: 10 },
    ];
  }
  /** Khoá trong địa chỉ Event URL khai trên trang Stringee (sự kiện cuộc gọi không có chữ ký). */
  const eventKeyOk = (key) => {
    const want = String(env.ALERT_STRINGEE_EVENT_KEY || '');
    return want.length >= 16 && crypto.timingSafeEqual(Buffer.from(sha256(key)), Buffer.from(sha256(want)));
  };
  /** Cuộc gọi Stringee kết thúc: không ai nhấc máy → hoàn điểm, gọi lại; đã nghe mà không bấm phím → người kế tiếp. */
  function stringeeEvent(body = {}, now = Date.now()) {
    if (body.call_status !== 'ended' || !body.call_id) return false;
    const job = db.prepare("SELECT * FROM alert_jobs WHERE channel = 'voice' AND provider = 'stringee' AND provider_ref = ? AND state IN ('sending','waiting')").get(String(body.call_id).slice(0, 120));
    if (!job) return false;
    const answered = Number(body.answerDuration) > 0;
    settleVoice(job, { final: true, failed: !answered, result: answered ? 'answered' : 'no answer' }, now);
    return true;
  }

  /** Hết thời gian chờ mà không có callback: hỏi lại nhà cung cấp trước khi kết luận, để cuộc gọi hỏng không bị tính điểm. */
  async function expireVoice(job, now) {
    const p = providers.voice;
    let body = null;
    if (p?.result && p.name === job.provider && job.provider_ref) {
      try { body = await p.result(job.provider_ref); } catch { /* không hỏi được: xử lý như chưa có kết quả */ }
    }
    if (!db.prepare("SELECT 1 FROM alert_jobs WHERE id = ? AND state = 'waiting'").get(job.id)) return;   // callback / "Đã nhận" tới trong lúc hỏi
    const o = body ? voiceOutcome(body) : null;
    if (o && (o.final || o.key === '1')) settleVoice(job, o, now);
    else finishVoice(job, 'no_confirm', now);
  }

  /** Kết quả cuối của một tin nhắn (nhà cung cấp báo sau khi đã nhận yêu cầu). Zalo lỗi: chuyển SMS. Hết đường: hoàn điểm, ghi lịch sử, báo đẩy. */
  function smsResult(token, { delivered }, now = Date.now()) {
    const job = db.prepare("SELECT * FROM alert_jobs WHERE token_hash = ? AND channel = 'sms' AND state IN ('sending','waiting','done','cancelled') AND COALESCE(result, '') != 'delivered'").get(sha256(String(token)));
    const zalo = Boolean(job?.provider?.startsWith('zalo'));
    if (!job || (job.state === 'cancelled' && !zalo)) return false;
    // Zalo không tới (không dùng Zalo, bị chặn…) mà sự cố còn mở → gửi SMS nhà mạng thay
    const open = db.prepare("SELECT site, device FROM alert_events WHERE id = ? AND state = 'open'").get(job.event_id);
    if (!delivered && zalo && job.state !== 'cancelled' && open && channels(open.site, open.device, now).sms) {
      log.error(`[alert] ${job.provider} job ${job.id}: Zalo không tới → gửi SMS`);
      db.prepare("UPDATE alert_jobs SET state = 'queued', result = 'zalo_failed', due_at = ?, token_hash = NULL, updated_at = ? WHERE id = ?").run(now, now, job.id);
      return true;
    }
    db.prepare('UPDATE alert_jobs SET state = ?, result = ?, updated_at = ? WHERE id = ?').run(delivered ? 'done' : 'failed', delivered ? 'delivered' : 'send_failed', now, job.id);
    if (!delivered) {
      refundCharge(db, jobRef(job));
      const ev = db.prepare('SELECT * FROM alert_events WHERE id = ?').get(job.event_id);
      if (ev) {
        log.error(`[alert] ${job.provider} tin nhắn job ${job.id}: gửi thất bại`);
        db.prepare("UPDATE alert_events SET reason = 'send_failed' WHERE id = ? AND state = 'done' AND reason IS NULL").run(ev.id);
        tell(ev.site, ev.device, '⚠ Tin nhắn cảnh báo KHÔNG tới', `${ev.station}: ${typeText(ev)}. Nhà cung cấp báo gửi thất bại, đã hoàn điểm. Mở app để xem.`);
      }
    }
    closeIfIdle(job.event_id, now);
    return true;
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
    if (!whileOff && !reachable(site, device)) return { error: 'gateway_not_enabled', status: 403 };
    if (cfg.secret.length < 16) return { error: 'alerting_disabled', status: 503 };
    const delay = Math.min(3600, Math.max(60, num(offlineDelaySec, STATUS_DELAY.offline)));
    db.prepare(`INSERT INTO alert_fallback (site, device, owner_id, data_enc, last_status, updated_at) VALUES (?, ?, ?, ?, 'online', ?)
      ON CONFLICT(site, device) DO UPDATE SET owner_id = excluded.owner_id, data_enc = excluded.data_enc, last_status = 'online', updated_at = excluded.updated_at`)
      .run(site, device, owner, seal(cfg, { station: cleanText(station), delay }), now);
    return { ok: true, stored: people.recipients(site, device).length, offlineDelaySec: delay };
  }

  /**
   * Chủ chưa bật báo mất kết nối: có người đã liên kết Telegram / Bark thì vẫn theo dõi (chỉ kênh miễn phí). Bắt đầu từ lúc thấy gateway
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
    const open = db.prepare("SELECT id, key FROM alert_events WHERE site = ? AND device = ? AND source = 'status' AND state = 'open'").all(site, device);
    if (s === 'online') {
      for (const e of open) {
        const sent = db.prepare("SELECT 1 FROM alert_jobs WHERE event_id = ? AND state != 'queued'").get(e.id);
        closeEvent(e.id, sent ? 'done' : 'cancelled', 'back_online', now);
      }
      return;
    }
    if (!(s in STATUS_DELAY)) return;
    const data = unseal(cfg, row.data_enc);
    if (!data) return;
    createEvent({ site, device, eventId: `st-${s}-${now}`, source: 'status', key: s, text: s, station: data.station, ...(data.auto ? { paid: false, grade: 'normal' } : {}), delayMs: (s === 'offline' ? data.delay : STATUS_DELAY[s]) * 1000 }, now);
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

  /** Tạm tắt cảnh báo gọi / nhắn (bảo trì). minutes = 0: bật lại. */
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
    return { ok: true, stored: people.recipients(site, device).length, sending: enabled() && reachable(site, device) };
  }

  /** Cảnh báo gateway gửi qua MQTT (board, GatewayApp, gateway mua sẵn): gọi theo cài đặt trên điện thoại. */
  function gatewayAlert(site, device, alert, ts, now = Date.now()) {
    const { data } = webSettings(site, device);
    // cảnh báo chủ chọn → gọi / nhắn như đã cài; còn lại vẫn tới người có gateway (lịch sử + Telegram), không tốn điểm, không nhắc lại
    const chosen = Boolean(data) && (alert.key.startsWith('sec.') ? data.security === true : data.keys.includes(alert.key));
    if (!chosen && !ownerOf(site, device)) return null;
    const r = createEvent({ site, device, eventId: `w-${alert.key}-${alert.level}-${Number(ts) || now}`.slice(0, 64), key: alert.key, level: alert.level, text: alert.text, station: data?.station || gatewayLabel(site, device), ts, ...(chosen ? {} : { paid: false, grade: 'normal' }) }, now);
    return chosen || !r.error ? r : null;
  }

  /** Xoá dữ liệu của gateway đã đổi chủ + lịch sử quá hạn. */
  function purge(now = Date.now()) {
    people.purge(now);
    shares();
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
        AND (channel NOT IN ('telegram','bark','android') OR id = (SELECT MAX(id) FROM alert_jobs WHERE event_id = j.event_id AND recipient = j.recipient AND channel = j.channel)) ORDER BY id`).all(e.id) }));
    const owner = ownerOf(site, device);
    const bill = owner ? billingSummary(db, owner) : null;
    const c = channels(site, device);
    return { ok: true, people: [...people.list(site, device).filter((m) => m.state !== 'blocked').map(({ username, state, voice, sms, verified }) => ({ username, state, voice, sms, verified })), ...people.sent(site, device).map((i) => ({ username: `số …${i.tail}`, state: 'pending', voice: i.voice, sms: i.sms, verified: false }))], points: bill ? bill.points : 0, enabled: enabled() && reachable(site, device), voice: Boolean(c.voice), sms: Boolean(c.text), zalo: Boolean(c.zalo), telegram: Boolean(c.telegram), bark: Boolean(c.bark), android: Boolean(c.android), fallback: ownerFallback(site, device), events };
  }

  /** Cho chủ trên webapp: VIP + từng dịch vụ (chủ bật?, hệ thống có đang phục vụ gateway này?). */
  function serviceView(site, device, now = Date.now()) {
    const owner = ownerOf(site, device);
    const sys = services.switches();
    const mine = services.prefs(site, device);
    const have = { telegram: Boolean(telegram), bark: Boolean(bark), android: Boolean(android), zalo: Boolean(providers.zalo), voice: Boolean(providers.voice), sms: Boolean(providers.sms) };
    const offered = SERVICES.filter((id) => cfg.paidChannels || !VIP_SERVICES.includes(id));
    const vip = owner === null ? { active: false, until: 0 } : services.vip(owner, now);
    return { vip, list: offered.map((id) => ({ id, vip: VIP_SERVICES.includes(id), on: mine[id], available: have[id] && sys[id] && (!VIP_SERVICES.includes(id) || allowed(site, device)) })) };
  }

  return { refreshShares: shares, audience, mayAck, cfg, providers, services, serviceView, enabled, gradeOf, createEvent, tick, recover, voiceResult, smsResult, setFallback, onStatus, purge, info, observe, ack, clear, snooze, webSettings, saveWeb, gatewayAlert, people, telegram: tg, bark: barks, android: droid, tokenAck, androidReceived, scco, eventKeyOk, stringeeEvent };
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
    active?.gatewayAlert(site, device, alert, ts, now);
  } catch (e) { console.error('[alert] gateway', e.message); }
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

  // callback của nhà cung cấp: không có chữ ký → token ngẫu nhiên riêng từng cuộc gọi, chỉ nhận khi cuộc gọi đang chờ
  app.get('/api/alerts/cb/esms/:token', (req, res) => {
    service.voiceResult(req.params.token, voiceOutcome(req.query));
    res.json({ ok: true });
  });

  // SendStatus: 4 = bị từ chối · 5 = xong (xem SendSuccess / SendFailed) · khác = chưa có kết quả cuối
  app.all('/api/alerts/cb/stringee/answer/:token', (req, res) => res.json(service.scco(req.params.token) || []));
  app.post('/api/alerts/cb/stringee/input/:token', (req, res) => {
    const key = String(req.body?.dtmf || '');
    const known = service.voiceResult(req.params.token, { key });
    res.json(known && key === '1' ? [{ action: 'talk', text: 'Đã ghi nhận. Xin cảm ơn.', voice: 'female' }] : []);
  });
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

  app.post('/api/alerts/cb/stringee/event/:key', (req, res) => {
    if (!service.eventKeyOk(req.params.key)) return res.status(404).json({ error: 'not_found' });
    if (service.stringeeEvent(req.body || {})) service.tick().catch((e) => console.error('[alert] tick', e.message));
    return res.json({ ok: true });
  });

  const delivery = (query) => {
    const status = String(query.SendStatus || '');
    if (status === '5' && Number(query.SendSuccess) > 0) return true;
    return status === '4' || (status === '5' && Number(query.SendFailed) > 0) ? false : null;
  };
  app.get(['/api/alerts/cb/esms-sms/:token', '/api/alerts/cb/esms-zalo/:token'], (req, res) => {
    const delivered = delivery(req.query);
    if (delivered !== null && service.smsResult(req.params.token, { delivered })) service.tick().catch((e) => console.error('[alert] tick', e.message));
    res.json({ ok: true });
  });
  app.get('/api/alerts/cb/esms-zalo-otp/:token', (req, res) => {
    const delivered = delivery(req.query);
    if (delivered !== null) zaloOtpResult(req.params.token, { delivered }).catch((e) => console.error('[alert] otp', e?.name || 'error'));
    res.json({ ok: true });
  });

  if (start) {
    service.recover();
    service.telegram.startPolling();
    setInterval(() => service.tick().catch((e) => console.error('[alert] tick', e.message)), 2000).unref?.();
    setInterval(() => { try { service.purge(); } catch (e) { console.error('[alert] purge', e.message); } }, 3600_000).unref?.();
  }
  return service;
}
