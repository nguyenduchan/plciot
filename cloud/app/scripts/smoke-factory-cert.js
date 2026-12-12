#!/usr/bin/env node
/**
 * Smoke: chứng chỉ xuất xưởng (factoryCert.js, docs/FACTORY-CERT.md) — đúng / sai chữ ký / sai pk / thiếu, ghi sổ, lấy lại, chế độ off.
 * Không đụng broker (không gọi ACL); DB trong thư mục tạm.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { migrateSecurity } from '@plciot/security';
import { makeGateway } from './gw-identity.js';

const factory = makeGateway();
const stranger = makeGateway();
process.env.FACTORY_CERT_PUBKEYS = `t1=${factory.pubkey}`;
delete process.env.FACTORY_CERT;

const F = await import('../src/factoryCert.js');

const db = new Database(':memory:');
db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password_hash TEXT)');
migrateSecurity(db);

const issue = (signer, pk, extra = {}) => {
  const p = Buffer.from(JSON.stringify({ v: 1, kid: 't1', pk, mac: '28:84:85:29:D9:54', model: 'ws-s3-8di8do', rev: '1', batch: '2026-12', at: Date.now(), ...extra })).toString('base64url');
  return { p, s: signer.sign(`fcert1|${p}`) };
};
const board = makeGateway(), other = makeGateway();
const fc = issue(factory, board.pubkey);
const hw = F.verifyFactoryCert(fc, board.pubkey).hw;

assert.equal(F.verifyFactoryCert(fc, board.pubkey).ok, true, 'chứng chỉ đúng');
assert.match(hw, /^[0-9A-HJKMNP-TV-Z]{20}$/);
assert.equal(F.verifyFactoryCert(issue(stranger, board.pubkey), board.pubkey).error, 'bad_signature', 'khoá lạ ký');
assert.equal(F.verifyFactoryCert(fc, other.pubkey).error, 'pubkey_mismatch', 'chép chứng chỉ sang máy khác');
assert.equal(F.verifyFactoryCert(issue(factory, board.pubkey, { kid: 'x' }), board.pubkey).error, 'unknown_kid');
assert.equal(F.verifyFactoryCert(issue(factory, board.pubkey, { v: 2 }), board.pubkey).error, 'bad_version');
assert.equal(F.verifyFactoryCert({ p: `${fc.p.slice(0, -2)}AA`, s: fc.s }, board.pubkey).ok, false, 'sửa nội dung');
for (const bad of [undefined, null, {}, { p: 1, s: 2 }, { p: 'a b', s: 'c' }, 'chuỗi']) assert.equal(F.verifyFactoryCert(bad, board.pubkey).ok, false);

assert.equal(F.noteFactoryCert(db, { pubkey: board.pubkey }), 'missing');
assert.equal(F.noteFactoryCert(db, { pubkey: other.pubkey, fc }), 'pubkey_mismatch');
assert.equal(F.factoryBoard(db, hw), null, 'sai / thiếu thì không vào sổ');
assert.equal(F.noteFactoryCert(db, { pubkey: board.pubkey, fc }), 'ok');
assert.equal(F.factoryBoard(db, hw).batch, '2026-12');

const ask = (g) => { const ts = Date.now(); return { pubkey: g.pubkey, ts, sig: g.sign(`fcert|${ts}`) }; };
const got = F.fetchFactoryCert(db, ask(board));
assert.deepEqual(got.fc, fc, 'board mất NVS lấy lại đúng chứng chỉ');
assert.equal(F.fetchFactoryCert(db, ask(other)).error, 'not_found');
assert.equal(F.fetchFactoryCert(db, { ...ask(board), sig: ask(other).sig }).error, 'invalid_proof');
db.prepare("INSERT INTO blocked_hw (hw, blocked_at) VALUES (?, 1)").run(hw);
assert.equal(F.fetchFactoryCert(db, ask(board)).error, 'device_blocked', 'máy báo mất không lấy được');

assert.equal(F.factoryCertMode(), 'require', 'mặc định bắt buộc');
const fresh = makeGateway();
assert.equal(F.factoryCertDenied(db, { pubkey: fresh.pubkey }), true, 'không chứng chỉ, không trong sổ → từ chối');
assert.equal(F.factoryCertDenied(db, { pubkey: fresh.pubkey, fc }), true, 'chứng chỉ của máy khác → từ chối');
assert.equal(F.factoryCertDenied(db, { pubkey: fresh.pubkey, fc: issue(factory, fresh.pubkey) }), false);
assert.equal(F.factoryCertDenied(db, { pubkey: board.pubkey }), false, 'đã có trong sổ');
process.env.FACTORY_CERT_ALLOW = F.verifyFactoryCert(issue(factory, fresh.pubkey)).hw;
assert.equal(F.factoryCertDenied(db, { pubkey: fresh.pubkey }), false, 'danh sách cho phép');
process.env.FACTORY_CERT = 'log';
delete process.env.FACTORY_CERT_ALLOW;
assert.equal(F.factoryCertDenied(db, { pubkey: makeGateway().pubkey }), false);
process.env.FACTORY_CERT = 'off';
assert.equal(F.noteFactoryCert(db, { pubkey: board.pubkey, fc }), null);

console.log('factory cert smoke passed');
