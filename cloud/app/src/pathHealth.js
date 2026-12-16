/**
 * Theo dõi HAI ĐƯỜNG tới server — trực tiếp tới VPS và qua Cloudflare — cho board/gateway (MQTT) và webapp. Docs: docs/WEB-DIRECT.md (mục "Luôn có hai đường").
 *
 * Mỗi phút đo từ trong VPS (mỗi đường đo ĐỦ chặng, không chỉ "container đang chạy"):
 *   mqttDirect  TLS tới IP công khai VPS cổng MQTTS (HAProxy) — chứng chỉ khớp một trong các pin của board
 *   mqttWss     nâng cấp WebSocket tới MQTT_PUBLIC_WSS — ra Cloudflare rồi qua tunnel về broker (đúng đường dự phòng của board)
 *   webDirect   HTTPS tới IP VPS với tên miền webapp — Caddy + chứng chỉ (còn hạn) + app trả /api/health
 *   webCf       HTTPS tới tên miền admin (luôn đi Cloudflare Tunnel) — chứng minh tunnel + Cloudflare + app đang thông
 *   cfToken     CF_API_TOKEN còn hiệu lực (không thì nút "Chuyển Cloudflare" / "Trực tiếp" không đổi được DNS)
 * Hỏng liên tiếp FAILS lần → báo admin (web push) một lần cho mỗi sự cố, và báo khi phục hồi. Cả hai đường cùng hỏng thì báo mức khẩn.
 * Chế độ "tự chuyển" (webPath auto, mặc định tắt): đang ở direct mà webDirect hỏng liên tiếp + webCf còn tốt → tự sang Cloudflare.
 * Ở chế độ cf Caddy dừng có chủ ý nên webDirect = "đóng" (không báo lỗi).
 */
import tls from 'node:tls';
import https from 'node:https';
import { readState, setMode, enabled, webDomain, directIp } from './webPath.js';
import { mqttPublicEndpoints } from './contract.js';
import { tellAdmins } from './webWatch.js';

const env = (k, d = '') => String(process.env[k] ?? d).trim();
const EVERY_MS = 60_000;
const FAILS = 3;
const PROBE_MS = 8_000;
const TOKEN_EVERY = 10;     // kiểm token mỗi 10 phút
const CERT_WARN_MQTT_DAYS = 90;   // chứng chỉ MQTTS tự ký (haproxy-entrypoint.sh: 825 ngày): nhắc admin khi còn ngần này ngày
const CERT_WARN_WEB_DAYS = 20;    // chứng chỉ web: Caddy tự gia hạn khi còn ~30 ngày — còn ≤ 20 ngày mà chưa đổi = gia hạn đang hỏng (token / DNS-01)
const NAMES = {
  mqttDirect: 'MQTT thẳng tới VPS (board / gateway)',
  mqttWss: 'MQTT qua Cloudflare (board / gateway)',
  webDirect: 'Webapp trực tiếp VPS',
  webCf: 'Webapp qua Cloudflare',
  cfToken: 'Token Cloudflare (đổi DNS)',
};

const probes = Object.fromEntries(Object.keys(NAMES).map((k) => [k, { ok: null, state: 'chưa đo', ms: null, detail: '', warn: '', warned: false, fails: 0, since: null, alerted: false }]));
let snapAt = 0;
let tick = 0;
let tripping = false;
let lastAuto = 0;

/** TLS handshake; trả {ms, cert}. Không gửi gì thêm (HAProxy cắt sau 5 s nếu không có CONNECT — ta đóng trước). */
function tlsProbe({ host, port, servername }) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const s = tls.connect({ host, port, servername, rejectUnauthorized: false, timeout: PROBE_MS, ALPNProtocols: ['mqtt'] }, () => {
      const cert = s.getPeerCertificate();
      s.destroy(); resolve({ ms: Date.now() - t0, cert });
    });
    s.on('error', reject);
    s.on('timeout', () => { s.destroy(); reject(new Error('quá hạn khi bắt tay TLS')); });
  });
}

const daysLeft = (cert) => (cert?.valid_to ? Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000) : null);
const hexOf = (fp) => String(fp || '').replace(/:/g, '').toLowerCase();

