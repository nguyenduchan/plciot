/**
 * HỒ SƠ PHẦN CỨNG nối với board Waveshare (module RS485-Ethernet, modem 4G…) — docs/HW-PROFILES.md.
 *
 * Mỗi mã thiết bị là DỮ LIỆU (JSON): src/hw/*.json đi kèm server, quản trị thêm / sửa thêm trong bảng hw_profiles. Firmware chỉ có lệnh chung
 * (gửi / nhận TCP, đổi tạm IP Ethernet, thay hồ sơ modem) nên thêm phần cứng mới KHÔNG phải nạp firmware.
 * Chủ trạm chỉ CHỌN mã và nhập vài thông số đã kiểm (IP, baud, parity); lệnh gửi xuống board luôn dựng từ hồ sơ, không nhận lệnh tự do.
 */
import fs from 'node:fs';
import { audit, clientIp, rateLimit } from '@plciot/security';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const IP_RE = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}$/;
export const isLanIp = (s) => IP_RE.test(String(s || '')) && String(s).split('.').every((n) => Number(n) <= 255);

const BUILTIN_DIR = new URL('./hw/', import.meta.url);
export const builtinProfiles = () => fs.readdirSync(BUILTIN_DIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(new URL(f, BUILTIN_DIR), 'utf8')));

