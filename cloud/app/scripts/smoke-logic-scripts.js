#!/usr/bin/env node
/** Smoke test script logic (logicScripts.js): cú pháp testcase, chạy trình plc-script-test thật, kho phiên bản, đề xuất → CHỦ TRẠM DUYỆT
 *  → board (board giả trả lời rpc), không đường nào ghi thẳng, quay về bản cũ.
 *  Cần SCRIPT_TEST_BIN (mặc định /usr/local/bin/plc-script-test — có sẵn trong image app). */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-script-'));
process.env.APP_JWT_SECRET = 'x'.repeat(32);
process.env.DATA_DIR = tmp;
process.env.MQTT_CONFIG_DIR = tmp;
process.env.RADMIN_RPC_TIMEOUT_MS = '1500';

const { openDb } = await import('../src/db.js');
const { setPublisher } = await import('../src/controlPublisher.js');
const R = await import('../src/remoteAdmin.js');
const G = await import('../src/gatewayLogic.js');
const S = await import('../src/logicScripts.js');

let fails = 0;
const ok = (c, l, extra) => { if (!c) { fails++; console.error('FAIL', l, extra === undefined ? '' : JSON.stringify(extra).slice(0, 500)); } else console.log('ok  ', l); };

const FIELDS = [{ Key: 'bon.muc', W: false, En: true }, { Key: 'bien_tan.tan_so', W: true, En: true, Min: 0, Max: 50 }];
const SRC = `def loop()
  var m = val("bon.muc")
  if m == nil set_do(1, false) return end
  if m < 20 set_do(1, true) elif m > 80 set_do(1, false) end
  set("bien_tan.tan_so", 30)
end`;
const TESTS = `test bơm khi cạn
  bon.muc = 10
  wait 2
  expect do1 on
  expect bien_tan.tan_so 30
test dừng khi đầy
  bon.muc = 10
  wait 1
  bon.muc = 90
  wait 1
  expect do1 off
test mất cảm biến
  bon.muc = lost
  wait 1
  expect do1 off`;

let r = await S.runScriptTests({ src: SRC, tests: TESTS, fields: FIELDS });
ok(r.ok && r.tests.length === 4, 'testcase đạt (3 case + quét ngẫu nhiên)', r);
r = await S.runScriptTests({ src: SRC, tests: 'test sai\n  bon.muc = 90\n  wait 1\n  expect do1 on', fields: FIELDS });
ok(!r.ok && r.tests[0].fails.includes('DO1 phải BẬT'), 'testcase sai kỳ vọng → không đạt, nói rõ', r);
r = await S.runScriptTests({ src: 'def loop( end', tests: TESTS, fields: FIELDS });
ok(!r.ok && r.compile.includes('syntax_error'), 'sai cú pháp → báo lỗi biên dịch', r);
r = await S.runScriptTests({ src: 'def loop() while true end end', tests: TESTS, fields: FIELDS });
ok(!r.ok && r.tests.some((t) => t.fails.includes('timeout')), 'lặp vô tận → không đạt', r);
r = await S.runScriptTests({ src: 'def loop() set("bien_tan.tan_so", 99) end', tests: 'test x\n  wait 1\n  expect do1 off', fields: FIELDS });
ok(!r.ok && JSON.stringify(r).includes('value_out_of_range'), 'vượt max của thiết bị → không đạt', r);
r = await S.runScriptTests({ src: SRC, tests: '', fields: FIELDS });
ok(!r.ok && r.error.includes('expect'), 'không có testcase → không cho đạt', r);
r = await S.runScriptTests({ src: SRC, tests: 'test x\n  khong.co = 1', fields: FIELDS });
ok(!r.ok && r.error.includes('dòng 2'), 'testcase nhắc tên không có → báo đúng dòng', r);

