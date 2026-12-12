#!/usr/bin/env node
/**
 * TẠO ĐIỀU KIỆN cho full sanity (tools/full_sanity.py — docs/FULL-SANITY.md): việc kiểm chức năng do trình duyệt thao tác như người dùng thật.
 * Chạy TRONG container plciot-app:  docker exec -i -w /app plciot-app node scripts/live-sanity.js [--probe]
 * Tạo 2 tài khoản thử zzsanity_* (không có mật khẩu, chỉ có phiên do script cấp) + 1 gateway ảo gửi số liệu qua MQTTS công khai,
 * giữ sống tới khi nhận "cleanup" / stdin đóng → XOÁ SẠCH và báo dữ liệu còn sót.
 * Lệnh qua stdin (mỗi dòng): offline | online | value <thiết bị.trường> [số] | mute | unmute | session a | session b | cleanup. Ra: mỗi dòng "@@TÊN {json}" (GATEWAY_RX = gateway ảo nhận lệnh).
 * --probe: thêm một lượt dò bảo mật qua API (không phiên, chéo tài khoản, dữ liệu rác).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mqtt from 'mqtt';
import { makeGateway } from './gw-identity.js';
import { openDb, findUserByUsername } from '../src/db.js';
import { createAppSession, signToken } from '@plciot/security';
import { deleteOwnAccount } from '../src/accountData.js';
import { createUser } from '../src/adminUsers.js';
import { setGatewayPlan } from '../src/tagPlans.js';
import { rebuildAclFromUsers, reloadMosquitto } from '../src/mqttProvision.js';

const LOCAL = 'http://127.0.0.1:3080';
const PUBLIC = process.env.SANITY_PUBLIC || 'https://plc.dieukhientudong.net';
const DATA_DIR = process.env.DATA_DIR || '/app/data';
const PREFIX = 'zzsanity_';
const MQTT_URL = process.env.SANITY_MQTT || process.env.MQTT_URL || 'mqtt://mqtt:1883';   // trong mạng Docker (HAProxy chỉ nhận IP Việt Nam); đường MQTTS công khai do PC kiểm
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (tag, o) => process.stdout.write(`@@${tag} ${JSON.stringify(o)}\n`);
const results = [];
const check = (name, ok, detail = '') => {
  const r = { name, ok: Boolean(ok), ...(ok ? {} : { detail: String(detail).slice(0, 400) }) };
  results.push(r); emit('CHECK', r);
  return r.ok;
};

/** Một yêu cầu HTTP; 429 thì chờ rồi thử lại (giới hạn tốc độ là hành vi đúng, không phải lỗi). */
async function http(base, p, { method = 'GET', token, body, raw, headers = {}, retry429 = true } = {}) {
  for (let i = 0; ; i++) {   // retry429 = false: 429 là câu trả lời hợp lệ (lượt dò)
    let r;
    try {
      r = await fetch(base + p, {
        method, redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: { ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) { return { status: 0, text: e.message, json: {} }; }
    if (r.status === 429 && retry429 && i < 2) { await sleep(Math.min(65, Number(r.headers.get('retry-after') || 10)) * 1000); continue; }
    const text = await r.text().catch(() => '');
    let json = {}; try { json = JSON.parse(text); } catch { /* không phải JSON */ }
    return { status: r.status, text, json, type: r.headers.get('content-type') || '' };
  }
}
const brief = (r) => `${r.status} ${r.text.slice(0, 200)}`;
const until = async (fn, ms = 20_000, step = 1000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); } };

const db = openDb(DATA_DIR);
const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name);

