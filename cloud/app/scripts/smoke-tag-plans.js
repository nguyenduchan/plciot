#!/usr/bin/env node
// Gói mua vĩnh viễn theo mỗi gateway — docs/BILLING.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tags-'));
process.env.DATA_DIR = dir;
const { openDb } = await import('../src/db.js');
const T = await import('../src/tagPlans.js');
const L = await import('../src/gatewayLicense.js');
const Q = await import('../src/planQuote.js');
const { publicSite } = await import('../src/publicSite.js');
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
// k0 là điểm điều khiển (công tắc ghi được), còn lại là giá trị đo
// hai thiết bị, mỗi thiết bị 30 field (một thiết bị tối đa 32)
const fields = Array.from({ length: 30 }, (_, i) => (i === 0 ? { key: 'k0', lbl: 'Bơm', widget: 'switch', writable: true } : { key: `k${i}`, lbl: `K${i}`, widget: 'kpi' }));
const applied = applyGatewayConfig(db, { site: 's', device: 'g', payload: { gw: 'g', devices: [{ id: 'bom', name: 'Bơm', fields }, { id: 'quat', name: 'Quạt', fields }] } });
ok(!applied.error, `cấu hình gateway (${applied.error || 'ok'})`);
db.prepare('DELETE FROM user_devices WHERE user_id = 5').run();
const add = db.prepare("INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, created_at) VALUES (?, 5, 's', 'g', ?, 'dynamic', ?, ?)");
add.run('d1', 'bom', 'Bơm', 1); add.run('d2', 'quat', 'Quạt', 2);
fresh();
const all = T.gatewayTags(db, 's', 'g').length;
ok(all === 60, `đếm 60 tag (${all})`);
const nodes = [['d1', 'bom'], ['d2', 'quat']].map(([id, childId]) => ({ id, childId, gw: { site: 's', device: 'g' }, widgets: fields.map((f) => ({ id: `${childId}_${f.key}`, bind: f.key })) }));
const open = () => T.lockTags(db, nodes).flatMap((n) => n.widgets.filter((w) => !w.locked).map((w) => `${n.childId}.${w.bind}`));
const ent = (t = Date.now()) => { fresh(); return L.gatewayEntitlement(db, 's', 'g', t); };

let p = T.gatewayPlan(db, 's', 'g');
ok(p.id === 'trial' && p.controlOnly && !p.history && T.inviteLimit(db, 's', 'g', 5) === 0, 'chưa mua: Miễn phí, không lưu, chỉ chủ');
ok(open().join() === 'bom.k0,quat.k0', `Miễn phí chỉ mở điểm điều khiển (${open().join()})`);
ok(ent().record === false && ent().control === true, 'Miễn phí: điều khiển được, không ghi lịch sử');

T.setGatewayPlan(db, 's', 'g', { plan: 'basic' }, now); fresh();
p = T.gatewayPlan(db, 's', 'g', now);
ok(p.id === 'basic' && p.lifetime && p.expiresAt === null && !p.history && T.inviteLimit(db, 's', 'g', 5) === 4, 'Cơ bản: vĩnh viễn, không lưu, 5 người');
ok(T.gatewayPlan(db, 's', 'g', now + 3650 * DAY).id === 'basic', 'sau 10 năm vẫn còn gói');
ok(open().length === 60 && ent(now).record === false, 'Cơ bản: đến 100 điểm, không ghi');

ok(T.setGatewayPlan(db, 's', 'g', { plan: 'basic', storeSec: 10 }).error === 'bad_store', 'Cơ bản không chọn nhịp lưu');
ok(T.setGatewayPlan(db, 's', 'g', { plan: 'plus' }).error === 'bad_plan', 'gói Mở rộng không bán nữa');
T.setGatewayPlan(db, 's', 'g', { plan: 'factory' }, now);
ok(ent(now).record === true && ent(now).retentionDays === 0 && ent(now).storeEveryMs === 60_000 && open().length === 60, 'Lưu trữ 100: lưu vĩnh viễn, đủ điểm');
T.setGatewayPlan(db, 's', 'g', { plan: 'station', storeSec: 10 }, now);
let e = ent(now);
ok(e.record && e.storeEveryMs === 10_000 && open().length === 30, 'Lưu trữ 30: 30 điểm, lưu 10 giây');
T.setGatewayPlan(db, 's', 'g', { plan: 'basic' }, now);
e = ent(now);
ok(!e.record && e.history && e.plan.keepingHistory, 'hạ gói: ngừng ghi nhưng còn giữ lịch sử');
ok(ent(now + 100 * DAY).history === false, 'quá 90 ngày: không giữ nữa');
T.setGatewayPlan(db, 's', 'g', { plan: 'factory' }, now);
T.setGatewayPlan(db, 's', 'g', { plan: 'trial' }, now);
e = ent(now + 1000);
ok(e.plan.id === 'trial' && !e.record && e.history, 'kết thúc gói: về Miễn phí, còn giữ lịch sử');

