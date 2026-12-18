/* Cách hiển thị trường (nhãn mã trạng thái): làm sạch, lưu / xoá, gộp vào field, widget "state". Chạy: node scripts/smoke-field-display.js */
import Database from 'better-sqlite3';
import { cleanStates, sanitizeConfig } from '../src/gatewayConfig.js';
import { migrateFieldDisplay, setFieldStates, fieldDisplayOf, withFieldDisplay, dropFieldDisplay } from '../src/fieldDisplay.js';
import { widgetsFromFields } from '../src/uiContract.js';

let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };
const db = new Database(':memory:');
migrateFieldDisplay(db);

ok(cleanStates(null) === null && cleanStates([{ v: 0, t: 'Một' }]) === null, 'không phải mảng / chỉ một mã: không là trường trạng thái');
const st = cleanStates([{ v: 0, t: 'Dừng' }, { v: 1, t: 'Chạy', c: '#00FF00' }, { v: 1, t: 'trùng' }, { v: 2.5, t: 'lẻ' }, { v: 3, t: 'Lỗi', c: 'red' }, { v: 4, t: '' }, { v: 5, t: '<b>X</b>' }]);
ok(st.map((x) => x.v).join() === '0,1,3,5', 'bỏ mã trùng, mã lẻ, thiếu nhãn');
ok(st[1].c === '#00ff00' && st[2].c === undefined, 'màu #rrggbb giữ (chữ thường), màu lạ bỏ');
ok(!st[3].t.includes('<'), 'nhãn bị bỏ ký tự < >');
ok(cleanStates(Array.from({ length: 30 }, (_, i) => ({ v: i, t: `m${i}` }))).length === 12, 'tối đa 12 mã');

ok(setFieldStates(db, { site: 's', device: 'g', child: 'c', key: 'mode', states: [{ v: 0, t: 'Dừng' }, { v: 1, t: 'Chạy' }] }).length === 2, 'lưu nhãn');
ok(fieldDisplayOf(db, 's', 'g', 'c').mode.states[1].t === 'Chạy', 'đọc lại đúng');
ok(Object.keys(fieldDisplayOf(db, 's', 'g', 'khac')).length === 0 && Object.keys(fieldDisplayOf(db, 's', 'g2', 'c')).length === 0, 'không lẫn thiết bị / gateway khác');

const cfg = sanitizeConfig({ devices: [{ id: 'c', fields: [{ key: 'mode', widget: 'kpi' }, { key: 'temp', widget: 'kpi', unit: '°C' }] }] }).devices[0].fields;
const merged = withFieldDisplay(db, 's', 'g', 'c', cfg);
ok(merged[0].states?.length === 2 && merged[1].states === undefined && cfg[0].states === undefined, 'gộp đúng trường, không sửa mảng gốc');
const w = widgetsFromFields(merged);
ok(w[0].kind === 'state' && w[0].states.length === 2 && w[1].kind === 'kpi', 'trường có mã → widget state; trường khác vẫn kpi');

ok(setFieldStates(db, { site: 's', device: 'g', child: 'c', key: 'mode', states: [] }) === null && Object.keys(fieldDisplayOf(db, 's', 'g', 'c')).length === 0, 'danh sách rỗng = xoá');
setFieldStates(db, { site: 's', device: 'g', child: 'c', key: 'mode', states: [{ v: 0, t: 'A' }, { v: 1, t: 'B' }] });
ok(dropFieldDisplay(db, 's', 'g') === 1 && Object.keys(fieldDisplayOf(db, 's', 'g', 'c')).length === 0, 'gateway không còn ai giữ: xoá nhãn');

if (fails) { console.log(`smoke-field-display: ${fails} FAIL`); process.exit(1); }
console.log('smoke-field-display OK');
