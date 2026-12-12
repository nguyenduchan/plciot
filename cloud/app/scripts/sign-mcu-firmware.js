#!/usr/bin/env node
/**
 * Ký firmware board Waveshare (ECDSA P-256, SHA-256, IEEE P1363) — board chỉ cài bản có chữ ký khớp khoá công khai gắn cứng
 * trong firmware (gateway-mcu/src/fwkey.h). Thông điệp ký: `fw1|<sha256 hex của file .bin>|<phiên bản>`.
 *
 * Khoá riêng NẰM NGOÀI REPO: env FW_SIGN_KEY (đường dẫn PEM) hoặc %USERPROFILE%/.plciot/fw-sign.pem. Mất khoá → board cũ không nhận
 * bản mới nữa (phải nạp lại qua USB); lộ khoá → ai cũng ký được: giữ như mật khẩu, sao lưu ngoài máy.
 *
 *   node scripts/sign-mcu-firmware.js --genkey                       tạo khoá (nếu chưa có), in khoá công khai cho fwkey.h
 *   node scripts/sign-mcu-firmware.js sign <firmware.bin> <phiên-bản> --added "…" --fixed "…" [--changes <file.json>] [--notes "…"] [--out <thư-mục releases/mcu>]
 *       --added / --fixed lặp lại được (hoặc file JSON {added:[],fixed:[]}); đưa lên server (--out) bắt buộc có ít nhất một dòng.
 *       → <firmware.bin>.json (GatewayApp nạp qua LAN đọc file này) + releases/mcu/{manifest.json, firmware-<phiên-bản>.bin + .json}; giữ mọi bản cũ
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const keyFile = process.env.FW_SIGN_KEY || path.join(os.homedir(), '.plciot', 'fw-sign.pem');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const many = (n) => args.flatMap((a, i) => (a === n && args[i + 1] ? [args[i + 1]] : []));
/** Update log của bản đang ký: từ --changes <file> và/hoặc --added / --fixed. */
function changesOf() {
  const file = opt('--changes');
  const f = file ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  const lines = (a) => a.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 30);
  return { added: lines([...[].concat(f.added || []), ...many('--added')]), fixed: lines([...[].concat(f.fixed || []), ...many('--fixed')]) };
}

function loadKey() {
  if (!fs.existsSync(keyFile)) throw new Error(`Không thấy khoá ký ${keyFile} — chạy --genkey trước (hoặc đặt FW_SIGN_KEY)`);
  return crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
}
const spkiOf = (priv) => crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).toString('base64url');

if (args[0] === '--genkey') {
  if (!fs.existsSync(keyFile)) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.error(`Đã tạo khoá ký ${keyFile} — SAO LƯU ngoài máy, không đưa vào git.`);
  }
  console.log(spkiOf(loadKey()));
} else if (args[0] === 'sign' && args[1] && args[2]) {
  const bin = args[1], version = args[2];
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(version)) throw new Error('phiên bản chỉ gồm chữ, số, . _ -');
  const data = fs.readFileSync(bin);
  const changes = changesOf();
  if (opt('--out') && !changes.added.length && !changes.fixed.length) throw new Error('Thiếu update log: thêm --added "…" và/hoặc --fixed "…" cho bản phát hành này.');
  const notes = String(opt('--notes') || [...changes.added, ...changes.fixed.map((x) => `Sửa: ${x}`)].join('; ')).slice(0, 2000);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const priv = loadKey();
  const sig = crypto.sign('sha256', Buffer.from(`fw1|${sha256}|${version}`, 'utf8'), { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const builtAt = new Date().toISOString();
  fs.writeFileSync(`${bin}.json`, JSON.stringify({ Version: version, Sha256: sha256, Sig: sig, Size: data.length, BuiltAt: builtAt }, null, 2));
  const out = opt('--out');
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    const file = `firmware-${version}.bin`;
    // GIỮ mọi phiên bản (server liệt kê, quản trị loại bản lỗi): mỗi bản có firmware-<v>.json cạnh file; manifest.json = bản đang phát hành.
    try {   // bản đang phát hành chưa có file riêng (kho cũ) thì ghi lại trước khi manifest bị đè
      const prev = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
      const meta = path.join(out, `firmware-${prev.version}.json`);
      if (/^[0-9A-Za-z._-]{1,32}$/.test(String(prev.version)) && !fs.existsSync(meta)) fs.writeFileSync(meta, JSON.stringify(prev, null, 2));
    } catch { /* chưa phát hành bản nào */ }
    fs.copyFileSync(bin, path.join(out, file));
    const manifest = JSON.stringify({ version, file, sha256, sig, size: data.length, builtAt, notes, changes, pub: spkiOf(priv) }, null, 2);
    fs.writeFileSync(path.join(out, `firmware-${version}.json`), manifest);
    fs.writeFileSync(path.join(out, 'manifest.json'), manifest);
  }
  console.log(JSON.stringify({ version, sha256, size: data.length, sig: `${sig.slice(0, 16)}…`, out: out || null }));
} else {
  console.log('Dùng: --genkey | sign <firmware.bin> <phiên-bản> --added "…" --fixed "…" [--notes "…"] [--out releases/mcu]');
  process.exit(1);
}
