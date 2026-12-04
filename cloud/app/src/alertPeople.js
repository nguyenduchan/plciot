/**
 * NGƯỜI NHẬN CẢNH BÁO GỌI / SMS — docs/ALERT-CALL-SMS.md.
 *
 *  - Mỗi tài khoản chỉ khai SỐ CỦA CHÍNH MÌNH (một số), xác nhận bằng mã OTP (ngay hoặc để sau). Số CHƯA xác nhận không bao giờ
 *    được gọi / nhắn cảnh báo.
 *  - Chủ gateway (người quản lý) nhập SỐ + đặt quyền rồi GỬI LỜI MỜI. Số nhập vào chỉ là "địa chỉ" của lời mời: server giữ mã băm
 *    + 3 số cuối, không gọi tới số đó. Chỉ tài khoản đã XÁC NHẬN đúng số ấy mới thấy lời mời và tự đồng ý / từ chối / chặn;
 *    khi đó mới thành người nhận. Chủ không biết số nào đã có tài khoản (luôn chỉ "đã gửi"). Chủ tự thêm mình thì không cần mời.
 *  - Quyền chủ đặt: gọi / SMS, bấm "Đã nhận", tạm tắt cảnh báo. Đồng ý thì gateway vào tài khoản người đó ở chế độ CHỈ XEM (gatewayShares.js); không điều khiển.
 *  - Chặn theo từng gateway: lời mời sau đó của gateway ấy không hiện nữa cho tới khi chính người đó bỏ chặn.
 *  - Số lấy tại LÚC GỬI: rời / chặn / đổi số là có hiệu lực ngay, kể cả với cảnh báo đang chạy.
 */
import crypto from 'node:crypto';

export const MAX_RECIPIENTS = 3;
/** Đổi lời xác nhận ở webapp/alert-settings.js (CONSENT_PHONE / CONSENT_JOIN) thì đổi phiên bản này. */
export const ALERT_CONSENT_VERSION = '2026-12-04f';

