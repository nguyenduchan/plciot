#!/usr/bin/env node
/** Smoke test kịch bản (logicScenarios.js): admin lưu bảng logic / script → CHỦ TRẠM chọn → board giả (rpc) nhận đúng một chương trình.
 *  Cần SCRIPT_TEST_BIN (mặc định /usr/local/bin/plc-script-test — có sẵn trong image app). */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-scn-'));
process.env.APP_JWT_SECRET = 'x'.repeat(32);
process.env.DATA_DIR = tmp;
process.env.MQTT_CONFIG_DIR = tmp;
process.env.RADMIN_RPC_TIMEOUT_MS = '1500';

const { openDb } = await import('../src/db.js');
const { setPublisher } = await import('../src/controlPublisher.js');
const R = await import('../src/remoteAdmin.js');
const G = await import('../src/gatewayLogic.js');
const S = await import('../src/logicScripts.js');
const N = await import('../src/logicScenarios.js');

let fails = 0;
const ok = (c, l, extra) => { if (!c) { fails++; console.error('FAIL', l, extra === undefined ? '' : JSON.stringify(extra).slice(0, 600)); } else console.log('ok  ', l); };

const SRC = 'def loop()\n  set_do(1, true)\nend';
const TESTS = 'test bật\n  wait 1\n  expect do1 on';

const db = openDb(tmp);
const app = express();
app.use(express.json());
const pass = (_q, _s, n) => n();
const admin = { requireAdminAny: (q, _s, n) => { q.radmin = { label: 'web:admin1', web: true }; n(); }, writeGuard: pass, limit: pass, consentOf: () => true };
const users = { owner: { id: 11, username: 'chu', notify_site: 'u1', notify_device: 'gw01' }, other: { id: 22, username: 'nguoi_khac' } };
const requireAuth = (q, s, n) => { q.user = users[q.get('x-user')]; return q.user ? n() : s.status(401).json({ error: 'unauthorized' }); };
let stepUp = false;
const security = { authorize: () => (stepUp ? { error: 'step_up_required', status: 401 } : {}) };
const scripts = S.mountLogicScripts(app, { db, admin, requireAuth, security });
N.mountLogicScenarios(app, { db, admin, requireAuth, security, scripts });

