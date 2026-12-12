/**
 * THÀNH VIÊN CỦA GATEWAY + NGƯỜI NHẬN CẢNH BÁO — docs/ALERTS.md.
 *
 *  - KHÔNG mời theo số điện thoại (số điện thoại là thông tin cá nhân). Chủ gateway đặt quyền rồi TẠO MÃ MỜI (QR / link, dùng MỘT lần,
 *    hết hạn sau 24 giờ). Người được mời quét / mở link khi đã đăng nhập, xem quyền rồi xin vào; chủ thấy tên tài khoản và XÁC NHẬN thì mới
 *    thành thành viên (link bị chuyển tiếp nhầm người cũng không tự vào được). Server chỉ giữ mã băm của mã mời.
 *  - Quyền chủ đặt cho từng thành viên: điều khiển (mặc định KHÔNG), nhận cảnh báo (mặc định có), bấm "Đã nhận", tạm tắt cảnh báo. Vào rồi
 *    thì gateway hiện trong tài khoản (gatewayShares.js): luôn giám sát được; chỉ điều khiển khi chủ cho. Cài đặt gateway / logic vẫn chỉ của chủ.
 *  - Số điện thoại chỉ còn một việc: tài khoản khai SỐ CỦA CHÍNH MÌNH để liên kết Telegram nhận cảnh báo (alertTelegram.js).
 *  - Quyền nhận xét tại LÚC GỬI: rời / bị bỏ là có hiệu lực ngay, kể cả với cảnh báo đang chạy.
 */
import crypto from 'node:crypto';
import { inviteLimit } from './tagPlans.js';

/** Số thành viên mời được khi gói theo gateway đang TẮT (tagPlans.enabled=false). Đang bật thì theo `members` của gói. */
/** Số thành viên mời được khi gói theo gateway đang TẮT (tagPlans.enabled=false). Đang bật thì theo `members` của gói. */
export const MAX_RECIPIENTS = 3;
/** Đổi lời xác nhận ở webapp/alert-settings.js (CONSENT_PHONE / CONSENT_JOIN) thì đổi phiên bản này. */
export const ALERT_CONSENT_VERSION = '2026-12-12';

const LINK_TTL = 86_400_000;           // mã mời chưa ai dùng
const REQUEST_TTL = 7 * 86_400_000;    // đã xin vào, chờ chủ xác nhận
const num = (v, d) => (Number.isFinite(Number(v)) && String(v ?? '') !== '' ? Number(v) : d);