const CODE_TTL = 5 * 60_000;
const CODE_TRIES = 5;
const REINVITE_MS = 86_400_000;       // vừa từ chối: lời mời mới của gateway đó chỉ hiện lại sau chừng này
const INVITE_TTL = 30 * 86_400_000;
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
  `);
}

const mask = (p) => `${p.slice(0, 3)}xxxx${p.slice(-3)}`;

/**
 * crypt: { seal, unseal, hmac(label, text), normalizePhone, secretOk() } (alertCalls.js)
 * otp: () => { channel: 'sms'|'voice', send(phone, code, requestId) } | null  — null = máy chủ chưa gửi được mã (xác nhận sau)
 */
export function createAlertPeople(db, { env = process.env, crypt, otp }) {
  const limits = {
    perHour: num(env.ALERT_OTP_PER_PHONE_HOUR, 3), perDay: num(env.ALERT_OTP_PER_PHONE_DAY, 6),
    perUserDay: num(env.ALERT_OTP_PER_USER_DAY, 10), perIpDay: num(env.ALERT_OTP_PER_IP_DAY, 40), total: num(env.ALERT_OTP_PER_DAY, 200),
    invitesDay: num(env.ALERT_INVITES_PER_DAY, 10),
  };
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

  async function sendCode(userId, ip = '', now = Date.now()) {
    const row = phoneRow(userId);
    const phone = phoneOf(row);
    if (!phone) return { error: 'phone_missing', status: 409 };
    if (row.verified_at) return { error: 'already_verified', status: 409 };
    const sender = otp();
    if (!sender) return { error: 'otp_unavailable', status: 503 };
    const ipHash = crypt.hmac('ip', ip);
    const count = (sql, ...a) => db.prepare(`SELECT COUNT(*) AS n FROM alert_otp_sends WHERE ${sql}`).get(...a).n;
    db.prepare('DELETE FROM alert_otp_sends WHERE ts < ?').run(now - 86_400_000);
    if (count('phone_hmac = ? AND ts > ?', row.phone_hmac, now - 60_000)) return { error: 'code_wait', status: 429 };
    if (count('phone_hmac = ? AND ts > ?', row.phone_hmac, now - 3_600_000) >= limits.perHour || count('phone_hmac = ?', row.phone_hmac) >= limits.perDay
      || count('user_id = ?', userId) >= limits.perUserDay || count('ip = ?', ipHash) >= limits.perIpDay) return { error: 'code_limit', status: 429 };
    if (count('1 = 1') >= limits.total) return { error: 'otp_busy', status: 503 };
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    db.prepare('INSERT INTO alert_otp_sends (phone_hmac, user_id, ip, ts) VALUES (?, ?, ?, ?)').run(row.phone_hmac, userId, ipHash, now);
    db.prepare('UPDATE alert_phones SET code_hmac = ?, code_expires = ?, code_tries = 0 WHERE user_id = ?').run(crypt.hmac('code', `${userId}|${row.phone_hmac}|${code}`), now + CODE_TTL, userId);
    const r = await sender.send(phone, code, `av${now}-${row.phone_hmac.slice(0, 16)}`);
    if (r.state === 'rejected') return { error: 'otp_failed', status: 502 };
    return { ok: true, channel: sender.channel, ttlSec: CODE_TTL / 1000 };
  }

  function verify(userId, code, now = Date.now()) {
    const row = phoneRow(userId);
    if (!row?.code_hmac || row.code_expires < now || row.code_tries >= CODE_TRIES) return { error: 'code_expired', status: 401 };
    const given = Buffer.from(crypt.hmac('code', `${userId}|${row.phone_hmac}|${String(code || '').replace(/\D/g, '')}`));
    if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hmac))) {
      db.prepare('UPDATE alert_phones SET code_tries = code_tries + 1 WHERE user_id = ?').run(userId);
      return { error: 'code_wrong', status: 401 };
    }
    markVerified(userId, now);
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

  /* ---------- người quản lý (chủ gateway) mời theo số điện thoại ---------- */
  /** Người đã trả lời (của chủ hiện tại). Không có số, chỉ 3 số cuối mà chính chủ đã nhập khi mời. */
  function list(site, device) {
    const owner = ownerOf(site, device);
    if (!owner) return [];
    return db.prepare(`SELECT m.user_id AS userId, u.username, m.state, m.voice, m.sms, m.can_ack AS ack, m.can_snooze AS snooze, m.tail, p.verified_at AS v FROM alert_members m
      JOIN users u ON u.id = m.user_id AND u.disabled = 0 LEFT JOIN alert_phones p ON p.user_id = m.user_id
      WHERE m.site = ? AND m.device = ? AND m.owner_id = ? ORDER BY m.pos, m.invited_at`).all(site, device, owner)
      .map((r) => ({ userId: r.userId, username: r.username, tail: r.tail || '', state: r.state, voice: Boolean(r.voice), sms: Boolean(r.sms), ack: Boolean(r.ack), snooze: Boolean(r.snooze), verified: Boolean(r.v), self: r.userId === owner }));
  }
  const accepted = (site, device) => list(site, device).filter((m) => m.state === 'accepted');
  /** Lời mời chủ đã gửi, chưa ai trả lời (không cho biết số đó đã có tài khoản hay chưa). */
  function sent(site, device, now = Date.now()) {
    const owner = ownerOf(site, device);
    if (!owner) return [];
    return db.prepare("SELECT id, tail, voice, sms, can_ack AS ack, can_snooze AS snooze, created_at AS at FROM alert_invites WHERE site = ? AND device = ? AND owner_id = ? AND state = 'open' AND created_at > ? ORDER BY id")
      .all(site, device, owner, now - INVITE_TTL).map((r) => ({ ...r, voice: Boolean(r.voice), sms: Boolean(r.sms), ack: Boolean(r.ack), snooze: Boolean(r.snooze) }));
  }

  /** Người được gọi / nhắn NGAY LÚC NÀY: đã đồng ý và đã xác nhận số. */
  const recipients = (site, device) => list(site, device).filter((m) => m.state === 'accepted' && m.verified && (m.voice || m.sms))
    .slice(0, MAX_RECIPIENTS).map((m) => ({ u: m.userId, name: m.username, voice: m.voice, sms: m.voice || m.sms }));

  /** Số để gửi, null = người này không còn được nhận (rời, chặn, đổi số, khoá tài khoản, gateway đổi chủ). */
  function sendPhone(site, device, userId) {
    if (!recipients(site, device).some((r) => r.u === userId)) return null;
    return phoneOf(phoneRow(userId));
  }

  const perms = ({ voice, sms, ack, snooze }) => ({ voice: voice === true ? 1 : 0, sms: voice === true || sms === true ? 1 : 0, ack: ack === false ? 0 : 1, snooze: snooze === true ? 1 : 0 });
  const nextPos = (site, device) => (db.prepare('SELECT MAX(pos) AS p FROM alert_members WHERE site = ? AND device = ?').get(site, device).p || 0) + 1;
  function putMember(site, device, userId, ownerId, state, p, tail, invitedAt, now) {
    db.prepare(`INSERT OR REPLACE INTO alert_members (site, device, user_id, owner_id, state, voice, sms, can_ack, can_snooze, tail, pos, invited_at, responded_at, consent_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(site, device, userId, ownerId, state, p.voice, p.sms, p.ack, p.snooze, tail, nextPos(site, device), invitedAt, now, state === 'accepted' ? ALERT_CONSENT_VERSION : null);
  }
  const full = (site, device, now) => accepted(site, device).length + sent(site, device, now).length >= MAX_RECIPIENTS;

  /**
   * input = { phone, voice, sms, ack, snooze }  → gửi lời mời
   *       | { self: true, ... }                 → chủ tự thêm mình
   *       | { userId, ... }                     → đổi quyền người đã nhận
   * `notify`: tài khoản cần được báo đẩy (chỉ dùng trong server, KHÔNG trả cho chủ).
   */
  function invite(ownerId, site, device, input, now = Date.now()) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const p = perms(input);
    if (!p.voice && !p.sms) return { error: 'no_channel', status: 400 };
    const target = input.self === true ? ownerId : Number.isInteger(input.userId) ? input.userId : null;
    if (target !== null) {
      const old = member(site, device, target);
      if (old?.owner_id === ownerId && old.state === 'accepted') {
        db.prepare('UPDATE alert_members SET voice = ?, sms = ?, can_ack = ?, can_snooze = ? WHERE site = ? AND device = ? AND user_id = ?').run(p.voice, p.sms, p.ack, p.snooze, site, device, target);
        return { ok: true, state: 'accepted' };
      }
      if (target !== ownerId) return { error: 'not_found', status: 404 };
      if (full(site, device, now)) return { error: 'too_many', status: 409 };
      putMember(site, device, ownerId, ownerId, 'accepted', { ...p, ack: 1, snooze: 1 }, phoneOf(phoneRow(ownerId))?.slice(-3) || '', now, now);
      return { ok: true, state: 'accepted' };
    }
    const phone = crypt.normalizePhone(input.phone);
    if (!phone) return { error: 'phone_invalid', status: 400 };
    if (!crypt.secretOk()) return { error: 'alerting_disabled', status: 503 };
    const h = crypt.hmac('own', phone);
    if (phoneRow(ownerId)?.phone_hmac === h) return invite(ownerId, site, device, { ...input, self: true }, now);
    if (db.prepare('SELECT COUNT(*) AS n FROM alert_invites WHERE owner_id = ? AND created_at > ?').get(ownerId, now - 86_400_000).n >= limits.invitesDay) return { error: 'invite_limit', status: 429 };
    const same = db.prepare("SELECT id FROM alert_invites WHERE site = ? AND device = ? AND owner_id = ? AND phone_hmac = ? AND state = 'open' AND created_at > ?").get(site, device, ownerId, h, now - INVITE_TTL);
    if (!same && full(site, device, now)) return { error: 'too_many', status: 409 };
    // mời lại cùng số: thay lời mời cũ (đặt lại quyền), vẫn tính vào hạn mức ngày
    db.prepare("UPDATE alert_invites SET state = 'closed' WHERE site = ? AND device = ? AND phone_hmac = ? AND state = 'open'").run(site, device, h);
    const id = Number(db.prepare(`INSERT INTO alert_invites (site, device, owner_id, phone_hmac, tail, voice, sms, can_ack, can_snooze, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(site, device, ownerId, h, phone.slice(-3), p.voice, p.sms, p.ack, p.snooze, now).lastInsertRowid);
    const who = db.prepare('SELECT a.user_id AS id FROM alert_phones a JOIN users u ON u.id = a.user_id AND u.disabled = 0 WHERE a.phone_hmac = ? AND a.verified_at IS NOT NULL').get(h);
    return { ok: true, state: 'sent', inviteId: id, notify: who && invitations(who.id, now).some((i) => i.inviteId === id) ? who.id : null };
  }

  /** Chủ bỏ một người. Dấu "đã chặn" là của người bị mời nên chủ không xoá được. */
  function remove(ownerId, site, device, userId) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const n = db.prepare("DELETE FROM alert_members WHERE site = ? AND device = ? AND user_id = ? AND owner_id = ? AND state != 'blocked'").run(site, device, userId, ownerId).changes;
    return n ? { ok: true } : { error: 'not_found', status: 404 };
  }

  function cancel(ownerId, site, device, inviteId) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const n = db.prepare("UPDATE alert_invites SET state = 'closed' WHERE id = ? AND site = ? AND device = ? AND owner_id = ? AND state = 'open'").run(inviteId, site, device, ownerId).changes;
    return n ? { ok: true } : { error: 'not_found', status: 404 };
  }

  /** Đưa một người lên trên một bậc trong thứ tự gọi. */
  function moveUp(ownerId, site, device, userId) {
    if (ownerOf(site, device) !== ownerId) return { error: 'forbidden', status: 403 };
    const order = list(site, device).map((m) => m.userId);
    const i = order.indexOf(userId);
    if (i < 0) return { error: 'not_found', status: 404 };
    if (i > 0) [order[i - 1], order[i]] = [order[i], order[i - 1]];
    db.transaction(() => order.forEach((u, pos) => db.prepare('UPDATE alert_members SET pos = ? WHERE site = ? AND device = ? AND user_id = ?').run(pos + 1, site, device, u)))();
    return { ok: true };
  }

  /* ---------- người được mời ---------- */
  /** Lời mời gửi tới số ĐÃ XÁC NHẬN của tài khoản + gateway đang nhận / đã chặn (không gồm gateway của chính mình). */
  function invitations(userId, now = Date.now()) {
    const nameOfUser = (id) => db.prepare('SELECT username FROM users WHERE id = ?').get(id)?.username || '';
    const mine = phoneRow(userId);
    const pending = !mine?.verified_at ? [] : db.prepare("SELECT * FROM alert_invites WHERE phone_hmac = ? AND state = 'open' AND created_at > ? AND owner_id != ? ORDER BY id DESC").all(mine.phone_hmac, now - INVITE_TTL, userId)
      .filter((r) => {
        if (ownerOf(r.site, r.device) !== r.owner_id) return false;
        const m = member(r.site, r.device, userId);
        if (!m) return true;
        if (m.state === 'blocked') return false;
        if (m.owner_id !== r.owner_id) return true;
        return m.state === 'declined' && r.created_at - m.responded_at >= REINVITE_MS;
      })
      .map((r) => ({ inviteId: r.id, site: r.site, device: r.device, state: 'pending', voice: Boolean(r.voice), sms: Boolean(r.sms), ack: Boolean(r.can_ack), snooze: Boolean(r.can_snooze), owner: nameOfUser(r.owner_id) }));
    const joinedOrBlocked = db.prepare("SELECT * FROM alert_members WHERE user_id = ? AND owner_id != ? AND state IN ('accepted','blocked') ORDER BY invited_at DESC").all(userId, userId)
      .filter((r) => r.state === 'blocked' || ownerOf(r.site, r.device) === r.owner_id)
      .map((r) => ({ site: r.site, device: r.device, state: r.state, voice: Boolean(r.voice), sms: Boolean(r.sms), ack: Boolean(r.can_ack), snooze: Boolean(r.can_snooze), owner: nameOfUser(r.owner_id) }));
    return [...pending, ...joinedOrBlocked];
  }

  const FROM = { leave: ['accepted'], block: ['accepted'], unblock: ['blocked'] };
  const TO = { accept: 'accepted', decline: 'declined', leave: 'declined', block: 'blocked' };
  /** Trả lời: lời mời đang chờ (accept | decline | block) hoặc gateway đang nhận / đã chặn (leave | block | unblock). */
  function respond(userId, site, device, action, now = Date.now()) {
    if (!Object.hasOwn(TO, action) && action !== 'unblock') return { error: 'bad_request', status: 400 };
    const invite_ = invitations(userId, now).find((i) => i.inviteId && i.site === site && i.device === device);
    if (invite_ && ['accept', 'decline', 'block'].includes(action)) {
      const row = db.prepare('SELECT * FROM alert_invites WHERE id = ?').get(invite_.inviteId);
      if (action === 'accept' && accepted(site, device).length >= MAX_RECIPIENTS) return { error: 'too_many', status: 409 };
      db.transaction(() => {
        db.prepare("UPDATE alert_invites SET state = 'closed' WHERE site = ? AND device = ? AND phone_hmac = ? AND state = 'open'").run(site, device, row.phone_hmac);
        putMember(site, device, userId, row.owner_id, TO[action], { voice: row.voice, sms: row.sms, ack: row.can_ack, snooze: row.can_snooze }, row.tail, row.created_at, now);
      })();
      return { ok: true, ownerId: row.owner_id };
    }
    const m = member(site, device, userId);
    if (!m || m.owner_id === userId || !FROM[action]?.includes(m.state)) return { error: 'not_found', status: 404 };
    if (action === 'unblock') db.prepare('DELETE FROM alert_members WHERE site = ? AND device = ? AND user_id = ?').run(site, device, userId);
    else db.prepare('UPDATE alert_members SET state = ?, responded_at = ?, consent_version = NULL WHERE site = ? AND device = ? AND user_id = ?').run(TO[action], now, site, device, userId);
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

  /** Gateway đổi chủ / mất chủ: bỏ danh sách cũ, giữ lựa chọn "chặn" của từng người. */
  function purge(now = Date.now()) {
    db.prepare('DELETE FROM alert_invites WHERE created_at < ?').run(now - INVITE_TTL);
    for (const r of db.prepare("SELECT id, site, device, owner_id FROM alert_invites WHERE state = 'open'").all()) {
      if (ownerOf(r.site, r.device) !== r.owner_id) db.prepare('DELETE FROM alert_invites WHERE id = ?').run(r.id);
    }
    for (const r of db.prepare("SELECT DISTINCT site, device, owner_id FROM alert_members WHERE state != 'blocked'").all()) {
      if (ownerOf(r.site, r.device) !== r.owner_id) db.prepare("DELETE FROM alert_members WHERE site = ? AND device = ? AND owner_id = ? AND state != 'blocked'").run(r.site, r.device, r.owner_id);
    }
  }

  return { myPhone, setPhone, sendCode, verify, markVerified, phoneKey, isMyPhone, otpChannel: () => otp()?.channel || null, list, sent, recipients, sendPhone, invite, remove, cancel, moveUp, invitations, respond, rights, joined, purge };
}
