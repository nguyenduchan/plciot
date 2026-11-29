// Giấy phép gateway lưu KHÔNG giới hạn (licensed.retentionDays = 0): telemetry cũ hơn 30 ngày được gộp còn 1 mẫu / 5 phút;
// dữ liệu mới và gateway khác không bị đụng.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thin-'));
// plans.json thử: giấy phép lưu không giới hạn
const plans = JSON.parse(fs.readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8'));
plans.gatewayLicense.licensed.retentionDays = 0;
fs.writeFileSync(path.join(dir, 'plans.json'), JSON.stringify(plans));
process.env.PLANS_FILE = path.join(dir, 'plans.json');
const { openDb } = await import('../src/db.js');
const { insertEvent } = await import('../src/historyStore.js');
const { thinOldTelemetry, thinOldTelemetryAsync, purgeByPlanAsync } = await import('../src/retention.js');
const { grantLicense } = await import('../src/gatewayLicense.js');
const db = openDb(dir);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };

function addGw(site, device, licensed) {
  db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at) VALUES (?, ?, 'x', 1)").run(site, device);
  if (licensed) grantLicense(db, site, device, { devices: 2, term: 'lifetime' });
}
addGw('siteA', 'gw1', true);     // có giấy phép (lưu không giới hạn)
addGw('siteB', 'gw2', false);    // chưa có giấy phép: không gộp thưa

const now = Date.now(); const DAY = 86400000;
const old0 = now - 60 * DAY;
for (const [site, device] of [['siteA', 'gw1'], ['siteB', 'gw2']]) {
  for (let i = 0; i < 3600; i++) insertEvent(db, { ts: old0 + i * 1000, site, device, kind: 'telemetry', payload: '{}', o: 1, i: 1, a: 0, c: 1, s: 1 });   // 1 giờ dữ liệu 1 mẫu/giây, cũ 60 ngày
  for (let i = 0; i < 600; i++) insertEvent(db, { ts: now - 1000 * i, site, device, kind: 'telemetry', payload: '{}', o: 1, i: 1, a: 0, c: 1, s: 1 });        // dữ liệu mới
}
const cnt = (site, lt) => db.prepare("SELECT COUNT(*) AS n FROM mqtt_events WHERE site=? AND kind='telemetry' AND ts " + (lt ? '<' : '>=') + ' ?').get(site, now - 30 * DAY).n;
const before = cnt('siteA', true);
const deleted = thinOldTelemetry(db, now);
const after = cnt('siteA', true);
ok(before === 3600 && after >= 12 && after <= 14, `giấy phép không giới hạn: 3600 mẫu (1 giờ) → ${after} mẫu (1 mẫu/5 phút)`);
ok(deleted === before - after, 'số dòng xoá khớp');
ok(cnt('siteA', false) === 600, 'dữ liệu mới (< 30 ngày) giữ nguyên');
ok(cnt('siteB', true) === 3600, 'gateway chưa có giấy phép: không bị gộp thưa');
ok(thinOldTelemetry(db, now + 1000) === 0, 'chạy lại ngay: không xử lý lại khoảng đã gộp');

// Lô nhỏ: xoá/gộp nhiều dòng bằng nhiều lệnh ngắn, nhường vòng lặp sự kiện giữa các lô.
process.env.PURGE_CHUNK_ROWS = '1000';
const ins = db.transaction(() => { for (let i = 0; i < 5500; i++) insertEvent(db, { ts: now - 40 * DAY - i * 1000, site: 'orphan', device: 'x', kind: 'telemetry', payload: '{}', o: 1, i: 1, a: 0, c: 1, s: 1 }); });
ins();
let ticks = 0; const timer = setInterval(() => ticks++, 0);
const purged = await purgeByPlanAsync(db, now);
clearInterval(timer);
ok(purged >= 5500, `xoá hết ${purged} dòng quá hạn theo lô 1000`);
ok(ticks >= 5, `vòng lặp sự kiện được nhường giữa các lô (${ticks} lượt)`);
ok(db.prepare("SELECT COUNT(*) n FROM mqtt_events WHERE site='orphan'").get().n === 0, 'không còn dòng quá hạn');
addGw('siteC', 'gw3', true);
// Gộp thưa nhiều cửa sổ 6 giờ: 2 ngày dữ liệu 1 mẫu/10 giây → 1 mẫu/5 phút
const t0 = now - 45 * DAY;
const ins2 = db.transaction(() => { for (let i = 0; i < 17280; i++) insertEvent(db, { ts: t0 + i * 10000, site: 'siteC', device: 'gw3', kind: 'telemetry', payload: '{}', o: 1, i: 1, a: 0, c: 1, s: 1 }); });
ins2();
const bigBefore = db.prepare("SELECT COUNT(*) n FROM mqtt_events WHERE site='siteC' AND ts>=? AND ts<?").get(t0, t0 + 2 * DAY).n;
await thinOldTelemetryAsync(db, now + 3600e3);
const bigAfter = db.prepare("SELECT COUNT(*) n FROM mqtt_events WHERE site='siteC' AND ts>=? AND ts<?").get(t0, t0 + 2 * DAY).n;
ok(bigBefore === 17280 && bigAfter >= 570 && bigAfter <= 600, `2 ngày 17280 mẫu → ${bigAfter} mẫu (~576)`);

fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `${fails} lỗi` : 'smoke-thin OK');
process.exit(fails ? 1 : 0);
