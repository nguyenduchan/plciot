// DEPLOY_MODE=vps|lan (docs/LAN-ONLY.md): kiểm LAN_CIDRS, cổng chặn nguồn, từ chối cấu hình nhầm, gói mở hết ở chế độ lan.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error('FAIL', m); } else console.log('ok  ', m); };

const dm = await import('../src/deployMode.js');
const { gatewayPlan, allowedTags, inviteLimit, initTagPlanTables } = await import('../src/tagPlans.js');

const req = (remote, headers = {}) => ({ socket: { remoteAddress: remote, destroy() { this.destroyed = true; } }, headers });
const run = (r) => { let passed = false; dm.lanOnlyGate(r, {}, () => { passed = true; }); return passed; };

/* ---- vps (mặc định): hành vi cũ, không chặn gì ---- */
delete process.env.DEPLOY_MODE; delete process.env.LAN_CIDRS;
ok(dm.deployMode() === 'vps', 'mặc định là vps');
ok(run(req('203.0.113.9')), 'vps: nguồn công cộng vẫn qua cổng (cổng không bật)');

/* ---- LAN_CIDRS hợp lệ / không hợp lệ ---- */
ok(dm.lanCidrProblems(['192.168.10.0/24', '10.0.0.0/8', '172.16.0.0/12', '127.0.0.1']).length === 0, 'dải riêng hợp lệ');
ok(dm.lanCidrProblems(['0.0.0.0/0']).length === 1, '0.0.0.0/0 bị từ chối');
ok(dm.lanCidrProblems(['8.8.8.0/24']).length === 1, 'dải công cộng bị từ chối');
ok(dm.lanCidrProblems(['172.15.0.0/16']).length === 1, '172.15/16 (ngoài 172.16/12) bị từ chối');
ok(dm.lanCidrProblems(['172.16.0.0/11']).length === 1, 'dải rộng hơn dải riêng (172.16/11) bị từ chối');
ok(dm.lanCidrProblems(['192.168.0.0/15']).length === 1, '192.168/15 bị từ chối');
ok(dm.lanCidrProblems(['10.0.0.0/33']).length === 1, 'tiền tố sai bị từ chối');

/* ---- chế độ lan ---- */
process.env.DEPLOY_MODE = 'lan'; process.env.LAN_CIDRS = '192.168.10.0/24';
ok(dm.deployMode() === 'lan', 'DEPLOY_MODE=lan');
ok(run(req('192.168.10.7')), 'lan: IP trong dải qua cổng');
ok(!run(req('192.168.11.7')), 'lan: IP riêng NGOÀI LAN_CIDRS bị chặn');
ok(!run(req('203.0.113.9')), 'lan: IP công cộng bị chặn');
ok(run(req('172.18.0.5', { 'x-forwarded-for': '192.168.10.9' })), 'lan: qua Caddy (XFF là IP LAN) qua cổng');
ok(!run(req('172.18.0.5', { 'x-forwarded-for': '203.0.113.9' })), 'lan: XFF là IP công cộng bị chặn');
ok(!run(req('172.18.0.5', { 'x-forwarded-for': '203.0.113.9, 192.168.10.9' })), 'lan: chuỗi XFF có hop công cộng bị chặn');
ok(!run(req('192.168.10.7', { 'cf-connecting-ip': '192.168.10.8' })), 'lan: có CF-Connecting-IP (đi qua Cloudflare) bị chặn dù IP riêng');
ok(!run(req('192.168.10.7', { 'cf-ray': 'abc' })), 'lan: có CF-Ray bị chặn');
const r = req('203.0.113.9'); run(r);
ok(r.socket.destroyed === true, 'lan: kết nối bị chặn được đóng (không trả trang)');

/* ---- khởi động từ chối cấu hình nhầm ---- */
const throws = (env) => { try { dm.assertDeployMode(env); return false; } catch { return true; } };
ok(!throws({ DEPLOY_MODE: 'lan', LAN_CIDRS: '192.168.10.0/24' }), 'lan + dải riêng: chạy được');
ok(throws({ DEPLOY_MODE: 'lan', LAN_CIDRS: '0.0.0.0/0' }), 'lan + 0.0.0.0/0: từ chối chạy');
ok(throws({ DEPLOY_MODE: 'lan', LAN_CIDRS: '192.168.0.0/16,8.8.8.8' }), 'lan + lẫn IP công cộng: từ chối chạy');
ok(throws({ DEPLOY_MODE: 'lan', TUNNEL_TOKEN: 'x' }), 'lan + TUNNEL_TOKEN: từ chối chạy');
ok(throws({ DEPLOY_MODE: 'lan', CF_API_TOKEN: 'x' }), 'lan + CF_API_TOKEN: từ chối chạy');
ok(!throws({ DEPLOY_MODE: 'vps', LAN_CIDRS: '0.0.0.0/0', TUNNEL_TOKEN: 'x' }), 'vps: không kiểm (đường vào Internet là bình thường)');

/* ---- gói: lan mở hết, vps vẫn theo gói ---- */
const db = new Database(':memory:');
db.exec('CREATE TABLE hardware_devices (site TEXT, device TEXT, claimed_by INTEGER); CREATE TABLE user_devices (id INTEGER, user_id INTEGER, site TEXT, gateway_device TEXT, child_id TEXT, type TEXT, title TEXT, created_at INTEGER);');
initTagPlanTables(db);
const lanPlan = gatewayPlan(db, 's1', 'g1');
ok(lanPlan.id === 'lan' && lanPlan.tags === null && lanPlan.members === null && lanPlan.history === true && lanPlan.controlOnly === false, 'lan: gói mở hết (không giới hạn điểm/thành viên, có lịch sử)');
ok(allowedTags(db, 's1', 'g1') === null, 'lan: không khoá tag nào');
ok(inviteLimit(db, 's1', 'g1', 3) === null, 'lan: không giới hạn thành viên');
process.env.DEPLOY_MODE = 'vps';
const vpsPlan = gatewayPlan(db, 's1', 'g1');
ok(vpsPlan.id === 'trial' && vpsPlan.controlOnly === true, 'vps: gateway chưa mua vẫn là gói Miễn phí (không đổi)');

assert.equal(fails, 0, `${fails} kiểm tra hỏng`);
console.log('smoke-deploy-mode: OK');
