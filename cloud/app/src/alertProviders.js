/**
 * Adapter tổng đài gọi tự động / SMS tại Việt Nam — docs/ALERT-CALL-SMS.md.
 *   gọi : esms (eVoice, kịch bản đăng ký trước) | stringee (callout + SCCO đọc chữ tự do, nhận phím) | dryrun
 *   SMS : esms | speedsms | stringee (chỉ gửi bằng Brandname đã đăng ký) | dryrun
 *   Zalo: esms (ZNS / ZBS Template Message qua eSMS) | dryrun — có Zalo thì gửi Zalo trước, hỏng mới gửi SMS nhà mạng
 * Mọi adapter trả { state: 'accepted' | 'rejected' | 'unknown', ref?, error? }:
 *   rejected = nhà cung cấp từ chối rõ ràng; unknown = mất mạng / timeout / lỗi 5xx (có thể đã gửi → KHÔNG gửi lại ngay).
 * eSMS đặt khoá + số điện thoại trong URL (GET): KHÔNG BAO GIỜ log URL hay thông báo lỗi chứa URL.
 */

import crypto from 'node:crypto';

const TIMEOUT_MS = 10_000;
const OTP_TTL_MS = 5 * 60_000;

const rejected = (error) => ({ state: 'rejected', error: String(error || 'rejected').slice(0, 120) });
const unknown = (error) => ({ state: 'unknown', error: String(error || 'unknown').slice(0, 120) });
const accepted = (ref) => ({ state: 'accepted', ref: ref ? String(ref).trim().slice(0, 120) : '' });

async function call(fetchImpl, url, opts) {
  try {
    const res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 500) return { fail: unknown(`http_${res.status}`) };
    let body = null;
    try { body = await res.json(); } catch { /* không phải JSON */ }
    if (!body) return { fail: res.ok ? unknown('bad_response') : rejected(`http_${res.status}`) };
    return { body, status: res.status };
  } catch (e) {
    return { fail: unknown(e?.name === 'TimeoutError' ? 'timeout' : 'network') };
  }
}

/* ---------- eSMS ---------- */
function esmsResult(body) {
  const code = String(body.CodeResult ?? '');
  if (code === '100' || code === '124') return accepted(body.SMSID);   // 124 = trùng RequestId: đã nhận trước đó
  if (code === '199') return unknown('esms_199');                      // đang xử lý
  return rejected(`esms_${code || 'invalid'}`);
}

function esmsVoice(env, fetchImpl) {
  const need = ['ALERT_ESMS_API_KEY', 'ALERT_ESMS_SECRET', 'ALERT_ESMS_VOICE_TEMPLATE'];
  return {
    name: 'esms',
    missing: need.filter((k) => !env[k]),
    async send({ phone, vars, requestId, callbackUrl, values }) {
      const q = new URLSearchParams({
        ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, TemplateId: env.ALERT_ESMS_VOICE_TEMPLATE, Phone: phone,
        // thứ tự biến trong kịch bản đăng ký (mẫu chuẩn): {trạm}, {sự cố}, {thời gian}; đổi bằng ALERT_ESMS_VOICE_VARS
        VariableListStr: (values || String(env.ALERT_ESMS_VOICE_VARS || 'station,type,time').split(',').map((k) => vars[k.trim()])).map((v) => String(v || '').replaceAll('|', ' ')).join('||'),
        Voice: env.ALERT_ESMS_VOICE || 'female', Speed: env.ALERT_ESMS_SPEED || '0',
        RequestId: requestId, ...(callbackUrl ? { CallbackUrl: callbackUrl } : {}),
      });
      const r = await call(fetchImpl, `https://voiceapi.esms.vn/MainService.svc/json/MakeCallTemplate_V2?${q}`, { method: 'GET' });
      return r.fail || esmsResult(r.body);
    },
    /** Hỏi kết quả một cuộc gọi (API riêng của kênh gọi, không phải API tin nhắn). → các trường như callback | null */
    async result(ref) {
      const q = new URLSearchParams({ ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, ReferenceId: ref });
      const r = await call(fetchImpl, `https://voiceapi.esms.vn/MainService.svc/json/GetSendStatus?${q}`, { method: 'GET' });
      return r.body && String(r.body.CodeResponse) === '100' ? r.body : null;
    },
  };
}

