#!/usr/bin/env node
/** Smoke test: board báo địa chỉ LAN trong gói config ("lan") → gateway_clients.lan → dashboard webapp ("Mở cài đặt tại chỗ").
 *  Chỉ nhận IPv4 riêng; báo quá 30 ngày thì thôi hiện. Chạy: node scripts/smoke-gateway-lan.js (DB tạm, không đụng MQTT). */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plc-lan-'));
process.env.APP_JWT_SECRET = 'x'.repeat(32);
process.env.DATA_DIR = tmp;
const { openDb, DB_SCHEMA_VERSION } = await import('../src/db.js');
const G = await import('../src/gatewayUpdate.js');
const { resolveDashboard } = await import('../src/uiContract.js');

let fails = 0;
const ok = (c, l) => { if (!c) { fails++; console.error('FAIL', l); } else console.log('ok  ', l); };

const db = openDb(tmp);
ok(DB_SCHEMA_VERSION >= 11 && db.prepare('PRAGMA table_info(gateway_clients)').all().some((c) => c.name === 'lan'), 'migration: gateway_clients.lan (chỉ THÊM cột)');
ok(JSON.stringify(G.cleanLan({ wifi: '192.168.1.15', eth: '10.0.0.5', setup: true })) === '{"wifi":"192.168.1.15","eth":"10.0.0.5","setup":true,"active":false}', 'nhận IPv4 riêng');
ok(G.cleanLan({ wifi: '192.168.1.15', active: true }).active === true && G.cleanLan({ active: 'yes' }).active === false, 'cờ đang cài đặt tại chỗ (active)');
ok(G.cleanLan({ wifi: '8.8.8.8', eth: '<b>x</b>' }).wifi === '' && G.cleanLan({ wifi: '192.168.1.999' }).wifi === '' && G.cleanLan({ eth: '172.32.0.1' }).eth === '', 'bỏ IP công cộng / sai / chèn mã');

G.recordGatewayClient(db, 'u15', 'gw03', { 'x-gateway-version': 'mcu-0.4.29-dev' });
G.recordGatewayLan(db, 'u15', 'gw03', { wifi: '192.168.1.15', eth: '192.168.1.200', setup: true });
const l = G.gatewayLan(db, 'u15', 'gw03');
ok(l && l.wifi === '192.168.1.15' && l.eth === '192.168.1.200' && l.setup === true && l.at > 0, 'lưu + đọc địa chỉ LAN');
ok(db.prepare("SELECT version FROM gateway_clients WHERE site='u15' AND device='gw03'").get().version === 'mcu-0.4.29-dev', 'không đè phiên bản đã ghi');
G.recordGatewayLan(db, 'u15', 'gw09', { wifi: '192.168.1.20' });
ok(G.gatewayLan(db, 'u15', 'gw09')?.wifi === '192.168.1.20', 'gateway chưa có dòng phiên bản vẫn lưu được');
G.recordGatewayLan(db, 'u15', 'gw03', { wifi: '', eth: '' });
ok(G.gatewayLan(db, 'u15', 'gw03') === null, 'board báo không còn địa chỉ → thôi hiện');
G.recordGatewayLan(db, 'u15', 'gw03', { wifi: '192.168.1.16' });
db.prepare("UPDATE gateway_clients SET lan_at = lan_at - 31 * 86400000 WHERE device = 'gw03'").run();
ok(G.gatewayLan(db, 'u15', 'gw03') === null, 'báo quá 30 ngày → thôi hiện');

const dash = resolveDashboard({ user: { id: 1 }, devices: [], gateways: [{ site: 'u15', device: 'gw09', mqttId: 'a'.repeat(16), lan: G.gatewayLan(db, 'u15', 'gw09') }, { site: 'u15', device: 'gw02' }] });
ok(dash.gateways[0].lan?.wifi === '192.168.1.20' && !('lan' in dash.gateways[1]), 'dashboard webapp có lan của gateway');

// trạng thái tạm của board (firmware 0.4.30+): updating / rebooting — policy nhận, server chờ board trở lại rồi mới cảnh báo
{
  const { evaluateIngest } = await import('../src/policy.js').catch(() => ({}));
  const P = await import('../src/pushAlerts.js');
  ok(P.watchTransientStatus(db, { site: 'u15', device: 'gw03', text: 'rebooting', delayMs: 60_000 }) === true, 'rebooting → chờ board trở lại (hẹn kiểm tra)');
  ok(P.watchTransientStatus(db, { site: 'u15', device: 'gw03', text: 'online' }) === false, 'board báo online → huỷ hẹn');
  ok(P.watchTransientStatus(db, { site: 'u15', device: 'gw03', text: 'updating', delayMs: 60_000 }) === true, 'updating → chờ (15 phút)');
  P.resetAlertState();
  const src = fs.readFileSync(new URL('../src/policy.js', import.meta.url), 'utf8');
  ok(/'updating', 'rebooting'/.test(src), 'policy nhận status updating / rebooting');
  void evaluateIngest;
}

fs.rmSync(tmp, { recursive: true, force: true });
if (fails) { console.error(`${fails} lỗi`); process.exit(1); }
console.log('gateway lan smoke passed');
