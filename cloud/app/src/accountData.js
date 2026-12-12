/**
 * Quyền chủ thể dữ liệu: xuất hồ sơ + xoá tài khoản (cascade).
 */
import fs from 'fs';
import path from 'path';
import { audit, recoveryCodesRemaining, factorSummary } from '@plciot/security';
import { refreshShares } from './gatewayShares.js';
import { findUserById } from './db.js';
import { wipeDeviceHistory } from './retention.js';
import { gatewaysOfUser } from './mqttIds.js';
import { dropGatewayInfoIfOrphan, gatewayIsOrphan } from './gatewayNames.js';
import { userContact } from './userContact.js';
import {
  rebuildAclFromUsers, reloadMosquitto, setMosquittoPassword, randomMqttPassword,
} from './mqttProvision.js';

const USER_TABLES = [
  'user_contact',
  'user_devices',   // thẻ thiết bị; còn sót thì địa chỉ gateway không bao giờ được xoá (dropGatewayInfoIfOrphan)
  'push_subs',
  'alert_phones',
  'gateway_shares',
  'alert_telegram',
  'alert_telegram_links',
  'alert_bark',
  'alert_android',
  'alert_android_codes',
  'alert_vip',
  'alert_members',
  'alert_otp_sends',
  'recovery_codes',
  'passkeys',
  'app_sessions',
  'control_sessions',
  'device_requests',
  'auth_devices',
  'known_devices',
  'pair_codes',
  'stations',
  'recovery_enrollments',
  'login_attempts',
  'support_messages',
  'support_archive',
  'support_images',
  'support_requests',
  'gateway_logins',   // mã kết nối / yêu cầu đăng ký gateway còn chờ của tài khoản
];

function syncBroker(db) {
  rebuildAclFromUsers(db);
  return reloadMosquitto();
}

/** Xuất dữ liệu cá nhân gắn tài khoản (không gồm bí mật: mật khẩu, TOTP, MQTT pass). */
export function exportAccountData(db, user, { auditLimit = 500 } = {}) {
  const u = findUserById(db, user.id) || user;
  const limit = Math.min(Math.max(Number(auditLimit) || 500, 1), 5000);
  const factors = factorSummary(db, u.id);
  const passkeys = db.prepare(
    'SELECT name, created_at, last_used_at, device_id FROM passkeys WHERE user_id = ? ORDER BY id',
  ).all(u.id);
  const known = db.prepare(
    'SELECT first_seen, last_seen, last_ip FROM known_devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT 50',
  ).all(u.id);
  const stations = db.prepare(
    'SELECT id, name, kind, site, device, created_at, last_seen_at, last_ip FROM stations WHERE user_id = ?',
  ).all(u.id);
  const auditRows = db.prepare(
    'SELECT ts, event, ip, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT ?',
  ).all(u.id, limit);
  const hw = db.prepare(
    'SELECT site, device, label, claimed_at FROM hardware_devices WHERE claimed_by = ?',
  ).all(u.id);

  const alertPhone = db.prepare('SELECT verified_at, consent_at, consent_version FROM alert_phones WHERE user_id = ?').get(u.id);
  const alertGateways = db.prepare('SELECT site, device, state, can_ack, can_snooze, invited_at, responded_at, consent_version FROM alert_members WHERE user_id = ?').all(u.id);

  return {
    ok: true,
    exportedAt: new Date().toISOString(),
    profile: {
      userId: u.id,
      username: u.username,
      ...userContact(db, u.id),
      role: u.role,
      site: u.notify_site,
      device: u.notify_device,
      siteOwner: Boolean(u.site_owner),
      createdAt: u.created_at,
      privacyConsentAt: u.privacy_consent_at || null,
      privacyVersion: u.privacy_version || null,
      retentionDays: u.retention_days,
      subPlan: u.sub_plan || null,
    },
    security: {
      hasPassword: Boolean(u.login_password_hash),
      totpEnabled: Boolean(u.totp_enabled),
      passkeys: factors.passkeys,
      passkeyList: passkeys,
      recoveryCodesRemaining: recoveryCodesRemaining(db, u.id),
      knownDevices: known,
      stations,
    },
    hardware: hw,
    gateways: gatewaysOfUser(db, u).filter((g) => !g.shared).map((g) => ({ site: g.site, device: g.device, name: g.name, purpose: g.purpose || '', address: g.address || '' })),
    alerts: {
      phone: alertPhone ? { stored: true, verifiedAt: alertPhone.verified_at, consentAt: alertPhone.consent_at, consentVersion: alertPhone.consent_version } : null,
      gateways: alertGateways,
      vipUntil: db.prepare('SELECT expires_at AS t FROM alert_vip WHERE user_id = ?').get(u.id)?.t || null,
    },
    audit: auditRows,
  };
}

