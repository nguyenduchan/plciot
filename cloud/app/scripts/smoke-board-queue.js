#!/usr/bin/env node
/** Smoke test: cài đặt board khi mất kết nối (boardQueue.js) — bản lưu, hàng chờ, tự gửi khi board trở lại, xung đột, huỷ, đổi chủ. */
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createBoardQueue } from '../src/boardQueue.js';

// board giả: giữ cấu hình, trả lời đúng khuôn /api/m/*
const board = { port: { Baud: 9600, Parity: 'None', PollMs: 2000 }, devs: [], online: true, dropReply: false, sent: [] };
const regsOf = (d) => d.regs;
const state = () => ({ Ok: true, Custom: true, Rev: 7, Port: board.port, Devices: board.devs.map((d) => ({ Child: d.child, Title: d.title, Kind: 'rs485', Unit: d.unit, Model: 'custom', Icon: 'dev', Fields: regsOf(d).map((r) => ({ Field: r.key, Label: r.label, Unit: r.unit, Value: Math.random() })) })) });
async function rpc({ method, path, body }) {
  if (!board.online) return { status: 504, body: '{"Ok":false,"Err":"gateway_timeout"}' };
  const b = body ? JSON.parse(body) : {};
  board.sent.push(`${method} ${path}`);
  let j = { Ok: true };
  if (path === '/api/m/state') j = state();
  else if (path === '/api/m/regs') { const d = board.devs.find((x) => x.child === b.Child); j = d ? { Ok: true, Child: d.child, Title: d.title, Unit: d.unit, Fields: d.regs } : { Ok: false, Err: 'no_device' }; }
  else if (path === '/api/m/device') {
    assert.equal(b.Rev, undefined, 'thao tác gửi muộn không kèm Rev cũ');
    if (board.devs.some((x) => x.unit === b.Unit && x.child !== b.Child)) j = { Ok: false, Err: 'unit_used', Msg: 'ID đã dùng' };
    else {
      const d = { child: b.Child || `dev${b.Unit}`, title: b.Title, unit: b.Unit, regs: b.Custom.fields };
      board.devs = [...board.devs.filter((x) => x.child !== d.child), d]; j = { Ok: true, Child: d.child };
    }
  } else if (path === '/api/m/remove') board.devs = board.devs.filter((x) => x.child !== b.Child);
  else if (path === '/api/m/port') board.port = { Baud: b.Baud, Parity: b.Parity, PollMs: b.PollMs };
  if (board.dropReply && method !== 'GET' && path !== '/api/m/regs') return { status: 504, body: '{"Ok":false,"Err":"gateway_timeout"}' };
  return { status: 200, body: JSON.stringify(j) };
}

let clock = 1_000_000; let owner = 1; const notes = [];
const db = new Database(':memory:');
const q = createBoardQueue({
  db, rpc, offline: () => !board.online, owns: (uid) => uid === owner, templates: () => [{ id: 't1' }],
  notify: (uid, _s, _d, sum) => notes.push({ uid, ...sum }), now: () => clock, warmDelayMs: 0,
});
const call = async (method, path, body, userId = 1) => { const r = await q.handle({ site: 's', device: 'g', userId, method, path, body: body ? JSON.stringify(body) : '' }); return { status: r.status, ...JSON.parse(r.body) }; };
const getState = (userId) => call('GET', '/api/m/state', null, userId);
const reg = (label, addr = 0) => ({ key: label.toLowerCase(), label, unit: '', addr, fc: 3, type: 'UInt16', scale: 1 });
const dev = (title, unit, child, extra = {}) => ({ Custom: { name: title, fields: [reg(title)] }, Title: title, Unit: unit, Child: child, Rev: 7, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 20));
const ok = (l) => console.log('ok  ', l);

// ---- chưa từng đọc board mà đã mất mạng
board.online = false;
let s = await getState();
assert.ok(s.Offline && s.NoCache && s.Devices.length === 0); ok('offline, chưa có bản lưu → NoCache');
board.online = true; await q.drain('s', 'g'); board.online = false;
s = await getState();
assert.ok(s.Offline && !s.NoCache); ok('board trở lại → chép bản lưu cho người đã mở lúc offline');

// ---- có bản lưu
board.online = true;
board.devs = [{ child: 'a', title: 'Bom', unit: 1, regs: [reg('Bom')] }];
await getState(); await settle();
board.online = false;
s = await getState();
assert.equal(s.Devices[0].Title, 'Bom'); assert.equal(s.CachedAt, clock); ok('offline → bản lưu mới nhất');
let r = await call('POST', '/api/m/regs', { Child: 'a' });
assert.equal(r.Fields[0].label, 'Bom'); ok('offline → thanh ghi đã chép sẵn, mở Sửa được');
assert.equal((await call('POST', '/api/m/catalog', {})).Templates[0].id, 't1'); ok('offline → mẫu lấy từ server');
assert.equal((await call('POST', '/api/m/probe', { Child: 'a' })).Err, 'gateway_offline'); ok('offline → không đọc thử');