/* ---------- dọn ---------- */
const USER_COLS = ['user_id', 'owner_id', 'claimed_by', 'owner_user_id', 'invited_by'];
/** Dòng dữ liệu còn nhắc tới tài khoản thử sau khi xoá: { "bảng.cột": số dòng }. remove = xoá luôn. */
function residue(ids, sites, { remove = false, keep = new Set(['audit_log']) } = {}) {
  const out = {};
  for (const t of tables()) {
    if (keep.has(t)) continue;   // nhật ký kiểm toán: giữ (đã ẩn danh)
    const c = cols(t);
    for (const [col, values] of [...USER_COLS.map((x) => [x, ids]), ['site', sites]]) {
      if (!c.has(col) || !values.length) continue;
      const q = `FROM ${t} WHERE ${col} IN (${values.map(() => '?').join(',')})`;
      const n = db.prepare(`SELECT COUNT(*) AS n ${q}`).get(...values).n;
      if (!n) continue;
      out[`${t}.${col}`] = n;
      if (remove) { try { db.prepare(`DELETE ${q}`).run(...values); } catch (e) { out[`${t}.${col}:không xoá được`] = e.message; } }
    }
  }
  return out;
}
/** Xoá mọi tài khoản thử (kể cả sót từ lần chạy trước) bằng ĐÚNG đường xoá tài khoản của người dùng, rồi mới quét sót. */
async function purge(report) {
  const users = db.prepare('SELECT * FROM users WHERE username LIKE ?').all(`${PREFIX}%`);
  if (!users.length) return;
  const ids = users.map((u) => u.id), sites = ids.map((i) => `u${i}`);
  const admin = (await http(LOCAL, '/api/admin/local-session')).json.token;
  const gateways = db.prepare(`SELECT site, device FROM hardware_devices WHERE site IN (${sites.map(() => '?').join(',')})`).all(...sites);
  for (const u of users) {
    const r = deleteOwnAccount(db, u, { reauthed: true, ip: 'sanity', dataDir: DATA_DIR });
    if (report) check(`xoá tài khoản ${u.username}`, r.ok, JSON.stringify(r));
  }
  // gateway ảo: thu hồi MQTT + xoá tem (đường quản trị; REAUTH chặn thì xoá thẳng dòng ở bước quét sót)
  for (const g of gateways) if (admin) await http(LOCAL, `/api/admin/hardware/${g.site}/${g.device}?force=1`, { method: 'DELETE', token: admin });
  const left = residue(ids, sites, { remove: true });
  if (report) emit('RESIDUE', left);
}

/** Gỡ hẳn dòng MQTT của tài khoản thử đã xoá (kể cả các lượt trước). Sản phẩm cố ý giữ dòng này (mật khẩu người dùng đổi ngẫu nhiên, gateway giữ
 *  để người khác nhận lại), nhưng gateway ảo không bao giờ quay lại. ID lấy từ nhật ký kiểm toán; chỉ đụng ID không còn người dùng nào. */
async function forgetMqtt() {
  const ids = db.prepare("SELECT detail FROM audit_log WHERE event = 'admin_user_create' AND detail LIKE ?").all(`% d_${PREFIX}%`)
    .map((r) => Number(r.detail.split(' ')[0])).filter((i) => i > 0 && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(i));
  const file = path.join(process.env.MQTT_CONFIG_DIR || '/mosquitto/config', 'passwd');
  if (!ids.length || !fs.existsSync(file)) return 0;
  const mine = new RegExp(`^(u(${ids.join('|')})|d_default_u(${ids.join('|')})_[^:]+):`);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const keep = lines.filter((l) => !mine.test(l));
  if (keep.length === lines.length) return 0;
  fs.writeFileSync(file, keep.join('\n'));
  rebuildAclFromUsers(db);
  await reloadMosquitto();
  return lines.length - keep.length;
}

/* ---------- tạo tài khoản + gateway ảo ---------- */
async function makeUser(tag) {
  const username = `${PREFIX}${tag}_${crypto.randomBytes(3).toString('hex')}`;
  // đúng hàm tạo tài khoản của trang quản trị (đường HTTP đòi passkey của admin nên gọi thẳng hàm)
  const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled = 0 LIMIT 1").get();
  const c = createUser(db, admin, { username, role: 'operator', site: `d_${username}` }, { dataDir: DATA_DIR, webappSrc: process.env.SHELL_DIR || '/app/shell', ip: 'sanity' });
  let u = findUserByUsername(db, username);
  if (!u) throw new Error(`tạo tài khoản lỗi: ${JSON.stringify(c)}`);
  db.prepare('UPDATE users SET setup_complete = 1 WHERE id = ?').run(u.id);
  u = findUserByUsername(db, username);
  const session = () => {
    const sid = createAppSession(db, u.id, `sanity-${tag}`);
    return signToken({ uid: u.id, tv: u.token_version | 0, sid }, process.env.APP_JWT_SECRET, 3600);
  };
  return { id: u.id, username, token: session(), session, version: u.version, tv: u.token_version | 0 };
}

