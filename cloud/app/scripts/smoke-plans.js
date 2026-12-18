/**
 * Smoke test gói tài khoản (tính tiền theo gateway): mã gói, giới hạn, ngân sách lệnh, gộp telemetry 1 phút, giới hạn thiết bị theo gateway.
 * Chạy: node scripts/smoke-plans.js (DB tạm trong bộ nhớ, không đụng dữ liệu thật).
 */
import Database from 'better-sqlite3';
import {
  PLAN_CATALOG, resolvePlanId, planTitle, listPlans, planLimits, planRank, takeRpcBudget, grantPlan, subscriptionInfo, freePlan, loadPlans, validatePlansConfig, plansFilePath,
} from '../src/entitlements.js';
import { createTeleAggregator } from '../src/aggregate.js';
import { applyWidgetLimit } from '../src/uiContract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fail = 0;
const ok = (c, m) => { if (!c) fail++; console.log(`${c ? 'OK  ' : 'FAIL'} ${m}`); };

// ---- gói tài khoản: chỉ còn MỘT gói (tính tiền theo gateway — gatewayLicense.js)
ok(Object.keys(PLAN_CATALOG).join() === 'free' && PLAN_CATALOG.free.code === 'TK', 'chỉ một gói tài khoản (TK)');
ok(resolvePlanId('tk') === 'free' && resolvePlanId('FREE') === 'free' && resolvePlanId('DK30') === null, 'mã gói tháng cũ không còn');
ok(planTitle('free').startsWith('TK · ') && listPlans().length === 1, 'tên hiển thị có mã');
const L = (id) => PLAN_CATALOG[id];
ok(L('free').telemetryMinMs === 1000 && L('free').storeEveryMs === 60000, 'trực tiếp 1 giây, không ai xem 1 phút');
ok(L('free').devices == null && L('free').gateways == null && L('free').widgets == null, 'không giới hạn thiết bị/gateway ở mức tài khoản');

// ---- giới hạn theo user
const free = { id: 1 };
ok(planLimits(free).plan === 'free' && planLimits(free).devices === null, 'chưa gán gói → gói tài khoản');
const old = { id: 2, sub_plan: 'monitor' };
ok(planLimits(old).plan === 'free', 'gói tháng cũ trong DB (monitor) → coi như gói tài khoản');

// ---- ngân sách lệnh (cửa sổ trượt)
const t0 = 1_000_000;
const max = L('free').rpcPerMin;
let allowed = 0;
for (let i = 0; i < max + 40; i++) if (takeRpcBudget(free, t0 + i * 50).ok) allowed++;
ok(allowed === max, `cho đúng ${max} lệnh/phút (đạt ${allowed})`);
const blocked = takeRpcBudget(free, t0 + 10_000);
ok(!blocked.ok && blocked.retryAfterSec >= 1 && blocked.max === max, 'lệnh vượt ngân sách bị chặn kèm thời gian chờ');
ok(takeRpcBudget(free, t0 + 61_000).ok, 'sau 60 giây được gửi lại');

// ---- khoá thiết bị vượt hạn mức (số cố định, và theo TỪNG GATEWAY)
const node = (n, gw) => ({ id: `d${n}`, ...(gw ? { gw: { site: 's', device: gw } } : {}), widgets: [{ id: `w${n}a` }, { id: `w${n}b` }] });
const nodes = Array.from({ length: 12 }, (_, i) => node(i));
const lim = applyWidgetLimit(nodes, 30, 10);
ok(lim.nodes.slice(0, 10).every((d) => d.widgets.every((w) => !w.locked)), '10 thiết bị đầu mở');
ok(lim.nodes.slice(10).every((d) => d.widgets.every((w) => w.locked)), 'thiết bị thứ 11, 12 bị khoá');
ok(lim.locked === 4, 'đếm đúng widget bị khoá');
ok(applyWidgetLimit(nodes, null, null).locked === 0, 'không giới hạn thì không khoá');
const mixed = [node(0, 'A'), node(1, 'B'), node(2, 'A'), node(3, 'A'), node(4, 'B')];
const per = applyWidgetLimit(mixed, null, (n) => (n.gw.device === 'A' ? 2 : 1));
ok(per.nodes.map((d) => d.widgets[0].locked === true).join() === 'false,false,false,true,true', 'giới hạn theo gateway: A dùng 2 (thứ 3 khoá), B dùng 1 (thứ 2 khoá)');