/**
 * Xoá toàn bộ dữ liệu gắn user (dùng cho self-delete và admin delete).
 * @param {{ wipeHistory?: boolean, removeBundle?: boolean, dataDir?: string, actorId?: number|null, ip?: string, reason?: string }} opts
 */
export function purgeUserAccount(db, userOrId, opts = {}) {
  const u = typeof userOrId === 'object' ? userOrId : findUserById(db, userOrId);
  if (!u) return { error: 'user_not_found', status: 404 };

  const {
    wipeHistory = Boolean(u.site_owner),
    removeBundle = true,
    dataDir,
    actorId = null,
    ip = null,
    reason = 'account_deleted',
  } = opts;

  let historyDeleted = 0;
  if (wipeHistory && u.notify_site && u.notify_device) {
    const others = db.prepare(`
      SELECT COUNT(*) AS n FROM users
      WHERE id != ? AND disabled = 0 AND notify_site = ? AND notify_device = ?
    `).get(u.id, u.notify_site, u.notify_device)?.n || 0;
    if (others === 0) {
      historyDeleted = wipeDeviceHistory(db, u.notify_site, u.notify_device);
    }
  }

  const mine = gatewaysOfUser(db, u).filter((g) => !g.shared);   // lấy trước khi xoá: để xoá địa chỉ gateway không còn ai giữ

  db.transaction(() => {
    for (const table of USER_TABLES) {
      try {
        db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(u.id);
      } catch { /* bảng có thể chưa có */ }
    }
    try {
      db.prepare('UPDATE hardware_devices SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = ?').run(u.id);
    } catch { /* ignore */ }
    try {
      db.prepare("UPDATE site_invites SET status = 'cancelled' WHERE invited_by = ? AND status = 'pending'").run(u.id);
    } catch { /* ignore */ }
    try {
      db.prepare("DELETE FROM alert_members WHERE owner_id = ? AND state != 'blocked'").run(u.id);
      db.prepare('DELETE FROM alert_invites WHERE owner_id = ?').run(u.id);
      db.prepare('DELETE FROM alert_links WHERE owner_id = ? OR claimed_by = ?').run(u.id, u.id);
      db.prepare('DELETE FROM alert_services WHERE owner_id = ?').run(u.id);
      db.prepare('DELETE FROM alert_user_services WHERE user_id = ?').run(u.id);
      for (const t of ['alert_fallback', 'alert_web', 'alert_limits']) db.prepare(`DELETE FROM ${t} WHERE owner_id = ?`).run(u.id);
    } catch { /* ignore */ }
    try {
      db.prepare('DELETE FROM admin_home_pcs WHERE user_id = ?').run(u.id);
    } catch { /* ignore */ }
    try { refreshShares(db); } catch { /* chưa có bảng */ }   // chủ xoá tài khoản: người được chia sẻ mất gateway ngay
    // Ẩn danh nhật ký thay vì xoá hết (có thể cần cho điều tra sự cố trong hạn lưu).
    db.prepare(`
      UPDATE audit_log SET detail = '[redacted]', ip = NULL WHERE user_id = ? AND event NOT IN ('account_purged', 'admin_user_delete')
    `).run(u.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  })();
  for (const g of mine) {
    if (wipeHistory && gatewayIsOrphan(db, g.site, g.device)) historyDeleted += wipeDeviceHistory(db, g.site, g.device);   // lịch sử của gateway không còn ai giữ
    dropGatewayInfoIfOrphan(db, g.site, g.device);
  }

  if (u.mqtt_user) {
    try { setMosquittoPassword(u.mqtt_user, randomMqttPassword()); } catch { /* ignore */ }
  }
  const reload = syncBroker(db);

  if (removeBundle && dataDir && u.folder_path) {
    try {
      const root = path.join(dataDir, 'bundles', u.folder_path);
      fs.rmSync(root, { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  audit(db, reason, {
    userId: actorId,
    ip,
    detail: `purged user ${u.id} ${u.username} history=${historyDeleted}`,
  });

  return { ok: true, purgedUserId: u.id, historyDeleted, reload };
}

export function deleteOwnAccount(db, user, { reauthed, ip, dataDir }) {
  if (reauthed !== true) return { error: 'invalid_credentials', status: 401 };
  if (user.role !== 'admin') db.prepare('DELETE FROM login_identities WHERE user_id = ?').run(user.id);   // đăng nhập Telegram / Google / Facebook (và số điện thoại cũ)
  if (user.role === 'admin') {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get().n;
    if (admins <= 1) return { error: 'last_admin', status: 409 };
  }
  return purgeUserAccount(db, user, {
    wipeHistory: true,
    removeBundle: true,
    dataDir,
    actorId: user.id,
    ip,
    reason: 'account_self_deleted',
  });
}
