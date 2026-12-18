#!/usr/bin/env node
// Lịch sử lưu vĩnh viễn, thưa dần theo tuổi (historyTiers.js): gộp đúng trung bình / min / max, không xoá hẳn, chạy lại an toàn.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiers-'));
process.env.DATA_DIR = dir;
const { openDb } = await import('../src/db.js');
const { insertEvent } = await import('../src/historyStore.js');
const { compactHistory, markHistoryDirty, mergeTelemetry } = await import('../src/historyTiers.js');
const { purgeByPlan } = await import('../src/retention.js');
const { gatewayEntitlement, gatewayRetentionFloor } = await import('../src/gatewayLicense.js');
const db = openDb(dir);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const DAY = 86_400_000;
db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at) VALUES ('s', 'g', 'x', 1)").run();
const { setGatewayPlan } = await import('../src/tagPlans.js');
ok(gatewayEntitlement(db, 's', 'g').record === false, 'chưa mua gói: không lưu lịch sử');
setGatewayPlan(db, 's', 'g', { plan: 'factory' });
const { clearLicenseCache } = await import('../src/gatewayLicense.js'); clearLicenseCache();
const e = gatewayEntitlement(db, 's', 'g');
ok(e.history && e.control && e.deviceLimit === null && gatewayRetentionFloor(db, 's', 'g') === 0, 'gói trả phí: đủ tính năng, lưu không giới hạn');

const m = mergeTelemetry([{ d: { a: { v: 10 } } }, { w: 180_000, d: { a: { v: 30 } }, agg: { n: 5, mn: { a: { v: 1 } }, mx: { a: { v: 99 } } } }], 0, 600_000);
ok(m.d.a.v === 25 && m.agg === undefined, 'trung bình theo thời gian, không giữ min/max');
// nhỏ nhất / lớn nhất của ô (nến): dòng đã có mn/mx được gộp, dòng cũ lấy chính giá trị, field đứng yên không ghi thêm
const mm = mergeTelemetry([{ d: { a: { v: 10 }, b: { v: 7 } }, mn: { a: { v: 4 } }, mx: { a: { v: 12 } } }, { d: { a: { v: 30 }, b: { v: 7 } } }], 0, 600_000);
{
  const sw = mergeTelemetry([{ d: { di: { x: 0 } } }, { d: { di: { x: 1 } } }, { d: { di: { x: 1 } } }, { d: { di: { x: 0 } } }], 0, 600_000);
  console.log(sw.sw?.di?.x === 2 ? 'ok   gộp DI: đếm 2 lần đổi (0→1, 1→0)' : `FAIL gộp DI: ${JSON.stringify(sw.sw)}`); if (sw.sw?.di?.x !== 2) process.exitCode = 1;
  const two = mergeTelemetry([sw, { d: { di: { x: 1 } } }], 0, 3_600_000);
  console.log(two.sw?.di?.x === 3 ? 'ok   gộp tiếp: giữ sw của dòng đã gộp + đổi ở chỗ nối (3)' : `FAIL gộp tiếp: ${JSON.stringify(two.sw)}`); if (two.sw?.di?.x !== 3) process.exitCode = 1;
  const an = mergeTelemetry([{ d: { t: { v: 1 } } }, { d: { t: { v: 2.5 } } }, { d: { t: { v: 1 } } }], 0, 600_000);
  console.log(an.sw === undefined ? 'ok   số đo thường: không ghi sw' : `FAIL số đo: ${JSON.stringify(an.sw)}`); if (an.sw !== undefined) process.exitCode = 1;
}
ok(mm.mn.a.v === 4 && mm.mx.a.v === 30 && mm.mn.b === undefined && mm.mx.b === undefined, 'gộp giữ nhỏ nhất / lớn nhất; field đứng yên không ghi mn/mx');
ok(mm.bg.a.v === 10 && mm.en.a.v === 30 && mm.bg.b === undefined, 'gộp giữ giá trị đầu (dòng sớm nhất) / cuối (dòng muộn nhất)');
const six = mergeTelemetry([{ d: { a: { v: 50 } }, mn: { a: { v: 40 } }, mx: { a: { v: 60 } }, bg: { a: { v: 45 } }, en: { a: { v: 55 } } }, { d: { a: { v: 70 } }, mn: { a: { v: 65 } }, mx: { a: { v: 90 } }, bg: { a: { v: 66 } }, en: { a: { v: 80 } } }], 0, 6 * 3_600_000);
ok(six.mn.a.v === 40 && six.mx.a.v === 90 && six.bg.a.v === 45 && six.en.a.v === 80 && six.d.a.v === 60, 'gộp ô 6 giờ từ các gói board đã tính: nhỏ nhất / lớn nhất / đầu / cuối của cả khoảng + trung bình');