function esmsSms(env, fetchImpl) {
  const type = env.ALERT_ESMS_SMS_TYPE || '8';                          // 8 = đầu số cố định, 2 = brandname CSKH
  const need = ['ALERT_ESMS_API_KEY', 'ALERT_ESMS_SECRET', ...(type === '2' ? ['ALERT_ESMS_BRANDNAME'] : [])];
  return {
    name: 'esms',
    missing: need.filter((k) => !env[k]),
    // mã 100 chỉ nghĩa là eSMS đã NHẬN yêu cầu; tin tới máy hay không được báo sau qua CallbackUrl
    async send({ phone, text, requestId, callbackUrl }) {
      const body = {
        ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, Phone: phone, Content: text,
        SmsType: type, IsUnicode: '0', RequestId: requestId, ...(callbackUrl ? { CallbackUrl: callbackUrl } : {}), Sandbox: env.ALERT_ESMS_SANDBOX === '1' ? '1' : '0',
        ...(type === '2' ? { Brandname: env.ALERT_ESMS_BRANDNAME } : {}),
      };
      const r = await call(fetchImpl, 'https://rest.esms.vn/MainService.svc/json/SendMultipleMessage_V4_post_json/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return r.fail || esmsResult(r.body);
    },
  };
}

/* ---------- Stringee: gọi từ đầu số thuê của họ; nội dung do server trả lúc máy nghe (answer_url) hoặc gửi kèm (actions) ---------- */
/** 0912345678 → 84912345678 (dạng mã quốc gia). */
export const intlPhone = (p) => (p.startsWith('0') ? `84${p.slice(1)}` : p);

export function stringeeToken(keySid, keySecret, now = Date.now()) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b({ typ: 'JWT', alg: 'HS256', cty: 'stringee-api;v=1' });
  const pay = b({ jti: `${keySid}-${now}-${crypto.randomBytes(4).toString('hex')}`, iss: keySid, exp: Math.floor(now / 1000) + 300, rest_api: true });
  return `${head}.${pay}.${crypto.createHmac('sha256', keySecret).update(`${head}.${pay}`).digest('base64url')}`;
}

export const stringeeTalk = (env, text, extra = {}) => ({ action: 'talk', text, voice: env.ALERT_STRINGEE_VOICE || 'female', ...extra });

function stringeeVoice(env, fetchImpl) {
  return {
    name: 'stringee',
    missing: ['ALERT_STRINGEE_KEY_SID', 'ALERT_STRINGEE_KEY_SECRET', 'ALERT_STRINGEE_FROM'].filter((k) => !env[k]),
    async send({ phone, answerUrl, actions }) {
      const side = (number) => ({ type: 'external', number, alias: number });
      const body = { from: side(env.ALERT_STRINGEE_FROM), to: [side(intlPhone(phone))], ...(actions ? { actions } : { answer_url: answerUrl }) };
      const headers = { 'Content-Type': 'application/json', 'X-STRINGEE-AUTH': stringeeToken(env.ALERT_STRINGEE_KEY_SID, env.ALERT_STRINGEE_KEY_SECRET) };
      const place = () => call(fetchImpl, 'https://api.stringee.com/v1/call2/callout', { method: 'POST', headers, body: JSON.stringify(body) });
      let r = await place();
      // r=13: Stringee còn đang tạo giọng đọc cho câu mới, cuộc gọi CHƯA được đặt → chờ rồi gửi lại đúng yêu cầu đó
      const wait = Number(env.ALERT_STRINGEE_TTS_WAIT_MS ?? 5000);
      for (let i = 1; i <= 3 && r.body?.r === 13; i++) {
        await new Promise((done) => setTimeout(done, wait * i));
        r = await place();
      }
      if (r.fail) return r.fail;
      return r.body.r === 0 ? accepted(r.body.call_id) : rejected(`stringee_${r.body.r ?? 'invalid'}`);
    },
  };
}

