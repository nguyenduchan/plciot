// Chống mất gói server → board: lệnh chưa có ack thì phát lại đúng gói; có ack thì dừng. node scripts/smoke-cmd-retry.js
import assert from 'node:assert/strict';
import { publishCmd, setPublisher, setCmdRetryFilter, onGatewayAck } from '../src/controlPublisher.js';

const sent = [];
setPublisher((site, device, payload) => { sent.push(payload); return Promise.resolve({}); });
setCmdRetryFilter((mqttId) => mqttId === 'aaaaaaaaaaaaaaaa');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const keep = setInterval(() => {}, 1000);   // hẹn giờ phát lại không giữ tiến trình sống

await publishCmd('s', 'd', { id: 'c1', key: 'on', v: 1 }, { mqttId: 'aaaaaaaaaaaaaaaa' });   // không ack: 1 + 3 lần phát lại
await publishCmd('s', 'd', { id: 'c2', key: 'on', v: 1 }, { mqttId: 'aaaaaaaaaaaaaaaa' });   // có ack ngay: chỉ 1 lần
await publishCmd('s', 'd', { id: 'c3', key: 'on', v: 1 }, { mqttId: 'bbbbbbbbbbbbbbbb' });   // không phải board: 1 lần
await publishCmd('s', 'd', { id: 'c4', sys: 'reboot' }, { mqttId: 'aaaaaaaaaaaaaaaa' });     // reboot không phát lại
onGatewayAck('aaaaaaaaaaaaaaaa', Buffer.from('{"id":"c2","ok":true}'));
await wait(10000);

const n = (id) => sent.filter((p) => p.id === id).length;
assert.equal(n('c1'), 4, 'lệnh không ack phải phát 4 lần');
assert.equal(new Set(sent.filter((p) => p.id === 'c1').map((p) => p.ts)).size, 1, 'phát lại đúng gói cũ (cùng ts)');
assert.equal(n('c2'), 1, 'đã ack thì không phát lại');
assert.equal(n('c3'), 1);
assert.equal(n('c4'), 1);
clearInterval(keep);
console.log('smoke-cmd-retry OK');
