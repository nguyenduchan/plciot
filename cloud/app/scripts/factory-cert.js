#!/usr/bin/env node
/**
 * Phần chạy trên VPS của trạm xưởng (gọi bởi cloud/scripts/factory-provision.ps1, docs/FACTORY-CERT.md).
 *   sign <info.json>   — kiểm board giữ khoá riêng (chữ ký "factory|<nonce>") rồi ký chứng chỉ, in {p,s}. Khoá: FACTORY_SIGN_KEY.
 *                        Chạy trong container dùng một lần (--network none), tiến trình app không đọc được khoá.
 *   register <fc.json> — kiểm chứng chỉ và ghi sổ factory_boards (chạy trong container app).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parsePubkey } from '../src/gatewayKey.js';

const [cmd, file] = process.argv.slice(2);
const die = (m) => { console.error(m); process.exit(1); };
if (!file || !['sign', 'register'].includes(cmd)) die('dùng: factory-cert.js sign|register <tệp.json>');
const input = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

if (cmd === 'sign') {
  const pk = parsePubkey(input.PubKey);
  if (!pk) die('khoá công khai của board không hợp lệ');
  const proof = crypto.verify('sha256', Buffer.from(`factory|${input.Nonce}`), { key: pk.key, dsaEncoding: 'ieee-p1363' }, Buffer.from(String(input.Sig), 'base64url'));
  if (!proof) die('board không chứng minh được khoá riêng (chữ ký sai)');
  if (pk.hw !== input.Hw) die(`mã phần cứng không khớp khoá: ${input.Hw} ≠ ${pk.hw}`);
  const p = Buffer.from(JSON.stringify({
    v: 1, kid: process.env.FACTORY_KID || 'f1', pk: pk.spki, mac: String(input.Mac || ''),
    model: String(input.Model || ''), rev: String(input.Rev || ''), batch: String(input.Batch || ''), at: Date.now(),
  })).toString('base64url');
  const key = fs.readFileSync(process.env.FACTORY_SIGN_KEY || die('thiếu FACTORY_SIGN_KEY'), 'utf8');
  const s = crypto.sign('sha256', Buffer.from(`fcert1|${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  process.stdout.write(JSON.stringify({ p, s }));
} else {
  const { verifyFactoryCert, saveFactoryBoard } = await import('../src/factoryCert.js');
  const { openDb } = await import('../src/db.js');
  const v = verifyFactoryCert(input);
  if (!v.ok) die(`server không nhận chứng chỉ: ${v.error} (khoá công khai trong factoryCert.js không khớp khoá ký?)`);
  const db = openDb(process.env.DATA_DIR || '/app/data');
  saveFactoryBoard(db, v);
  db.close?.();
  console.log(`đã ghi sổ ${v.hw} · ${v.model} · đời ${v.rev} · lô ${v.batch}`);
}
