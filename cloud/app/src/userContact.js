/**
 * Họ tên + địa chỉ của người dùng — nhập tay, tuỳ chọn, để quản trị viên tìm và nhớ đúng khách hàng khi hỗ trợ.
 * Chỉ chính người dùng và quản trị viên xem được (không gửi cho người được chia sẻ gateway, không đưa lên MQTT).
 * Xoá tài khoản thì xoá theo (accountData.js USER_TABLES); xuất dữ liệu có kèm. Nhật ký chỉ ghi TÊN TRƯỜNG đã sửa.
 */
import { audit, clientIp } from '@plciot/security';

const MAX_NAME = 80;
const MAX_ADDRESS = 200;

export function migrateUserContact(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS user_contact (
    user_id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    updated_by INTEGER,
    updated_at INTEGER NOT NULL
  )`);
  // Tài khoản bị xoá theo bất kỳ đường nào (kể cả đăng ký bỏ dở bị dọn) thì xoá luôn họ tên, địa chỉ
  db.exec('CREATE TRIGGER IF NOT EXISTS user_contact_drop AFTER DELETE ON users BEGIN DELETE FROM user_contact WHERE user_id = OLD.id; END');
}

/** Họ tên / địa chỉ gửi kèm lúc đăng ký (không bắt buộc; ô trống thì bỏ qua). */
export function saveRegistrationContact(db, userId, body) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
  const fullName = pick(body?.fullName);
  const address = pick(body?.address);
  if (fullName !== undefined || address !== undefined) setUserContact(db, { userId, fullName, address, by: userId });
}

/** → { fullName, address } ('' khi chưa nhập). */
export function userContact(db, userId) {
  let r = null;
  try { r = db.prepare('SELECT full_name, address FROM user_contact WHERE user_id = ?').get(userId); } catch { /* chưa có bảng */ }
  return { fullName: r?.full_name || '', address: r?.address || '' };
}

/** Mọi người đã khai: Map user_id → { fullName, address } (dùng khi tìm kiếm). */
export function allUserContacts(db) {
  let rows = [];
  try { rows = db.prepare('SELECT user_id, full_name, address FROM user_contact').all(); } catch { /* chưa có bảng */ }
  return new Map(rows.map((r) => [r.user_id, { fullName: r.full_name, address: r.address }]));
}

const clean = (raw, max) => String(raw ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Lưu trường nào được gửi, trường vắng giữ nguyên; cả hai rỗng thì xoá dòng. → { fullName, address, changed: [] } */
export function setUserContact(db, { userId, fullName, address, by = null }) {
  migrateUserContact(db);
  const cur = userContact(db, userId);
  const next = {
    fullName: fullName === undefined ? cur.fullName : clean(fullName, MAX_NAME),
    address: address === undefined ? cur.address : clean(address, MAX_ADDRESS),
  };
  const changed = ['fullName', 'address'].filter((k) => next[k] !== cur[k]);
  if (changed.length) {
    if (next.fullName || next.address) {
      db.prepare(`INSERT INTO user_contact (user_id, full_name, address, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET full_name = excluded.full_name, address = excluded.address, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(userId, next.fullName, next.address, by, Date.now());
    } else {
      db.prepare('DELETE FROM user_contact WHERE user_id = ?').run(userId);
    }
  }
  return { ...next, changed };
}

export function mountUserContact(app, { db, requireAuth, adminWriteGate }) {
  migrateUserContact(db);
  const save = (req, userId, event, who) => {
    const b = req.body || {};
    const { changed, ...info } = setUserContact(db, { userId, fullName: b.fullName, address: b.address, by: req.user.id });
    if (changed.length) audit(db, event, { userId: req.user.id, ip: clientIp(req), detail: `${who}${changed.join(', ')}` });
    return { ok: true, ...info };
  };
  app.get('/api/account/contact', requireAuth, (req, res) => res.json(userContact(db, req.user.id)));
  app.put('/api/account/contact', requireAuth, (req, res) => res.json(save(req, req.user.id, 'account_contact_updated', '')));
  // Quản trị viên ghi hộ (khách đọc qua điện thoại / chat)
  app.put('/api/admin/users/:id/contact', ...adminWriteGate, (req, res) => {
    const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    return res.json(save(req, u.id, 'admin_user_contact', `${u.username}: `));
  });
}
