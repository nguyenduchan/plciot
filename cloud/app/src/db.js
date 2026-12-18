import { initSimTables } from './simRelay.js';
import { initNetUsageTables } from './netUsage.js';
import { initBoardQueueTables } from './boardQueue.js';
import { initGatewayDropTables } from './gatewayDrops.js';
import { initGatewayHealthTables } from './gatewayHealth.js';
import { initGatewayPacketTables } from './gatewayPackets.js';
import { initFwHiddenTable } from './fwHidden.js';
import { initGatewayLicenseTable } from './gatewayLicense.js';
import fs from 'fs';
import { initRemoteAdminTables } from './remoteAdmin.js';
import { migrateDeviceLibrary } from './deviceLibrary.js';
import path from 'path';
import Database from 'better-sqlite3';
import { initHistoryTables } from './historyStore.js';
import { initPolicyTables } from './policy.js';
import { initHomePcTable } from './homePc.js';
import { initOpsFlagsTable, loadOpsFlags } from './opsFlags.js';
import { migrateSecurity } from '@plciot/security';
import { ensureMqttIdColumn } from './mqttIds.js';
import { initPushTables } from './webPush.js';
import { initHwBlockTable } from './hwBlock.js';
import { initAlertTables } from './alertCalls.js';
import { initHistoryTierTables } from './historyTiers.js';
import { initBillingTables } from './billing.js';
import { initTagPlanTables } from './tagPlans.js';
import { initEasyLoginTables } from './easyLoginTables.js';

function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  const add = (name, ddl) => {
    if (!cols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
  };
  add('notify_site', "notify_site TEXT NOT NULL DEFAULT 'factory1'");
  add('notify_device', "notify_device TEXT NOT NULL DEFAULT 'plc01'");
  add('mqtt_user', 'mqtt_user TEXT');
  add('mqtt_pass', 'mqtt_pass TEXT');
  // NULL = default plan (3 days); 0 = unlimited; N>=4 = N days. See retention.js
  add('retention_days', 'retention_days INTEGER');
  // Bumped on revoke → every older JWT stops working.
  add('token_version', 'token_version INTEGER NOT NULL DEFAULT 0');
  // Phân quyền: admin | operator | viewer (xem roles.js). Người dùng cũ = operator như trước.
  // Kiểu giải pháp/webapp của user (xem solutions.js). '' = mặc định (DEFAULT_SOLUTION hoặc 'basic').
  add('solution', "solution TEXT NOT NULL DEFAULT ''");
  add('role', "role TEXT NOT NULL DEFAULT 'operator'");
  add('disabled', 'disabled INTEGER NOT NULL DEFAULT 0');
  add('created_by', 'created_by INTEGER');
  // Các nhóm topic được đọc, ví dụ 'telemetry,status'. NULL = tất cả. Xem roles.js
  add('monitor_scopes', 'monitor_scopes TEXT');
  // Chủ site: được mời thành viên, ghép/thu hồi PC. Lần đầu thêm cột: người dùng id nhỏ nhất mỗi site thành chủ.
  const hadOwner = cols.includes('site_owner');
  add('site_owner', 'site_owner INTEGER NOT NULL DEFAULT 0');
  if (!hadOwner) {
    db.exec("UPDATE users SET site_owner = 1 WHERE disabled = 0 AND role IN ('admin','operator') AND id IN (SELECT MIN(id) FROM users WHERE disabled = 0 AND role IN ('admin','operator') GROUP BY notify_site, notify_device)");
  }
  // Multi-tenant platform (docs/PARTNER-INTEGRATION.md)
  add('tenant_id', "tenant_id TEXT NOT NULL DEFAULT 'default'");
  // Gói đăng ký tay (không thanh toán online) — docs/SUBSCRIPTION-OPS.md
  add('sub_plan', 'sub_plan TEXT');
  add('sub_expires_at', 'sub_expires_at INTEGER');
  add('remote_control', 'remote_control INTEGER NOT NULL DEFAULT 1');
}