async function probeMqttDirect() {
  const ep = mqttPublicEndpoints(0);
  const host = env('MQTT_PUBLIC_IP') || ep.host;
  const port = Number(env('PUB_PORT_MQTTS') || 48263);
  if (!host) return { ok: false, detail: 'chưa đặt MQTT_PUBLIC_HOST / MQTT_PUBLIC_IP' };
  let r;
  try { r = await tlsProbe({ host, port, servername: env('MQTT_DOMAIN') || host }); } catch (e) {
    throw new Error(`${e.message} — kiểm HAProxy (docker logs plciot-haproxy) hoặc dải Docker trong cloud/config/trusted.lst (bộ lọc IP Việt Nam chặn app đo)`);
  }
  const { ms, cert } = r;
  const pins = (ep.pins || []).map((p) => String(p).toLowerCase());
  if (pins.length && !pins.includes(hexOf(cert.fingerprint256))) return { ok: false, ms, detail: 'chứng chỉ broker KHÔNG khớp pin của board — board sẽ từ chối đường thẳng' };
  const d = daysLeft(cert);
  // Board / gateway chỉ so DẤU VÂN TAY (setInsecure + verify, không kiểm ngày) nên chứng chỉ tự ký quá hạn vẫn nối được: không tính là hỏng, chỉ nhắc sớm để đổi sang bản dự phòng.
  const warn = d !== null && d <= CERT_WARN_MQTT_DAYS
    ? `chứng chỉ MQTTS ${d <= 0 ? 'ĐÃ hết hạn' : `còn ${d} ngày`} — board chỉ so dấu vân tay nên vẫn nối được, nhưng nên đổi sang bản dự phòng (docs/MQTT-CERT-ROTATION.md)` : '';
  return { ok: true, ms, detail: `${host}:${port} chứng chỉ còn ${d ?? '?'} ngày${pins.length ? ' (khớp pin)' : ''}`, warn };
}

function probeUpgrade(url) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const u = new URL(url.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
    const req = https.request({
      host: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', timeout: PROBE_MS, agent: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Protocol': 'mqtt' },
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve({ ok: true, ms: Date.now() - t0, detail: `${u.hostname} nâng cấp WebSocket 101` }); });
    req.on('response', (res) => { res.resume(); resolve({ ok: false, ms: Date.now() - t0, detail: `${u.hostname} trả HTTP ${res.statusCode} (cần 101)` }); });
    req.on('timeout', () => { req.destroy(); reject(new Error('quá hạn')); });
    req.on('error', reject);
    req.end();
  });
}

async function probeMqttWss() {
  const url = mqttPublicEndpoints(0).wss;
  if (!url) return { ok: false, detail: 'chưa đặt MQTT_PUBLIC_WSS' };
  return probeUpgrade(url);
}

/** GET /api/health; servername = tên để kiểm chứng chỉ; host = nơi nối thật (IP VPS hoặc tên miền). */
function httpsHealth({ host, servername }) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const req = https.get({ host, port: 443, path: '/api/health', servername, headers: { Host: servername }, timeout: PROBE_MS, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 400) body += c; });
      res.on('end', () => {
        const d = daysLeft(res.socket?.getPeerCertificate?.());
        const warn = d !== null && d <= CERT_WARN_WEB_DAYS && d > 5
          ? `chứng chỉ ${servername} còn ${d} ngày mà chưa được gia hạn — kiểm CF_API_TOKEN (DNS-01) và log plciot-caddy` : '';
        resolve({ ok: res.statusCode === 200 && /"ok"\s*:\s*true/.test(body) && (d === null || d > 5), ms: Date.now() - t0, detail: `HTTP ${res.statusCode}, chứng chỉ còn ${d ?? '?'} ngày`, warn });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('quá hạn')); });
    req.on('error', reject);
  });
}

async function probeWebDirect() {
  const ip = directIp();
  if (!ip) return { ok: false, detail: 'chưa đặt WEB_DIRECT_IP' };
  return httpsHealth({ host: ip, servername: webDomain() });
}

async function probeWebCf() {
  const host = env('ADMIN_HOST') || (readState().mode === 'cf' ? webDomain() : '');
  if (!host) return { ok: null, state: 'bỏ qua', detail: 'chưa đặt ADMIN_HOST nên không có tên luôn đi Cloudflare để đo' };
  return httpsHealth({ host, servername: host });
}

async function probeToken() {
  if (!enabled()) return { ok: false, detail: 'chưa đặt CF_API_TOKEN' };
  const r = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', { headers: { Authorization: `Bearer ${env('CF_API_TOKEN')}` }, signal: AbortSignal.timeout(PROBE_MS) });
  const j = await r.json().catch(() => ({}));
  return { ok: Boolean(j.success && j.result?.status === 'active'), detail: j.success ? `token ${j.result?.status}` : (j.errors || []).map((e) => e.message).join('; ') || `HTTP ${r.status}` };
}