db.prepare('INSERT INTO devices (tenant_id, site, device, mqtt_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('u1', 'u1', 'gw01', 'aaaaaaaaaaaaaaa1', Date.now(), Date.now());
db.prepare('INSERT INTO users (id, username, password_hash, folder_path, notify_site, notify_device) VALUES (11, ?, ?, ?, ?, ?)').run('chu', 'x', 'x', 'u1', 'gw01');
db.prepare('INSERT INTO gateway_clients (site, device, version, api_level, first_seen, last_seen) VALUES (?, ?, ?, 1, ?, ?)').run('u1', 'gw01', 'mcu-0.6.9', Date.now(), Date.now());
G.recordReportedLogic(db, { site: 'u1', device: 'gw01', logic: { rev: 0, sha: '', tz: 420, do: [{ Ch: 2, Mode: 'hold', DelaySec: 60, Timer: [{ On: '05:00', Off: '05:10' }] }], caps: ['user1', 'script1'] } });

// board giả: một chương trình logic + một script
const board = { Rev: 0, Src: '', Ver: 0, logicRev: 0, program: null };
const puts = [];
let refuseScript = false;
setPublisher(async (_s, _d, raw, { mqttId, kind }) => {
  if (kind !== 'rpc') return;
  const msg = JSON.parse(`${raw.slice(0, raw.lastIndexOf(',"sig":"'))}}`);
  let body = { Ok: true, Rev: board.Rev, Src: board.Src, Ver: board.Ver, Fields: [] };
  if (msg.m === 'PUT') {
    const q = JSON.parse(Buffer.from(msg.b, 'base64').toString('utf8'));
    puts.push({ path: msg.p, ...q });
    if (msg.p === '/api/offline') { board.program = q; body = { Ok: true, Rev: ++board.logicRev }; }
    else if (refuseScript) body = { Ok: false, Err: 'compile' };
    else { board.Src = q.Src; board.Ver = q.Ver || 0; body = { Ok: true, Rev: ++board.Rev }; }
  }
  setTimeout(() => R.onRpcReply(mqttId, Buffer.from(JSON.stringify({ rid: msg.rid, i: 0, n: 1, st: 200, enc: 'b64', z: Buffer.from(JSON.stringify(body)).toString('base64') }))), 5);
});

const server = app.listen(0);
const root = `http://127.0.0.1:${server.address().port}/api/v1`;
const http = async (url, b, user) => {
  const headers = { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(user ? { 'x-user': user } : {}) };
  const res = await fetch(url, b ? { method: 'POST', headers, body: JSON.stringify(b) } : { headers });
  return { st: res.status, j: await res.json().catch(() => ({})) };
};
const gw = { site: 'u1', device: 'gw01' };
const save = (b) => http(`${root}/radmin/scenarios/save`, { ...gw, ...b });
const list = (user = 'owner') => http(`${root}/gateway-scenarios?gw=u1/gw01`, null, user);
const apply = (id, user = 'owner') => http(`${root}/gateway-scenarios/apply`, { gw: 'u1/gw01', id }, user);

let x = await save({ kind: 'logic', name: 'Mùa khô', text: 'do1: maxon 30m | offline 2m: off' });
ok(x.st === 200 && x.j.id, 'lưu kịch bản bảng logic', x);
const dry = x.j.id;
x = await save({ kind: 'logic', name: 'Sai', text: 'do9: x' });
ok(x.st === 400 && x.j.error === 'logic_syntax', 'sai cú pháp → không lưu', x);
x = await http(`${root}/radmin/scripts/save`, { ...gw, name: 'Bật DO1', src: SRC, tests: TESTS });
ok(x.st === 200 && x.j.testedOk, 'lưu script (đạt)', x);
const scriptId = x.j.id;
x = await save({ kind: 'script', name: 'Tự động', note: 'DO1 luôn bật', scriptId, ver: 1 });
ok(x.st === 200 && x.j.id, 'lưu kịch bản script', x);
const auto = x.j.id;
ok(!puts.length, 'lưu kịch bản không ghi gì xuống board', puts);

x = await list();
ok(x.st === 200 && x.j.canApply && x.j.scenarios.length === 2 && x.j.scenarios.every((s) => !s.active), 'chủ trạm thấy 2 kịch bản', x);
x = await list('other');
ok(x.st === 403, 'người khác không xem được', x);
x = await apply(dry, 'other');
ok(x.st === 403 && !puts.length, 'người khác không áp dụng được', x);
stepUp = true;
x = await apply(dry);
ok(x.st === 401 && !puts.length, 'cần xác nhận như lệnh điều khiển', x);
stepUp = false;

x = await apply(dry);
ok(x.st === 200 && puts.length === 1 && puts[0].path === '/api/offline', 'áp dụng bảng logic', x);
ok(board.program.Do.find((o) => o.Ch === 2)?.Timer?.[0]?.On === '05:00', 'giữ hẹn giờ của chủ trạm', board.program);
x = await list();
ok(x.j.scenarios.find((s) => s.id === dry).active && !x.j.scenarios.find((s) => s.id === auto).active, 'đánh dấu kịch bản đang chạy', x.j);
// board báo lại cùng chương trình nhưng thứ tự trường khác → không được tô "thay đổi"
G.recordReportedLogic(db, { site: 'u1', device: 'gw01', logic: { rev: board.logicRev, sha: 'x', tz: 420, caps: ['user1', 'script1'], do: board.program.Do.map((o) => Object.fromEntries(Object.entries(o).reverse())) } });
x = await list();
ok(x.j.scenarios.find((s) => s.id === dry).changed.length === 0, 'thứ tự trường khác → không hàng nào "thay đổi"', x.j);

puts.length = 0;
x = await apply(auto);
ok(x.st === 200 && puts.length === 2 && puts[0].path === '/api/offline' && puts[1].Src === SRC, 'áp dụng script: sửa bảng rồi nạp script', { x, puts });
const d1 = board.program.Do.find((o) => o.Ch === 1);
ok(d1.Mode === 'hold' && d1.MaxOnSec === 1800, 'bỏ luật mất mạng, giữ tự tắt', d1);
x = await list();
ok(x.j.scenarios.find((s) => s.id === auto).active && !x.j.scenarios.find((s) => s.id === dry).active, 'script đang chạy', x.j);

puts.length = 0;
x = await apply(dry);
ok(x.st === 200 && puts.length === 2 && puts[1].path === '/api/script' && board.Src === '', 'quay lại bảng logic: script bị gỡ', { x, puts });

puts.length = 0; refuseScript = true;
x = await apply(auto);
ok(x.st === 422 && puts.length === 3 && board.program.Do.find((o) => o.Ch === 1).Mode === 'off', 'board từ chối script → trả lại bảng logic cũ', { x, puts });
refuseScript = false;

x = await apply(auto);
board.Src = '';   // script biến mất trên board mà server không biết
x = await apply(dry);
x = await list();
ok(x.j.scenarios.find((s) => s.id === dry).active && !x.j.scenarios.find((s) => s.id === auto).active, 'board không còn script → server ghi lại cho khớp', x.j);

x = await http(`${root}/radmin/scenarios/delete`, { ...gw, id: dry });
const left = await list();
ok(x.st === 200 && left.j.scenarios.length === 1, 'xoá kịch bản', left);

server.close();
console.log(fails ? `${fails} FAIL` : 'ALL OK');
process.exit(fails ? 1 : 0);