const now = Math.floor(Date.now() / DAY) * DAY;
const row = (ts, v, src = null, kind = 'telemetry') => insertEvent(db, { ts, site: 's', device: 'g', kind, payload: JSON.stringify({ schema: 2, d: { a: { v } } }), o: null, i: null, a: null, c: null, s: null, src });
const fill = (daysAgo, minutes, spike) => db.transaction(() => { for (let i = 0; i < minutes; i++) row(now - daysAgo * DAY + i * 60_000, i === spike ? 500 : 10); })();
fill(5, 120);          // mới: giữ nguyên
fill(60, 120, 7);      // 30–180 ngày: 10 phút/dòng
fill(400, 1440);       // 180 ngày–2 năm: 1 giờ/dòng
fill(900, 1440);       // > 2 năm: 1 ngày/dòng
row(now - 3000 * DAY, 4);
for (let i = 0; i < 50; i++) row(now - 60 * DAY + i * 60_000, 1, null, 'history');
for (let i = 0; i < 5; i++) row(now - 900 * DAY + i * 60_000, 1, null, 'status');
const count = (daysAgo, kind = 'telemetry') => db.prepare('SELECT COUNT(*) n FROM mqtt_events WHERE kind = ? AND ts >= ? AND ts < ?').get(kind, now - daysAgo * DAY, now - daysAgo * DAY + DAY).n;

purgeByPlan(db);
compactHistory(db, now);
ok(count(5) === 120, 'dữ liệu gần: giữ từng phút');
ok(count(60) === 12, `60 ngày: 120 → ${count(60)} (10 phút)`);
ok(count(400) === 24, `400 ngày: 1440 → ${count(400)} (1 giờ)`);
ok(count(900) === 1, `900 ngày: 1440 → ${count(900)} (1 ngày)`);
ok(count(3000) === 1, 'dữ liệu rất cũ không bị xoá');
ok(count(60, 'history') === 1 && count(900, 'status') === 5, 'bộ đếm giờ giữ 1 gói/ngày; sự kiện trạng thái giữ nguyên');
const first = JSON.parse(db.prepare("SELECT payload FROM mqtt_events WHERE kind='telemetry' AND ts = ?").get(now - 60 * DAY).payload);
ok(first.agg === undefined && first.d.a.v === 59, 'chỉ còn trung bình');
ok(compactHistory(db, now) === 0, 'chạy lại không đổi gì');
row(now - 60 * DAY + 30_000, 10, 'bf'); row(now - 60 * DAY + 90_000, 20, 'bf');
markHistoryDirty(db, 's', 'g', now - 60 * DAY + 30_000);
compactHistory(db, now);
const bf = db.prepare("SELECT payload FROM mqtt_events WHERE src = 'bf'").all();
ok(bf.length === 1 && JSON.parse(bf[0].payload).d.a.v === 15 && count(60) === 13, 'gói bù vào vùng cũ được gộp riêng, không trộn live');

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-history-tiers OK');
process.exit(fails ? 1 : 0);