/* ---------- Zalo ZNS qua eSMS: mẫu tin Zalo duyệt trước, gửi theo SỐ (người nhận không cần quan tâm OA) ---------- */
function esmsZalo(env, fetchImpl, templateKey) {
  const need = ['ALERT_ESMS_API_KEY', 'ALERT_ESMS_SECRET', 'ALERT_ZALO_OA_ID', templateKey];
  return {
    name: 'zalo-esms',
    missing: need.filter((k) => !env[k]),
    // như SMS: mã 100 chỉ là eSMS đã NHẬN; không có Zalo / bị chặn được báo sau qua CallbackUrl
    async send({ phone, data, requestId, callbackUrl }) {
      const body = {
        ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, OAID: env.ALERT_ZALO_OA_ID, TempID: env[templateKey], Phone: phone, TempData: data,
        RequestId: requestId, SendingMode: '1', ...(callbackUrl ? { CallbackUrl: callbackUrl } : {}), Sandbox: env.ALERT_ZALO_SANDBOX === '1' ? '1' : '0',
      };
      const r = await call(fetchImpl, 'https://rest.esms.vn/MainService.svc/json/SendZaloMessage_V6/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return r.fail || esmsResult(r.body);
    },
  };
}

/** Tên biến trong mẫu ZNS đã đăng ký → trường của cảnh báo. Đổi bằng ALERT_ZALO_PARAMS="bien=truong,…". */
const ZALO_PARAMS = 'muc_do=mucdo,tram=tram,su_co=loai,chi_tiet=chitiet,thoi_gian=gio,ma=ma';
const ZALO_MAX = { mucdo: 20, tram: 30, loai: 30, chitiet: 100, gio: 20, ma: 20 };
export function zaloData(fields, env = process.env) {
  return Object.fromEntries(String(env.ALERT_ZALO_PARAMS || ZALO_PARAMS).split(',').map((pair) => {
    const [name, field] = pair.split('=').map((x) => x.trim());
    // ZNS không nhận biến rỗng
    return [name, String(fields[field] || '').slice(0, ZALO_MAX[field] || 100).trim() || 'Không có'];
  }).filter(([name]) => name));
}

/* ---------- SpeedSMS (chỉ SMS: API thoại của họ chỉ đọc mã OTP) ---------- */
function speedSms(env, fetchImpl) {
  return {
    name: 'speedsms',
    missing: ['ALERT_SPEEDSMS_TOKEN'].filter((k) => !env[k]),
    async send({ phone, text }) {
      const body = { to: [intlPhone(phone)], content: text, sms_type: Number(env.ALERT_SPEEDSMS_TYPE || 2), sender: env.ALERT_SPEEDSMS_SENDER || '' };
      const headers = { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${env.ALERT_SPEEDSMS_TOKEN}:x`).toString('base64')}` };
      const r = await call(fetchImpl, 'https://api.speedsms.vn/index.php/sms/send', { method: 'POST', headers, body: JSON.stringify(body) });
      if (r.fail) return r.fail;
      if (r.body.status === 'success') return accepted(r.body.data?.tranId);
      return String(r.body.code) === '500' ? unknown('speedsms_500') : rejected(`speedsms_${r.body.code || String(r.body.message || 'error').replace(/d{6,}/g, '').slice(0, 60)}`);
    },
  };
}

/* ---------- Stringee SMS: bắt buộc Brandname đã đăng ký ("from") ---------- */
function stringeeSms(env, fetchImpl) {
  return {
    name: 'stringee',
    missing: ['ALERT_STRINGEE_KEY_SID', 'ALERT_STRINGEE_KEY_SECRET', 'ALERT_STRINGEE_BRANDNAME'].filter((k) => !env[k]),
    async send({ phone, text }) {
      const headers = { 'Content-Type': 'application/json', 'X-STRINGEE-AUTH': stringeeToken(env.ALERT_STRINGEE_KEY_SID, env.ALERT_STRINGEE_KEY_SECRET) };
      const body = { sms: [{ from: env.ALERT_STRINGEE_BRANDNAME, to: intlPhone(phone), text }] };
      const r = await call(fetchImpl, 'https://api.stringee.com/v1/sms', { method: 'POST', headers, body: JSON.stringify(body) });
      if (r.fail) return r.fail;
      const first = r.body.result?.[0];
      if (Number(r.body.smsSent) >= 1 && Number(first?.r) === 0) return accepted();
      return rejected(`stringee_${first?.r ?? r.body.r ?? 'invalid'}`);
    },
  };
}

/* ---------- giả lập: không gửi gì ra ngoài ---------- */
export function dryRun(channel, sent = [], reply = () => accepted(`dry-${sent.length}`)) {
  return {
    name: channel === 'zalo' ? 'zalo-dryrun' : 'dryrun', missing: [], sent,
    async send(msg) {
      sent.push({ channel, ...msg });
      console.log(`[alert dryrun] ${channel} ${String(msg.phone).slice(0, 3)}xxxx${String(msg.phone).slice(-3)}: ${msg.text}`);
      return reply(msg);
    },
  };
}

const VOICE = { esms: esmsVoice, stringee: stringeeVoice };
const SMS = { esms: esmsSms, speedsms: speedSms, stringee: stringeeSms };
const ZALO = { esms: (env, fetchImpl) => esmsZalo(env, fetchImpl, 'ALERT_ZALO_TEMPLATE') };

/* ---------- mã xác nhận (OTP) qua Zalo, hỏng thì SMS ---------- */
// mã chỉ giữ trong bộ nhớ, đến khi Zalo báo kết quả hoặc mã hết hạn
const pendingOtp = new Map();   // token -> { expires, resend }

/** Kết quả cuối của một tin mã Zalo: không tới → gửi SMS nhà mạng. */
export async function zaloOtpResult(token, { delivered }, now = Date.now()) {
  const p = pendingOtp.get(String(token));
  if (!p) return false;
  pendingOtp.delete(String(token));
  if (!delivered && p.expires > now) await p.resend();
  return true;
}

/** → { name, send({ phone, text, code, requestId }) } | null khi chưa có mẫu ZNS cho mã (ALERT_ZALO_OTP_TEMPLATE). */
export function zaloOtpSender(env = process.env, sms = null, fetchImpl = fetch) {
  const wanted = String(env.ALERT_ZALO_PROVIDER || '').trim().toLowerCase();
  let zalo = null;
  if (wanted === 'dryrun') zalo = dryRun('zalo');
  else if (wanted === 'esms' && env.ALERT_ZALO_OTP_TEMPLATE) {
    const p = esmsZalo(env, fetchImpl, 'ALERT_ZALO_OTP_TEMPLATE');
    if (!p.missing.length) zalo = p;
  }
  if (!zalo) return null;
  const base = String(env.ALERT_PUBLIC_URL || env.WEBAPP_PUBLIC_URL || 'https://plc.dieukhientudong.net').replace(/\/$/, '');
  return {
    name: zalo.name,
    async send({ phone, text, code, requestId }) {
      const viaSms = () => sms.send({ phone, text, requestId: `${requestId}-s`.slice(-50) });
      const token = crypto.randomBytes(16).toString('base64url');
      const now = Date.now();
      for (const [k, v] of pendingOtp) if (v.expires <= now) pendingOtp.delete(k);
      if (sms) pendingOtp.set(token, { expires: now + OTP_TTL_MS, resend: viaSms });
      const r = await zalo.send({
        phone, text, data: { [env.ALERT_ZALO_OTP_PARAM || 'otp']: code }, requestId: `${requestId}-z`.slice(-50),
        ...(sms ? { callbackUrl: `${base}/api/alerts/cb/esms-zalo-otp/${token}` } : {}),
      });
      if (r.state !== 'rejected' || !sms) return r;
      pendingOtp.delete(token);
      return viaSms();
    },
  };
}

/** Cuộc gọi đọc mã xác nhận: kịch bản riêng, dùng được cả khi CHƯA có kịch bản cảnh báo (kênh gọi cảnh báo còn tắt). */
export function otpVoiceProvider(env = process.env, fetchImpl = fetch) {
  if (!env.ALERT_ESMS_OTP_VOICE_TEMPLATE) return null;
  const p = esmsVoice({ ...env, ALERT_ESMS_VOICE_TEMPLATE: env.ALERT_ESMS_OTP_VOICE_TEMPLATE }, fetchImpl);
  return p.missing.length ? null : p;
}

/** ALERT_VOICE_PROVIDER / ALERT_SMS_PROVIDER / ALERT_ZALO_PROVIDER: để trống = kênh TẮT. Thiếu khoá cấu hình → tắt kênh, ghi tên biến còn thiếu. */
export function loadProviders(env = process.env, fetchImpl = fetch) {
  const pick = (channel, table, wanted) => {
    const name = String(wanted || '').trim().toLowerCase();
    if (!name) return null;
    if (name === 'dryrun') return dryRun(channel);
    if (!table[name]) { console.error(`[alert] không có nhà cung cấp ${channel}: ${name}`); return null; }
    const p = table[name](env, fetchImpl);
    if (p.missing.length) { console.error(`[alert] ${channel}/${name} thiếu cấu hình: ${p.missing.join(', ')} → tắt kênh`); return null; }
    return p;
  };
  return { voice: pick('voice', VOICE, env.ALERT_VOICE_PROVIDER), sms: pick('sms', SMS, env.ALERT_SMS_PROVIDER), zalo: pick('zalo', ZALO, env.ALERT_ZALO_PROVIDER) };
}
