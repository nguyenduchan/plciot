import assert from 'node:assert/strict';
import { identify, builtinProfiles, validateProfile, runProfile, listProfiles, migrateHwProfiles } from '../src/hwProfiles.js';
import Database from 'better-sqlite3';

const list = builtinProfiles();
for (const p of list) validateProfile(p, p.id);
const eth = list.find((p) => p.id === 'waveshare-rs485-eth-b');
const modem = list.find((p) => p.kind === 'modem');
const sleep = async () => {};
const run = async (profile, action, q, reply = () => ({ Ok: true, Found: true })) => {
  const sent = [];
  const out = await runProfile(profile, action, q, async (r) => { sent.push(r); return reply(r); }, sleep);
  return { out, sent };
};

let r = await run(eth, 'apply', { newIp: '192.168.10.10', baud: 9600, parity: 'Even' });
assert.deepEqual(r.sent.map((s) => s.Op), ['net.temp', 'tcp', 'tcp', 'net.temp', 'tcp']);
assert.match(r.sent[2].Text, /lca=192\.168\.10\.10&.*lcg=192\.168\.10\.1&.*bdr=4&.*prt=2&/);
assert.equal(r.sent[3].Sec, 0);
assert.equal(r.out.ip, '192.168.10.10');
r = await run(eth, 'apply', { ip: '192.168.10.10', password: 'a&b' });
assert.deepEqual(r.sent.map((s) => s.Op), ['tcp', 'tcp', 'tcp'], 'module đã đổi IP thì không đổi IP board');
assert.match(r.sent[0].Text, /lgk=a%26b&post=Login$/);
await assert.rejects(run(eth, 'apply', { ip: '8.8.8.8' }), /nội bộ/);
await assert.rejects(run(eth, 'apply', { baud: 1234 }), /Baud/);
await assert.rejects(run(eth, 'apply', { ip: '192.168.10.10' }, () => ({ Ok: true, Found: false })), /không nhận cài đặt/);
await assert.rejects(run(eth, 'apply', {}, () => ({ Ok: false, Err: 'unknown_op' })), /firmware/);
let tries = 0;
r = await run(eth, 'apply', { ip: '192.168.10.10' }, (q) => (q.Op === 'tcp' && !q.Text && ++tries < 3 ? { Ok: false, Err: 'connect_failed' } : { Ok: true, Found: true }));
assert.equal(tries, 3, 'chờ module khởi động lại rồi mới báo xong');
r = await run(eth, 'scan', { from: 226 }, () => ({ Ok: true, Open: ['192.168.10.230'] }));
assert.equal(r.out.next, 0);
r = await run(modem, 'apply', {});
assert.equal(r.sent[0].Op, 'modem.profile');
assert.equal(validateProfile(modem, modem.id).profile.cmd.smsNumber, '191', 'tập lệnh SMS theo mã được giữ');
assert.throws(() => validateProfile({ ...modem, profile: { ...modem.profile, cmd: { smsNumber: '1900' } } }), /đầu số/);
assert.throws(() => validateProfile({ ...eth, steps: [{ path: '/a', form: 'x\r\ny' }] }), /Bước/);

const probe = async (q, answer) => { const sent = []; const f = await identify(list, q, async (r) => { sent.push(r); return answer(r); }); return { f, sent }; };
let id = await probe({ newIp: '192.168.10.10' }, () => ({ Ok: true, Found: true }));
assert.equal(id.f.ip, '192.168.10.10');
id = await probe({ newIp: '192.168.10.10' }, (q) => (q.Host === '192.168.1.200' || q.Op === 'net.temp' ? { Ok: true, Found: true } : { Ok: false, Err: 'connect_failed' }));
assert.equal(id.f.ip, '192.168.1.200');
assert.equal(id.sent.at(-1).Sec, 0, 'trả lại IP board sau khi nhận diện');
await assert.rejects(probe({ ip: '192.168.10.9' }, () => ({ Ok: true, Found: false })), /Không nhận ra/);

const db = new Database(':memory:'); migrateHwProfiles(db);
db.prepare('INSERT INTO hw_profiles VALUES (?, ?, 0, ?)').run('abc', JSON.stringify(validateProfile({ ...eth, name: 'Hãng khác' }, 'abc')), 't');
assert.equal(listProfiles(db).length, list.length + 1);
console.log('smoke-hw-profiles: đạt');