async function run(key, fn) {
  const p = probes[key];
  let r;
  try { r = await fn(); } catch (e) { r = { ok: false, detail: String(e.message || e) }; }
  const was = p.ok;
  p.ok = r.ok; p.ms = r.ms ?? null; p.detail = r.detail || ''; p.warn = r.warn || ''; p.state = r.state || (r.ok === null ? 'bỏ qua' : r.ok ? 'tốt' : 'hỏng');
  if (r.ok === false) p.fails += 1; else if (r.ok === true) p.fails = 0;
  if (was !== r.ok) p.since = new Date().toISOString();
}

async function alertIfNeeded(db) {
  const bothDown = (a, b) => probes[a].fails >= FAILS && probes[b].fails >= FAILS;
  for (const [key, p] of Object.entries(probes)) {
    if (p.warn && !p.warned) { p.warned = true; await tellAdmins(db, `Chứng chỉ sắp hết hạn: ${NAMES[key]}`, p.warn, 'cert-expiry'); } else if (!p.warn) { p.warned = false; }
    if (p.fails >= FAILS && !p.alerted) {
      p.alerted = true;
      const pair = { mqttDirect: 'mqttWss', mqttWss: 'mqttDirect', webDirect: 'webCf', webCf: 'webDirect' }[key];
      const both = pair && bothDown(key, pair);
      await tellAdmins(db, both ? `⚠️ CẢ HAI đường hỏng: ${NAMES[key]}` : `Đường dự phòng hỏng: ${NAMES[key]}`, `${p.detail || 'không đo được'}. Vào Hệ thống → Đường vào web.`, 'path-health');
    } else if (p.ok === true && p.alerted) {
      p.alerted = false;
      await tellAdmins(db, `Đã phục hồi: ${NAMES[key]}`, p.detail, 'path-health');
    }
  }
}

async function autoFailover(db) {
  const st = readState();
  const d = probes.webDirect;
  if (!st.auto || !enabled() || st.mode !== 'direct' || tripping) return;
  if (d.fails < FAILS || probes.webCf.ok !== true) return;       // chỉ chuyển khi đường kia còn tốt
  if (Date.now() - lastAuto < 3600_000) return;                   // tối đa một lần mỗi giờ (chống nhảy qua lại)
  tripping = true; lastAuto = Date.now();
  const reason = `đường trực tiếp hỏng ${d.fails} lần đo liền (${d.detail}); đường Cloudflare còn tốt`;
  console.error(`[pathHealth] chuyển sang Cloudflare — ${reason}`);
  try {
    await setMode('cf', { by: 'auto', stopAfterSec: 0, reason });
    await tellAdmins(db, 'Web đã tự chuyển sang Cloudflare', `${reason}. Sửa xong thì vào Hệ thống → Đường vào web để quay về.`, 'web-path');
  } catch (e) { console.error('[pathHealth] không chuyển được:', e.message); }
  finally { tripping = false; }
}

export async function checkPaths(db) {
  const mode = readState().mode;
  tick += 1;
  const jobs = [run('mqttDirect', probeMqttDirect), run('mqttWss', probeMqttWss), run('webCf', probeWebCf)];
  if (mode === 'cf') {   // Caddy dừng có chủ ý: đường trực tiếp "đóng", không phải lỗi
    Object.assign(probes.webDirect, { ok: null, state: 'đóng', detail: 'đang ở chế độ Cloudflare — Caddy dừng có chủ ý', ms: null, fails: 0, alerted: false });
  } else jobs.push(run('webDirect', probeWebDirect));
  if (tick === 1 || tick % TOKEN_EVERY === 0) jobs.push(run('cfToken', probeToken));
  await Promise.all(jobs);
  snapAt = Date.now();
  if (db) { await alertIfNeeded(db); await autoFailover(db); }
}

export const healthSnapshot = () => ({
  at: snapAt || null, every: EVERY_MS / 1000, failsToAlert: FAILS,
  paths: Object.fromEntries(Object.entries(probes).map(([k, p]) => [k, { name: NAMES[k], ok: p.ok, state: p.state, ms: p.ms, detail: p.detail, warn: p.warn, fails: p.fails, since: p.since }])),
});

export function startPathHealth(db) {
  const go = () => checkPaths(db).catch((e) => console.error('[pathHealth]', e.message));
  setTimeout(go, 20_000).unref?.();
  setInterval(go, EVERY_MS).unref?.();
}