r = await call('POST', '/api/m/device', dev('Bom 1', 1, 'a'));
assert.ok(r.Ok && r.Queued); r = await call('POST', '/api/m/device', dev('Bom chinh', 1, 'a'));
r = await call('POST', '/api/m/device', dev('Quat', 2));
await call('PUT', '/api/m/port', { Baud: 19200, Parity: 'None', PollMs: 1000, Rev: 7 });
s = await getState();
assert.deepEqual(s.Queue.map((x) => x.status), ['pending', 'pending', 'pending']); ok('lưu khi offline → hàng chờ, cùng đích thì thay lần trước');
assert.equal((await call('POST', '/api/m/regs', { Child: 'a' })).Title, 'Bom chinh'); ok('mở lại thiết bị đang chờ → thấy bản đã lưu');
assert.equal(board.devs[0].title, 'Bom');

await q.tick(); assert.equal(board.devs[0].title, 'Bom'); ok('board còn offline → không gửi');
board.online = true; await q.drain('s', 'g');
assert.deepEqual(board.devs.map((d) => d.title).sort(), ['Bom chinh', 'Quat']); assert.equal(board.port.Baud, 19200);
assert.deepEqual(notes.at(-1), { uid: 1, done: 3, failed: 0 }); ok('board trở lại → áp dụng đủ, thông báo người lưu');
assert.ok((await getState()).Queue.every((x) => x.status === 'done'));

// ---- xung đột: cấu hình bị sửa tại chỗ sau khi người dùng lưu
await settle(); board.online = false;
await call('POST', '/api/m/device', dev('Ten tu xa', 1, 'a'));
board.devs.find((d) => d.child === 'a').title = 'KTV sua';
board.online = true; await q.drain('s', 'g');
assert.equal(board.devs.find((d) => d.child === 'a').title, 'KTV sua');
let last = (await getState()).Queue.at(-1);
assert.equal(last.status, 'failed'); assert.match(last.message, /nơi khác/); ok('board đã đổi → không ghi đè, báo lỗi');

// ---- mất câu trả lời: lần sau không báo xung đột / không làm hai lần
await settle(); board.online = false;
await call('POST', '/api/m/device', dev('Den', 3));
board.online = true; board.dropReply = true; await q.drain('s', 'g');
assert.equal((await getState()).Queue.at(-1).status, 'pending'); ok('board không trả lời → giữ trong hàng chờ');
board.dropReply = false; const before = board.sent.filter((x) => x === 'POST /api/m/device').length; await q.tick();
assert.equal(board.sent.filter((x) => x === 'POST /api/m/device').length, before);
assert.equal((await getState()).Queue.at(-1).status, 'done'); ok('đã có trên board → đánh dấu xong, không gửi lại');

// ---- bị board từ chối, huỷ, đổi chủ, quá hạn
await settle(); board.online = false;
await call('POST', '/api/m/device', dev('Trung', 2));
board.online = true; await q.drain('s', 'g');
assert.equal((await getState()).Queue.at(-1).message, 'ID đã dùng'); ok('board từ chối → báo đúng lý do');

await settle(); board.online = false;
await call('POST', '/api/m/remove', { Child: 'a' });
const id = (await getState()).Queue.at(-1).id;
assert.equal(q.cancel('s', 'g', 2, id), false); assert.equal(q.cancel('s', 'g', 1, id), true); ok('chỉ người lưu mới huỷ được');

await call('POST', '/api/m/remove', { Child: 'a' });
owner = 2;
const s2 = await getState(2);
assert.ok(s2.NoCache && s2.Queue.length === 0); ok('đổi chủ → không thấy bản lưu / hàng chờ của chủ cũ');
board.online = true; await q.drain('s', 'g');
assert.ok(board.devs.some((d) => d.child === 'a')); ok('đổi chủ → không gửi thay đổi của chủ cũ');

await settle(); board.online = false;
await call('PUT', '/api/m/port', { Baud: 4800, Parity: 'None', PollMs: 1000 }, 2);
clock += 8 * 24 * 3600_000; board.online = true; await q.drain('s', 'g');
assert.equal(board.port.Baud, 19200);
assert.match((await getState(2)).Queue.at(-1).message, /7 ngày/); ok('quá 7 ngày → bỏ, báo người dùng');

console.log('\nTẤT CẢ OK');
process.exit(0);
