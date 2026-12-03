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
ok(gatewayEntitlement(db, 's', 'g').retentionDays === 7, 'chưa mua gói: Dùng thử, lưu 7 ngày');
setGatewayPlan(db, 's', 'g', { plan: 'basic', months: 12 });
const { clearLicenseCache } = await import('../src/gatewayLicense.js'); clearLicenseCache();
const e = gatewayEntitlement(db, 's', 'g');
ok(e.history && e.control && e.deviceLimit === null && gatewayRetentionFloor(db, 's', 'g') === 0, 'gói trả phí: đủ tính năng, lưu không giới hạn');

const m = mergeTelemetry([{ d: { a: { v: 10 } } }, { w: 180_000, d: { a: { v: 30 } }, agg: { n: 5, mn: { a: { v: 1 } }, mx: { a: { v: 99 } } } }], 0, 600_000);
ok(m.d.a.v === 25 && m.agg.mn.a.v === 1 && m.agg.mx.a.v === 99 && m.agg.n === 6, 'trung bình theo thời gian, giữ min/max');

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
ok(first.agg.mx.a.v === 500 && first.d.a.v === 59, 'đỉnh 500 còn trong max, trung bình đúng');
ok(compactHistory(db, now) === 0, 'chạy lại không đổi gì');
row(now - 60 * DAY + 30_000, 10, 'bf'); row(now - 60 * DAY + 90_000, 20, 'bf');
markHistoryDirty(db, 's', 'g', now - 60 * DAY + 30_000);
compactHistory(db, now);
const bf = db.prepare("SELECT payload FROM mqtt_events WHERE src = 'bf'").all();
ok(bf.length === 1 && JSON.parse(bf[0].payload).d.a.v === 15 && count(60) === 13, 'gói bù vào vùng cũ được gộp riêng, không trộn live');

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-history-tiers OK');
process.exit(fails ? 1 : 0);