// ---- gộp telemetry 1 phút: trung bình / nhỏ nhất / lớn nhất
const agg = createTeleAggregator();
const base = Date.UTC(2026, 10, 18, 10, 0, 0);
const rows = [];
for (let s = 0; s < 120; s += 2) {   // 2 phút, mỗi 2 giây một mẫu: level 10..? tăng dần, pump bật tắt
  const r = agg.add('t/s/d', base + s * 1000, { tank: { level: s }, pump: { run: s % 4 === 0 ? 1 : 0 } }, 60000, { site: 's', device: 'd' });
  if (r) rows.push(r);
}
ok(rows.length === 1, 'sau 2 phút có đúng 1 dòng hoàn chỉnh (phút đầu), phút sau chờ sweep');
const p0 = JSON.parse(rows[0].payload);
ok(rows[0].ts === base && p0.w === 60000 && p0.agg === undefined, 'dòng đầu: ts = đầu phút, 30 mẫu');
ok(p0.d.tank.level === 29, 'trung bình 29');
ok(p0.d.pump.run === 0.5, 'trạng thái bật/tắt gộp thành tỉ lệ bật');
ok(agg.sweep(base + 90_000).length === 0, 'phút hai chưa kết thúc: chưa đẩy ra');
const tail = agg.sweep(base + 121_000);
ok(tail.length === 1 && tail[0].ts === base + 60000 && tail[0].meta.site === 's', 'phút hai được đẩy khi kết thúc (gateway ngừng gửi vẫn lưu đủ)');
ok(agg.size() === 0, 'không còn trạng thái treo');
ok(agg.add('x', base, { a: { s: 'text', n: NaN } }, 60000) === null && agg.sweep(base + 61_000).length === 0, 'giá trị không phải số bị bỏ, không tạo dòng rỗng');

