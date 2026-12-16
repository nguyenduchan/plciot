/**
 * Đường vào webapp: TRỰC TIẾP VPS (mặc định) hay qua CLOUDFLARE (dự phòng khi bị tấn công). Docs: docs/WEB-DIRECT.md.
 *
 * Một tên miền (WEB_DOMAIN, vd. plc.dieukhientudong.net) cho cả hai chế độ nên passkey, phiên đăng nhập và link không đổi:
 *   direct: bản ghi A → IP VPS, DNS only (TTL 60) + container Caddy chạy (cổng 80/443 mở)
 *   cf    : CNAME → <tunnel>.cfargotunnel.com, proxied + container Caddy dừng (VPS không mở cổng web nào)
 * Dùng chung cho API admin (trang Hệ thống) và CLI (scripts/web-path.js, cloud/scripts/web-path.sh).
 */
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { setDirectMqtt, directMqttState } from './directMqtt.js';

const env = (k, d = '') => String(process.env[k] ?? d).trim();
const CF = 'https://api.cloudflare.com/client/v4';
export const MODES = ['direct', 'cf'];

export const webDomain = () => env('WEB_DOMAIN') || 'plc.dieukhientudong.net';
const caddyContainer = () => env('WEB_CADDY_CONTAINER') || 'plciot-caddy';
const stateFile = () => path.join(env('DATA_DIR') || './data', 'web-path.json');

export function enabled() { return Boolean(env('CF_API_TOKEN')); }

/** Mã tunnel: WEB_TUNNEL_ID hoặc giải từ TUNNEL_TOKEN (base64 JSON {a,t,s}). */
export function tunnelId() {
  if (env('WEB_TUNNEL_ID')) return env('WEB_TUNNEL_ID');
  try { return JSON.parse(Buffer.from(env('TUNNEL_TOKEN'), 'base64').toString('utf8')).t || ''; } catch { return ''; }
}

export function directIp() { return env('WEB_DIRECT_IP') || env('MQTT_PUBLIC_IP'); }

/** mode: chế độ đã chọn; mqtt: đổi web thì đổi luôn MQTT thẳng của board (mặc định có); auto: tự chuyển sang Cloudflare khi quá tải (webWatch.js, mặc định tắt). */
export function readState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { /* chưa có */ }
  return { mode: 'direct', mqtt: true, auto: false, ...s };
}
export function writeState(s) { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify({ ...readState(), ...s })); }