let sim = null;
async function startGateway(user) {
  const gw = makeGateway();
  const setup = JSON.parse(fs.readFileSync(path.join('/app/solutions', 'tank', 'gateway', 'setup.json'), 'utf8'));
  // thêm một bơm ảo có nút bật/tắt để kịch bản điều khiển được như người dùng thật
  const pump = { id: 'p1', name: 'Bơm thử', fields: [{ key: 'run', lbl: 'Bơm', widget: 'toggle', writable: true }] };
  const config = { ...setup, devices: [...setup.devices, pump], solution: 'tank' };
  const state = { run: 0 };
  const forced = {};   // "thiết bị.trường" → giá trị do kịch bản đặt (vd ép vượt ngưỡng)
  let mute = false;    // true = gateway nhận lệnh nhưng không trả lời
  const reg = signToken({ uid: user.id, tv: user.tv, scope: 'gateway_register' }, process.env.APP_JWT_SECRET, 600);
  const r = await http(LOCAL, '/api/v1/gateway/register', { method: 'POST', token: reg, body: gw.registerBody(user.id, { config }) });
  if (!check('đăng ký gateway ảo', r.json.approved && r.json.kit, brief(r))) throw new Error('không đăng ký được gateway');
  const { kit } = r.json;
  const { site, device } = kit;
  check('đăng ký: tự gắn vào tài khoản', r.json.claimed === true, brief(r));
  const plan = setGatewayPlan(db, site, device, { plan: 'factory', by: 'sanity', note: 'full sanity' });   // gói lưu: mọi mục giao diện đều dùng được
  check('cấp gói cho gateway ảo', !plan?.error, JSON.stringify(plan));
  const cli = mqtt.connect(MQTT_URL, { rejectUnauthorized: false, username: kit.mqtt.username, password: kit.mqtt.password, clientId: `sanity-${Date.now() % 1e7}`, reconnectPeriod: 3000, will: { topic: kit.topics.status, payload: 'offline', retain: true, qos: 1 } });
  const connected = await new Promise((res) => { cli.once('connect', () => res(true)); cli.once('error', () => res(false)); setTimeout(() => res(false), 20_000); });
  if (!check('gateway ảo nối broker', connected, 'không nối được')) throw new Error('không nối được MQTT');
  cli.subscribe(kit.topics.cmd, { qos: 1 });
  cli.on('message', (_t, buf) => {
    let p = {}; try { p = JSON.parse(buf.toString()); } catch { return; }
    emit('GATEWAY_RX', p);
    if (!p.id || p.sys || mute) return;
    if (p.child === 'p1' && p.key === 'run') state.run = Number(p.v);
    cli.publish(kit.topics.ack, JSON.stringify({ id: p.id, ok: true }), { qos: 1 });
    send();
  });
  const spec = (() => { const t = fs.readFileSync(path.join('/app/solutions', 'tank', 'webapp', 'spec.js'), 'utf8'); return JSON.parse(t.slice(t.indexOf('window.INDUSTRY =') + 17).replace(/;\s*$/, '')); })();
  const frame = (t) => Object.fromEntries(Object.entries(spec.demo.devices).map(([id, dv]) => [id, Object.fromEntries(Object.entries(dv.f).map(([k, g]) => [k,
    typeof g === 'number' ? g : Array.isArray(g) ? +(g[0] + g[1] * Math.sin((2 * Math.PI * t) / (g[2] || 60))).toFixed(2) : g?.sin ? +(g.sin[0] + g.sin[1] * Math.sin(t / 10)).toFixed(2) : g?.sq ? g.sq[1] : g?.cnt != null ? (g.start || 0) + Math.round(g.cnt * t) : 0]))]));
  cli.publish(kit.topics.status, 'online', { retain: true, qos: 1 });
  cli.publish(kit.topics.config, JSON.stringify(config), { retain: true, qos: 1 });
  let t = 0;
  const values = () => {
    const d = { ...frame(++t * 3), p1: { ...state } };
    for (const [k, v] of Object.entries(forced)) { const [dev, field] = k.split('.'); if (d[dev]) d[dev][field] = v; }
    return d;
  };
  function send() { cli.publish(kit.topics.telemetry, JSON.stringify({ schema: 2, ts: Date.now(), d: values() })); }
  send();
  const timer = setInterval(send, 3000);
  const link = (on) => cli.publish(kit.topics.status, on ? 'online' : 'offline', { retain: true, qos: 1 });
  const force = (k, v) => { if (v === undefined) delete forced[k]; else forced[k] = Number(v); send(); };
  sim = { site, device, kit, cli, link, force, mute: (on) => { mute = on; }, stop: () => { clearInterval(timer); cli.publish(kit.topics.status, '', { retain: true }); cli.publish(kit.topics.config, '', { retain: true }); cli.end(); } };
  return sim;
}

