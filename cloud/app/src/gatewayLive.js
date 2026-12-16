/**
 * SỐ LIỆU LIVE TỔNG QUAN của một gateway, cho CHỦ gateway xem ở đầu tab Thiết bị (webapp/gw-live.js).
 *   - Tốc độ gói / dữ liệu: server tự đếm mọi gói qua broker trong 60 s gần nhất (chỉ giữ RAM). Mọi loại gateway.
 *   - CPU / RAM / flash / nhiệt độ / sóng (board Waveshare): khi chủ đang xem, server bảo board gửi mẫu dày (debug op health.live,
 *     lệnh server ký, By:"owner") trong LIVE_HOLD_SEC; ngừng xem thì board tự về nhịp thường. Chỉ trả các số cơ bản trong BASIC —
 *     nhận định sự cố, log, tên task vẫn chỉ admin xem (gatewayHealth.js).
 */
import { clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { healthLive } from './gatewayHealth.js';
import { netUsageOf } from './netUsage.js';
import { setSentMeter } from './controlPublisher.js';

const WINDOW_SEC = 60;
const BURST_MS = 800;            // telemetry chia nhiều phần gửi sát nhau = một lần gửi
const LIVE_HOLD_SEC = 180;
const RENEW_MS = 150_000;        // gia hạn trước khi board hết giữ
const RETRY_MS = 60_000;         // board không trả lời: thử lại sau
const SAMPLE_FRESH_MS = 75_000;
const ONLINE_MS = 3 * 60_000;
const BASIC = ['hf', 'pf', 'fu', 'fk', 'tk', 'nv', 'c0', 'c1', 'tc', 'up', 'sg', 'lk', 'dr', 'ht', 'pt', 'nu', 'nt'];

const HW_FRESH_MS = 150_000;    // không ai xem: board gửi giám sát ~1 phút/lần
const hwLast = new Map();        // `${site}/${device}` → {at, s}: số đo gửi kèm gói giám sát
const meters = new Map();        // `${site}/${device}` → {from, sec: Map(giây → [upN, upB, downN, downB]), lastUp, sends: [ms]}
const asks = new Map();          // `${site}/${device}` → {at, ok, err, pending}

const trim = (m, now) => {
  const min = Math.floor(now / 1000) - WINDOW_SEC;
  for (const s of m.sec.keys()) { if (s <= min) m.sec.delete(s); else break; }
  while (m.sends.length && m.sends[0] < now - WINDOW_SEC * 1000) m.sends.shift();
};

/** mqttIngest: mỗi gói đi qua broker của một gateway. */
export function meterPacket(site, device, kind, bytes, dir = 'up', now = Date.now()) {
  const key = `${site}/${device}`;
  let m = meters.get(key);
  if (!m) {
    if (meters.size >= 20000) meters.clear();
    m = { from: now, sec: new Map(), lastUp: 0, sends: [], lastTele: 0 };
    meters.set(key, m);
  }
  trim(m, now);
  const s = Math.floor(now / 1000);
  let b = m.sec.get(s);
  if (!b) { b = [0, 0, 0, 0]; m.sec.set(s, b); }
  const i = dir === 'down' ? 2 : 0;
  b[i] += 1; b[i + 1] += bytes;
  if (dir === 'down') return;
  m.lastUp = now;
  if (kind === 'telemetry') {
    if (now - m.lastTele > BURST_MS && m.sends.length < 600) m.sends.push(now);
    m.lastTele = now;
  }
}

/** mqttIngest: board mới gửi "hw":{…} ở đầu gói giám sát. Chỉ đọc phần đầu gói (gói có thể dài), chỉ nhận số (và tên đường mạng). */
export function noteTelemetryHw(site, device, buf, now = Date.now()) {
  const m = /^\{"schema":2,"hw":(\{[^{}]{1,400}\}),/.exec(buf.toString('utf8', 0, 440));
  if (!m) return;
  let hw; try { hw = JSON.parse(m[1]); } catch { return; }
  const s = {};
  for (const k of BASIC) {
    const v = hw[k];
    if (k === 'lk' ? typeof v === 'string' && v.length <= 8 : Number.isFinite(v)) s[k] = v;
  }
  if (hwLast.size >= 20000) hwLast.clear();
  hwLast.set(`${site}/${device}`, { at: now, s });
}

export function trafficOf(site, device, now = Date.now()) {
  const m = meters.get(`${site}/${device}`);
  const out = { windowSec: WINDOW_SEC, upMsgs: 0, upBytes: 0, downMsgs: 0, downBytes: 0, telemetryEveryMs: null, lastUpAt: null };
  if (!m) return out;
  trim(m, now);
  for (const [a, b, c, d] of m.sec.values()) { out.upMsgs += a; out.upBytes += b; out.downMsgs += c; out.downBytes += d; }
  out.windowSec = Math.min(WINDOW_SEC, Math.max(5, Math.round((now - m.from) / 1000)));
  if (m.sends.length > 1) out.telemetryEveryMs = Math.round((m.sends[m.sends.length - 1] - m.sends[0]) / (m.sends.length - 1));
  out.lastUpAt = m.lastUp || null;
  return out;
}

const basic = (s) => Object.fromEntries(BASIC.filter((k) => s?.[k] != null).map((k) => [k, s[k]]));

function latestHealth(db, site, device, now) {
  const hw = hwLast.get(`${site}/${device}`);
  if (hw && now - hw.at < HW_FRESH_MS) return { at: hw.at, live: true, inline: true, s: hw.s };
  const arr = healthLive(site, device).samples;
  const last = arr[arr.length - 1];
  if (last && now - last.at < SAMPLE_FRESH_MS) return { at: last.at, live: true, s: basic(last.s) };
  const row = db.prepare('SELECT at, snap FROM gateway_health_snap WHERE site = ? AND device = ?').get(site, device);
  if (!row && !last) return null;
  if (last && (!row || last.at > row.at)) return { at: last.at, live: false, s: basic(last.s) };
  try { return { at: row.at, live: false, s: basic(JSON.parse(row.snap)) }; } catch { return null; }
}

/** Bảo board gửi mẫu dày. Không chờ board trả lời: mẫu đến qua fwq, webapp đọc ở lần hỏi sau. */
function askLive(dev, { callGateway, label, lte, now }) {
  const key = `${dev.site}/${dev.device}`;
  const a = asks.get(key);
  if (a && (a.pending || now - a.at < (a.ok ? RENEW_MS : RETRY_MS))) return a;
  if (asks.size >= 5000) asks.clear();
  const next = { at: now, ok: a?.ok ?? false, err: a?.err ?? null, pending: true };
  asks.set(key, next);
  const body = JSON.stringify({ Op: 'health.live', Sec: lte ? 30 : 10, Hold: LIVE_HOLD_SEC, By: 'owner' });   // 4G: thưa hơn cho đỡ tốn data
  Promise.resolve(callGateway(dev.mqtt_id, { method: 'POST', path: '/api/debug', body, label, mcu: true, appr: 'debug' }))
    .then((r) => {
      let j = null; try { j = JSON.parse(r.body); } catch { j = null; }
      next.ok = Boolean(j?.Ok);
      next.err = next.ok ? null : String(j?.Err || `http_${r.status}`);
    })
    .catch(() => { next.ok = false; next.err = 'send_failed'; })
    .finally(() => { next.pending = false; });
  return next;
}

export function liveOf(db, site, device, { callGateway, label = 'owner', now = Date.now() } = {}) {
  const cl = db.prepare('SELECT version, last_seen AS seen FROM gateway_clients WHERE site = ? AND device = ?').get(site, device);
  const version = cl?.version || null;
  const mcu = String(version || '').startsWith('mcu');
  const traffic = trafficOf(site, device, now);
  const seenAt = Math.max(cl?.seen || 0, traffic.lastUpAt || 0) || null;
  const online = Boolean(seenAt && now - seenAt < ONLINE_MS);
  const health = mcu ? latestHealth(db, site, device, now) : null;
  let ask = null;
  if (mcu && online && callGateway && !health?.inline) {   // firmware cũ chưa gửi kèm: xin mẫu riêng
    const dev = db.prepare('SELECT site, device, mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device);
    if (dev?.mqtt_id) ask = askLive(dev, { callGateway, label, lte: health?.s?.lk === '4g', now });
  }
  let today = null;
  if (mcu) {
    const u = netUsageOf(db, site, device, now, 1);
    const d = u.days[u.days.length - 1];
    if (d) today = { eth: d.eth || null, wifi: d.wifi || null, '4g': d['4g'] || null, at: u.updatedAt };
  }
  return { now, version, mcu, online, seenAt, traffic, health, today, liveError: ask && !ask.pending ? ask.err : null };
}

export function mountGatewayLive(app, { db, requireAuth, callGateway }) {
  const byMqttId = db.prepare('SELECT site, device FROM devices WHERE mqtt_id = ?');
  setSentMeter((mqttId, bytes) => { const d = byMqttId.get(mqttId); if (d) meterPacket(d.site, d.device, 'sent', bytes, 'down'); });   // chiều xuống
  const limit = rateLimit({ windowMs: 60_000, max: 60, keyFn: (req) => `${clientIp(req)}:gwlive:${req.user?.id || 'na'}` });
  app.post('/api/v1/gateway/live', requireAuth, limit, (req, res) => {
    const g = gatewaysOfUser(db, req.user).find((x) => `${x.site}/${x.device}` === String(req.body?.gw));
    if (!g || g.shared) return res.status(403).json({ error: 'forbidden_gateway' });
    res.json(liveOf(db, g.site, g.device, { callGateway, label: `adm-owner:${req.user.username}` }));
  });
}

export function resetGatewayLive() { meters.clear(); asks.clear(); hwLast.clear(); }
