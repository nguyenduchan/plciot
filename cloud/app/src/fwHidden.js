/**
 * Phiên bản firmware board bị quản trị ẨN (bản lỗi): người dùng không thấy, không duyệt, board không tải được — dù file vẫn nằm trong releases/.
 * Khoá theo TÊN phiên bản (cả hai kênh): bản sửa lỗi phát hành dưới tên mới tự hiện lại. Dùng ở mcuOta.js.
 */
export function initFwHiddenTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fw_hidden (
      version TEXT PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT '',
      hidden_by TEXT NOT NULL DEFAULT '',
      hidden_at INTEGER NOT NULL
    )`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS fw_lts (
      version TEXT PRIMARY KEY,
      marked_by TEXT NOT NULL DEFAULT '',
      marked_at INTEGER NOT NULL
    )`);
}

/** Bản ổn định dài hạn do quản trị đánh dấu: chủ trạm chọn cài được bên cạnh bản mới nhất. */
export const isFwLts = (db, version) => Boolean(db.prepare('SELECT 1 FROM fw_lts WHERE version = ?').get(String(version || '')));

export function setFwLts(db, version, lts, { by = '' } = {}) {
  if (!lts) return db.prepare('DELETE FROM fw_lts WHERE version = ?').run(version);
  return db.prepare('INSERT OR REPLACE INTO fw_lts (version, marked_by, marked_at) VALUES (?, ?, ?)').run(version, by, Date.now());
}

export const isFwHidden = (db, version) => Boolean(db.prepare('SELECT 1 FROM fw_hidden WHERE version = ?').get(String(version || '')));

export const listFwHidden = (db) => db.prepare('SELECT version, reason, hidden_by AS "by", hidden_at AS at FROM fw_hidden ORDER BY hidden_at DESC').all();

export function setFwHidden(db, version, hidden, { by = '', reason = '' } = {}) {
  if (!hidden) return db.prepare('DELETE FROM fw_hidden WHERE version = ?').run(version);
  return db.prepare(`INSERT INTO fw_hidden (version, reason, hidden_by, hidden_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(version) DO UPDATE SET reason = excluded.reason, hidden_by = excluded.hidden_by, hidden_at = excluded.hidden_at`)
    .run(version, reason, by, Date.now());
}
