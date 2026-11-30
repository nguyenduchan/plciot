#!/usr/bin/env node
/**
 * Thử kênh MQTT-over-WSS của board Waveshare THẬT (firmware ≥ mcu-0.5.0, board chỉ nối wss:// qua Cloudflare Tunnel).
 * Chạy TRONG container plciot-app trên VPS (dùng đúng khoá server + user ingest):
 *
 *   docker exec -w /app plciot-app node scripts/live-wss-test.js <site/device> <watch|big|latency|drop> [số]
 *
 *   watch [phút]   : nghe gw/<id>/# trong N phút (mặc định 10) — đếm lần board rớt (status offline = di chúc) / nối lại (online),
 *                    khoảng hở telemetry dài nhất; mỗi 30 s một rpc đo độ trễ. Đạt = không rớt, rpc nào cũng trả lời.
 *   big            : rpc có THÂN lớn đi xuống (100 B / 1 KB / 8,5 KB → frame WebSocket độ dài 7 bit / 16 bit) + trả lời lớn đi lên
 *                    (/api/events, chia phần rpcr) — gói phải nguyên vẹn.
 *   latency [lần]  : N rpc GET /api/ota liên tiếp (mặc định 30) — độ trễ khứ hồi server → Cloudflare → board → server. Chỉ đọc.
 *   drop [lần]     : (cần nsenter, chạy từ HOST — xem drop-wss.sh) chỉ nghe status để đo thời gian rớt → nối lại.
 */
import mqtt from 'mqtt';
import Database from 'better-sqlite3';
import { onRpcReply, callGateway } from '../src/remoteAdmin.js';