/* ---------- dò bảo mật qua API (chỉ khi --probe): không phải thao tác người dùng ---------- */
function routes() {
  const found = new Set();
  for (const dir of ['/app/src', '/packages/security/src']) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/\b(?:app|router)\.(get|post|put|delete|patch)\(\s*'(\/api\/[^'$]*)'/g)) found.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
  }
  return [...found].sort().map((x) => x.split(' '));
}
// không cần phiên là đúng thiết kế (đã xem lại từng route) — route mới trả 2xx mà không có ở đây thì FAIL để người xem quyết định
const PUBLIC_OK = /^\/api\/(health$|auth\/config$|login\/|register$|admin-site\/config$|nocode\/ca\.crt$|v1\/contract$|v1\/ui\/(schema|types)|v1\/gateway\/login\/|gateway\/update|v1\/mcu-firmware|v1\/device-templates$|device\/cancel$)/;
const NEVER = /^\/api\/(logout|account\/logout-all|account\/delete|account\/data\/wipe|login\/lock|admin\/local-session)/;
const fill = (p, g) => p.replace(':site', g.site).replace(':device', g.device).replace(':deviceId', '999999').replace(':provider', 'google').replace(/:action\([^)]*\)/, 'deny').replace(/:[a-zA-Z]+/g, '999999');
const JUNK = [{}, { site: { $ne: 1 }, device: ['a'], id: -1, name: null }, { site: '../..', device: "' OR 1=1 --", v: 1e308, token: 'x'.repeat(2000), userId: 'abc', minutes: 'NaN' }];