function migratePlatform(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT 'conveyor-v1',
      api_key_hash TEXT,
      sub_plan TEXT,
      sub_expires_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      mqtt_user TEXT,
      mqtt_pass TEXT,
      topic_ns TEXT NOT NULL DEFAULT 'iot',
      profile TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(tenant_id, site, device)
    );
    CREATE INDEX IF NOT EXISTS idx_devices_mqtt ON devices(mqtt_user);
    CREATE INDEX IF NOT EXISTS idx_devices_tenant ON devices(tenant_id, status);
    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT 'status,alarm',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_tenant ON webhooks(tenant_id, enabled);
  `);
  // Gateway nào đang chạy bản nào (header X-Gateway-Version/-Api khi gateway lấy cấu hình): biết khi nào MỌI gateway đã lên bản mới thì mới được bỏ hành vi tương thích cũ.
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_clients (
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      version TEXT,
      api_level INTEGER,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      PRIMARY KEY (site, device)
    );
  `);
  // v2: gateway báo thời điểm sao lưu gần nhất (X-Gateway-Backup, giây epoch) → admin thấy gateway lâu không sao lưu
  const gcCols = db.prepare('PRAGMA table_info(gateway_clients)').all().map((c) => c.name);
  if (!gcCols.includes('last_backup_at')) db.exec('ALTER TABLE gateway_clients ADD COLUMN last_backup_at INTEGER');
  // v11: board báo địa chỉ trong mạng nội bộ (gói config "lan") → webapp chủ trạm hiện "Mở cài đặt tại chỗ" (gatewayUpdate.recordGatewayLan)
  if (!gcCols.includes('lan')) db.exec('ALTER TABLE gateway_clients ADD COLUMN lan TEXT');
  if (!gcCols.includes('lan_at')) db.exec('ALTER TABLE gateway_clients ADD COLUMN lan_at INTEGER');
  ensureMqttIdColumn(db);   // id MQTT ngẫu nhiên của gateway (topic gw/<mqttId>/<kind>)
  // tenants tạo trước khi có cột gói → ALTER an toàn
  const tcols = db.prepare('PRAGMA table_info(tenants)').all().map((c) => c.name);
  if (!tcols.includes('sub_plan')) db.exec('ALTER TABLE tenants ADD COLUMN sub_plan TEXT');
  if (!tcols.includes('sub_expires_at')) db.exec('ALTER TABLE tenants ADD COLUMN sub_expires_at INTEGER');
}

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'bundles'), { recursive: true });
  const dbPath = path.join(dataDir, 'app.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      folder_path TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '1',
      notify_site TEXT NOT NULL DEFAULT 'factory1',
      notify_device TEXT NOT NULL DEFAULT 'plc01',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_invites (
      id TEXT PRIMARY KEY,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      invited_by INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_site_invites_phone ON site_invites(phone, status);
  `);
  {
    const invCols = db.prepare('PRAGMA table_info(site_invites)').all().map((c) => c.name);
    if (!invCols.includes('invite_token')) {
      db.exec('ALTER TABLE site_invites ADD COLUMN invite_token TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_site_invites_token ON site_invites(invite_token, status)');
    }
  }
  migrate(db);
  migratePlatform(db);
  migrateSecurity(db); // bảng/cột của lõi bảo mật (passkey, phiên điều khiển, thiết bị, trạm…)
  initHistoryTables(db);
  initPolicyTables(db);
  initHomePcTable(db);
  initOpsFlagsTable(db);
  initPushTables(db);
  initHwBlockTable(db);
  initRemoteAdminTables(db);
  migrateDeviceLibrary(db);
  initGatewayLicenseTable(db);
  initAlertTables(db);
  initHistoryTierTables(db);
  initBillingTables(db);
  initTagPlanTables(db);
  initEasyLoginTables(db);
  initSimTables(db);
  initNetUsageTables(db);
  initBoardQueueTables(db);
  initGatewayDropTables(db);
  initGatewayHealthTables(db);
  initGatewayPacketTables(db);
  initFwHiddenTable(db);
  loadOpsFlags(db);
  // Tránh import vòng: seed tenant mặc định bằng SQL thuần
  const def = db.prepare("SELECT id FROM tenants WHERE id = 'default'").get();
  if (!def) {
    db.prepare("INSERT INTO tenants (id, name, profile, created_at) VALUES ('default', 'Default', 'conveyor-v1', ?)")
      .run(Date.now());
  }
  stampSchemaVersion(db);
  return db;
}

/**
 * Số phiên bản schema của DB (PRAGMA user_version). TĂNG 1 mỗi khi thêm migration mới (chỉ THÊM, xem CLAUDE.md).
 * Chỉ để theo dõi + cảnh báo: migration vẫn tự kiểm "đã có chưa" nên chạy lại an toàn; DB mới hơn mã server (vd. lùi code) vẫn chạy được vì mọi thay đổi đều tương thích ngược.
 */
export const DB_SCHEMA_VERSION = 56;   // 56: field_display (nhãn mã trạng thái của một trường, chủ chọn ở Cài đặt thiết bị — fieldDisplay.js) · 55: gateway_packets (nhật ký gói tin cho chủ trạm xem — gatewayPackets.js) · 54: gateway_health_state / _events / _snap / _daily (sức khoẻ board báo khi vượt ngưỡng — gatewayHealth.js) · 53: hw_profiles (mã phần cứng quản trị thêm — hwProfiles.js) · 52: remote_debug_consent (chủ trạm bật debug phần cứng từ xa, có hạn — remoteAdmin.js) · 51: gateway_solutions.hidden (mục giao diện mẫu đã ẩn) · 50: alert_links (mã mời thành viên thay lời mời theo số) · 49: alert_blocked_owners (đã bỏ) · 48: alert_members / alert_invites.can_control, can_alert (quyền thành viên) · 47: alert_user_services (kênh gửi cảnh báo chung theo tài khoản) · 46: alert_limits (ngưỡng cảnh báo chủ tự đặt trên webapp, alertCalls.js) · 45: factory_boards (chứng chỉ xuất xưởng — đã bỏ cùng ngày, giữ số vì DB đã đóng dấu) · 44: sim_check_log (các lần nhà mạng báo data, để hiệu chỉnh số board đo — simRelay.js) · 43: fw_lts (bản firmware ổn định LTS — fwHidden.js) · 42: fw_hidden (phiên bản firmware lỗi bị quản trị ẩn — fwHidden.js) · 41: gateway_scenarios (kịch bản — logicScenarios.js) · 40: board_cfg_ops + board_cfg_snapshots (cài đặt board khi mất kết nối — boardQueue.js) · 39: net_usage (byte qua Ethernet / Wi-Fi / 4G theo ngày — netUsage.js) · 38: gateway_drops.ref (bản ghi board lưu tạm, gửi lại không trùng) · 37: gateway_drops (lý do rớt kết nối board báo khi nối lại — gatewayDrops.js) · 36: sim_result + sim_store (Quản lý 4G, chỉ chuyển tiếp — simRelay.js) · 34: gateway_plans.store_ms/keep_history_until (gói mua vĩnh viễn, tagPlans.js) · 33: gateway_solutions.binds (gắn thiết bị vào giao diện mẫu, gatewaySolution.js) · 32: alert_android.beat_at/silent_at (theo dõi app còn liên lạc) · 31: user_contact (họ tên, địa chỉ người dùng — userContact.js) · 30: gateway_info (chức năng, địa chỉ nơi lắp — gatewayNames.js) · 29: gateway_script_proposals (chủ trạm duyệt script) · 28: logic_scripts + logic_script_versions + gateway_script_applies (script logic, logicScripts.js) · 27: gateway_logic.caps (gateway hỗ trợ cài đặt tự động của chủ trạm) · 26: qr_logins (đăng nhập PC bằng QR + xác nhận trên điện thoại, qrLogin.js) · 25: login_telegram (đăng nhập bằng mã qua Telegram) · 24: alert_events.cleared_at (tắt dòng cảnh báo dưới cảm biến) · 23: alert_android(+_codes) + alert_services.android (app Android riêng) · 22: kênh ntfy (đã gỡ trước khi commit; DB đã nâng có thể còn bảng / cột thừa) · 21: alert_bark + alert_services.bark (kênh đánh thức Bark) · 20: gateway_shares (gateway được chủ chia sẻ cho người đã đồng ý nhận cảnh báo, chỉ xem) · 19: alert_switches + alert_vip + alert_services (bật/tắt dịch vụ cảnh báo, gói VIP) · 18: alert_telegram + alert_telegram_links (bot Telegram của cảnh báo) · 17: alert_phones/alert_members/alert_invites/alert_otp_sends (mỗi tài khoản một số, mời người nhận theo số) · 16: alert_events.urgent · 15: compact_state (lưu thưa dần), bill_points, gateway_plans (gói theo tag), login_identities/login_codes/oauth_states (đăng nhập dễ) · 14: alert_events/jobs/sends/fallback (cảnh báo, alertCalls.js) · 2: gateway_clients.last_backup_at · 3: blocked_hw (khoá thiết bị mất trộm theo mã phần cứng) · 4: hw_reports (chủ báo mất → khoá tạm → admin duyệt) · 5: remote_admin_keys + remote_admin_consent (GatewayAdmin cài đặt từ xa) · 6: gateway_logic + gateway_logic_proposals (chương trình logic, chủ trạm duyệt) · 7: user_devices khoá thêm gateway_device (bảng cũ giữ ở user_devices_v6_old) + gateway_names (tên hiển thị) · 8: nocode_gateways (gateway mua sẵn: ánh xạ payload, nocode.js) · 9: gateway_timers_off (mốc hẹn giờ đang tắt, chỉ lưu server) · 10: device_templates (thư viện thiết bị mẫu RS485 cho cài đặt bằng điện thoại, deviceLibrary.js) · 11: gateway_clients.lan/lan_at (địa chỉ LAN của board) · 12: gateway_licenses (giấy phép theo gateway, gatewayLicense.js) · 13: gateway_licenses.retention_days (thời gian lưu khách chọn)
function stampSchemaVersion(db) {
  const cur = Number(db.pragma('user_version', { simple: true })) || 0;
  if (cur > DB_SCHEMA_VERSION) console.warn(`DB schema v${cur} mới hơn mã server (v${DB_SCHEMA_VERSION}): server chạy bản code cũ hơn DB — vẫn tương thích ngược, nhưng nên deploy lại bản mới.`);
  else if (cur < DB_SCHEMA_VERSION) db.pragma(`user_version = ${DB_SCHEMA_VERSION}`);
}

export function findUserByUsername(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
}

export function findUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

export function upsertUser(db, {
  username, passwordHash, folderPath, version,
  notifySite = 'factory1', notifyDevice = 'plc01',
}) {
  const existing = findUserByUsername(db, username);
  if (existing) {
    db.prepare(`
      UPDATE users
      SET password_hash = ?, folder_path = ?, version = ?,
          notify_site = COALESCE(?, notify_site),
          notify_device = COALESCE(?, notify_device)
      WHERE id = ?
    `).run(
      passwordHash, folderPath, version,
      notifySite, notifyDevice,
      existing.id,
    );
    return findUserById(db, existing.id);
  }
  const info = db.prepare(`
    INSERT INTO users (username, password_hash, folder_path, version, notify_site, notify_device)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    username, passwordHash, folderPath, version,
    notifySite, notifyDevice,
  );
  return findUserById(db, info.lastInsertRowid);
}

export function bumpVersion(db, username, version) {
  db.prepare('UPDATE users SET version = ? WHERE username = ? COLLATE NOCASE')
    .run(version, username);
  return findUserByUsername(db, username);
}

export function findNotifyUsers(db, site, device) {
  return db.prepare(`
    SELECT * FROM users
    WHERE disabled = 0
      AND notify_site = ?
      AND notify_device = ?
  `).all(site, device);
}