const [gw, mode = 'watch', nArg] = process.argv.slice(2);
const [site, device] = String(gw || '').split('/');
const db = new Database(`${process.env.DATA_DIR || '/app/data'}/app.db`, { readonly: true });
const dev = db.prepare('SELECT mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device);
if (!dev?.mqtt_id) { console.error('không thấy gateway', gw); process.exit(2); }
const ID = dev.mqtt_id;
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s ${new Date(Date.now() + 7 * 3600e3).toISOString().slice(11, 19)}`;
const log = (...a) => console.log(ts(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (ok, what) => { ok ? pass++ : fail++; log(ok ? 'PASS' : 'FAIL', what); };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };

const statusLog = []; let lastTele = 0, maxTeleGap = 0, teleCount = 0;
const cli = mqtt.connect(process.env.MQTT_INGEST_URL || process.env.MQTT_URL, {
  username: process.env.MQTT_USER, password: process.env.MQTT_PASS, clientId: `wss-test-${Math.random().toString(16).slice(2, 8)}`,
});
cli.on('connect', () => cli.subscribe(`gw/${ID}/#`));
cli.on('message', (topic, buf, pkt) => {
  const kind = topic.split('/')[2];
  if (kind === 'rpcr') return onRpcReply(ID, buf);
  if (kind === 'status' && !pkt.retain) { statusLog.push({ t: Date.now(), s: buf.toString() }); log(`  [status] ${buf.toString()}`); }
  if (kind === 'telemetry' && !pkt.retain) {
    const now = Date.now(); if (lastTele) maxTeleGap = Math.max(maxTeleGap, now - lastTele); lastTele = now; teleCount++;
  }
});
const rpc = async (method, path, body) => {
  const t = Date.now();
  const r = await callGateway(ID, { method, path, body, label: 'wss-test', mcu: true });
  let b; try { b = JSON.parse(r.body); } catch { b = r.body; }
  return { st: r.status, b, ms: Date.now() - t, len: String(r.body || '').length };
};

async function watch(min) {
  log(`nghe ${min} phút: rớt / nối lại / telemetry / rpc mỗi 30 s`);
  const lat = []; let rpcFail = 0;
  const end = Date.now() + min * 60e3;
  while (Date.now() < end) {
    const r = await rpc('GET', '/api/ota');
    if (r.st === 200) lat.push(r.ms); else { rpcFail++; log('  rpc lỗi', r.st); }
    await sleep(30_000);
  }
  const off = statusLog.filter((x) => x.s === 'offline').length, on = statusLog.filter((x) => x.s === 'online').length;
  log(`  rpc ${lat.length} lần: trung vị ${pct(lat, 0.5)} ms, p95 ${pct(lat, 0.95)} ms, lỗi ${rpcFail}`);
  log(`  telemetry ${teleCount} gói, hở dài nhất ${(maxTeleGap / 1000).toFixed(1)} s`);
  check(off === 0 && on === 0, `kết nối WSS không rớt trong ${min} phút (offline ${off}, nối lại ${on})`);
  check(rpcFail === 0, 'mọi rpc qua WSS đều trả lời');
}

async function big() {
  for (const n of [100, 1000, 8500]) {
    const body = JSON.stringify({ pad: 'x'.repeat(n) });   // GET bỏ qua thân — chỉ để gói đi xuống dài n byte
    const r = await rpc('GET', '/api/ota', body);
    check(r.st === 200 && r.b?.Version, `xuống: rpc thân ${body.length} B (frame WS ${body.length + 300 > 125 ? '16 bit' : '7 bit'}) → ${r.st} sau ${r.ms} ms`);
  }
  const ev = await rpc('GET', '/api/events');
  const list = Array.isArray(ev.b) ? ev.b : (ev.b?.Events || ev.b?.events || []);
  check(ev.st === 200 && list.length > 0, `lên: trả lời lớn /api/events ${ev.len} B (chia phần rpcr), ${list.length} sự kiện, JSON nguyên vẹn, ${ev.ms} ms`);
  const cfg = await rpc('GET', '/api/config');
  check(cfg.st === 200 && typeof cfg.b === 'object', `lên: /api/config ${cfg.len} B, ${cfg.ms} ms`);
}

async function latency(n) {
  const lat = []; let bad = 0;
  for (let i = 0; i < n; i++) { const r = await rpc('GET', '/api/ota'); if (r.st === 200) lat.push(r.ms); else bad++; }
  log(`  ${lat.length}/${n} rpc: min ${Math.min(...lat)} · trung vị ${pct(lat, 0.5)} · p95 ${pct(lat, 0.95)} · max ${Math.max(...lat)} ms`);
  check(bad === 0 && pct(lat, 0.95) < 3000, `độ trễ khứ hồi qua WSS: p95 < 3 s, không lỗi (${bad} lỗi)`);
}

/** Chờ di chúc offline (broker thấy rớt) rồi online (board nối lại); in thời gian. Script drop-wss.sh cắt kết nối từ host. */
async function drop(n) {
  const res = [];
  for (let i = 0; i < n; i++) {
    log(`lượt ${i + 1}/${n}: chờ cắt kết nối (drop-wss.sh)…`);
    const k = statusLog.length;
    let offAt = 0, onAt = 0;
    const end = Date.now() + 120_000;
    while (Date.now() < end && !onAt) {
      await sleep(200);
      for (const x of statusLog.slice(k)) { if (x.s === 'offline' && !offAt) offAt = x.t; if (x.s === 'online' && offAt && !onAt) onAt = x.t; }
    }
    if (!offAt) { check(false, `lượt ${i + 1}: không thấy board rớt`); continue; }
    const sec = onAt ? (onAt - offAt) / 1000 : NaN;
    res.push(sec);
    check(Boolean(onAt), `lượt ${i + 1}: rớt → board tự nối lại qua WSS sau ${sec.toFixed(1)} s`);
    if (onAt) { const r = await rpc('GET', '/api/ota'); check(r.st === 200, `lượt ${i + 1}: rpc sau khi nối lại → ${r.st}`); }
  }
  const ok = res.filter((x) => !Number.isNaN(x));
  if (ok.length) log(`  thời gian nối lại: ${ok.map((x) => x.toFixed(1)).join(', ')} s (thiết kế: chờ ngẫu nhiên 0–30 s + bắt tay)`);
  if (ok.length >= 2) check(new Set(ok.map((x) => Math.round(x))).size > 1, 'thời gian nối lại khác nhau giữa các lượt (có trễ ngẫu nhiên)');
}

cli.once('connect', async () => {
  try {
    await sleep(1500);
    const n = Number(nArg) || 0;
    if (mode === 'watch') await watch(n || 10);
    else if (mode === 'big') await big();
    else if (mode === 'latency') await latency(n || 30);
    else if (mode === 'drop') await drop(n || 3);
    else console.error('chế độ không rõ');
  } catch (e) { fail++; console.error(e); }
  log(`KẾT QUẢ: ${pass} đạt, ${fail} lỗi`);
  cli.end(); process.exit(fail ? 1 : 0);
});
