/**
 * Adapter tổng đài gọi tự động / SMS tại Việt Nam — docs/ALERT-CALL-SMS.md.
 *   gọi : esms (eVoice, kịch bản đăng ký trước) | stringee (callout + SCCO talk/input) | dryrun
 *   SMS : esms | stringee | speedsms | dryrun
 * Mọi adapter trả { state: 'accepted' | 'rejected' | 'unknown', ref?, error? }:
 *   rejected = nhà cung cấp từ chối rõ ràng; unknown = mất mạng / timeout / lỗi 5xx (có thể đã gửi → KHÔNG gửi lại ngay).
 * eSMS và SpeedSMS đặt khoá + số điện thoại trong URL (GET): KHÔNG BAO GIỜ log URL hay thông báo lỗi chứa URL.
 */
import crypto from 'node:crypto';

const TIMEOUT_MS = 10_000;

const rejected = (error) => ({ state: 'rejected', error: String(error || 'rejected').slice(0, 120) });
const unknown = (error) => ({ state: 'unknown', error: String(error || 'unknown').slice(0, 120) });
const accepted = (ref) => ({ state: 'accepted', ref: ref ? String(ref).trim().slice(0, 120) : '' });

/** 0912345678 → 84912345678 (Stringee dùng dạng mã quốc gia). */
export const intlPhone = (p) => (p.startsWith('0') ? `84${p.slice(1)}` : p);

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
    async send({ phone, vars, requestId, callbackUrl }) {
      const q = new URLSearchParams({
        ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, TemplateId: env.ALERT_ESMS_VOICE_TEMPLATE, Phone: phone,
        // thứ tự biến trong kịch bản đăng ký: {trạm}, {loại cảnh báo}
        VariableListStr: [vars.station, vars.type].map((v) => String(v).replaceAll('|', ' ')).join('||'),
        Voice: env.ALERT_ESMS_VOICE || 'female', Speed: env.ALERT_ESMS_SPEED || '0',
        RequestId: requestId, CallbackUrl: callbackUrl,
      });
      const r = await call(fetchImpl, `https://voiceapi.esms.vn/MainService.svc/json/MakeCallTemplate_V2?${q}`, { method: 'GET' });
      return r.fail || esmsResult(r.body);
    },
  };
}

function esmsSms(env, fetchImpl) {
  const type = env.ALERT_ESMS_SMS_TYPE || '8';                          // 8 = đầu số cố định, 2 = brandname CSKH
  const need = ['ALERT_ESMS_API_KEY', 'ALERT_ESMS_SECRET', ...(type === '2' ? ['ALERT_ESMS_BRANDNAME'] : [])];
  return {
    name: 'esms',
    missing: need.filter((k) => !env[k]),
    async send({ phone, text, requestId }) {
      const body = {
        ApiKey: env.ALERT_ESMS_API_KEY, SecretKey: env.ALERT_ESMS_SECRET, Phone: phone, Content: text,
        SmsType: type, IsUnicode: '0', RequestId: requestId, Sandbox: env.ALERT_ESMS_SANDBOX === '1' ? '1' : '0',
        ...(type === '2' ? { Brandname: env.ALERT_ESMS_BRANDNAME } : {}),
      };
      const r = await call(fetchImpl, 'https://rest.esms.vn/MainService.svc/json/SendMultipleMessage_V4_post_json/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return r.fail || esmsResult(r.body);
    },
  };
}

/* ---------- Stringee ---------- */
export function stringeeToken(keySid, keySecret, now = Date.now()) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b({ typ: 'JWT', alg: 'HS256', cty: 'stringee-api;v=1' });
  const pay = b({ jti: `${keySid}-${now}-${crypto.randomBytes(4).toString('hex')}`, iss: keySid, exp: Math.floor(now / 1000) + 300, rest_api: true });
  return `${head}.${pay}.${crypto.createHmac('sha256', keySecret).update(`${head}.${pay}`).digest('base64url')}`;
}
const stringeeHeaders = (env) => ({ 'Content-Type': 'application/json', 'X-STRINGEE-AUTH': stringeeToken(env.ALERT_STRINGEE_KEY_SID, env.ALERT_STRINGEE_KEY_SECRET) });