// ---- trung bình THEO THỜI GIAN (mẫu thưa, không đều: gateway chỉ gửi khi đổi hoặc đủ chu kỳ lưu)
{
  const a = createTeleAggregator();
  const T = Date.UTC(2026, 10, 18, 11, 0, 0);
  const m = { site: 's', device: 'd' };
  a.add('k', T, { x: { v: 10 } }, 60000, m);             // đứng yên ở 10
  a.add('k', T + 55_000, { x: { v: 70 } }, 60000, m);    // đổi lên 70 ở giây 55
  const r1 = a.add('k', T + 70_000, { x: { v: 80 } }, 60000, m);   // sang cửa sổ sau (giây 70) → đẩy cửa sổ 1
  const w1 = JSON.parse(r1.payload);
  ok(Math.abs(w1.d.x.v - 15) < 1e-9, `đứng yên 55 s ở 10 rồi 5 s ở 70 → trung bình theo thời gian 15 (không phải 40): ${w1.d.x.v}`);
  const r2 = a.sweep(T + 121_000)[0];
  const w2 = JSON.parse(r2.payload);
  ok(Math.abs(w2.d.x.v - (70 * 10 + 80 * 50) / 60) < 1e-4, `giá trị 70 được giữ từ đầu cửa sổ 2 tới khi đổi ở giây 70: ${w2.d.x.v}`);
  ok(w1.mn?.x?.v === 10 && w1.mx?.x?.v === 70, `ô có biến thiên ghi nhỏ nhất / lớn nhất: ${w1.mn?.x?.v}…${w1.mx?.x?.v}`);
  ok(w2.mn?.x?.v === 70 && w2.mx?.x?.v === 80, 'giá trị giữ từ ô trước tính vào nhỏ nhất / lớn nhất của ô sau');
  ok(w1.bg?.x?.v === 10 && w1.en?.x?.v === 70 && w2.bg?.x?.v === 70 && w2.en?.x?.v === 80, 'đầu / cuối ô: đầu = giá trị tại đầu ô, cuối = mẫu cuối');
  // board gửi thưa (mỗi 5 phút một gói) nhưng kèm nhỏ nhất / lớn nhất / đầu / cuối của cả chu kỳ → ô không mất đỉnh
  const sp = createTeleAggregator();
  const S = Date.UTC(2026, 10, 18, 12, 0, 0);
  sp.add('s', S + 1000, { x: { v: 50 } }, 300_000, m, { mn: { x: { v: 20 } }, mx: { x: { v: 95 } }, bg: { x: { v: 30 } }, en: { x: { v: 60 } } });
  const spo = JSON.parse(sp.sweep(S + 301_000)[0].payload);
  ok(spo.mn.x.v === 20 && spo.mx.x.v === 95 && spo.bg.x.v === 30 && spo.en.x.v === 60 && spo.d.x.v === 50, 'một gói thưa kèm thống kê của board → ô lưu đủ nhỏ nhất / lớn nhất / đầu / cuối');
  // gateway gửi mỗi chu kỳ lưu một mẫu, dữ liệu không đổi
  const b2 = createTeleAggregator();
  const hb = [];
  for (let i = 0; i < 4; i++) { const r = b2.add('h', T + i * 60_000 + 5000, { y: { v: 42 } }, 60000, m); if (r) hb.push(JSON.parse(r.payload)); }
  ok(hb.length === 3 && hb.every((p) => p.d.y.v === 42), 'không đổi, mỗi chu kỳ một mẫu: mỗi cửa sổ một dòng đúng giá trị');
  ok(hb.every((p) => p.mn === undefined && p.mx === undefined), 'field đứng yên: không ghi mn / mx (không tốn đĩa)');
  // gateway im lặng 5 phút: không giữ giá trị cũ qua khoảng mất liên lạc
  const c2 = createTeleAggregator();
  c2.add('g', T + 5000, { z: { v: 1 } }, 60000, m);
  c2.sweep(T + 61_000);
  c2.add('g', T + 6 * 60_000 + 5000, { z: { v: 9 } }, 60000, m);
  const w3 = JSON.parse(c2.sweep(T + 7 * 60_000 + 1000)[0].payload);
  ok(w3.d.z.v === 9, `sau khi im lặng 5 phút không giữ giá trị cũ (trung bình ${w3.d.z.v})`);
}

// ---- cấp gói bằng mã
const db = new Database(':memory:');
db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, sub_plan TEXT, sub_expires_at INTEGER, remote_control INTEGER, retention_days INTEGER, sub_next_plan TEXT)');
db.prepare("INSERT INTO users (id, username) VALUES (1, 'a')").run();
const g = grantPlan(db, 1, 'TK', { expiresAt: 'never' });
ok(g.ok && db.prepare('SELECT sub_plan FROM users WHERE id = 1').get().sub_plan === 'free', 'cấp gói bằng mã TK → lưu id nội bộ free');
ok(grantPlan(db, 1, 'DK999').error === 'unknown_plan', 'mã lạ bị từ chối');
const info = subscriptionInfo(db.prepare('SELECT * FROM users WHERE id = 1').get());
ok(info.planCode === 'TK' && info.planTitle.startsWith('TK'), 'subscriptionInfo trả mã cho app');
ok(freePlan().id === 'free' && planRank('free') === 0, 'thứ hạng gói');