// ------------------------------------------------------------ hàm đợt 1 (script2)
const SRC2 = `var n = 0
def loop()
  if di_rose(1) n += 1 do_pulse(1, 2000) end
  if di_fell(2) set_do(2, true) end
  set_do(3, di(3) && di_ms(3) >= 3000)
  set_do(4, quality("bon.muc") == "range")
  set_do(5, quality("bon.muc") == "stale" && age("bon.muc") >= 2)
  set_do(6, di_rises(1) == 2 && di_falls(1) == 1 && n == 2)
  set_do(7, do_why(1) == "busy")
  set_do(8, now_ms() >= 1000 && do_ms(1) >= 1000 && do_wait_ms(1) == 0 && do_ok())
end`;
const TESTS2 = `test xung và sườn
  di1 = 1
  wait 0.5
  expect do1 on
  wait 1
  expect do1 on
  wait 1
  expect do1 off
  di1 = 0
  wait 0.5
  di1 = 1
  wait 0.5
  expect do1 on
  expect do6 on
  expect do2 off
  di2 = 1
  wait 0.5
  di2 = 0
  wait 0.5
  expect do2 on
test chân đang bật thì không phát xung
  di1 = 1
  wait 0.5
  di1 = 0
  wait 0.5
  di1 = 1
  wait 1
  expect do7 on
test giữ mức đủ lâu
  di3 = 1
  wait 2
  expect do3 off
  wait 2
  expect do3 on
  expect do8 on
test chất lượng số liệu
  bon.muc = bad
  wait 1
  expect do4 on
  bon.muc = 50
  wait 1
  expect do4 off
  bon.muc = lost
  wait 3
  expect do5 on`;
r = await S.runScriptTests({ src: SRC2, tests: TESTS2, fields: FIELDS });
ok(r.ok && r.tests.length === 5, 'hàm đợt 1: sườn, xung, giữ mức, chất lượng', r);
r = await S.runScriptTests({ src: 'def loop() do_pulse(1, 10) end', tests: 'test x\n  wait 1\n  expect do1 off', fields: FIELDS });
ok(!r.ok && JSON.stringify(r).includes('value_error'), 'xung ngắn hơn 50 ms → lỗi', r);
ok(S.missingCap(SRC2, ['script1']) && !S.missingCap(SRC2, ['script1', 'script2']), 'hàm mới cần firmware script2');
ok(!S.missingCap('def loop() set_do(1, di(1)) end  # do_pulse(1, 100)', ['script1']), 'script cũ (kể cả nhắc tên trong chú thích) không cần script2');

