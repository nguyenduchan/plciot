// Hàng đợi ưu tiên server → gateway: lệnh gửi ngay; gói cập nhật đợi khi có lệnh chờ phản hồi. node scripts/smoke-gw-queue.js
import assert from 'node:assert/strict';
import { PRIO, sendQueued, commandDone } from '../src/gwQueue.js';

const log = [];
const keep = setInterval(() => {}, 1000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (name) => () => { log.push(name); return Promise.resolve(name); };

await sendQueued('g1', PRIO.BULK, send('fw0'));                       // rảnh: gửi ngay
await sendQueued('g1', PRIO.CONTROL, send('cmd1'), { commandId: 'c1' });
const held = [sendQueued('g1', PRIO.BULK, send('fw1')), sendQueued('g1', PRIO.BULK, send('rpc1'))];
await sendQueued('g1', PRIO.MONITOR, send('live'));
await sendQueued('g2', PRIO.BULK, send('other'));                     // gateway khác không bị ảnh hưởng
await wait(300);
assert.deepEqual(log, ['fw0', 'cmd1', 'live', 'other'], 'việc phụ phải đợi khi có lệnh chờ phản hồi');
commandDone('g1', 'c1');
await Promise.all(held);
assert.deepEqual(log.slice(4), ['fw1', 'rpc1'], 'có phản hồi thì nhả, giữ thứ tự');

// board cũ không trả phản hồi: không được giữ mãi
const t0 = Date.now();
await sendQueued('g3', PRIO.CONTROL, send('cmd2'), { commandId: 'c2' });
await sendQueued('g3', PRIO.BULK, send('fw2'));
const waited = Date.now() - t0;
assert.ok(waited >= 2500 && waited <= 5600, `trần chờ ~3 s, đo ${waited} ms`);
clearInterval(keep);
console.log('smoke-gw-queue OK');