function stringeeVoice(env, fetchImpl) {
  return {
    name: 'stringee',
    missing: ['ALERT_STRINGEE_KEY_SID', 'ALERT_STRINGEE_KEY_SECRET', 'ALERT_STRINGEE_FROM'].filter((k) => !env[k]),
    async send({ phone, answerUrl }) {
      const side = (number) => ({ type: 'external', number, alias: number });
      const body = { from: side(env.ALERT_STRINGEE_FROM), to: [side(intlPhone(phone))], answer_url: answerUrl };
      const r = await call(fetchImpl, 'https://api.stringee.com/v1/call2/callout', { method: 'POST', headers: stringeeHeaders(env), body: JSON.stringify(body) });
      if (r.fail) return r.fail;
      return r.body.r === 0 ? accepted(r.body.call_id) : rejected(`stringee_${r.body.r}`);
    },
  };
}

function stringeeSms(env, fetchImpl) {
  return {
    name: 'stringee',
    missing: ['ALERT_STRINGEE_KEY_SID', 'ALERT_STRINGEE_KEY_SECRET', 'ALERT_STRINGEE_BRANDNAME'].filter((k) => !env[k]),
    async send({ phone, text }) {
      const body = { sms: [{ from: env.ALERT_STRINGEE_BRANDNAME, to: intlPhone(phone), text }] };
      const r = await call(fetchImpl, 'https://api.stringee.com/v1/sms', { method: 'POST', headers: stringeeHeaders(env), body: JSON.stringify(body) });
      if (r.fail) return r.fail;
      const first = r.body.result?.[0];
      return first && Number(first.r) === 0 ? accepted('') : rejected(`stringee_${first?.r ?? r.body.r ?? 'invalid'}`);
    },
  };
}

/* ---------- SpeedSMS (chỉ SMS: API thoại của họ chỉ đọc mã OTP) ---------- */
function speedSms(env, fetchImpl) {
  return {
    name: 'speedsms',
    missing: ['ALERT_SPEEDSMS_TOKEN'].filter((k) => !env[k]),
    async send({ phone, text }) {
      const q = new URLSearchParams({ 'access-token': env.ALERT_SPEEDSMS_TOKEN, to: phone, content: text, type: env.ALERT_SPEEDSMS_TYPE || '2', sender: env.ALERT_SPEEDSMS_SENDER || '' });
      const r = await call(fetchImpl, `https://api.speedsms.vn/index.php/sms/send?${q}`, { method: 'GET' });
      if (r.fail) return r.fail;
      if (r.body.status === 'success') return accepted(r.body.data?.tranId);
      return String(r.body.code) === '500' ? unknown('speedsms_500') : rejected(`speedsms_${r.body.code || 'error'}`);
    },
  };
}

/* ---------- giả lập: không gửi gì ra ngoài ---------- */
export function dryRun(channel, sent = [], reply = () => accepted(`dry-${sent.length}`)) {
  return {
    name: 'dryrun', missing: [], sent,
    async send(msg) {
      sent.push({ channel, ...msg });
      console.log(`[alert dryrun] ${channel} ${String(msg.phone).slice(0, 3)}xxxx${String(msg.phone).slice(-3)}: ${msg.text}`);
      return reply(msg);
    },
  };
}

const VOICE = { esms: esmsVoice, stringee: stringeeVoice };
const SMS = { esms: esmsSms, stringee: stringeeSms, speedsms: speedSms };

/** ALERT_VOICE_PROVIDER / ALERT_SMS_PROVIDER: để trống = kênh TẮT. Thiếu khoá cấu hình → tắt kênh, ghi tên biến còn thiếu. */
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
  return { voice: pick('voice', VOICE, env.ALERT_VOICE_PROVIDER), sms: pick('sms', SMS, env.ALERT_SMS_PROVIDER) };
}