// ------------------------------------------------------------ route + board giả
const db = openDb(tmp);
const app = express();
app.use(express.json());
const pass = (_q, _s, n) => n();
const consent = new Set(['u1/gw01', 'u2/gw01']);
const admin = { requireAdminAny: (q, _s, n) => { q.radmin = { label: 'web:admin1', web: true }; n(); }, writeGuard: pass, limit: pass, consentOf: (s, d) => consent.has(`${s}/${d}`) };
const users = { owner: { id: 11, username: 'chu', notify_site: 'u1', notify_device: 'gw01' }, other: { id: 22, username: 'nguoi_khac' } };
const requireAuth = (q, s, n) => { q.user = users[q.get('x-user')]; return q.user ? n() : s.status(401).json({ error: 'unauthorized' }); };
let stepUp = false;
const security = { authorize: () => (stepUp ? { error: 'step_up_required', status: 401 } : {}) };
S.mountLogicScripts(app, { db, admin, requireAuth, security });
for (const [site, mid] of [['u1', 'aaaaaaaaaaaaaaa1'], ['u2', 'aaaaaaaaaaaaaaa2']]) {
  db.prepare('INSERT INTO devices (tenant_id, site, device, mqtt_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(site, site, 'gw01', mid, Date.now(), Date.now());
  G.recordReportedLogic(db, { site, device: 'gw01', logic: { rev: 0, sha: '', tz: 420, do: [], caps: ['user1', 'script1'] } });
}
const board = { Rev: 0, Src: '', Ver: 0 };
const puts = [];
setPublisher(async (_s, _d, raw, { mqttId, kind }) => {
  if (kind !== 'rpc') return;
  const msg = JSON.parse(`${raw.slice(0, raw.lastIndexOf(',"sig":"'))}}`);
  let body = { Ok: true, ...board, Fields: FIELDS };
  if (msg.m === 'PUT') {
    const q = JSON.parse(Buffer.from(msg.b, 'base64').toString('utf8'));
    puts.push({ ...q, appr: msg.appr });
    board.Rev++; board.Src = q.Src; board.Ver = q.Ver || 0;
    body = { Ok: true, Rev: board.Rev };
  }
  setTimeout(() => R.onRpcReply(mqttId, Buffer.from(JSON.stringify({ rid: msg.rid, i: 0, n: 1, st: 200, enc: 'b64', z: Buffer.from(JSON.stringify(body)).toString('base64') }))), 5);
});

db.prepare('INSERT INTO users (id, username, password_hash, folder_path, notify_site, notify_device) VALUES (11, ?, ?, ?, ?, ?)').run('chu', 'x', 'x', 'u1', 'gw01');
const server = app.listen(0);
const root = `http://127.0.0.1:${server.address().port}/api/v1`;
const http = async (url, b, user) => {
  const headers = { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(user ? { 'x-user': user } : {}) };
  const res = await fetch(url, b ? { method: 'POST', headers, body: JSON.stringify(b) } : { headers });
  return { st: res.status, j: await res.json().catch(() => ({})) };
};
const call = (p, b) => http(`${root}/radmin/scripts${p}`, b);
const own = (p, b, user = 'owner') => http(`${root}/gateway-script${p}`, b, user);
const gw = { site: 'u1', device: 'gw01' };
const G1 = 'u1/gw01';

let x = await call('/verify', { ...gw, src: SRC, tests: TESTS });
ok(x.st === 200 && x.j.ok, 'verify theo giới hạn board', x);
x = await call('/verify', { ...gw, src: SRC2, tests: TESTS2 });
ok(x.st === 200 && !x.j.ok && x.j.error.includes('firmware'), 'board chỉ có script1 → script dùng hàm mới không đạt', x);
x = await call('/save', { ...gw, name: 'Bơm bồn', src: SRC, tests: TESTS });
ok(x.st === 200 && x.j.ver === 1 && x.j.testedOk, 'lưu phiên bản 1 (đạt)', x);
const id = x.j.id;
x = await call('/save', { ...gw, id, name: 'Bơm bồn', src: 'def loop( end', tests: TESTS });
ok(x.st === 200 && x.j.ver === 2 && !x.j.testedOk, 'lưu phiên bản 2 (hỏng, đánh dấu chưa đạt)', x);
x = await call('/propose', { ...gw, id, ver: 2, note: 'thử' });
ok(x.st === 422 && x.j.error === 'script_test_failed', 'bản không đạt → KHÔNG đề xuất được', x);
x = await call('/propose', { ...gw, id, ver: 1 });
ok(x.st === 400 && x.j.error === 'note_required', 'đề xuất phải có mô tả cho chủ trạm', x);
for (const old of ['/push', '/stop']) {
  const res = await fetch(`${root}/radmin/scripts${old}`, { method: 'POST' });
  ok(res.status === 404, `không còn đường ghi thẳng ${old}`, res.status);
}
x = await call('/propose', { ...gw, id, ver: 1, note: 'Bơm khi cạn' });
const first = x.j.id;
ok(x.st === 200 && x.j.id && !puts.length, 'gửi đề xuất — board CHƯA bị ghi', x);

x = await own(`?gw=${G1}`);
ok(x.st === 200 && x.j.canDecide && x.j.pending?.src === SRC && x.j.pending.note === 'Bơm khi cạn' && !x.j.running, 'chủ trạm thấy mã + mô tả', x);
x = await own(`?gw=${G1}`, null, 'other');
ok(x.st === 403, 'người khác không xem được', x);
x = await own('/approve', { gw: G1, id: first }, 'other');
ok(x.st === 403 && !puts.length, 'người khác không duyệt được', x);
stepUp = true;
x = await own('/approve', { gw: G1, id: first });
ok(x.st === 401 && x.j.error === 'step_up_required' && !puts.length, 'cần xác thực như lệnh điều khiển', x);
stepUp = false;
x = await own('/approve', { gw: G1, id: first });
ok(x.st === 200 && x.j.rev === 1 && puts.length === 1 && puts[0].Src === SRC && puts[0].appr.startsWith('chu#script'), 'chủ duyệt → board nhận, mã duyệt ghi tên chủ', x);
x = await own('/approve', { gw: G1, id: first });
ok(x.st === 409 && x.j.error === 'script_not_pending' && puts.length === 1, 'không duyệt được lần hai', x);

x = await call('/save', { ...gw, id, name: 'Bơm bồn', src: SRC.replace('30)', '40)'), tests: TESTS.replace('tan_so 30', 'tan_so 40') });
x = await call('/propose', { ...gw, id, ver: 3, note: 'đổi tần số 40' });
const second = x.j.id;
x = await own('/reject', { gw: G1, id: second });
ok(x.st === 200 && puts.length === 1, 'từ chối → board giữ nguyên', x);

x = await call('/propose', { ...gw, id, ver: 3, note: 'đổi tần số 40' });
const stale = x.j.id;
x = await call('/propose', { ...gw, id, ver: 3, note: 'đổi tần số 40 (gửi lại)' });
const latest = x.j.id;
x = await own('/approve', { gw: G1, id: stale });
ok(x.st === 409, 'đề xuất đã bị thay → không duyệt được', x);
FIELDS[1].Max = 35;   // thiết bị đổi giới hạn sau khi đề xuất
x = await own('/approve', { gw: G1, id: latest });
ok(x.st === 422 && x.j.error === 'script_test_failed' && puts.length === 1, 'giới hạn thiết bị đổi → chạy lại testcase, không ghi', x);
FIELDS[1].Max = 50;

x = await call('/propose', { ...gw, id, ver: 3, note: 'đổi tần số 40' });
x = await own('/approve', { gw: G1, id: x.j.id });
ok(x.st === 200 && puts.at(-1).Ver === 3, 'duyệt bản 3', x);
x = await call('/propose', { ...gw, id, ver: 1, note: 'quay về' });
x = await own('/approve', { gw: G1, id: x.j.id });
ok(x.st === 200 && puts.at(-1).Ver === 1 && board.Src === SRC, 'quay về bản 1 (cũng qua duyệt)', x);
x = await call('/propose', { ...gw, remove: true });
ok(x.st === 200 && puts.length === 3, 'đề xuất gỡ — chưa gỡ', x);
x = await own('/approve', { gw: G1, id: x.j.id });
ok(x.st === 200 && puts.at(-1).Src === '', 'chủ duyệt gỡ script', x);
x = await own(`?gw=${G1}`);
ok(!x.j.pending && !x.j.running && x.j.history.length >= 5, 'chủ trạm thấy lịch sử, không còn script', x.j);
x = await call('/board?site=u1&device=gw01');
ok(x.st === 200 && x.j.history.length === 4 && x.j.proposals.length >= 5, 'admin thấy lịch sử nạp + đề xuất', x.j);
x = await call(`/${id}`);
ok(x.j.versions.length === 3, 'kho giữ đủ phiên bản', x.j.versions?.length);
consent.delete('u1/gw01');
x = await call('/propose', { ...gw, id, ver: 1, note: 'x' });
ok(x.st === 403 && x.j.error === 'radmin_not_allowed', 'chủ tắt hỗ trợ từ xa → admin không đề xuất được', x);

server.close();
console.log(fails ? `${fails} FAIL` : 'ALL OK');
process.exit(fails ? 1 : 0);