async function cf(method, p, body) {
  const r = await fetch(`${CF}${p}`, {
    method,
    headers: { Authorization: `Bearer ${env('CF_API_TOKEN')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) throw new Error(`cloudflare: ${(j.errors || []).map((e) => e.message).join('; ') || r.status}`);
  return j.result;
}

async function zoneId() {
  if (env('CF_ZONE_ID')) return env('CF_ZONE_ID');
  const parts = webDomain().split('.');
  const zone = env('CF_ZONE_NAME') || parts.slice(-2).join('.');
  const z = await cf('GET', `/zones?name=${encodeURIComponent(zone)}`);
  if (!z[0]) throw new Error(`cloudflare: không thấy zone ${zone}`);
  return z[0].id;
}

async function findRecord(zid) {
  const rs = await cf('GET', `/zones/${zid}/dns_records?name=${encodeURIComponent(webDomain())}`);
  return rs.find((r) => r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME') || null;
}

function docker(args) {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { timeout: 30000 }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(String(out).trim())));
  });
}

async function caddyRunning() {
  try { return (await docker(['inspect', '-f', '{{.State.Running}}', caddyContainer()])) === 'true'; } catch { return false; }
}

/** Caddy trả được chứng chỉ đúng tên miền chưa (nếu chưa mà chuyển DNS sang direct thì người dùng gặp lỗi TLS). */
function caddyCertOk() {
  return new Promise((resolve) => {
    const s = tls.connect({ host: env('WEB_CADDY_HOST') || 'caddy', port: 443, servername: webDomain(), rejectUnauthorized: false, timeout: 5000 }, () => {
      const c = s.getPeerCertificate();
      const ok = Boolean(c && c.valid_to && new Date(c.valid_to) > new Date() && (String(c.subject?.CN || '') === webDomain() || String(c.subjectaltname || '').includes(`DNS:${webDomain()}`)));
      s.destroy(); resolve(ok);
    });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

export async function status() {
  const st = readState();
  const out = {
    enabled: enabled(), domain: webDomain(), want: st.mode, since: st.at || null, by: st.by || null, reason: st.reason || '',
    auto: st.auto, mqtt: st.mqtt, boardDirect: directMqttState().enabled,
    directIp: directIp(), tunnel: Boolean(tunnelId()), caddy: await caddyRunning(),
  };
  if (!out.enabled) return { ...out, dns: null, mode: null };
  const zid = await zoneId();
  const rec = await findRecord(zid);
  out.dns = rec ? { type: rec.type, content: rec.content, proxied: Boolean(rec.proxied), ttl: rec.ttl } : null;
  out.mode = !rec ? null : (rec.proxied || rec.type === 'CNAME' ? 'cf' : 'direct');
  return out;
}

async function putRecord(zid, rec, body) {
  const full = { name: webDomain(), ...body };
  if (!rec) return cf('POST', `/zones/${zid}/dns_records`, full);
  try { return await cf('PUT', `/zones/${zid}/dns_records/${rec.id}`, full); } catch (e) {
    await cf('DELETE', `/zones/${zid}/dns_records/${rec.id}`);   // không đổi kiểu tại chỗ được: xoá rồi tạo lại
    return cf('POST', `/zones/${zid}/dns_records`, full);
  }
}

let stopTimer = null;

/**
 * Đổi chế độ. cf: `stopAfterSec` (mặc định 60) = chờ DNS đổi rồi mới dừng Caddy; 0 = dừng ngay (đang bị tấn công).
 */
export async function setMode(mode, { by = 'cli', stopAfterSec = 60, mqtt, reason = '' } = {}) {
  if (!MODES.includes(mode)) throw new Error('mode phải là direct hoặc cf');
  if (!enabled()) throw new Error('chưa đặt CF_API_TOKEN');
  const zid = await zoneId();
  const rec = await findRecord(zid);
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  if (mode === 'direct') {
    if (!directIp()) throw new Error('chưa đặt WEB_DIRECT_IP');
    if (!(await caddyRunning())) await docker(['start', caddyContainer()]);
    let ok = false;
    for (let i = 0; i < 15 && !ok; i++) { ok = await caddyCertOk(); if (!ok) await new Promise((r) => setTimeout(r, 2000)); }
    if (!ok) throw new Error('Caddy chưa có chứng chỉ cho tên miền (xem log plciot-caddy, kiểm CF_API_TOKEN) — chưa đổi DNS');
    await putRecord(zid, rec, { type: 'A', content: directIp(), proxied: false, ttl: 60 });
  } else {
    if (!tunnelId()) throw new Error('chưa có WEB_TUNNEL_ID / TUNNEL_TOKEN');
    await putRecord(zid, rec, { type: 'CNAME', content: `${tunnelId()}.cfargotunnel.com`, proxied: true, ttl: 1 });
    const stop = () => docker(['stop', caddyContainer()]).catch(() => {});
    if (stopAfterSec <= 0) await stop(); else { stopTimer = setTimeout(stop, stopAfterSec * 1000); stopTimer.unref?.(); }
  }
  const withBoards = mqtt ?? readState().mqtt;
  if (withBoards) setDirectMqtt(mode === 'direct', by);   // board: cf → WSS qua Cloudflare; direct → MQTTS thẳng VPS (nhận trong ≤ 1 phút)
  writeState({ mode, at: new Date().toISOString(), by, reason, mqtt: Boolean(withBoards) });
  return status();
}

/** Sau mỗi lần deploy (docker compose up -d bật lại Caddy): đưa container về đúng chế độ đã chọn. */
export async function apply() {
  const { mode } = readState();
  if (mode === 'cf' && (await caddyRunning())) await docker(['stop', caddyContainer()]);
  if (mode === 'direct' && !(await caddyRunning())) await docker(['start', caddyContainer()]);
  return { mode };
}

export function mountWebPath(app, { gate, writeGate, db, audit, clientIp, metrics = () => null, health = () => null }) {
  app.get('/api/admin/web-path', ...gate, async (_req, res) => {
    try { res.json({ ...(await status()), metrics: metrics(), health: health() }); } catch (e) { res.status(502).json({ error: 'web_path_failed', message: e.message }); }
  });
  /** Tuỳ chọn: auto (tự chuyển khi quá tải), mqtt (đổi web thì đổi luôn MQTT thẳng của board). */
  app.put('/api/admin/web-path/settings', ...writeGate, (req, res) => {
    const patch = {};
    for (const k of ['auto', 'mqtt']) if (typeof req.body?.[k] === 'boolean') patch[k] = req.body[k];
    writeState(patch);
    audit(db, 'admin_web_path', { userId: req.user.id, ip: clientIp(req), detail: `settings ${JSON.stringify(patch)}` });
    res.json({ ok: true, ...readState() });
  });
  app.put('/api/admin/web-path', ...writeGate, async (req, res) => {
    const mode = String(req.body?.mode || '');
    if (!MODES.includes(mode)) return res.status(400).json({ error: 'bad_mode' });
    try {
      const mqtt = typeof req.body?.mqtt === 'boolean' ? req.body.mqtt : undefined;
      const r = await setMode(mode, { by: req.user?.username || 'admin', stopAfterSec: req.body?.now ? 0 : 60, mqtt });
      audit(db, 'admin_web_path', { userId: req.user.id, ip: clientIp(req), detail: `${mode}${r.mqtt ? ' + MQTT board' : ''}` });
      res.json(r);
    } catch (e) { res.status(502).json({ error: 'web_path_failed', message: e.message }); }
  });
}