// 503 *_disabled = tính năng đang tắt trên server, không phải lỗi
const broken = (r) => r.status === 0 || (r.status >= 500 && !/_disabled"/.test(r.text));
async function sweep(a, b) {
  // lượt dò gọi thẳng 127.0.0.1: mỗi yêu cầu một IP thử khác nhau để giới hạn tốc độ không che mất kết quả
  let n = 0;
  const probe = (p, o = {}) => http(LOCAL, p, { ...o, retry429: false, headers: { 'CF-Connecting-IP': `198.51.${100 + (++n % 100)}.${n % 250}` } });
  const all = routes();
  check(`đọc được danh sách route từ mã nguồn (${all.length})`, all.length > 150, all.length);
  const bad = { unauth: [], admin: [], idor: [], crash: [] };
  const g = { site: sim.site, device: sim.device };
  const note = (kind, m, p, r) => bad[kind].push(`${m} ${p} → ${r.status} ${r.text.slice(0, 100)}`);
  const bToken = b.session();
  const aToken = a.session();
  for (const [method, route] of all) {
    if (NEVER.test(route)) continue;
    const p = fill(route, g);
    const write = method !== 'GET';
    // a) không phiên
    let r = await probe(p, { method, ...(write ? { body: {} } : {}) });
    if (broken(r)) note('crash', method, `${p} (không phiên)`, r);
    else if (r.status < 300 && !PUBLIC_OK.test(route)) note('unauth', method, p, r);
    // b) phiên thường vào route quản trị
    if (/^\/api\/(admin\/|v1\/radmin\/)/.test(route)) {
      r = await probe(p, { method, token: aToken, ...(write ? { body: {} } : {}) });
      if (r.status < 300) note('admin', method, p, r);
      continue;
    }
    // c) tài khoản B đụng gateway của A
    if (route.includes(':site')) {
      r = await probe(p, { method, token: bToken, ...(write ? { body: {} } : {}) });
      if (r.status < 300) note('idor', method, p, r);
      if (broken(r)) note('crash', method, `${p} (tài khoản B)`, r);
    }
    const qs = `site=${g.site}&device=${g.device}&gw=${g.site}%2F${g.device}`;
    if (!write) {
      r = await probe(`${p}?${qs}`, { token: bToken });
      if (r.status < 300 && r.text.includes(g.device)) note('idor', method, `${p}?${qs}`, r);
      // d) tham số rác
      r = await probe(`${p}?site[]=a&device=%00&gw=x/y/z&from=abc&to=-1&limit=1e9&q=%27%22%3C&child[a]=1&id=abc`, { token: aToken });
      if (broken(r)) note('crash', method, `${p} (tham số rác)`, r);
    } else if (!route.startsWith('/api/gateway/lost')) {
      for (const body of JUNK) {
        r = await probe(p, { method, token: aToken, body });
        if (broken(r)) { note('crash', method, `${p} body=${JSON.stringify(body).slice(0, 60)}`, r); break; }
      }
      r = await probe(p, { method, token: aToken, raw: '{"a":' });
      if (broken(r)) note('crash', method, `${p} (JSON hỏng)`, r);
    }
  }
  check('không route nào trả dữ liệu khi không đăng nhập (ngoài danh sách công khai)', !bad.unauth.length, bad.unauth.join(' | '));
  check('tài khoản thường không vào được route quản trị', !bad.admin.length, bad.admin.join(' | '));
  check('tài khoản khác không đọc/ghi được gateway của chủ', !bad.idor.length, bad.idor.join(' | '));
  check('dữ liệu rác không làm server trả 5xx / treo', !bad.crash.length, bad.crash.join(' | '));
  emit('SWEEP', bad);
  const alive = await http(PUBLIC, '/api/health');
  check('server vẫn khoẻ sau khi quét', alive.status === 200, brief(alive));
}

/* ---------- chạy ---------- */
let cleaning = null;
const cleanup = (code) => (cleaning ??= (async () => {
  try {
    sim?.stop(); await sleep(1500); await purge(true); check('không còn tài khoản thử', !db.prepare('SELECT 1 FROM users WHERE username LIKE ?').get(`${PREFIX}%`));
    emit('MQTT', { removed: await forgetMqtt() });
  }
  catch (e) { check('dọn dữ liệu thử', false, e.stack); }
  emit('DONE', { total: results.length, failed: results.filter((r) => !r.ok).length });
  process.exit(code);
})());
let waitDone;
const stdinClosed = new Promise((res) => { waitDone = res; });
const users = {};
let buffer = '';
process.stdin.on('data', (c) => {
  buffer += c;
  for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
    const [cmd, arg, value] = buffer.slice(0, i).trim().split(' ');
    if (cmd === 'cleanup') waitDone();
    else if (cmd === 'offline' || cmd === 'online') { sim?.link(cmd === 'online'); emit('LINK', { state: cmd }); }
    else if (cmd === 'value') { sim?.force(arg, value); emit('VALUE', { key: arg }); }
    else if (cmd === 'mute' || cmd === 'unmute') { sim?.mute(cmd === 'mute'); emit('MUTE', { state: cmd }); }
    else if (cmd === 'session' && users[arg]) emit('SESSION', { who: arg, token: users[arg].session() });
  }
});
process.stdin.on('end', waitDone);
process.on('SIGINT', () => cleanup(1));
process.on('SIGTERM', () => cleanup(1));
setTimeout(() => cleanup(1), 30 * 60_000).unref();   // người chạy biến mất: vẫn dọn

try {
  await purge(false);   // sót từ lần chạy trước
  const a = users.a = await makeUser('a');
  const b = users.b = await makeUser('b');
  await startGateway(a);
  if (process.argv.includes('--probe')) await sweep(a, b);
  const info = (u) => ({ token: u.session(), userId: u.id, username: u.username, version: u.version });
  emit('SETUP', { site: sim.site, device: sim.device, a: info(a), b: info(b) });
  await stdinClosed;   // gateway ảo còn gửi số liệu trong lúc trình duyệt quét giao diện
  await cleanup(0);
} catch (e) {
  check('chạy full sanity server', false, e.stack);
  await cleanup(1);
}