export function validateProfile(p, idFromPath) {
  if (!p || typeof p !== 'object') throw new Error('Hồ sơ phải là JSON.');
  const id = String(idFromPath ?? p.id ?? '').toLowerCase();
  if (!ID_RE.test(id)) throw new Error('Mã chỉ gồm chữ thường, số, "-" (2–48 ký tự).');
  const name = String(p.name || '').trim().slice(0, 60);
  if (!name) throw new Error('Thiếu tên thiết bị.');
  if (p.kind === 'modem') {
    const set = p.profile?.set;
    if (!Array.isArray(set) || !set.length || set.length > 32) throw new Error('profile.set cần 1–32 mục.');
    for (const e of set) if (!/^[A-Z0-9]{2,12}$/.test(e?.at || '') || !/^[A-Za-z0-9,.]{0,32}$/.test(String(e?.v ?? ''))) throw new Error(`Mục "${e?.at}" sai.`);
    // Tập lệnh của modem (AT, chế độ SMS, đầu số, cú pháp tra cứu): khoá nào thiếu thì board dùng bản mặc định
    const okText = (s) => typeof s === 'string' && /^[A-Za-z0-9+=?,.{}_ \-"#*]{0,40}$/.test(s);
    const cmd = p.profile.cmd || {};
    for (const [k, v] of Object.entries(cmd)) if (!/^[A-Za-z]{2,12}$/.test(k) || !(Array.isArray(v) ? v.length <= 8 && v.every(okText) : okText(v))) throw new Error(`cmd.${k} sai.`);
    if (cmd.smsNumber && !/^\d{3}$/.test(cmd.smsNumber)) throw new Error('smsNumber chỉ là đầu số nhà mạng 3 chữ số.');
    return { id, kind: 'modem', name, profile: { id, set: set.map((e) => ({ at: e.at, v: String(e.v), ...(e.opt ? { opt: true } : {}) })), cmd } };
  }
  if (p.kind !== 'eth') throw new Error('kind phải là "eth" hoặc "modem".');
  if (!Array.isArray(p.steps) || !p.steps.length || p.steps.length > 6) throw new Error('steps cần 1–6 bước.');
  const steps = p.steps.map((s) => {
    const port = Number(s?.port || 80), path = String(s?.path || ''), form = String(s?.form || ''), find = String(s?.find || '');
    if (!(port > 0 && port < 65536) || !/^\/[A-Za-z0-9_./-]{0,64}$/.test(path) || form.length > 600 || /[\r\n]/.test(form) || find.length > 40) throw new Error('Bước cài đặt sai.');
    return { port, path, form, ...(find ? { find } : {}) };
  });
  const codes = (o) => { const e = Object.entries(o || {}); if (!e.length || e.length > 16) throw new Error('Thiếu bảng mã baud / parity.'); return Object.fromEntries(e.map(([k, v]) => [String(k).slice(0, 8), String(v).slice(0, 8)])); };
  if (!isLanIp(p.factory?.ip) || !isLanIp(p.factory?.boardIp)) throw new Error('factory.ip / factory.boardIp phải là IP nội bộ.');
  let detect;
  if (p.detect) {
    const d = { port: Number(p.detect.port || 80), path: String(p.detect.path || '/'), find: String(p.detect.find || '') };
    if (!(d.port > 0 && d.port < 65536) || !/^\/[A-Za-z0-9_./-]{0,64}$/.test(d.path) || !d.find || d.find.length > 40) throw new Error('detect sai.');
    detect = d;
  }
  return { id, kind: 'eth', name, ...(detect ? { detect } : {}), modbusPort: Number(p.modbusPort) || 502, factory: { ip: p.factory.ip, boardIp: p.factory.boardIp }, baud: codes(p.baud), parity: codes(p.parity), steps };
}

export function migrateHwProfiles(db) {
  db.exec('CREATE TABLE IF NOT EXISTS hw_profiles (id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT)');
}
export function listProfiles(db) {
  const all = new Map(builtinProfiles().map((p) => [p.id, p]));
  for (const r of db.prepare('SELECT body FROM hw_profiles ORDER BY id').all()) { const p = JSON.parse(r.body); all.set(p.id, p); }
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? ''));
export function httpPost(host, path, body) {
  return `POST ${path} HTTP/1.0\r\nHost: ${host}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

export class HwError extends Error {}
const VERIFY_TRIES = 10;
/**
 * Chạy một việc của hồ sơ trên board. send(req) → {Ok, …} = một lệnh /api/debug đã ký.
 * action: 'apply' (cài) | 'scan' (tìm module trong dải Prefix) — sleep tiêm được để test.
 */
export async function runProfile(profile, action, q, send, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const call = async (req) => {
    const r = await send({ ...req, By: 'owner' });
    if (r?.Ok) return r;
    const err = String(r?.Err || 'board_timeout');
    if (err === 'unknown_op') throw new HwError('Board cần cập nhật firmware để dùng tính năng này.');
    if (err === 'eth_is_uplink') throw new HwError('Module còn ở IP xuất xưởng nhưng cổng Ethernet của board đang nối router: cắm thẳng module vào board rồi thử lại.');
    throw new HwError(err === 'connect_failed' ? `Không nối được tới ${req.Host}:${req.Port}.` : `Board báo lỗi: ${err}`);
  };
  if (profile.kind === 'modem') {
    if (action !== 'apply') throw new HwError('Modem chỉ có việc áp dụng cấu hình.');
    await call({ Op: 'modem.profile', Profile: profile.profile });
    return { msg: 'Đã gửi cấu hình xuống modem. Board tự quay về cấu hình cũ nếu không nối được cloud.' };
  }
  if (action === 'scan') {
    const prefix = String(q.prefix || '192.168.10'), from = Number(q.from || 2);
    if (!isLanIp(`${prefix}.1`) || !(from >= 1 && from <= 254)) throw new HwError('Dải IP không hợp lệ.');
    const to = Math.min(254, from + 31);
    const r = await call({ Op: 'tcp.scan', Prefix: prefix, From: from, To: to, Port: profile.modbusPort });
    return { found: r.Open || [], next: to < 254 ? to + 1 : 0 };
  }
  if (action !== 'apply') throw new HwError('Việc không hợp lệ.');
  const ip = String(q.ip || profile.factory.ip), newIp = String(q.newIp || ip);
  if (!isLanIp(ip) || !isLanIp(newIp)) throw new HwError('Địa chỉ IP phải là IP nội bộ.');
  const baud = profile.baud[String(q.baud || 9600)], parity = profile.parity[String(q.parity || 'None')];
  if (baud === undefined || parity === undefined) throw new HwError('Baud / parity module không hỗ trợ.');
  const password = String(q.password || '').slice(0, 32);
  const vars = { newIp, baud, parity, password, gateway: newIp.replace(/\d+$/, '1') };
  const factory = ip === profile.factory.ip;
  if (factory) { await call({ Op: 'net.temp', Ip: profile.factory.boardIp, Sec: 90 }); await sleep(2500); }
  try {
    for (const s of profile.steps) {
      const r = await call({ Op: 'tcp', Host: ip, Port: s.port, Text: httpPost(ip, s.path, fill(s.form, vars)), WaitMs: 4000, Find: s.find || '\u0001' });
      if (s.find && !r.Found) throw new HwError('Module không nhận cài đặt (sai mật khẩu trang cấu hình, hoặc không đúng loại module).');
    }
  } finally {
    if (factory) await send({ Op: 'net.temp', Sec: 0, By: 'owner' }).catch(() => {});
  }
  // Module khởi động lại làm rớt dây; cắm thẳng vào board thì board phải chờ hết hạn DHCP (~20 s) mới lấy lại địa chỉ riêng.
  for (let i = 1; ; i++) {
    await sleep(5000);
    try { await call({ Op: 'tcp', Host: newIp, Port: profile.modbusPort }); break; }
    catch (e) { if (i >= VERIFY_TRIES) throw new HwError(`Đã gửi cài đặt nhưng chưa thấy module ở ${newIp}. Đợi một phút rồi bấm “Dò module”.`); }
  }
  return { msg: `Đã cài module ở ${newIp}.`, ip: newIp, port: profile.modbusPort };
}

/**
 * Tự nhận loại module: hỏi trang cấu hình của từng hồ sơ có "detect" ở IP người dùng nhập, không nhập thì IP đích rồi IP xuất xưởng.
 * Trả {profile, ip} hoặc ném HwError.
 */
export async function identify(profiles, q, send) {
  const list = profiles.filter((p) => p.kind === 'eth' && p.detect);
  for (const where of ['given', 'factory']) {
    for (const p of list) {
      const ips = where === 'factory' ? (q.ip ? [] : [p.factory.ip]) : [q.ip || q.newIp].filter(Boolean);
      for (const ip of ips) {
        if (!isLanIp(ip)) throw new HwError('Địa chỉ IP phải là IP nội bộ.');
        const temp = ip === p.factory.ip;
        if (temp && !(await send({ Op: 'net.temp', Ip: p.factory.boardIp, Sec: 60, By: 'owner' }))?.Ok) continue;
        const r = await send({ Op: 'tcp', Host: ip, Port: p.detect.port, Text: `GET ${p.detect.path} HTTP/1.0\r\nHost: ${ip}\r\n\r\n`, WaitMs: 3000, Find: p.detect.find, By: 'owner' });
        if (temp) await send({ Op: 'net.temp', Sec: 0, By: 'owner' });
        if (r?.Err === 'unknown_op') throw new HwError('Board cần cập nhật firmware để dùng tính năng này.');
        if (r?.Ok && r.Found) return { profile: p, ip };
      }
    }
  }
  throw new HwError('Không nhận ra module. Kiểm dây, hoặc nhập IP hiện tại của module rồi chọn đúng loại.');
}

export function mountHwProfiles(app, { db, requireAuth, admin, callGateway }) {
  migrateHwProfiles(db);
  const limit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_HW || 30), keyFn: (req) => `${clientIp(req)}:hw` });
  const busy = new Set();
  const bad = (res, status, error, detail) => res.status(status).json({ error, ...(detail ? { detail } : {}) });

  app.get('/api/v1/hw-profiles', limit, requireAuth, (_req, res) => {
    res.json({ profiles: listProfiles(db).map(({ steps: _s, profile: _p, ...p }) => p) });
  });
  app.get('/api/v1/radmin/hw-profiles', admin.limit, admin.requireAdminAny, (_req, res) => res.json({ profiles: listProfiles(db) }));
  app.put('/api/v1/radmin/hw-profiles/:id', admin.limit, admin.requireAdminAny, admin.writeGuard, (req, res) => {
    let p;
    try { p = validateProfile(req.body, req.params.id); } catch (e) { return bad(res, 400, 'profile_invalid', e.message); }
    db.prepare('INSERT INTO hw_profiles (id, body, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at, updated_by = excluded.updated_by')
      .run(p.id, JSON.stringify(p), Date.now(), req.radmin.label);
    audit(db, 'hw_profile_put', { ip: clientIp(req), detail: `${req.radmin.label} ${p.id}` });
    res.json({ ok: true, id: p.id, profile: p });
  });

  app.post('/api/v1/gateway/hw', limit, requireAuth, async (req, res) => {
    const site = String(req.body?.site || ''), device = String(req.body?.device || ''), action = String(req.body?.action || '');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!u || !admin.owns(u, site, device)) return bad(res, 403, 'not_owner');
    const dev = db.prepare('SELECT mqtt_id FROM devices WHERE site = ? AND device = ?').get(site, device);
    if (!dev?.mqtt_id) return bad(res, 404, 'gateway_not_found');
    const all = listProfiles(db), want = String(req.body?.profile || '');
    // "auto": dò module thì loại nào cũng nghe cổng Modbus; cài thì nhận loại trước
    let profile = want === 'auto' ? all.find((p) => p.kind === 'eth') : all.find((p) => p.id === want);
    if (!profile) return bad(res, 404, 'profile_not_found');
    const key = `${site}/${device}`;
    if (busy.has(key)) return res.json({ Ok: false, Msg: 'Board đang làm việc khác, đợi một chút.' });
    busy.add(key);
    const send = async (body) => {
      const r = await callGateway(dev.mqtt_id, { method: 'POST', path: '/api/debug', body: JSON.stringify(body), label: `adm-owner:${u.username}`, mcu: true, appr: 'debug' });
      try { return JSON.parse(r.body); } catch { return { Ok: false, Err: r.status === 504 ? 'board_timeout' : `http_${r.status}` }; }
    };
    try {
      let q = req.body || {};
      if (want === 'auto' && action === 'apply') { const f = await identify(all, q, send); profile = f.profile; q = { ...q, ip: f.ip }; }
      const out = await runProfile(profile, action, q, send);
      if (want === 'auto' && action === 'apply') out.msg = `Nhận ra ${profile.name}. ${out.msg}`;
      if (action === 'apply') audit(db, 'hw_apply', { ip: clientIp(req), detail: `${u.username} ${key} ${profile.id}` });
      res.json({ Ok: true, ...out });
    } catch (e) {
      if (!(e instanceof HwError)) console.error('hw', e);
      res.json({ Ok: false, Msg: e instanceof HwError ? e.message : 'Lỗi máy chủ.' });
    } finally { busy.delete(key); }
  });
}