export function initAlertPeopleTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_phones (
      user_id INTEGER PRIMARY KEY, phone_enc TEXT NOT NULL, phone_hmac TEXT NOT NULL, verified_at INTEGER,
      consent_at INTEGER NOT NULL, consent_version TEXT NOT NULL, code_hmac TEXT, code_expires INTEGER, code_tries INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_phones_hmac ON alert_phones (phone_hmac);
    CREATE TABLE IF NOT EXISTS alert_members (
      site TEXT NOT NULL, device TEXT NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, state TEXT NOT NULL,
      voice INTEGER NOT NULL DEFAULT 1, sms INTEGER NOT NULL DEFAULT 1, can_ack INTEGER NOT NULL DEFAULT 1, can_snooze INTEGER NOT NULL DEFAULT 0,
      tail TEXT, pos INTEGER NOT NULL DEFAULT 0, invited_at INTEGER NOT NULL, responded_at INTEGER, consent_version TEXT,
      PRIMARY KEY (site, device, user_id)
    );
    CREATE TABLE IF NOT EXISTS alert_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, device TEXT NOT NULL, owner_id INTEGER NOT NULL, phone_hmac TEXT NOT NULL, tail TEXT NOT NULL,
      voice INTEGER NOT NULL, sms INTEGER NOT NULL, can_ack INTEGER NOT NULL, can_snooze INTEGER NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_invites_phone ON alert_invites (phone_hmac, state);
    CREATE INDEX IF NOT EXISTS idx_alert_invites_gw ON alert_invites (site, device, state);
    CREATE INDEX IF NOT EXISTS idx_alert_members_user ON alert_members (user_id);
    CREATE TABLE IF NOT EXISTS alert_otp_sends (phone_hmac TEXT NOT NULL, user_id INTEGER NOT NULL, ip TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_alert_otp_sends_ts ON alert_otp_sends (ts);
    CREATE TABLE IF NOT EXISTS alert_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, device TEXT NOT NULL, owner_id INTEGER NOT NULL, token_hash TEXT NOT NULL,
      can_ack INTEGER NOT NULL, can_snooze INTEGER NOT NULL, can_control INTEGER NOT NULL, can_alert INTEGER NOT NULL,
      state TEXT NOT NULL, claimed_by INTEGER, created_at INTEGER NOT NULL, claimed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_alert_links_token ON alert_links (token_hash);
    CREATE INDEX IF NOT EXISTS idx_alert_links_gw ON alert_links (site, device, state);
  `);
  for (const table of ['alert_members']) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    if (!have.has('can_control')) db.exec(`ALTER TABLE ${table} ADD COLUMN can_control INTEGER NOT NULL DEFAULT 0`);
    if (!have.has('can_alert')) db.exec(`ALTER TABLE ${table} ADD COLUMN can_alert INTEGER NOT NULL DEFAULT 1`);
  }
  db.exec('DELETE FROM alert_invites');   // lời mời theo số điện thoại (đã bỏ): không giữ lại mã băm số của ai
}

const mask = (p) => `${p.slice(0, 3)}xxxx${p.slice(-3)}`;

/**
 * crypt: { seal, unseal, hmac(label, text), normalizePhone, secretOk() } (alertCalls.js)
 */
export function createAlertPeople(db, { env = process.env, crypt }) {
  const ownerOf = (site, device) => db.prepare('SELECT h.claimed_by AS id FROM hardware_devices h JOIN users u ON u.id = h.claimed_by AND u.disabled = 0 WHERE h.site = ? AND h.device = ?').get(site, device)?.id ?? null;
  const phoneRow = (userId) => db.prepare('SELECT * FROM alert_phones WHERE user_id = ?').get(userId);
  const phoneOf = (row) => (row ? crypt.unseal(row.phone_enc) : null);
  const member = (site, device, userId) => db.prepare('SELECT * FROM alert_members WHERE site = ? AND device = ? AND user_id = ?').get(site, device, userId);

  /* ---------- số của chính mình ---------- */
  function myPhone(userId) {
    const row = phoneRow(userId);
    const phone = phoneOf(row);
    return phone ? { masked: mask(phone), verified: Boolean(row.verified_at) } : null;
  }

  /** phone rỗng = xoá. Số mới (hoặc đổi số) bắt buộc consent và về trạng thái CHƯA xác nhận. */
  function setPhone(userId, { phone: raw, consent }, now = Date.now()) {
    if (!String(raw ?? '').trim()) {
      db.prepare('DELETE FROM alert_phones WHERE user_id = ?').run(userId);
      return { ok: true, phone: null };
    }
    if (!crypt.secretOk()) return { error: 'alerting_disabled', status: 503 };
    const phone = crypt.normalizePhone(raw);
    if (!phone) return { error: 'phone_invalid', status: 400 };
    const h = crypt.hmac('own', phone);
    if (phoneRow(userId)?.phone_hmac === h) return { ok: true, phone: myPhone(userId) };
    if (consent !== true) return { error: 'consent_required', status: 400 };
    db.prepare(`INSERT INTO alert_phones (user_id, phone_enc, phone_hmac, verified_at, consent_at, consent_version, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET phone_enc = excluded.phone_enc, phone_hmac = excluded.phone_hmac, verified_at = NULL, consent_at = excluded.consent_at,
        consent_version = excluded.consent_version, code_hmac = NULL, code_expires = NULL, code_tries = 0, updated_at = excluded.updated_at`)
      .run(userId, crypt.seal(phone), h, now, ALERT_CONSENT_VERSION, now);
    return { ok: true, phone: myPhone(userId) };
  }

  /** Người vừa chứng minh đang giữ số là người duy nhất được nhận ở số đó. */
  function markVerified(userId, now = Date.now()) {
    const row = phoneRow(userId);
    if (!row) return;
    db.transaction(() => {
      db.prepare('UPDATE alert_phones SET verified_at = NULL WHERE phone_hmac = ? AND user_id != ?').run(row.phone_hmac, userId);
      db.prepare('UPDATE alert_phones SET verified_at = ?, code_hmac = NULL, code_expires = NULL, code_tries = 0 WHERE user_id = ?').run(now, userId);
    })();
  }

  /** Khoá băm của số đang lưu (null = chưa khai) và so một số với số đó — cho liên kết Telegram. */
  const phoneKey = (userId) => phoneRow(userId)?.phone_hmac || null;
  function isMyPhone(userId, raw) {
    const phone = crypt.normalizePhone(raw);
    return Boolean(phone) && phoneKey(userId) === crypt.hmac('own', phone);
  }

  /* ---------- thành viên ---------- */
  /** Thành viên hiện tại (của chủ hiện tại). */
  function list(site, device) {
    const owner = ownerOf(site, device);
    if (!owner) return [];
    return db.prepare(`SELECT m.user_id AS userId, u.username, m.can_ack AS ack, m.can_snooze AS snooze, m.can_control AS control, m.can_alert AS alert FROM alert_members m
      JOIN users u ON u.id = m.user_id AND u.disabled = 0
      WHERE m.site = ? AND m.device = ? AND m.owner_id = ? AND m.state = 'accepted' ORDER BY m.pos, m.invited_at`).all(site, device, owner)
      .map((r) => ({ userId: r.userId, username: r.username, state: 'accepted', ack: Boolean(r.ack), snooze: Boolean(r.snooze), control: Boolean(r.control), alert: Boolean(r.alert), self: r.userId === owner }));
  }

  /** Người được nhận cảnh báo NGAY LÚC NÀY: thành viên đang bật "nhận cảnh báo". */
  const recipients = (site, device) => list(site, device).filter((m) => m.alert || m.self)
    .map((m) => ({ u: m.userId, name: m.username }));

  /** false = người này không còn được nhận (rời, bị bỏ, khoá tài khoản, gateway đổi chủ). */
  const isRecipient = (site, device, userId) => recipients(site, device).some((r) => r.u === userId);

  const perms = ({ ack, snooze, control, alert }) => ({ ack: ack === false ? 0 : 1, snooze: snooze === true ? 1 : 0, control: control === true ? 1 : 0, alert: alert === false ? 0 : 1 });
  const nextPos = (site, device) => (db.prepare('SELECT MAX(pos) AS p FROM alert_members WHERE site = ? AND device = ?').get(site, device).p || 0) + 1;
  function putMember(site, device, userId, ownerId, p, invitedAt, now) {
    db.prepare(`INSERT OR REPLACE INTO alert_members (site, device, user_id, owner_id, state, can_ack, can_snooze, can_control, can_alert, tail, pos, invited_at, responded_at, consent_version)
      VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?, ?, '', ?, ?, ?, ?)`).run(site, device, userId, ownerId, p.ack, p.snooze, p.control, p.alert, nextPos(site, device), invitedAt, now, ALERT_CONSENT_VERSION);
  }
  /** Số thành viên mời được ngoài chủ, theo gói của gateway (null = không giới hạn). Chủ tự thêm mình không tính. */
  const memberLimit = (site, device) => inviteLimit(db, site, device, MAX_RECIPIENTS);
  // hạ gói: người đã vào vẫn ở lại, chỉ không mời / duyệt thêm
  const full = (site, device) => {
    const limit = memberLimit(site, device);
    return limit !== null && list(site, device).filter((m) => !m.self).length >= limit;
  };

  /** input = { self: true } → chủ tự thêm mình · { userId, ... } → đổi quyền một thành viên. */
  function invite(ownerId, site, device, input, now = Date.now()) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const p = perms(input);
    const target = input.self === true ? ownerId : Number.isInteger(input.userId) ? input.userId : null;
    if (target === null) return { error: 'bad_request', status: 400 };
    const old = member(site, device, target);
    if (old?.owner_id === ownerId && old.state === 'accepted') {
      db.prepare('UPDATE alert_members SET can_ack = ?, can_snooze = ?, can_control = ?, can_alert = ? WHERE site = ? AND device = ? AND user_id = ?').run(p.ack, p.snooze, p.control, p.alert, site, device, target);
      return { ok: true, state: 'accepted' };
    }
    if (target !== ownerId) return { error: 'not_found', status: 404 };
    putMember(site, device, ownerId, ownerId, { ...p, ack: 1, snooze: 1 }, now, now);
    return { ok: true, state: 'accepted' };
  }

  /* ---------- mã mời (QR / link) ---------- */
  const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
  const asPerms = (r) => ({ ack: Boolean(r.can_ack), snooze: Boolean(r.can_snooze), control: Boolean(r.can_control), alert: Boolean(r.can_alert) });
  const usernameOf = (id) => db.prepare('SELECT username FROM users WHERE id = ?').get(id)?.username || '';

  /** Mỗi gateway một mã còn mở: tạo mã mới thì mã cũ hết dùng được. Mã gốc chỉ trả về một lần này. */
  function createLink(ownerId, site, device, input = {}, now = Date.now()) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    if (full(site, device)) return { error: 'too_many', status: 409 };
    const p = perms(input);
    const token = crypto.randomBytes(16).toString('base64url');
    db.prepare("UPDATE alert_links SET state = 'closed' WHERE site = ? AND device = ? AND state = 'open'").run(site, device);
    db.prepare(`INSERT INTO alert_links (site, device, owner_id, token_hash, can_ack, can_snooze, can_control, can_alert, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(site, device, ownerId, tokenHash(token), p.ack, p.snooze, p.control, p.alert, now);
    return { ok: true, token, expiresAt: now + LINK_TTL };
  }
  function cancelLink(ownerId, site, device) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    db.prepare("UPDATE alert_links SET state = 'closed' WHERE site = ? AND device = ? AND state = 'open'").run(site, device);
    return { ok: true };
  }

  /** Mã còn dùng được với tài khoản này, hoặc lý do không. */
  function findLink(userId, token, now) {
    const row = db.prepare("SELECT * FROM alert_links WHERE token_hash = ? AND state = 'open' AND created_at > ?").get(tokenHash(token), now - LINK_TTL);
    if (!row || ownerOf(row.site, row.device) !== row.owner_id) return { error: 'link_invalid', status: 404 };
    if (row.owner_id === userId) return { error: 'link_own_gateway', status: 409 };
    const m = member(row.site, row.device, userId);
    if (m?.owner_id === row.owner_id && m.state === 'accepted') return { error: 'link_already_member', status: 409 };
    return { row };
  }
  /** Người được mời xem trước: gateway nào, của ai, quyền gì. */
  function previewLink(userId, token, now = Date.now()) {
    const { row, ...err } = findLink(userId, token, now);
    return row ? { ok: true, site: row.site, device: row.device, owner: usernameOf(row.owner_id), ...asPerms(row) } : err;
  }
  /** Xin vào: mã dùng đúng một lần; chủ còn phải xác nhận. */
  function claimLink(userId, token, now = Date.now()) {
    const { row, ...err } = findLink(userId, token, now);
    if (!row) return err;
    const n = db.prepare("UPDATE alert_links SET state = 'claimed', claimed_by = ?, claimed_at = ? WHERE id = ? AND state = 'open'").run(userId, now, row.id).changes;
    return n ? { ok: true, ownerId: row.owner_id, site: row.site, device: row.device } : { error: 'link_invalid', status: 404 };
  }
  /** Người đang chờ chủ gateway xác nhận. */
  function requests(site, device, now = Date.now()) {
    const owner = ownerOf(site, device);
    if (!owner) return [];
    return db.prepare(`SELECT l.*, u.username FROM alert_links l JOIN users u ON u.id = l.claimed_by AND u.disabled = 0
      WHERE l.site = ? AND l.device = ? AND l.owner_id = ? AND l.state = 'claimed' AND l.claimed_at > ? ORDER BY l.id`).all(site, device, owner, now - REQUEST_TTL)
      .map((r) => ({ id: r.id, username: r.username, ...asPerms(r) }));
  }
  /** Mã đang mở của gateway (không trả được mã gốc: chỉ để chủ biết còn hạn). */
  function openLink(site, device, now = Date.now()) {
    const owner = ownerOf(site, device);
    const row = owner && db.prepare("SELECT created_at FROM alert_links WHERE site = ? AND device = ? AND owner_id = ? AND state = 'open' AND created_at > ?").get(site, device, owner, now - LINK_TTL);
    return row ? { expiresAt: row.created_at + LINK_TTL } : null;
  }
  function answerLink(ownerId, site, device, id, accept, now = Date.now()) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const row = db.prepare("SELECT * FROM alert_links WHERE id = ? AND site = ? AND device = ? AND owner_id = ? AND state = 'claimed' AND claimed_at > ?").get(id, site, device, ownerId, now - REQUEST_TTL);
    if (!row) return { error: 'not_found', status: 404 };
    if (accept && full(site, device)) return { error: 'too_many', status: 409 };
    db.transaction(() => {
      db.prepare("UPDATE alert_links SET state = 'closed' WHERE id = ?").run(row.id);
      if (accept) putMember(site, device, row.claimed_by, ownerId, { ack: row.can_ack, snooze: row.can_snooze, control: row.can_control, alert: row.can_alert }, row.created_at, now);
    })();
    return { ok: true, userId: row.claimed_by, accepted: Boolean(accept) };
  }

  /** Chủ bỏ một người. Dấu "đã chặn" là của người bị mời nên chủ không xoá được. */
  function remove(ownerId, site, device, userId) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const n = db.prepare('DELETE FROM alert_members WHERE site = ? AND device = ? AND user_id = ? AND owner_id = ?').run(site, device, userId, ownerId).changes;
    return n ? { ok: true } : { error: 'not_found', status: 404 };
  }

  /* ---------- phía thành viên ---------- */
  /** Gateway của người khác mà tài khoản này là thành viên. */
  function invitations(userId) {
    return db.prepare("SELECT * FROM alert_members WHERE user_id = ? AND owner_id != ? AND state = 'accepted' ORDER BY invited_at DESC").all(userId, userId)
      .filter((r) => ownerOf(r.site, r.device) === r.owner_id)
      .map((r) => ({ site: r.site, device: r.device, state: 'accepted', ...asPerms(r), owner: usernameOf(r.owner_id) }));
  }
  /** Yêu cầu xin vào của mình đang chờ chủ xác nhận. */
  const waiting = (userId, now = Date.now()) => db.prepare("SELECT * FROM alert_links WHERE claimed_by = ? AND state = 'claimed' AND claimed_at > ? ORDER BY id DESC").all(userId, now - REQUEST_TTL)
    .filter((r) => ownerOf(r.site, r.device) === r.owner_id).map((r) => ({ site: r.site, device: r.device, owner: usernameOf(r.owner_id) }));

  /** Thành viên tự rời. */
  function respond(userId, site, device, action) {
    if (action !== 'leave') return { error: 'bad_request', status: 400 };
    const m = member(site, device, userId);
    if (!m || m.owner_id === userId || m.state !== 'accepted') return { error: 'not_found', status: 404 };
    db.prepare('DELETE FROM alert_members WHERE site = ? AND device = ? AND user_id = ?').run(site, device, userId);
    return { ok: true, ownerId: m.owner_id };
  }

  /** Quyền của người đã đồng ý nhận trên một gateway; null = không phải người nhận. */
  function rights(userId, site, device) {
    const m = member(site, device, userId);
    return m?.state === 'accepted' && ownerOf(site, device) === m.owner_id ? { ack: Boolean(m.can_ack), snooze: Boolean(m.can_snooze) } : null;
  }

  /** Gateway mà tài khoản này đang đồng ý nhận cảnh báo (được xem cảnh báo + "Đã nhận"). */
  const joined = (userId) => db.prepare("SELECT site, device, owner_id FROM alert_members WHERE user_id = ? AND state = 'accepted'").all(userId)
    .filter((r) => ownerOf(r.site, r.device) === r.owner_id).map(({ site, device }) => ({ site, device }));

  /** Gateway đổi chủ / mất chủ: bỏ danh sách cũ; dọn mã mời đã cũ. */
  function purge(now = Date.now()) {
    db.prepare('DELETE FROM alert_links WHERE created_at < ?').run(now - REQUEST_TTL - LINK_TTL);
    db.prepare('DELETE FROM alert_otp_sends WHERE ts < ?').run(now - 86_400_000);
    for (const r of db.prepare('SELECT DISTINCT site, device, owner_id FROM alert_members').all()) {
      if (ownerOf(r.site, r.device) !== r.owner_id) db.prepare('DELETE FROM alert_members WHERE site = ? AND device = ? AND owner_id = ?').run(r.site, r.device, r.owner_id);
    }
  }

  return { myPhone, setPhone, markVerified, phoneKey, isMyPhone, list, recipients, isRecipient, invite, remove, memberLimit, createLink, cancelLink, previewLink, claimLink, requests, openLink, answerLink, waiting, invitations, respond, rights, joined, purge };
}
