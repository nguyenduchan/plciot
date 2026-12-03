import './fixtures/license-enabled.js';   // mô hình giấy phép theo thiết bị (mặc định đã tắt)
/**
 * Smoke test gói bù dữ liệu (backfill): DB tạm, không đụng dữ liệu thật.
 * Thời hạn nhận bù = thời gian lưu theo GIẤY PHÉP GATEWAY (gatewayLicense.js): chưa có giấy phép → không lưu → không nhận bù;
 * có giấy phép → retention_days khách chọn (30 / 90 / 365, mặc định licensed.retentionDays).
 * Chạy: node scripts/smoke-backfill.js   (trong container app hoặc nơi có node_modules)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-bf-'));
process.env.MQTT_CONFIG_DIR = path.join(tmp, 'cfg');
process.env.APP_JWT_SECRET = 'x'.repeat(32);

const { openDb } = await import('../src/db.js');
const { insertEvent } = await import('../src/historyStore.js');
const { evaluateBackfill } = await import('../src/backfill.js');
const { deviceRetentionDays } = await import('../src/retention.js');
const L = await import('../src/gatewayLicense.js');

let fail = 0;
const ok = (c, m) => { if (!c) fail++; console.log(`${c ? 'OK  ' : 'FAIL'} ${m}`); };
const DAY = 86_400_000;

const db = openDb(tmp);
const site = 's1', device = 'gw1';
db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at) VALUES (?, ?, 'x', 1)").run(site, device);
const now = Date.now();
const d = { tank: { level: 7.5 } };
const accept = (ts, extra = {}) => evaluateBackfill(db, { site, device, canonical: { schema: 2, bf: 1, ts, d, ...extra }, now, gapMs: 10_000 });
const days = () => { L.clearLicenseCache(); return deviceRetentionDays(db, site, device); };

// chưa có giấy phép: KHÔNG lưu gì trên VPS → không nhận bù
ok(days() === 0, 'chưa có giấy phép → không lưu lịch sử (0 ngày)');
ok(accept(now - 3600_000).reason === 'no_history', 'chưa có giấy phép: mẫu bù 1 giờ trước bị từ chối (no_history)');

// có giấy phép, thời gian lưu mặc định 30 ngày
ok(L.grantLicense(db, site, device, { devices: 1, term: 'month' }, now).ok, 'cấp giấy phép 1 thiết bị × 1 tháng');
ok(days() === 30, 'giấy phép mặc định: lưu 30 ngày');
ok(accept(now - 3600_000).ok, 'mẫu 1 giờ trước: nhận');
ok(accept(now - 29 * DAY).ok, 'mẫu 29 ngày trước (lưu 30 ngày): nhận');
ok(accept(now - 31 * DAY).reason === 'beyond_retention', 'mẫu 31 ngày trước (lưu 30 ngày): từ chối');
ok(accept(now + 120_000).reason === 'future', 'mẫu ở tương lai: từ chối');
ok(accept('abc').reason === 'bad_ts', 'ts không phải số: từ chối');
ok(evaluateBackfill(db, { site, device, canonical: { bf: 1, ts: now - 5000, r: [1, 2] }, now }).reason === 'not_schema2', 'không có d (schema:1): từ chối');

// khách chọn lưu 90 ngày
ok(L.grantLicense(db, site, device, { devices: 1, term: 'month', retentionDays: 90 }, now).ok, 'chọn thời gian lưu 90 ngày');
ok(days() === 90, 'giấy phép 90 ngày');
ok(accept(now - 60 * DAY).ok, 'mẫu 60 ngày trước (lưu 90 ngày): nhận');
ok(accept(now - 91 * DAY).reason === 'beyond_retention', 'mẫu 91 ngày trước (lưu 90 ngày): từ chối');

// không chồng lên live
const t0 = now - 3 * 3600_000;
insertEvent(db, { ts: t0, site, device, kind: 'telemetry', payload: '{}', o: null, i: null, a: null, c: null, s: null });   // live (src mặc định NULL)
ok(accept(t0 + 4000).reason === 'overlaps_live', 'mẫu bù sát dòng live (4 s): từ chối');
ok(accept(t0 + 60_000).ok, 'mẫu bù cách live 60 s: nhận');

// ghi mẫu bù, rồi trùng
const r1 = accept(now - 5 * 3600_000);
ok(r1.ok && r1.row.src === 'bf' && JSON.parse(r1.row.payload).bf === 1, 'dòng bù mang src=bf và bf:1 trong payload');
insertEvent(db, r1.row);
ok(accept(now - 5 * 3600_000).reason === 'duplicate', 'mẫu bù trùng ts: từ chối');
ok(accept(now - 5 * 3600_000 + 10_000).ok, 'mẫu bù kế tiếp (+10 s, không phải live): nhận → các mẫu bù không chặn nhau');

// dòng bù KHÔNG được coi là live
const live = db.prepare("SELECT COUNT(*) n FROM mqtt_events WHERE site = ? AND src IS NULL").get(site).n;
const bf = db.prepare("SELECT COUNT(*) n FROM mqtt_events WHERE site = ? AND src = 'bf'").get(site).n;
ok(live === 1 && bf === 1, `phân tách nguồn: live=${live}, bù=${bf}`);

// thu hồi giấy phép → hết nhận bù
L.grantLicense(db, site, device, { devices: 0 }, now);
ok(days() === 0 && accept(now - 3600_000).reason === 'no_history', 'thu hồi giấy phép → không nhận bù nữa');

db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n${fail} lỗi` : '\nTất cả đạt');
process.exit(fail ? 1 : 0);
