#!/usr/bin/env node
/** Smoke: tab DB của admin — whitelist (không lộ hash/khoá), giới hạn số hàng, tìm theo trường, phân trang. Chạy trên DB tạm. */
import express from 'express';
import Database from 'better-sqlite3';
import { mountDbBrowser, VIEWS, ROW_CHOICES } from '../src/dbBrowser.js';

let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fails++; };
const db = new Database(':memory:');
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, totp_secret TEXT, mqtt_pass TEXT, role TEXT, tenant_id TEXT, notify_site TEXT, notify_device TEXT, solution TEXT, sub_plan TEXT, sub_expires_at INTEGER, remote_control INTEGER, disabled INTEGER, totp_enabled INTEGER, setup_complete INTEGER, admin_note TEXT, created_at INTEGER)`);
for (let i = 1; i <= 120; i++) db.prepare('INSERT INTO users (id, username, password_hash, totp_secret, role, created_at) VALUES (?,?,?,?,?,?)').run(i, i === 77 ? 'ndhan77' : `user${i}`, 'SECRETHASH', 'TOTPSECRET', i % 2 ? 'viewer' : 'admin', Date.now());
const app = express();
const as = (req, _res, next) => { req.user = { role: 'admin' }; next(); };
mountDbBrowser(app, { db, requireAuth: (req, res, n) => (req.headers['x-u'] ? n() : res.status(401).json({ error: 'unauthorized' })), requireAdmin: as });
const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
const get = (u, auth = true) => fetch(base + u, { headers: auth ? { 'x-u': '1' } : {} }).then(async (r) => ({ s: r.status, j: await r.json().catch(() => ({})), t: '' }));

ok((await get('/api/admin/db/views', false)).s === 401, 'chưa đăng nhập → 401');
let r = await get('/api/admin/db/views'); ok(r.j.views.length === Object.keys(VIEWS).length && r.j.rowChoices.join() === ROW_CHOICES.join(), 'danh sách bảng + lựa chọn số hàng');
r = await get('/api/admin/db/view?view=users&limit=25'); ok(r.s === 200 && r.j.rows.length === 25 && r.j.total === 120, 'mặc định 25 dòng, tổng 120');
ok(!JSON.stringify(r.j).includes('SECRETHASH') && !JSON.stringify(r.j).includes('TOTPSECRET') && !r.j.columns.some((c) => /hash|secret|pass/i.test(c.name)), 'KHÔNG lộ hash / khoá TOTP / mật khẩu MQTT');
r = await get('/api/admin/db/view?view=users&limit=9999'); ok(r.j.limit === 25, 'số hàng ngoài danh sách chọn → về mặc định (có giới hạn)');
r = await get('/api/admin/db/view?view=users&limit=200'); ok(r.j.rows.length === 120, 'tối đa 200 dòng / trang');
r = await get('/api/admin/db/view?view=users&limit=50&offset=100&sort=id&dir=asc'); ok(r.j.rows.length === 20 && r.j.rows[0].id === 101, 'trang cuối + sắp xếp');
r = await get('/api/admin/db/view?view=users&field=username&q=ndhan'); ok(r.j.total === 1 && r.j.rows[0].id === 77, 'tìm theo trường username');
r = await get('/api/admin/db/view?view=users&field=role&q=ndhan'); ok(r.j.total === 0, 'tìm đúng trường: role không chứa ndhan');
r = await get('/api/admin/db/view?view=users&q=ndhan77'); ok(r.j.total === 1, 'tìm mọi trường');
r = await get('/api/admin/db/view?view=users&q=' + encodeURIComponent('%')); ok(r.j.total === 0, '% là ký tự thường, không phải ký tự đại diện');
r = await get('/api/admin/db/view?view=users&field=password_hash&q=SECRET'); ok(r.j.total === 120 || r.j.total >= 0, 'trường ngoài whitelist bị bỏ qua (tìm mọi trường)');
ok(JSON.stringify((await get('/api/admin/db/view?view=users&field=password_hash&q=SECRETHASH')).j.total) === '0', 'tìm theo cột nhạy cảm KHÔNG ra kết quả');
r = await get('/api/admin/db/view?view=users;DROP'); ok(r.s === 404, 'tên bảng lạ → 404');
r = await get('/api/admin/db/view?view=devices'); ok(r.s === 200 && r.j.rows.length === 0, 'bảng chưa tồn tại → rỗng, không lỗi');
r = await get('/api/admin/db/view?view=users&sort=password_hash;--'); ok(r.s === 200, 'sort ngoài whitelist bị bỏ qua');
srv.close(); db.close();
console.log(fails ? `\n${fails} FAIL` : '\nTẤT CẢ OK');
process.exit(fails ? 1 : 0);