// ---- cấu hình trong file, không hard-code: validate + đổi file là đổi gói (nạp lại nóng)
const bad = (cfg, re, m) => { try { validatePlansConfig(cfg); ok(false, m); } catch (e) { ok(re.test(e.message), `${m} → ${e.message}`); } };
const one = (over = {}) => ({ freePlan: 'a', plans: { a: { code: 'X1', label: 'A', retention: 5, telemetryMinMs: 1000, ...over } } });
ok(validatePlansConfig(one()).freePlan === 'a', 'cấu hình tối thiểu hợp lệ');
bad({}, /plans/, 'thiếu plans bị từ chối');
bad(one({ code: 'x y z!' }), /code/, 'mã gói sai định dạng bị từ chối');
bad({ plans: { a: { code: 'X1', label: 'A', retention: 1, telemetryMinMs: 1 }, b: { code: 'x1', label: 'B', retention: 1, telemetryMinMs: 1 } } }, /trùng/, 'mã gói trùng bị từ chối');
bad(one({ devices: -1 }), /devices/, 'số âm bị từ chối');
bad(one({ devices: '10' }), /devices/, 'số dạng chữ bị từ chối');
bad(one({ label: '' }), /label/, 'thiếu tên bị từ chối');
bad({ freePlan: 'zz', plans: one().plans }, /freePlan/, 'freePlan không tồn tại bị từ chối');
bad({ plans: { 'Bad-Id': { code: 'X1', label: 'A', retention: 1, telemetryMinMs: 1 } } }, /id gói/, 'id gói sai định dạng bị từ chối');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
const file = path.join(dir, 'plans.json');
const cfgOf = (devices, code = 'ZZ1') => ({ freePlan: 'zz', plans: { zz: { code, label: 'Thử', retention: 3, telemetryMinMs: 1500, devices, gateways: 2, storeEveryMs: 5000 }, yy: { code: 'ZZ2', label: 'Cao', retention: 9, telemetryMinMs: 500, devices: devices * 2 } } });
const keepRoot = fs.readFileSync(plansFilePath(), 'utf8');
process.env.PLANS_FILE = file;
fs.writeFileSync(file, JSON.stringify(cfgOf(7)));
ok(loadPlans({ force: true }).ok && PLAN_CATALOG.zz.devices === 7 && Object.keys(PLAN_CATALOG).join() === 'zz,yy', 'đổi file → danh mục gói đổi theo (không cần sửa mã)');
ok(planLimits({ id: 9 }).devices === 7 && planLimits({ id: 9 }).gateways === 2 && freePlan().id === 'zz', 'giới hạn + gói miễn phí đọc từ file');
ok(resolvePlanId('zz2') === 'yy' && listPlans().length === 2 && planRank('yy') === 1, 'mã gói, danh sách, thứ hạng theo file');
fs.writeFileSync(file, '{ hỏng');
const r2 = loadPlans({ force: true });
ok(!r2.ok && PLAN_CATALOG.zz.devices === 7, 'file hỏng → giữ cấu hình đang chạy, không sập');
fs.writeFileSync(file, JSON.stringify(cfgOf(11)));
ok(loadPlans({ force: true }).ok && PLAN_CATALOG.zz.devices === 11, 'sửa lại file → nạp lại');
fs.writeFileSync(file, JSON.stringify(cfgOf(11, 'ZZ1')) + ' ');
ok(loadPlans().changed === true || loadPlans().changed === false, 'nạp theo mtime không lỗi');
delete process.env.PLANS_FILE;
loadPlans({ force: true });
ok(PLAN_CATALOG.free?.code === 'TK' && Object.keys(PLAN_CATALOG).length === 1, 'bỏ PLANS_FILE → quay về file mặc định/chạy thật');
fs.rmSync(dir, { recursive: true, force: true });
void keepRoot;
console.log(fail ? `\n${fail} lỗi` : '\nTất cả đạt');
process.exit(fail ? 1 : 0);
