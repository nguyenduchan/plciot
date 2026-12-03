#!/usr/bin/env node
// Gói theo tag mỗi gateway + điểm SMS/gọi trả trước — docs/BILLING.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tags-'));
process.env.DATA_DIR = dir;
const { openDb } = await import('../src/db.js');
const T = await import('../src/tagPlans.js');
const B = await import('../src/billing.js');
const L = await import('../src/gatewayLicense.js');
const { migrateUserDevices } = await import('../src/userDevices.js');
const { migrateGatewayNames } = await import('../src/gatewayNames.js');
const { applyGatewayConfig } = await import('../src/gatewayConfig.js');
const db = openDb(dir);
migrateUserDevices(db); migrateGatewayNames(db);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const DAY = 86_400_000;
const now = Date.now();
const fresh = () => { T.clearTagCache(); L.clearLicenseCache(); };

db.prepare("INSERT INTO users (id, username, password_hash, folder_path) VALUES (5, 'chu', 'x', 'f')").run();
db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at, claimed_by) VALUES ('s', 'g', 'x', 1, 5)").run();
const fields = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, lbl: `K${i}`, widget: 'kpi' }));
const applied = applyGatewayConfig(db, { site: 's', device: 'g', payload: { gw: 'g', devices: [{ id: 'bom', name: 'Bơm', fields }] } });
ok(!applied.error, `cấu hình gateway (${applied.error || 'ok'})`);
if (!db.prepare('SELECT 1 FROM user_devices WHERE user_id = 5').get()) {
  db.prepare("INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, created_at) VALUES ('d1', 5, 's', 'g', 'bom', 'dynamic', 'Bơm', 1)").run();
}
fresh();
ok(T.gatewayTags(db, 's', 'g').length === 10, `đếm 10 tag (${T.gatewayTags(db, 's', 'g').length})`);
let p = T.gatewayPlan(db, 's', 'g');
ok(p.id === 'trial' && p.tags === 8 && p.historyDays === 7 && T.inviteLimit(db, 's', 'g', 5) === 0, 'chưa mua: Dùng thử 8 tag, 7 ngày, chỉ chủ');
const d = Object.fromEntries(fields.map((f) => [f.key, 1]));
ok(Object.keys(T.filterTags(db, 's', 'g', { bom: d }).bom).length === 8, 'chỉ lưu 8 tag đầu');
const node = { id: 'd1', childId: 'bom', gw: { site: 's', device: 'g' }, widgets: fields.map((f) => ({ id: `bom_${f.key}`, bind: f.key })) };
ok(T.lockTags(db, [node])[0].widgets.filter((w) => w.locked).length === 2, 'khoá 2 tag vượt gói');

ok(T.setGatewayPlan(db, 's', 'g', { plan: 'basic', months: 2, extraTags: 5 }).error === 'bad_extra_tags', 'chỉ gói Nhà máy mua thêm tag');
T.setGatewayPlan(db, 's', 'g', { plan: 'basic', months: 1 }, now); fresh();
p = T.gatewayPlan(db, 's', 'g', now);
ok(p.id === 'basic' && p.tags === 50 && p.historyDays === 0 && T.allowedTags(db, 's', 'g', now) === null && T.inviteLimit(db, 's', 'g', 5) === 4, 'Cơ bản: đủ tag, vĩnh viễn, 5 người');
const end1 = p.expiresAt;
T.setGatewayPlan(db, 's', 'g', { plan: 'basic', months: 1 }, now);
ok(T.gatewayPlan(db, 's', 'g', now).expiresAt > end1 + 27 * DAY, 'gia hạn cộng nối tiếp');
const late = T.gatewayPlan(db, 's', 'g', now + 70 * DAY);
ok(late.id === 'trial' && late.historyDays === 0 && late.keepingHistory, 'vừa hết hạn: khoá tag nhưng còn giữ lịch sử');
ok(T.gatewayPlan(db, 's', 'g', now + 200 * DAY).historyDays === 7, 'quá 90 ngày: lịch sử về 7 ngày');
ok(T.planPrice('basic').year === 490000 && T.planPrice('factory', 100).month === 379000, 'giá năm = 10 tháng; tag thêm 800đ');

// điểm trả trước
ok(B.charge(db, 5, 'a').reason === 'no_points', 'chưa nạp điểm: không gửi');
ok(B.grantPoints(db, 5, 2, { by: 'ad' }).points === 2, 'nạp 2 điểm');
ok(B.charge(db, 5, 'a').ok && B.charge(db, 5, 'a').ok && B.pointsOf(db, 5) === 1, 'cùng việc chỉ trừ một lần');
ok(B.charge(db, 5, 'b').ok && B.charge(db, 5, 'c').reason === 'no_points', 'hết điểm thì dừng');
ok(B.refund(db, 'a') && !B.refund(db, 'a') && B.pointsOf(db, 5) === 1, 'hoàn điểm đúng một lần');
ok(B.grantPoints(db, 5, -100).error === 'balance_negative' && B.billingConfig().packs.length === 3, 'số dư không âm; 3 gói nạp');

// chuyển tiếp khi áp dụng lần đầu
db.exec('DROP TABLE gateway_plans');
T.initTagPlanTables(db); fresh();
p = T.gatewayPlan(db, 's', 'g');
ok(p.launch && p.id === 'factory' && p.expiresAt > Date.now() + 29 * DAY, 'gateway đang có chủ: 30 ngày chuyển tiếp');

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-tag-plans OK');
process.exit(fails ? 1 : 0);