const q = (plan, storeSec) => Q.quote({ plan, storeSec }).price;
ok(q('basic') === 120_000 && q('s10') === 600_000 && q('s20') === 900_000 && q('station') === 1_100_000 && q('s50') === 1_800_000 && q('factory') === 3_800_000, 'giá niêm yết');
ok(['s10', 's20', 'station', 's50', 'factory'].every((id) => Q.priceList().plans.some((x) => x.id === id && Math.ceil((120_000 + Q.storageCost(x.tags, 60).cost) / 100_000) * 100_000 === x.price)), 'giá niêm yết = Cơ bản + chi phí đĩa 50 năm');
ok(q('station', 10) > q('station', 30) && q('station', 30) > 1_100_000, 'lưu dày hơn thì đắt hơn');
ok(Q.quote({ plan: 'station', storeSec: 7 }).error === 'bad_store', 'chặn lựa chọn lạ');

// nhịp từng khoảng: tuỳ ý trong giới hạn; thưa đi hoặc bù trừ thì không trả thêm
ok(q('station', 900) === 1_100_000 && Q.quote({ plan: 'station', storeSec: 300, t1Sec: 300 }).extra === 0, 'thưa / bù trừ: không trả thêm');
ok(Q.quote({ plan: 'station', t2Sec: 1800 }).extra > 0 && Q.quote({ plan: 'station', t3Sec: 60 }).error === 'bad_store', 'dày hơn trả thêm; ngoài giới hạn bị chặn');
T.setGatewayPlan(db, 's', 'g', { plan: 'station', t1Sec: 120, t3Sec: 7200 }, now); fresh();
ok(T.gatewayPlan(db, 's', 'g', now).tierSecs.join() === '120,3600,7200', 'lưu nhịp từng tầng');

// trang giới thiệu hỏi giá không cần đăng nhập
let sent = null;
const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(j) { sent = { code: this.code, j }; } };
publicSite({ hosts: 'a.test', dir })({ headers: { host: 'a.test' }, method: 'GET', path: '/bang-gia.json', query: { plan: 'station', storeSec: '10' } }, res, () => {});
ok(sent?.code === 200 && sent.j.price > 0, 'bang-gia.json trả giá');

// nâng cấp DB cũ: gói đã cấp trước đó được giữ lịch sử
db.exec('DROP TABLE gateway_plans');
db.exec('CREATE TABLE gateway_plans (site TEXT NOT NULL, device TEXT NOT NULL, plan TEXT NOT NULL, extra_tags INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, granted_by TEXT, note TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (site, device))');
db.prepare("INSERT INTO gateway_plans VALUES ('s', 'g', 'basic', 0, ?, 'admin', '', 1)").run(Date.now() + 20 * DAY);
T.initTagPlanTables(db); fresh();
p = T.gatewayPlan(db, 's', 'g');
ok(p.id === 'basic' && !p.lifetime && p.expiresAt > Date.now() && p.keepingHistory, 'gói tháng đã cấp: dùng tới hạn cũ, lịch sử được giữ');

// chuyển tiếp khi áp dụng lần đầu
db.exec('DROP TABLE gateway_plans');
T.initTagPlanTables(db); fresh();
p = T.gatewayPlan(db, 's', 'g');
ok(p.launch && p.id === 'factory' && p.expiresAt > Date.now() + 29 * DAY, 'gateway đang có chủ: 30 ngày chuyển tiếp');

try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows giữ file */ }
console.log(fails ? `${fails} lỗi` : 'smoke-tag-plans OK');
process.exit(fails ? 1 : 0);
