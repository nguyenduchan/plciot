#!/usr/bin/env node
/**
 * Đưa các bản firmware đã phát hành trước đây (thư mục sao lưu có manifest.json + .bin) vào kho phiên bản của một kênh:
 * firmware-<v>.bin + firmware-<v>.json, để server liệt kê và quay về được. KHÔNG đổi manifest.json (bản đang phát hành).
 * Chỉ nhận file khớp SHA-256 trong manifest; cùng phiên bản thì lấy lần ký mới nhất. Chữ ký giữ nguyên (không cần khoá).
 *
 *   node scripts/import-mcu-releases.js <releases/mcu | releases/mcu-dev> <thư-mục-sao-lưu>...
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [target, ...sources] = process.argv.slice(2);
if (!target) { console.log('Dùng: import-mcu-releases.js <thư-mục-kênh> <thư-mục-sao-lưu>...'); process.exit(1); }
const found = new Map();   // phiên bản → { m, bin }
for (const dir of [target, ...sources]) {
  let m; try { m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { continue; }
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(String(m.version)) || m.file !== `firmware-${m.version}.bin` || !m.sig) continue;
  const bin = path.join(dir, m.file);
  if (!fs.existsSync(bin) || crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex') !== m.sha256) { console.log(`bỏ qua ${dir}: thiếu file hoặc sai SHA-256`); continue; }
  const old = found.get(m.version);
  if (!old || String(m.builtAt || '') > String(old.m.builtAt || '')) found.set(m.version, { m, bin });
}
let added = 0;
for (const [version, { m, bin }] of found) {
  const meta = path.join(target, `firmware-${version}.json`);
  if (fs.existsSync(meta)) continue;
  const dst = path.join(target, m.file);
  if (path.resolve(bin) !== path.resolve(dst)) fs.copyFileSync(bin, dst);
  fs.writeFileSync(meta, JSON.stringify(m, null, 2));
  added++;
}
console.log(`${target}: thêm ${added} phiên bản (tìm thấy ${found.size}).`);
