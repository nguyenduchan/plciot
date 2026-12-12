/**
 * GATEWAY ĐƯỢC CHIA SẺ — docs/ALERTS.md §Gateway được chia sẻ.
 *
 * Chủ gateway mời theo số điện thoại, người được mời bấm đồng ý → gateway hiện trong tài khoản họ. Chủ bỏ người đó (hoặc họ tự rời,
 * gateway đổi chủ) → gateway biến mất ngay, người kia không phải xác nhận gì.
 *
 * Người được chia sẻ luôn XEM được (số liệu, lịch sử, cảnh báo); ĐIỀU KHIỂN chỉ khi chủ cho (alert_members.can_control, đọc trực tiếp nên
 * đổi là có hiệu lực ngay). Không bao giờ được đổi tên / cài đặt / logic / cập nhật / hỗ trợ từ xa.
 * Nguồn sự thật là alert_members: syncShares() đối chiếu và chỉ đụng tới những quyền do chính nó đã cấp (bảng gateway_shares),
 * nên tài khoản vốn đã có gateway (chủ, thành viên nhà máy, tự quét tem) giữ nguyên quyền.
 */
import crypto from 'node:crypto';
import { audit } from '@plciot/security';
import { provisionUserMqtt, rebuildAclFromUsers, reloadMosquitto } from './mqttProvision.js';

