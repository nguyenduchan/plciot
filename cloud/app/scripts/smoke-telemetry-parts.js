#!/usr/bin/env node
/**
 * Gói telemetry lớn bị gateway tách theo thiết bị (part/parts, scada TelemetrySplit.cs / gateway-mcu engineTelemetryParts):
 * server nhận từng phần — chuẩn hoá bỏ part/parts, gói bù cùng ts khác nội dung KHÔNG bị coi là trùng, gộp 1 phút đủ mọi thiết bị.
 * Chạy: node scripts/smoke-telemetry-parts.js (DB tạm).
 */
import './fixtures/license-enabled.js';   // mô hình giấy phép theo thiết bị (mặc định đã tắt)
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-parts-'));
process.env.MQTT_CONFIG_DIR = path.join(tmp, 'cfg');
process.env.APP_JWT_SECRET = 'x'.repeat(32);

const { openDb } = await import('../src/db.js');
const { insertEvent } = await import('../src/historyStore.js');
const { resolveTelemetryMessage } = await import('../src/telemetryNormalize.js');
const { evaluateBackfill } = await import('../src/backfill.js');
const { createTeleAggregator } = await import('../src/aggregate.js');
const { grantLicense } = await import('../src/gatewayLicense.js');

const db = openDb(tmp);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const now = Date.now();
db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at) VALUES ('s', 'g', 'x', 1)").run();
grantLicense(db, 's', 'g', { devices: 5, term: 'year' }, now);   // có giấy phép → được lưu, bù dữ liệu

const p1 = Buffer.from(JSON.stringify({ schema: 2, d: { pump: { run: 1 }, tank: { level: 50 } }, part: 1, parts: 2 }));
const r1 = resolveTelemetryMessage(db, { payloadBuf: p1 });
ok(r1.ok && !('part' in r1.canonical) && Object.keys(r1.canonical.d).join() === 'pump,tank', 'phần 1: chuẩn hoá bỏ part/parts, giữ d');

const ts = now - 3600_000;
const bfA = { schema: 2, bf: 1, ts, d: { pump: { run: 1 } } };
const bfB = { schema: 2, bf: 1, ts, d: { valve: { open: 0 } } };
const a = evaluateBackfill(db, { site: 's', device: 'g', canonical: bfA, now });
ok(a.ok, 'gói bù phần 1 nhận');
insertEvent(db, a.row);
const b = evaluateBackfill(db, { site: 's', device: 'g', canonical: bfB, now });
ok(b.ok, 'gói bù phần 2 CÙNG ts, khác thiết bị → nhận (không coi là trùng)');
insertEvent(db, b.row);
ok(evaluateBackfill(db, { site: 's', device: 'g', canonical: bfA, now }).reason === 'duplicate', 'gửi lại phần 1 → trùng, bỏ');

const agg = createTeleAggregator();
const base = Math.floor(now / 60000) * 60000 + 60000;
agg.add('k', base + 1000, { pump: { run: 1 }, tank: { level: 40 } }, 60000, {});
agg.add('k', base + 1200, { valve: { open: 1 } }, 60000, {});       // phần 2 cùng nhịp
const rows = agg.sweep(base + 61_000);
const d = rows.length ? JSON.parse(rows[0].payload).d : {};
ok(rows.length === 1 && d.pump && d.tank && d.valve, 'gộp 1 phút: một dòng đủ thiết bị của mọi phần');

// Một lần gửi nhiều phần chỉ tính MỘT gói vào giới hạn chống dồn (120/phút); phần 2+ có trần riêng, không tự chặn
const { evaluateIngest } = await import('../src/policy.js');
const reasons = new Set();
for (let k = 0; k < 100; k++) {
  for (let part = 1; part <= 6; part++) {
    const v = evaluateIngest(db, { topic: 'gw/x/telemetry', parsed: { site: 'fs', device: 'fg', kind: 'telemetry', tenant: 'default' },
      payloadBuf: Buffer.from(JSON.stringify({ schema: 2, d: { a: { [`f${part}`]: 1 } }, part, parts: 6 })) });
    if (!v.allow) reasons.add(v.reason);
  }
}
for (let i = 1; i < 60; i++) {
  const v = evaluateIngest(db, { topic: 'gw/y/config', parsed: { site: 'cs', device: 'cg', kind: 'config', tenant: 'default' },
    payloadBuf: Buffer.from(JSON.stringify({ cfg: '0123456789abcdef', i, n: 60, z: 'AA==' })) });
  if (!v.allow) reasons.add(v.reason);
}
for (let k = 0; k < 3; k++) for (let i = 1; i < 60; i++) {
  const v = evaluateIngest(db, { topic: 'gw/y/config', parsed: { site: 'cs', device: 'cg', kind: 'config', tenant: 'default' },
    payloadBuf: Buffer.from(JSON.stringify({ cfg: '0123456789abcdef', i, n: 60, z: 'AA==' })) });
  if (!v.allow) reasons.add(v.reason);
}
ok(!reasons.has('flood') && !reasons.has('part_rate') && !reasons.has('blocked'), '100 lần gửi x 6 phần trong 1 phút: không bị coi là flood');

db.close();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
console.log(fails ? `\n${fails} FAILED` : '\nsmoke-telemetry-parts OK');
process.exit(fails ? 1 : 0);
