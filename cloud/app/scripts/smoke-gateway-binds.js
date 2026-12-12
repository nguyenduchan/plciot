// Gắn thiết bị của gateway vào vị trí của giao diện mẫu (gatewaySolution.js). Chạy: node cloud/app/scripts/smoke-gateway-binds.js
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { setSolutionsContext, setGatewaySolution, setGatewayBinds, gatewayBinds, solutionSlots, setOwnerHidden, gatewayHidden } from '../src/gatewaySolution.js';

setSolutionsContext(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../webapp'));
const db = new Database(':memory:');
db.exec("CREATE TABLE gateway_solutions (site TEXT NOT NULL, device TEXT NOT NULL, solution TEXT NOT NULL DEFAULT '', PRIMARY KEY (site, device))");   // DB cũ chưa có cột binds
const fields = ['pump1.on', 'do2.on'];

assert.equal(setGatewayBinds(db, 's', 'g', { p1: 'pump1.on' }, fields).error, 'no_solution');
setGatewaySolution(db, 's', 'g', 'water');
const slots = solutionSlots('water').map((s) => s.id);
assert.ok(slots.includes('p1') && !slots.includes('kwhm3'), 'chỉ số tính bằng công thức không gắn được');
assert.deepEqual(setGatewayBinds(db, 's', 'g', { p1: 'pump1.on', p2: '' }, fields).binds, { p1: 'pump1.on' });
assert.equal(setGatewayBinds(db, 's', 'g', { p1: 'pump1.on' }, fields).changed, false);
assert.equal(setGatewayBinds(db, 's', 'g', { p1: 'la.on' }, fields).error, 'invalid_binds');
assert.equal(setGatewayBinds(db, 's', 'g', { la: 'pump1.on' }, fields).error, 'invalid_binds');
assert.equal(setGatewayBinds(db, 's', 'g', ['pump1.on'], fields).error, 'invalid_binds');
setGatewaySolution(db, 's', 'g', 'water');
assert.deepEqual(gatewayBinds(db, 's', 'g'), { p1: 'pump1.on' }, 'đặt lại cùng kiểu giữ bảng gắn');
setGatewaySolution(db, 's', 'g', 'pumpstn');
assert.deepEqual(gatewayBinds(db, 's', 'g'), {}, 'đổi kiểu giao diện thì bỏ bảng gắn');
// ẩn / hiện mục của giao diện mẫu
assert.deepEqual(setOwnerHidden(db, 's', 'g', 'pumpstn', ['m:flow', 'd:p1', 'm:flow']).hidden, ['d:p1', 'm:flow']);
assert.equal(setOwnerHidden(db, 's', 'g', 'pumpstn', ['x:flow']).error, 'invalid_hidden');
assert.equal(setOwnerHidden(db, 's', 'g', '', []).error, 'no_solution');
setGatewaySolution(db, 's', 'g', 'pumpstn');
assert.equal(gatewayHidden(db, 's', 'g').length, 2, 'đặt lại cùng kiểu giữ mục ẩn');
setGatewaySolution(db, 's', 'g', 'water');
assert.deepEqual(gatewayHidden(db, 's', 'g'), [], 'đổi kiểu giao diện thì hiện lại hết');
console.log('OK smoke-gateway-binds');