export function initShareTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_shares (
      site TEXT NOT NULL, device TEXT NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (site, device, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_shares_user ON gateway_shares (user_id);
  `);
}

/** Tài khoản chỉ được XEM gateway này (có nó nhờ chia sẻ). */
export function isShared(db, userId, site, device) {
  try {
    return Boolean(db.prepare('SELECT 1 FROM gateway_shares WHERE user_id = ? AND site = ? AND device = ?').get(userId, site, device));
  } catch { return false; }   // DB chưa có bảng
}

/** Người được chia sẻ có được chủ cho ĐIỀU KHIỂN không (gateway đổi chủ / đã rời → không). */
export function mayControlShare(db, userId, site, device) {
  try {
    return Boolean(db.prepare(`SELECT 1 FROM alert_members m JOIN hardware_devices h ON h.site = m.site AND h.device = m.device AND h.claimed_by = m.owner_id
      WHERE m.user_id = ? AND m.site = ? AND m.device = ? AND m.state = 'accepted' AND m.can_control = 1`).get(userId, site, device));
  } catch { return false; }
}
/** Thành viên đã được chủ TẮT "nhận cảnh báo" trên gateway này. */
export function mutedMembers(db, site, device) {
  try {
    return new Set(db.prepare("SELECT user_id AS id FROM alert_members WHERE site = ? AND device = ? AND state = 'accepted' AND can_alert = 0 AND user_id != owner_id").all(site, device).map((r) => r.id));
  } catch { return new Set(); }
}

const quiet = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

/** Cấp lại quyền MQTT sau khi thêm / bỏ chia sẻ; tài khoản chưa từng có đăng nhập MQTT thì cấp mới. */
function grantAccess(db, userIds) {
  try {
    for (const id of userIds) {
      const u = db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(id);
      if (u && (!u.mqtt_user || !u.mqtt_pass)) provisionUserMqtt(db, u, {});
    }
    rebuildAclFromUsers(db);
    reloadMosquitto();
  } catch (e) { console.error('[share] acl', e.message); }
}

/** syncShares + cấp lại quyền MQTT — dùng ở mọi chỗ trong server. */
export const refreshShares = (db) => syncShares(db, { changed: (ids) => grantAccess(db, ids) });

/**
 * Đối chiếu chia sẻ với danh sách người đã đồng ý nhận. Trả { added, removed } (mảng userId); gọi lại bao nhiêu lần cũng được.
 * `changed(userIds)`: cấp lại quyền MQTT cho các tài khoản vừa được thêm / bị gỡ.
 */
export function syncShares(db, { changed, now = Date.now() } = {}) {
  const wanted = quiet(() => db.prepare(`SELECT m.site, m.device, m.user_id AS userId, m.owner_id AS ownerId FROM alert_members m
    JOIN hardware_devices h ON h.site = m.site AND h.device = m.device AND h.claimed_by = m.owner_id
    JOIN users o ON o.id = m.owner_id AND o.disabled = 0
    JOIN users u ON u.id = m.user_id AND u.disabled = 0
    WHERE m.state = 'accepted' AND m.user_id != m.owner_id`).all(), null);
  const ready = quiet(() => Boolean(db.prepare('SELECT id FROM user_devices LIMIT 1')), false);
  if (!wanted || !ready) return { added: [], removed: [] };
  const key = (r) => `${r.userId}|${r.site}|${r.device}`;
  const want = new Map(wanted.map((r) => [key(r), r]));
  const have = db.prepare('SELECT site, device, user_id AS userId, owner_id AS ownerId FROM gateway_shares').all();
  const added = new Set(); const removed = new Set();
  const cards = (userId, site, device) => db.prepare('SELECT child_id, type, title FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? ORDER BY created_at, id').all(userId, site, device);
  const addCard = (userId, site, device, c) => db.prepare(`INSERT INTO user_devices (id, user_id, site, gateway_device, child_id, type, title, binds, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(`ud_${crypto.randomBytes(6).toString('hex')}`, userId, site, device, c.child_id, c.type, c.title, now);
  /** Tài khoản đã có gateway bằng đường khác (không tính phần do chia sẻ cấp). */
  const native = (userId, site, device) => Boolean(db.prepare('SELECT 1 FROM users WHERE id = ? AND notify_site = ? AND notify_device = ?').get(userId, site, device)
    || db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ? AND claimed_by = ?').get(site, device, userId));
  const drop = (r) => db.prepare('DELETE FROM gateway_shares WHERE user_id = ? AND site = ? AND device = ?').run(r.userId, r.site, r.device);

  db.transaction(() => {
    for (const s of have) {
      if (native(s.userId, s.site, s.device)) { drop(s); added.add(s.userId); continue; }   // đã thành quyền của chính họ: giữ thẻ, bỏ dấu chỉ-xem
      if (want.get(key(s))?.ownerId === s.ownerId) continue;
      drop(s);
      db.prepare('DELETE FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ?').run(s.userId, s.site, s.device);
      audit(db, 'gateway_share_removed', { userId: s.userId, detail: `${s.site}/${s.device}` });
      removed.add(s.userId);
    }
    for (const w of want.values()) {
      if (native(w.userId, w.site, w.device)) continue;
      const fresh = !isShared(db, w.userId, w.site, w.device);
      const mine = cards(w.userId, w.site, w.device);
      if (fresh && mine.length) continue;   // tự thêm gateway này từ trước: không phải quyền do chia sẻ cấp
      if (fresh) {
        db.prepare('INSERT INTO gateway_shares (site, device, user_id, owner_id, created_at) VALUES (?, ?, ?, ?, ?)').run(w.site, w.device, w.userId, w.ownerId, now);
        audit(db, 'gateway_shared', { userId: w.userId, detail: `${w.site}/${w.device}` });
        added.add(w.userId);
      }
      // thẻ thiết bị giống của chủ; gateway chưa khai báo thiết bị nào → một thẻ giữ chỗ (dropHubPlaceholders xoá khi có thiết bị thật)
      const owners = cards(w.ownerId, w.site, w.device);
      const list = owners.length ? owners : [{ child_id: w.device, type: 'iot-hub', title: w.device }];
      const ids = new Set(list.map((c) => c.child_id));
      const got = new Set(mine.map((c) => c.child_id));
      for (const c of list) if (!got.has(c.child_id)) addCard(w.userId, w.site, w.device, c);
      if (owners.length) {
        for (const c of mine) if (!ids.has(c.child_id)) db.prepare('DELETE FROM user_devices WHERE user_id = ? AND site = ? AND gateway_device = ? AND child_id = ?').run(w.userId, w.site, w.device, c.child_id);
      }
    }
  })();
  const touched = [...new Set([...added, ...removed])];
  if (touched.length && changed) quiet(() => changed(touched));
  return { added: [...added], removed: [...removed] };
}
