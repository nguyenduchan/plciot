import assert from 'node:assert/strict';
import { encodeFrame, FrameParser, MAX_PAYLOAD } from '../src/tunnelFrame.js';

const sent = { connectionId: 0x1234, type: 2, sequence: 0xabcd, payload: Buffer.from([0, 0xaa, 0x55, 0xff]) };
const encoded = encodeFrame(sent);
assert.equal(encoded.toString('hex'), 'aa55123402abcd000400aa55ff49a9');
const parser = new FrameParser();
const received = [];
for (const byte of encoded) received.push(...parser.feed(Buffer.from([byte])));
assert.deepEqual(received, [sent]);

const damaged = Buffer.from(encoded);
damaged[damaged.length - 1] ^= 1;
assert.deepEqual(parser.feed(damaged), []);
assert.deepEqual(parser.feed(Buffer.concat([encoded, encoded])), [sent, sent]);
assert.equal(parser.feed(encodeFrame({ ...sent, payload: Buffer.alloc(MAX_PAYLOAD) }))[0].payload.length, MAX_PAYLOAD);
assert.throws(() => encodeFrame({ ...sent, payload: Buffer.alloc(MAX_PAYLOAD + 1) }), RangeError);
console.log('smoke-tunnel-frame OK');