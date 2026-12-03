#!/usr/bin/env node
import './fixtures/license-enabled.js';   // mô hình giấy phép theo thiết bị (mặc định đã tắt)
/**
 * Smoke test giấy phép theo gateway (src/gatewayLicense.js): loại gateway ghim lần đầu, suất miễn phí board,
 * PC chỉ xem, cấp theo tháng / năm / trọn đời, thu hồi, chuyển giấy phép, gateway bỏ đi bị thu hồi, giới hạn thiết bị theo gateway.
 * Chạy: node scripts/smoke-gateway-license.js (DB tạm, không đụng dữ liệu thật).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-lic-'));
process.env.MQTT_CONFIG_DIR = path.join(tmp, 'cfg');
process.env.APP_JWT_SECRET = 'x'.repeat(32);

const { openDb } = await import('../src/db.js');
const L = await import('../src/gatewayLicense.js');
const { recordGatewayClient } = await import('../src/gatewayUpdate.js');
const { applyWidgetLimit } = await import('../src/uiContract.js');

const db = openDb(tmp);
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const DAY = 86_400_000;
const now = Date.now();
const hw = db.prepare("INSERT INTO hardware_devices (site, device, claim_hash, created_at) VALUES (?, ?, 'x', 1)");
for (const d of ['board1', 'pc1', 'pc2', 'board2']) hw.run('s', d);
const ent = (d, t = now) => { L.clearLicenseCache(); return L.gatewayEntitlement(db, 's', d, t); };

// ---- loại gateway: ghim lần đầu theo phiên bản, header sau không đổi được
recordGatewayClient(db, 's', 'board1', { 'x-gateway-version': 'mcu-0.5.0' });
recordGatewayClient(db, 's', 'pc1', { 'x-gateway-version': '1.4.2' });
recordGatewayClient(db, 's', 'pc1', { 'x-gateway-version': 'mcu-9.9.9' });   // giả làm board
ok(ent('board1').kind === 'mcu' && ent('pc1').kind === 'pc', 'board / PC nhận đúng; PC báo lại "mcu-…" vẫn là PC (đã ghim)');
ok(ent('pc2').kind === 'pc', 'gateway chưa báo phiên bản → coi như PC (thận trọng)');

// ---- chưa có giấy phép
let e = ent('board1');
ok(!e.licensed && e.deviceLimit === 2 && e.control && !e.history && e.storeEveryMs === 60000, 'board miễn phí: 2 thiết bị, có điều khiển, KHÔNG lưu, không ai xem thì 1 phút/lần');
e = ent('pc1');
ok(!e.licensed && e.deviceLimit === 2 && !e.control && !e.history, 'PC chưa có giấy phép: xem 2 thiết bị, không điều khiển, không lưu');
ok(L.gatewayRetentionFloor(db, 's', 'board1', now) === now, 'không lưu lịch sử → không đọc được gì cũ');

// ---- cấp theo tháng: cộng nối tiếp
ok(L.grantLicense(db, 's', 'pc1', { devices: 3, term: 'month', periods: 1 }, now).ok, 'cấp PC 3 thiết bị × 1 tháng');
e = ent('pc1');
ok(e.licensed && e.deviceLimit === 5 && e.control && e.history && e.retentionDays === 30, 'PC đã mua 3: dùng 3 + 2 miễn phí = 5, điều khiển, lưu 30 ngày');
const exp1 = e.license.expiresAt;
ok(exp1 > now + 27 * DAY && exp1 < now + 32 * DAY, 'hạn ~1 tháng');
L.grantLicense(db, 's', 'pc1', { devices: 3, term: 'month', periods: 2 }, now + DAY);
ok(Math.abs(ent('pc1').license.expiresAt - exp1) > 55 * DAY, 'gia hạn cùng kỳ hạn: cộng nối tiếp từ hạn cũ (+2 tháng)');
ok(Math.abs(L.gatewayRetentionFloor(db, 's', 'pc1', now) - (now - 30 * DAY)) < 1000, 'mốc đọc lịch sử = 30 ngày');
ok(!ent('pc1', now + 200 * DAY).licensed && !ent('pc1', now + 200 * DAY).control, 'hết hạn → về chỉ xem');

// ---- board: năm, trọn đời; miễn phí + đã trả
L.grantLicense(db, 's', 'board1', { devices: 3, term: 'year' }, now);
e = ent('board1');
ok(e.licensed && e.deviceLimit === 5 && e.history, 'board có giấy phép 3 thiết bị: dùng 2 miễn phí + 3 = 5, có lưu lịch sử');
ok(e.license.expiresAt > now + 360 * DAY && e.license.expiresAt < now + 370 * DAY, 'kỳ hạn năm ~365 ngày');
L.grantLicense(db, 's', 'board1', { devices: 4, term: 'lifetime' }, now);
e = ent('board1');
ok(e.license.term === 'lifetime' && e.license.expiresAt === null && e.deviceLimit === 6, 'chuyển sang trọn đời: không hạn, 2 + 4 thiết bị');
ok(L.grantLicense(db, 's', 'board1', { devices: 2, term: 'forever' }).error === 'bad_term', 'kỳ hạn lạ bị từ chối');
ok(L.grantLicense(db, 's', 'board1', { devices: -1, term: 'month' }).error === 'bad_devices', 'số thiết bị âm bị từ chối');

// ---- thời gian lưu khách chọn (30 / 90 / 365 ngày); tần suất cố định 1 phút
ok(L.grantLicense(db, 's', 'board1', { devices: 4, term: 'lifetime', retentionDays: 45 }).error === 'bad_retention', 'số ngày lưu ngoài lựa chọn bị từ chối');
L.grantLicense(db, 's', 'board1', { devices: 4, term: 'lifetime', retentionDays: 90 }, now);
ok(ent('board1').retentionDays === 90 && ent('board1').license.retentionDays === 90 && ent('board1').storeEveryMs === 60000, 'chọn lưu 90 ngày, vẫn 1 mẫu/phút');
L.grantLicense(db, 's', 'board1', { devices: 4, term: 'lifetime' }, now);
ok(ent('board1').retentionDays === 90, 'cấp lại không chọn → giữ 90 ngày');
const opts = L.licensePrices().retentionOptions;
ok(opts.map((o) => o.days).join() === '30,90,365' && opts.every((o, i) => i === 0 || (o.month > opts[i - 1].month && o.year > opts[i - 1].year && o.lifetime > opts[i - 1].lifetime)), 'lưu càng lâu giá càng cao (tháng / năm / trọn đời)');

// ---- gateway bỏ đi: mất kết nối quá offlineExpireDays → thu hồi vĩnh viễn
db.prepare("UPDATE gateway_licenses SET last_active_at = ? WHERE site = 's' AND device = 'board1'").run(now - 400 * DAY);
ok(L.lapseAbandonedLicenses(db, now) === 1 && !ent('board1').licensed && ent('board1').license.lapsedAt, 'trọn đời: mất kết nối > 365 ngày → hết hiệu lực');
L.touchGatewayActive(db, 's', 'board1', now + 1);
ok(!ent('board1').licensed, 'kết nối lại cũng không sống lại (cần admin cấp lại)');
L.grantLicense(db, 's', 'board1', { devices: 4, term: 'lifetime' }, now);
ok(ent('board1').licensed, 'admin cấp lại được');

// ---- chuyển giấy phép (gateway hỏng): 1 lần
recordGatewayClient(db, 's', 'board2', { 'x-gateway-version': 'mcu-0.5.0' });
ok(L.transferLicense(db, { site: 's', device: 'board1' }, { site: 's', device: 'board2' }, {}, now).ok, 'chuyển board1 → board2');
ok(!ent('board1').licensed && ent('board2').licensed && ent('board2').deviceLimit === 6 && ent('board2').license.transfers === 1, 'giấy phép sang máy mới, máy cũ về miễn phí');
ok(L.transferLicense(db, { site: 's', device: 'board2' }, { site: 's', device: 'board1' }, {}, now).error === 'transfer_limit', 'chuyển lần 2 bị chặn');

// ---- thu hồi
L.grantLicense(db, 's', 'pc1', { devices: 0 }, now);
ok(!ent('pc1').licensed && !ent('pc1').control, 'devices = 0 → thu hồi');

// ---- giới hạn thiết bị theo gateway trên dashboard
const node = (n, gw) => ({ id: `d${n}`, gw: { site: 's', device: gw }, widgets: [{ id: `w${n}` }] });
const nodes = [node(0, 'pc1'), node(1, 'pc1'), node(2, 'pc1'), node(3, 'board2'), node(4, 'board2')];
L.clearLicenseCache();
const lim = applyWidgetLimit(nodes, null, L.deviceLimitFn(db));
ok(lim.nodes.map((d) => Boolean(d.widgets[0].locked)).join() === 'false,false,true,false,false', 'PC chưa có giấy phép: thiết bị thứ 3 khoá; board2 (6 thiết bị) không khoá');

// ---- trạng thái từng thiết bị trên dashboard: miễn phí (không lưu cloud) / chưa đăng ký (thiết bị thứ 3)
hw.run('s', 'board3');
recordGatewayClient(db, 's', 'board3', { 'x-gateway-version': 'mcu-0.5.0' });
L.clearLicenseCache();
const bnodes = [0, 1, 2].map((i) => node(10 + i, 'board3'));
const dash = L.annotateDashboard(db, { devices: applyWidgetLimit(bnodes, null, L.deviceLimitFn(db)).nodes });
ok(dash.devices.map((d) => d.lic.state).join() === 'free,free,unregistered', 'board chưa mua: 2 thiết bị miễn phí, thiết bị thứ 3 chưa đăng ký');
ok(dash.devices[0].lic.history === false && dash.devices[0].lic.control === true && dash.devices[2].lic.slot === 3 && dash.devices[2].lic.control === false, 'miễn phí: không lưu cloud, có điều khiển; thứ 3 bị tắt');
L.grantLicense(db, 's', 'board3', { devices: 1, term: 'month' }, now);
L.clearLicenseCache();
const dash2 = L.annotateDashboard(db, { devices: applyWidgetLimit(bnodes, null, L.deviceLimitFn(db)).nodes });
ok(dash2.devices.map((d) => d.lic.state).join() === 'licensed,free,free' && dash2.devices[0].lic.history && !dash2.devices[1].lic.history, 'mua 1: thiết bị 1 lưu cloud, thêm 2 miễn phí (không lưu) — dùng được 3');
const four = L.annotateDashboard(db, { devices: applyWidgetLimit([...bnodes, node(13, 'board3'), node(14, 'board3')], null, L.deviceLimitFn(db)).nodes });
ok(four.devices.map((d) => d.lic.state).join() === 'licensed,free,free,unregistered,unregistered', 'quá 1 + 2: thiết bị 4, 5 chưa đăng ký (không giám sát, không điều khiển)');

// ---- chỉ thiết bị ĐÃ MUA được lưu cloud (theo thứ tự chủ thêm vào)
db.exec("CREATE TABLE IF NOT EXISTS user_devices (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, site TEXT NOT NULL, gateway_device TEXT NOT NULL, child_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT, binds TEXT, created_at INTEGER NOT NULL)");
db.prepare("UPDATE hardware_devices SET claimed_by = 1 WHERE site = 's' AND device = 'board3'").run();
const ud = db.prepare("INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, created_at) VALUES (?, 1, 's', 'board3', ?, 'generic', ?)");
['pump', 'tank', 'valve'].forEach((c, i) => ud.run('u' + i, c, 100 + i));
L.clearLicenseCache();
ok([...L.storedChildren(db, 's', 'board3', now)].join() === 'pump', 'mua 1: chỉ lưu thiết bị đầu tiên (pump), tank/valve miễn phí không lưu');

// ---- danh sách cho trang Gói dịch vụ
db.prepare("UPDATE hardware_devices SET claimed_by = 1 WHERE site = 's'").run();
const list = L.userGatewayLicenses(db, { id: 1 });
ok(list.length === 5 && list.every((g) => 'usedDevices' in g && 'deviceLimit' in g), 'userGatewayLicenses trả đủ gateway + số thiết bị đang dùng');

db.close();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
console.log(fails ? `\n${fails} FAILED` : '\nsmoke-gateway-license OK');
process.exit(fails ? 1 : 0);
