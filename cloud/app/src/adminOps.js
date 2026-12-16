/**
 * API vận hành: gói subscribe, thiết bị IoT, thống kê DB.
 * Chỉ admin; ghi cần reauth (caller gắn middleware).
 */
import { cleanSolution, setGatewaySolution, gatewaySolution, allGatewaySolutions, solutionUi, gatewayBinds, solutionSlots, setGatewayBinds, gatewayFields, solutionPositions, solutionChoices } from './gatewaySolution.js';
import { pushToUser, appLink } from './webPush.js';
import { isKnownSolution, solutionMeta } from './solutions.js';

/** Thường hoá + bỏ dấu tiếng Việt (đ→d) để tìm kiếm không phân biệt dấu. */
export const foldVi = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
import { buildLicenseFile } from './gatewayKinds.js';
import { publicUser, listSolutions } from './adminUsers.js';
import { allUserContacts } from './userContact.js';
import { syncBundles } from './bundleSync.js';
import { ROLES, MONITOR_SCOPES } from './roles.js';
import { findUserById } from './db.js';
import {
  listPlans, grantPlan, setRemoteControl, grantTenantPlan, subscriptionInfo, PLAN_CATALOG, resolvePlanId,
} from './entitlements.js';
import {
  listTenants, getTenant, createTenant, rotateTenantKey, provisionDevice,
  listDevices, revokeDevice, publicTenant,
} from './tenants.js';
import { historyStats, queryLastTelemetry, queryLastEvent } from './historyStore.js';
import { contractInfo } from './contract.js';
import {
  audit, clientIp,
  listHardwareDevices, provisionHardwareDevice, getHardwareDeviceQr,
  reissueHardwareDeviceQr, updateHardwareDeviceMeta, deleteHardwareDevice,
  issueActivationCode, deriveDeviceKey, releaseGatewayHardware,
} from '@plciot/security';
import { attachGatewayBundle, bumpConfigRev, ensureMqttForHardware } from './gatewayEnroll.js';
import { previewFromQr } from './userDevices.js';
import { retentionInfo } from './retention.js';
import { capacityStatus } from './capacity.js';
import { revokeDeviceBinding } from './sites.js';
import { notifyGateway } from './gatewayNotify.js';
import { listHwBlocks, blockHw, unblockHw, listReports, decideReport } from './hwBlock.js';
import {
  listBlocks, createBlock, disableBlock, hardBlockDevice,
  listPolicyEvents, policyConfigPublic, peekRejectStats,
} from './policy.js';
import { requireAdminNetwork } from './adminGate.js';
import { mountWebPath } from './webPath.js';
import { webSnapshot } from './webWatch.js';
import { healthSnapshot } from './pathHealth.js';
import { homePcStatus, trustHomePc, revokeHomePc, deviceIdFromReq } from './homePc.js';
import { listOpsFlags, setOpsFlag, clearOpsFlag, isOpsOpen } from './opsFlags.js';
import { runDeploy, deployStatusFull } from './deploySync.js';

const SECURITY_EVENTS = [
  'login_ok', 'passkey_login_fail', 'passkey_fail', 'totp_fail', 'otp_fail',
  'control_denied', 'control_cmd', 'rate_limited',
  'policy_hard_block', 'gateway_lost_report', 'gateway_lost_cancel', 'gateway_lost_decision', 'hardware_hw_block', 'hardware_hw_unblock', 'policy_block_create', 'policy_block_disable',
  'ops_flag_enable', 'ops_flag_disable', 'ops_flag_reset',
  'admin_plan_grant', 'device_revoked', 'logout_all',
  'recovery_start', 'phone_change_unauthorised', 'pair_fail',
];

const ATTACK_HINT = [
  'passkey_login_fail', 'passkey_fail', 'totp_fail', 'otp_fail',
  'control_denied', 'pair_fail', 'phone_change_unauthorised',
  'rate_limited',
];

function enrichedUser(u) {
  return {
    ...publicUser(u),
    tenantId: u.tenant_id || 'default',
    mqttUser: u.mqtt_user || null,
    subscription: subscriptionInfo(u),
    ...retentionInfo(u),
  };
}

export function mountAdminOps(app, {
  db, requireAuth, requireAdmin, reauth, adminWrite,
  dataDir, shellDir,
}) {
  const gate = [requireAuth, requireAdmin];
  /** Ghi nhạy cảm (kích hoạt gói…): Passkey + giới hạn mạng admin */
  const writeGate = [...gate, requireAdminNetwork, adminWrite, reauth];
  mountWebPath(app, { gate, writeGate, db, audit, clientIp, metrics: webSnapshot, health: healthSnapshot });   // đổi đường vào webapp: trực tiếp VPS / Cloudflare
  const deployPaths = {
    dataDir: dataDir || process.env.DATA_DIR || './data',
    shellDir: shellDir || process.env.SHELL_DIR || './shell',
  };

  /** Cảnh báo năng lực (CPU/RAM/SSD) khi thêm gateway; chỉ kèm vào phản hồi, không chặn. */
  const withCapacity = (r, extra = 1) => {
    if (r?.error) return r;
    const c = capacityStatus(db, deployPaths.dataDir, { extraGateways: extra });
    if (c.warnings.length) { console.warn('capacity warning:', c.warnings.join(' | ')); return { ...r, capacityWarnings: c.warnings }; }
    return r;
  };
  app.get('/api/admin/capacity', ...gate, (_req, res) => res.json(capacityStatus(db, deployPaths.dataDir)));
  setInterval(() => {
    try { const c = capacityStatus(db, deployPaths.dataDir); if (c.warnings.length) console.warn('capacity warning (định kỳ):', c.warnings.join(' | ')); } catch (e) { console.error('capacity check', e.message); }
  }, 3600_000).unref?.();

  app.get('/api/admin/ops/overview', ...gate, (_req, res) => {
    const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
    const activeUsers = db.prepare('SELECT COUNT(*) n FROM users WHERE disabled = 0').get().n;
    const devices = db.prepare("SELECT COUNT(*) n FROM devices WHERE status = 'active'").get().n;
    const tenants = db.prepare('SELECT COUNT(*) n FROM tenants').get().n;
    const expired = db.prepare(`
      SELECT COUNT(*) n FROM users
      WHERE sub_expires_at IS NOT NULL AND sub_expires_at <= ?
    `).get(Date.now()).n;
    const hist = historyStats(db);
    res.json({
      users, activeUsers, devices, tenants, expiredPlans: expired,
      history: hist,
      plans: listPlans(),
      contract: contractInfo(),
      ingest: {
        requireKnown: String(process.env.INGEST_REQUIRE_KNOWN || 'true'),
        requireActiveSub: String(process.env.INGEST_REQUIRE_ACTIVE_SUB || 'true'),
      },
      flags: listOpsFlags(db),
    });
  });

  /* ---- Monitor server + tấn công + kill switches ---- */
  app.get('/api/admin/ops/monitor', ...gate, (_req, res) => {
    const now = Date.now();
    const day = now - 24 * 3600_000;
    const hour = now - 3600_000;
    const mem = process.memoryUsage();
    const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
    const activeUsers = db.prepare('SELECT COUNT(*) n FROM users WHERE disabled = 0').get().n;
    const disabledUsers = db.prepare('SELECT COUNT(*) n FROM users WHERE disabled = 1').get().n;
    const devices = db.prepare("SELECT COUNT(*) n FROM devices WHERE status = 'active'").get().n;
    const blockedDev = db.prepare("SELECT COUNT(*) n FROM devices WHERE status = 'blocked'").get().n;
    const tenants = db.prepare('SELECT COUNT(*) n FROM tenants').get().n;
    const blocks = db.prepare('SELECT COUNT(*) n FROM policy_blocks WHERE enabled = 1').get().n;
    const denies24h = db.prepare('SELECT COUNT(*) n FROM policy_events WHERE action = ? AND ts >= ?')
      .get('deny', day).n;
    const denies1h = db.prepare('SELECT COUNT(*) n FROM policy_events WHERE action = ? AND ts >= ?')
      .get('deny', hour).n;
    const attackEvents = ATTACK_HINT;
    const placeholders = attackEvents.map(() => '?').join(',');
    const fails24h = db.prepare(
      `SELECT COUNT(*) n FROM audit_log WHERE ts >= ? AND event IN (${placeholders})`,
    ).get(day, ...attackEvents).n;
    const byAudit = db.prepare(`
      SELECT event, COUNT(*) AS n FROM audit_log
      WHERE ts >= ? AND event IN (${SECURITY_EVENTS.map(() => '?').join(',')})
      GROUP BY event ORDER BY n DESC LIMIT 20
    `).all(day, ...SECURITY_EVENTS);
    const byDenyReason = db.prepare(`
      SELECT reason, COUNT(*) AS n FROM policy_events
      WHERE action = 'deny' AND ts >= ?
      GROUP BY reason ORDER BY n DESC LIMIT 15
    `).all(day);
    const topIps = db.prepare(`
      SELECT ip, COUNT(*) AS n FROM audit_log
      WHERE ts >= ? AND event IN (${placeholders}) AND ip IS NOT NULL AND ip != ''
      GROUP BY ip ORDER BY n DESC LIMIT 10
    `).all(day, ...attackEvents);
    const recentAudit = db.prepare(`
      SELECT ts, user_id AS userId, event, ip, detail FROM audit_log
      WHERE ts >= ?
      ORDER BY ts DESC LIMIT 60
    `).all(day);
    const recentDenies = listPolicyEvents(db, { limit: 40 });
    res.json({
      server: {
        ok: true,
        uptimeSec: Math.floor(process.uptime()),
        pid: process.pid,
        node: process.version,
        memoryMb: {
          rss: Math.round(mem.rss / 1048576),
          heap: Math.round(mem.heapUsed / 1048576),
        },
        startedAt: now - Math.floor(process.uptime() * 1000),
      },
      counts: {
        users, activeUsers, disabledUsers, devices, blockedDevices: blockedDev,
        tenants, activeBlocks: blocks, denies24h, denies1h, securityFails24h: fails24h,
      },
      flags: listOpsFlags(db),
      live: {
        ingestOpen: isOpsOpen('mqtt_ingest_open'),
        rejectWindow: peekRejectStats(),
      },
      security: {
        byEvent: byAudit,
        byDenyReason,
        topIps,
        recentAudit,
        recentDenies,
      },
      config: {
        registrationEnv: String(process.env.REGISTRATION_OPEN || 'true'),
        subscribeAutoGrant: String(process.env.SUBSCRIBE_AUTO_GRANT || 'false'),
        ingestRequireKnown: String(process.env.INGEST_REQUIRE_KNOWN || 'true'),
        rateLimitApi: String(process.env.RATE_LIMIT_API || 120),
      },
    });
  });

  app.get('/api/admin/ops/flags', ...gate, (_req, res) => {
    res.json({ flags: listOpsFlags(db) });
  });

  app.patch('/api/admin/ops/flags/:key', ...writeGate, (req, res) => {
    const key = req.params.key;
    const body = req.body || {};
    if (body.reset === true) {
      const r = clearOpsFlag(db, key, { userId: req.user.id, ip: clientIp(req) });
      if (r.error) return res.status(r.status || 400).json(r);
      return res.json(r);
    }
    if (typeof body.open !== 'boolean') {
      return res.status(400).json({ error: 'open_required' });
    }
    const r = setOpsFlag(db, key, body.open, { userId: req.user.id, ip: clientIp(req) });
    if (r.error) return res.status(r.status || 400).json(r);
    res.json(r);
  });

  app.get('/api/admin/ops/users', ...gate, (_req, res) => {
    const rows = db.prepare('SELECT * FROM users ORDER BY id').all().map(enrichedUser);
    res.json({ users: rows, plans: listPlans() });
  });

  app.post('/api/admin/ops/users/:id/plan', ...writeGate, (req, res) => {
    const u = findUserById(db, Number(req.params.id));
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const { plan, expiresAt, remoteControl } = req.body || {};
    if (plan) {
      const r = grantPlan(db, u.id, plan, { expiresAt: expiresAt || 'never' });
      if (r.error) return res.status(r.status || 400).json(r);
      audit(db, 'admin_plan_grant', {
        userId: req.user.id, ip: clientIp(req), detail: `${u.id} ${plan} ${expiresAt || 'never'}`,
      });
    }
    if (remoteControl === true || remoteControl === false) {
      setRemoteControl(db, u.id, remoteControl);
      audit(db, 'admin_remote_control', {
        userId: req.user.id, ip: clientIp(req), detail: `${u.id} ${remoteControl}`,
      });
    }
    res.json({ ok: true, user: enrichedUser(findUserById(db, u.id)) });
  });

  app.get('/api/admin/ops/tenants', ...gate, (_req, res) => {
    res.json({
      tenants: listTenants(db).map((t) => {
        const full = getTenant(db, t.id);
        return {
          ...t,
          ...publicTenant(full),
          subPlan: full?.sub_plan || null,
          subExpiresAt: full?.sub_expires_at || null,
        };
      }),
      plans: listPlans(),
    });
  });

  app.post('/api/admin/ops/tenants', ...writeGate, (req, res) => {
    const r = createTenant(db, req.body || {});
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'tenant_created', { userId: req.user.id, ip: clientIp(req), detail: r.tenant.id });
    res.json(r);
  });

  app.post('/api/admin/ops/tenants/:id/plan', ...writeGate, (req, res) => {
    const { expiresAt } = req.body || {};
    const plan = resolvePlanId((req.body || {}).plan);   // nhận mã khách (DK30) hoặc id nội bộ
    if (!plan) return res.status(400).json({ error: 'unknown_plan' });
    const r = grantTenantPlan(db, req.params.id, plan, { expiresAt: expiresAt || 'never' });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'tenant_subscription_grant', {
      userId: req.user.id, ip: clientIp(req), detail: `${req.params.id} ${plan}`,
    });
    res.json({ ok: true, tenant: publicTenant(getTenant(db, req.params.id)) });
  });

  app.post('/api/admin/ops/tenants/:id/rotate-key', ...writeGate, (req, res) => {
    const r = rotateTenantKey(db, req.params.id);
    if (r.error) return res.status(r.status || 400).json(r);
    res.json(r);
  });

  app.get('/api/admin/ops/devices', ...gate, (req, res) => {
    const tenantId = req.query.tenant;
    let devices = [];
    if (tenantId) {
      devices = listDevices(db, tenantId);
    } else {
      devices = db.prepare(`
        SELECT id, tenant_id AS tenantId, site, device, mqtt_user AS mqttUser,
               mqtt_id AS mqttId, profile, status, created_at AS createdAt, updated_at AS updatedAt
        FROM devices ORDER BY tenant_id, site, device
      `).all();
    }
    const enriched = devices.map((d) => {
      const last = queryLastTelemetry(db, { site: d.site, device: d.device });
      const st = queryLastEvent(db, { site: d.site, device: d.device, kind: 'status' });
      return {
        ...d,
        lastTelemetryAt: last?.t || null,
        lastStatus: st?.payload || null,
        onlineHint: last && (Date.now() - last.t < 15_000),
      };
    });
    res.json({ devices: enriched });
  });

  app.post('/api/admin/ops/devices', ...writeGate, (req, res) => {
    const { tenantId, site, device, profile, ns, rotate } = req.body || {};
    if (!tenantId) return res.status(400).json({ error: 'tenant_required' });
    const r = provisionDevice(db, tenantId, { site, device, profile, ns }, {
      rotate: Boolean(rotate), actor: `admin:${req.user.id}`,
    });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'device_provisioned', {
      userId: req.user.id, ip: clientIp(req),
      detail: `${tenantId}/${site}/${device}`,
    });
    res.json(r);
  });

  app.delete('/api/admin/ops/devices/:tenant/:site/:device', ...writeGate, (req, res) => {
    const r = revokeDevice(db, req.params.tenant, req.params.site, req.params.device);
    if (r.error) return res.status(r.status || 400).json(r);
    res.json(r);
  });

  /* ---- PC nhà ---- */
  app.get('/api/admin/ops/home-pc', ...gate, (req, res) => {
    res.json(homePcStatus(db, req));
  });

  app.post('/api/admin/ops/home-pc/trust', ...gate, adminWrite, reauth, (req, res) => {
    // Lần đầu đánh dấu: Passkey + chữ ký khoá ECDSA của trình duyệt (không giả bằng copy UUID)
    const deviceId = deviceIdFromReq(req) || req.body?.deviceId;
    const r = trustHomePc(db, req.user.id, {
      deviceId,
      label: req.body?.label || 'PC nhà',
      ip: clientIp(req),
      publicKey: req.body?.publicKey,
      deviceProof: req.body?.deviceProof,
      action: '/api/admin/ops/home-pc/trust',
    });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'admin_home_pc_trust', {
      userId: req.user.id, ip: clientIp(req), detail: deviceId,
    });
    res.json(r);
  });

  app.delete('/api/admin/ops/home-pc/:deviceId', ...gate, adminWrite, reauth, (req, res) => {
    const r = revokeHomePc(db, req.user.id, req.params.deviceId);
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'admin_home_pc_revoke', {
      userId: req.user.id, ip: clientIp(req), detail: req.params.deviceId,
    });
    res.json(r);
  });

  /* ---- Policy / chặn gói tin ---- */
  app.get('/api/admin/ops/policy', ...gate, (_req, res) => {
    res.json({
      config: policyConfigPublic(),
      blocks: listBlocks(db, { includeDisabled: false }),
      recentDenies: listPolicyEvents(db, { limit: 80 }),
    });
  });

  app.post('/api/admin/ops/policy/blocks', ...writeGate, (req, res) => {
    const b = req.body || {};
    const expiresAt = b.expiresAt && b.expiresAt !== 'never'
      ? (typeof b.expiresAt === 'number' ? b.expiresAt : Date.parse(b.expiresAt))
      : null;
    if (b.hard && b.scope === 'device') {
      const r = hardBlockDevice(db, {
        tenantId: b.tenantId, site: b.site, device: b.device,
        reason: b.reason || 'manual_hard_block',
        createdBy: `admin:${req.user.id}`,
      });
      if (r.error) return res.status(r.status || 400).json(r);
      audit(db, 'policy_hard_block', {
        userId: req.user.id, ip: clientIp(req), detail: `${b.site}/${b.device}`,
      });
      return res.json(r);
    }
    const r = createBlock(db, {
      scope: b.scope,
      tenantId: b.tenantId || null,
      site: b.site || null,
      device: b.device || null,
      topicPrefix: b.topicPrefix || null,
      reason: b.reason || 'manual',
      mode: 'manual',
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      createdBy: `admin:${req.user.id}`,
    });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'policy_block_create', {
      userId: req.user.id, ip: clientIp(req), detail: `${b.scope} ${r.block.id}`,
    });
    res.json(r);
  });

  app.delete('/api/admin/ops/policy/blocks/:id', ...writeGate, (req, res) => {
    const r = disableBlock(db, req.params.id);
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'policy_block_disable', {
      userId: req.user.id, ip: clientIp(req), detail: req.params.id,
    });
    res.json(r);
  });

  app.get('/api/admin/ops/deploy', ...gate, async (_req, res) => {
    try {
      res.json(await deployStatusFull(deployPaths));
    } catch (e) {
      res.status(500).json({ error: 'deploy_status_failed', detail: e.message });
    }
  });

  app.post('/api/admin/ops/deploy', ...writeGate, async (req, res) => {
    const mode = req.body?.mode === 'full' ? 'full' : 'webapp';
    const r = await runDeploy(db, deployPaths, { mode, userId: req.user.id });
    if (r.error) {
      audit(db, 'deploy_failed', {
        userId: req.user.id, ip: clientIp(req), detail: `${mode} ${r.detail || r.error}`,
      });
      return res.status(r.status || 400).json(r);
    }
    audit(db, 'deploy_ok', {
      userId: req.user.id, ip: clientIp(req),
      detail: `${mode} ${r.after?.head || ''} bundles=${r.bundlesUpdated}`,
    });
    res.json(r);
  });

  app.get('/api/admin/ops/db', ...gate, (_req, res) => {
    const hist = historyStats(db);
    const byKind = db.prepare(`
      SELECT kind, COUNT(*) AS n, MAX(ts) AS lastTs FROM mqtt_events GROUP BY kind
    `).all();
    const topDevices = db.prepare(`
      SELECT site, device, COUNT(*) AS n, MAX(ts) AS lastTs
      FROM mqtt_events GROUP BY site, device ORDER BY lastTs DESC LIMIT 30
    `).all();
    const tables = ['users', 'tenants', 'devices', 'mqtt_events', 'webhooks', 'site_invites', 'hardware_devices']
      .map((name) => {
        try {
          return { name, rows: db.prepare(`SELECT COUNT(*) n FROM ${name}`).get().n };
        } catch {
          return { name, rows: null };
        }
      });
    res.json({ history: hist, byKind, topDevices, tables });
  });

  /** Admin quét/dán QR tem bất kỳ để xem giao diện (chỉ đọc): không gắn thiết bị, không thành chủ gateway. */
  app.post('/api/admin/qr-preview', ...gate, (req, res) => {
    const r = previewFromQr(db, { qr: req.body?.qr, ip: clientIp(req), adminId: req.user.id });
    res.status(r.error ? r.status || 400 : 200).json(r);
  });

  // Ghép cặp bằng mã admin đã bỏ: gateway tự đăng ký bằng tài khoản người dùng (gatewayLogin.js); admin xem/xoá gateway ở mục thiết bị cứng bên dưới.

  /* ---------- Thiết bị cứng (QR claim): chỉ device đã add mới được user quét ---------- */
  const sendHw = (res, r) => (r?.error ? res.status(r.status || 400).json(r) : res.json(r));

  /** Field gateway PHẢI có theo spec giải pháp: mã chỉ số → tên field thật (metrics[].keys) kèm nhãn; "key:xxx" = field xxx. */
  const requiredFields = (spec) => (spec?.required || []).map((r) => {
    if (String(r).startsWith('key:')) { const k = String(r).slice(4); return { label: k, fields: [k] }; }
    const m = (spec.metrics || []).find((x) => x.id === r);
    const fields = (m?.keys || [r]).map((k) => (Array.isArray(k) ? k[0] : k));
    return { label: m?.label || r, fields };
  });
  /** Giải pháp gửi lên phải có trong ô chọn (basic/rỗng = cơ bản); sai → để PATCH báo invalid_solution. */
  const solutionParam = (v) => { const c = cleanSolution(v); return c === null || (c && !isKnownSolution(deployPaths.shellDir, c, 'any')) ? '!' : c; };
  /**
   * Tìm kiếm chung người dùng + gateway cho admin: mỗi từ khoá phải khớp (không phân biệt hoa/thường, không dấu cách thừa) với MỘT trong nhiều trường
   * của đối tượng; kết quả trả ĐẦY ĐỦ các thông tin admin sửa được (trang admin hiện thành biểu mẫu sửa tại chỗ). Cố ý KHÔNG trả / không cho sửa
   * thông tin đăng nhập (tên đăng nhập, mật khẩu, passkey, TOTP, mã khôi phục, phiên). Sửa dùng các API sẵn có:
   *   PATCH /api/admin/users/:id (vai trò, phạm vi, giải pháp, site/thiết bị, khoá), POST /api/admin/ops/users/:id/plan (gói, hạn, điều khiển từ xa),
   *   PATCH /api/admin/hardware/:site/:device (tên, ghi chú, profile, giải pháp).
   */
  // so khớp KHÔNG phân biệt dấu tiếng Việt: gõ "bon nuoc" vẫn thấy "Bồn nước"
  const norm = foldVi;
  const matchAll = (hay, q) => { const h = norm(hay); return q.split(/\s+/).filter(Boolean).every((t) => h.includes(norm(t))); };
  app.get('/api/admin/search', ...gate, (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 120);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const solTitle = new Map([...listSolutions(deployPaths.shellDir, 'webapp'), ...listSolutions(deployPaths.shellDir, 'gateway')].map((x) => [x.id, x.title]));
    const gsol = allGatewaySolutions(db);
    const smeta = solutionMeta(deployPaths.shellDir);
    const hardware = listHardwareDevices(db);
    const mqttOf = db.prepare('SELECT mqtt_id, status FROM devices WHERE site = ? AND device = ? ORDER BY id DESC LIMIT 1');
    const cfgOf = db.prepare('SELECT rev, devices, updated_at FROM gateway_configs WHERE site = ? AND device = ?');
    const myGw = (uid) => {
      const seen = new Map();
      try { for (const r of db.prepare('SELECT DISTINCT site, gateway_device AS device FROM user_devices WHERE user_id = ?').all(uid)) seen.set(`${r.site}/${r.device}`, { site: r.site, device: r.device, label: '' }); } catch { /* chưa có bảng */ }
      for (const h of hardware) if (h.claimedBy === uid) seen.set(`${h.site}/${h.device}`, { site: h.site, device: h.device, label: h.label || '' });
      return [...seen.values()];
    };
    const widgetsOf = db.prepare('SELECT COUNT(*) n FROM user_devices WHERE user_id = ?');
    // Admin không nhớ được mã / tên gateway: tìm được theo mọi thứ đã khai — họ tên, địa chỉ người dùng; tên, chức năng, địa chỉ nơi lắp; ghi chú, tên thẻ thiết bị
    const contacts = allUserContacts(db);
    const rowsOf = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
    const key = (site, device) => `${site}/${device}`;
    const gwNames = new Map(rowsOf('SELECT site, device, name FROM gateway_names').map((r) => [key(r.site, r.device), r.name]));
    const gwInfos = new Map(rowsOf('SELECT site, device, purpose, address FROM gateway_info').map((r) => [key(r.site, r.device), r]));
    const gwAbout = (site, device) => { const i = gwInfos.get(key(site, device)); return { name: gwNames.get(key(site, device)) || '', purpose: i?.purpose || '', address: i?.address || '' }; };
    const cardTitles = new Map();   // site/device → tên thẻ người dùng đặt cho thiết bị con
    for (const r of rowsOf('SELECT site, gateway_device AS device, title FROM user_devices WHERE title IS NOT NULL')) {
      const k = key(r.site, r.device);
      if (!cardTitles.has(k)) cardTitles.set(k, new Set());
      cardTitles.get(k).add(r.title);
    }
    const adminNotes = new Map(rowsOf('SELECT * FROM users').map((r) => [r.id, r.admin_note || '']));
    const shared = new Set(rowsOf('SELECT user_id, site, device FROM gateway_shares').map((r) => `${r.user_id}:${key(r.site, r.device)}`));
    const owners = new Map();   // site/device → người giữ gateway (không tính người chỉ được chia sẻ)

    let users = db.prepare('SELECT * FROM users WHERE setup_complete != 0 ORDER BY id DESC').all().map((u) => {
      const e = enrichedUser(u);
      let widgets = 0; try { widgets = widgetsOf.get(u.id).n; } catch { /* chưa có bảng */ }
      return {
        id: e.id, username: e.username, role: e.role, scopes: e.scopes, site: e.site, device: e.device, disabled: e.disabled,
        solution: '', solutionTitle: (() => { const t = [...new Set(myGw(u.id).map((g) => solTitle.get(gsol.get(`${g.site}/${g.device}`) || '') || 'Cơ bản'))]; return t.join(' · ') || 'Cơ bản'; })(),   // loại webapp theo GATEWAY của user
        createdAt: e.createdAt, tenantId: e.tenantId,
        plan: { id: e.subscription.plan, label: e.subscription.planLabel, expiresAt: e.subscription.expiresAt, remoteControl: e.subscription.remoteControl, active: e.subscription.active, widgetLimit: e.subscription.widgetLimit },
        gateways: myGw(u.id).map((g) => ({ ...g, ...gwAbout(g.site, g.device) })), widgets,
        ...(contacts.get(u.id) || { fullName: '', address: '' }),
      };
    });
    for (const u of users) {
      for (const g of u.gateways) {
        const k = key(g.site, g.device);
        if (shared.has(`${u.id}:${k}`)) continue;
        if (!owners.has(k)) owners.set(k, []);
        owners.get(k).push(u);
      }
    }
    let gateways = hardware.map((d) => {
      let mq = null; let cf = null;
      try { mq = mqttOf.get(d.site, d.device); } catch { /* bảng devices chưa có */ }
      try { cf = cfgOf.get(d.site, d.device); } catch { /* chưa có setting */ }
      let children = [];
      try { children = (cf ? JSON.parse(cf.devices) : []).map((c) => ({ id: c.id, name: c.name || '', fields: (c.fields || []).length })); } catch { /* bỏ qua */ }
      const sol = gsol.get(`${d.site}/${d.device}`) || '';
      const sm = smeta.get(sol || 'basic');
      const own = owners.get(key(d.site, d.device)) || [];
      const owner = own.find((u) => u.username === d.claimedUsername) || own[0];
      return {
        site: d.site, device: d.device, label: d.label || '', note: d.note || '', profile: d.profile || '',
        ...gwAbout(d.site, d.device), ownerFullName: owner?.fullName || '', ownerAddress: owner?.address || '',
        solution: sol, solutionTitle: solTitle.get(sol) || (sol || 'Cơ bản'), solutionIcon: sm?.icon || '', solutionColor: sm?.themeColor || '',
        claimed: d.claimed, claimedUsername: d.claimedUsername || '', activated: d.activated, activatedHw: d.activatedHw || '', createdAt: d.createdAt,
        mqttId: mq?.mqtt_id || '', mqttStatus: mq?.status || '',
        config: cf ? { rev: cf.rev, updatedAt: cf.updated_at, devices: children.length, fields: children.reduce((n, c) => n + c.fields, 0) } : null, children,
      };
    });
    const totals = { users: users.length, gateways: gateways.length };
    if (q) {
      const byId = new Map(gateways.map((g) => [key(g.site, g.device), g]));
      const gwWords = (g) => {
        const k = key(g.site, g.device); const full = byId.get(k); const about = gwAbout(g.site, g.device);
        return [g.site, g.device, k, about.name, about.purpose, about.address, ...(cardTitles.get(k) || []),
          ...(full ? [full.label, full.note, full.profile, full.activatedHw, full.mqttId, ...full.children.flatMap((c) => [c.id, c.name])] : [g.label])];
      };
      users = users.filter((u) => matchAll([u.id, u.username, u.fullName, u.address, adminNotes.get(u.id), u.role, u.site, u.device, u.solution, u.solutionTitle, u.plan.id, u.plan.label, u.tenantId,
        u.disabled ? 'khoá đã khoá disabled' : 'hoạt động', ...u.gateways.flatMap(gwWords)].join(' '), q));
      gateways = gateways.filter((g) => matchAll([...gwWords(g), g.claimedUsername, g.solution, g.solutionTitle, g.claimed ? 'đã gắn' : 'chưa gắn',
        ...(owners.get(key(g.site, g.device)) || []).flatMap((u) => [u.username, u.fullName, u.address, adminNotes.get(u.id)])].join(' '), q));
    }
    const profiles = [...new Set(hardware.map((d) => d.profile).filter(Boolean))].sort();
    res.json({
      q, totals, users: users.slice(0, limit), gateways: gateways.slice(0, limit), moreUsers: Math.max(0, users.length - limit), moreGateways: Math.max(0, gateways.length - limit),
      options: { roles: ROLES, scopes: MONITOR_SCOPES, plans: listPlans().map((p) => ({ id: p.id, label: p.title, code: p.code })), solutions: listSolutions(deployPaths.shellDir, 'webapp'), gatewaySolutions: listSolutions(deployPaths.shellDir, 'any'), profiles },
    });
  });

  app.get('/api/admin/hardware', ...gate, (req, res) => {
    const configured = Boolean(process.env.CLAIM_ROOT_PUBLIC_KEY && process.env.CLAIM_ROOT_PRIVATE_KEY);
    // Gắn ID MQTT (do server cấp) + setting gateway đã khai vào từng tem: một dòng = ID máy (hw) ↔ ID MQTT ↔ site/device ↔ setting
    const mqttOf = db.prepare("SELECT mqtt_id, status FROM devices WHERE site = ? AND device = ? ORDER BY id DESC LIMIT 1");
    const cfgOf = db.prepare('SELECT rev, devices, updated_at FROM gateway_configs WHERE site = ? AND device = ?');
    // ?q=&limit=&offset= : lọc + phân trang (khi số gateway lớn, chỉ làm giàu thông tin cho trang đang xem). Không có limit = trả tất cả như cũ.
    const all = listHardwareDevices(db);
    const q = foldVi(String(req.query.q || '').trim());
    let rows = all;
    if (q) rows = all.filter((d) => [d.label, d.site, d.device, d.profile, d.note, d.claimedUsername, d.activatedHw].some((v) => foldVi(v).includes(q)));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 0)) || null;
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const total = rows.length;
    if (limit) rows = rows.slice(offset, offset + limit);
    const gsol = allGatewaySolutions(db);
    const smeta = solutionMeta(deployPaths.shellDir);   // trước đây thiếu: tab Gateway luôn hiện "Cơ bản" dù gateway đã chọn giải pháp
    const devices = rows.map((d) => {
      let mq = null; let cf = null;
      try { mq = mqttOf.get(d.site, d.device); } catch { /* bảng devices chưa có */ }
      try { cf = cfgOf.get(d.site, d.device); } catch { /* chưa có setting */ }
      let children = 0; let fields = 0;
      try {
        const arr = cf ? JSON.parse(cf.devices) : [];
        children = arr.length; fields = arr.reduce((n, c) => n + (c.fields?.length || 0), 0);
      } catch { /* bỏ qua */ }
      const sol = gsol.get(`${d.site}/${d.device}`) || ''; const sm = smeta.get(sol || 'basic');
      return {
        ...d,
        solution: sol, solutionTitle: sm?.title || sol || 'Cơ bản', solutionIcon: sm?.icon || '', solutionColor: sm?.themeColor || '',
        mqttId: mq?.mqtt_id || null,
        mqttStatus: mq?.status || null,
        config: cf ? { rev: cf.rev, devices: children, fields, updatedAt: cf.updated_at } : null,
      };
    });
    res.json({ configured, devices, total, offset, limit, sites: [...new Set(all.map((d) => d.site))].slice(0, 500), solutions: listSolutions(deployPaths.shellDir, 'gateway') });
  });

  app.get('/api/admin/hardware/:site/:device/qr', ...gate, (req, res) => {
    const r = getHardwareDeviceQr(db, { site: req.params.site, device: req.params.device });
    sendHw(res, attachGatewayBundle(db, r, { rotateMqtt: false, includePassword: false }));
  });

  /** Kit MQTT đầy đủ (có password) — dùng copy vào gateway bán sẵn / DTU. */
  app.post('/api/admin/hardware/:site/:device/mqtt-kit', ...writeGate, (req, res) => {
    const r = getHardwareDeviceQr(db, { site: req.params.site, device: req.params.device });
    const bundled = attachGatewayBundle(db, r, {
      rotateMqtt: Boolean(req.body?.rotateMqtt),
      includePassword: true,
    });
    if (!bundled.error) {
      audit(db, 'hardware_mqtt_kit', {
        userId: req.user.id, ip: clientIp(req), detail: `${req.params.site}/${req.params.device}`,
      });
    }
    sendHw(res, bundled);
  });

  /** Thu hồi tem đã dùng + cấp QR mới (QR cũ, kit gateway cũ và mọi liên kết webapp đều mất hiệu lực). */
  app.post('/api/admin/hardware/:site/:device/revoke', ...writeGate, (req, res) => {
    const { site, device } = req.params;
    const row = db.prepare('SELECT 1 FROM hardware_devices WHERE site = ? AND device = ?').get(site, device);
    if (!row) return sendHw(res, { error: 'not_found', status: 404 });
    notifyGateway(db, site, device, 'unclaimed');
    const revoked = revokeDeviceBinding(db, site, device, { ip: clientIp(req), adminId: req.user.id });
    const r = reissueHardwareDeviceQr(db, { site, device, unclaim: true });
    if (!r.error) {
      audit(db, 'hardware_revoke', { userId: req.user.id, ip: clientIp(req), detail: `${site}/${device}` });
    }
    const out = attachGatewayBundle(db, r, { rotateMqtt: true, includePassword: false });
    if (!out.error) out.revoked = revoked;
    sendHw(res, out);
  });

  /**
   * Khoá thiết bị MẤT TRỘM theo mã phần cứng (hwBlock.js): server từ chối enroll/config/đăng ký/chuyển của hw đó và gửi { sys:'lock' }
   * tới gateway đang nối (board vào chế độ khoá, giữ qua reset). Mở khoá: { sys:'unlock' } khi tìm lại máy.
   *   GET /api/admin/hw-blocks · POST /api/admin/hw-blocks { hw, reason } · DELETE /api/admin/hw-blocks/:hw
   */
  app.get('/api/admin/hw-blocks', ...gate, (_req, res) => res.json({ blocks: listHwBlocks(db) }));
  app.post('/api/admin/hw-blocks', ...writeGate, (req, res) => {
    const r = blockHw(db, { hw: req.body?.hw, reason: req.body?.reason || '', adminId: req.user.id });
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'hardware_hw_block', { userId: req.user.id, ip: clientIp(req), detail: `${r.hw} (${r.devices.map((d) => `${d.site}/${d.device}`).join(', ') || 'chưa gắn tem'}) ${String(req.body?.reason || '').slice(0, 80)}` });
    res.json(r);
  });
  app.delete('/api/admin/hw-blocks/:hw', ...writeGate, (req, res) => {
    const r = unblockHw(db, req.params.hw);
    if (r.error) return res.status(r.status || 400).json(r);
    audit(db, 'hardware_hw_unblock', { userId: req.user.id, ip: clientIp(req), detail: r.hw });
    res.json(r);
  });

  /** Báo mất của chủ gateway (hwReports.js): khoá tạm đã áp dụng, admin DUYỆT (giữ khoá) hoặc TỪ CHỐI (mở khoá). ?status=pending lọc. */
  app.get('/api/admin/hw-reports', ...gate, (req, res) => res.json({ reports: listReports(db, { status: String(req.query.status || '') }) }));
  for (const action of ['approve', 'reject']) {
    app.post(`/api/admin/hw-reports/:id/${action}`, ...writeGate, (req, res) => {
      const r = decideReport(db, Number(req.params.id), { approve: action === 'approve', adminId: req.user.id, note: req.body?.note });
      if (r.error) return res.status(r.status || 400).json(r);
      audit(db, 'gateway_lost_decision', { userId: req.user.id, ip: clientIp(req), detail: `#${r.report.id} ${action} ${r.report.hw}` });
      res.json(r);
    });
  }

  /** Kích hoạt gateway (kể cả offline): admin dán ID từ gateway → trả mã kích hoạt để nhập vào gateway. */
  app.post('/api/admin/hardware/:site/:device/activate', ...writeGate, (req, res) => {
    const { site, device } = req.params;
    const r = issueActivationCode(db, {
      site, device, request: req.body?.request, days: req.body?.days, force: Boolean(req.body?.force),
      mode: req.body?.mode === 'license' ? 'license' : 'challenge',
    });
    if (!r.error) {
      audit(db, 'hardware_activate', {
        userId: req.user.id, ip: clientIp(req),
        detail: `${site}/${device} hw=${r.hw.slice(0, 16)} lần=${r.activations}${r.rebound ? ' rebound' : ''}`,
      });
    }
    sendHw(res, r.ok && r.mode === 'license' ? { ...r, licenseFile: buildLicenseFile(r, { site, device }) } : r);
  });

  /** Gỡ ràng buộc máy (gateway có internet đã gắn máy) để tem dùng cho máy khác. */
  app.post('/api/admin/hardware/:site/:device/unbind', ...writeGate, (req, res) => {
    const r = releaseGatewayHardware(db, req.params);
    if (!r.error) audit(db, 'hardware_unbind', { userId: req.user.id, ip: clientIp(req), detail: `${req.params.site}/${req.params.device}` });
    sendHw(res, r);
  });

  /** Sản xuất: khoá riêng của máy (suy từ ID máy) để nạp vào gateway. Bí mật — không lưu, chỉ hiện cho admin. */
  app.post('/api/admin/gateway-key', ...writeGate, (req, res) => {
    const hw = String(req.body?.hw || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (!/^[0-9A-HJKMNP-TV-Z]{4,40}$/.test(hw)) return sendHw(res, { error: 'invalid_activation_request', status: 400 });
    audit(db, 'gateway_key_issued', { userId: req.user.id, ip: clientIp(req), detail: `hw=${hw}` });
    res.json({ ok: true, hw, key: deriveDeviceKey(hw) });
  });

  app.post('/api/admin/hardware/:site/:device/reissue', ...writeGate, (req, res) => {
    if (req.body?.unclaim) notifyGateway(db, req.params.site, req.params.device, 'unclaimed');
    if (req.body?.unclaim) revokeDeviceBinding(db, req.params.site, req.params.device, { ip: clientIp(req), adminId: req.user.id });
    const r = reissueHardwareDeviceQr(db, {
      site: req.params.site,
      device: req.params.device,
      unclaim: Boolean(req.body?.unclaim),
    });
    if (!r.error) {
      audit(db, 'hardware_reissue', {
        userId: req.user.id, ip: clientIp(req), detail: `${r.site}/${r.device}`,
      });
    }
    sendHw(res, attachGatewayBundle(db, r, { rotateMqtt: true, includePassword: false }));
  });

  /* Gắn thiết bị của gateway vào vị trí của giao diện mẫu — chỉ đổi cách hiển thị, xác nhận như khi đổi kiểu giao diện. */
  const gwFieldList = (site, device) => gatewayFields(db, site, device);

  app.get('/api/admin/hardware/:site/:device/binds', ...gate, (req, res) => {
    const { site, device } = req.params;
    const solution = gatewaySolution(db, site, device);
    res.json({ solution, title: solutionUi(solution)?.title || '', solutions: solutionChoices(), slots: solution ? solutionSlots(solution) : [], positions: solution ? solutionPositions(solution) : [], fields: gwFieldList(site, device), binds: gatewayBinds(db, site, device) });
  });

  app.put('/api/admin/hardware/:site/:device/binds', ...writeGate, (req, res) => {
    const { site, device } = req.params;
    const hw0 = listHardwareDevices(db).find((d) => d.site === site && d.device === device);
    if (!hw0) return res.status(404).json({ error: 'not_found' });
    const expect = hw0.claimedUsername || hw0.label || `${site}/${device}`;
    if (String(req.body?.confirm ?? '').trim().toLowerCase() !== String(expect).trim().toLowerCase()) return res.status(409).json({ error: 'confirm_mismatch', expect });
    const r = setGatewayBinds(db, site, device, req.body?.binds, gwFieldList(site, device).map((f) => f.ref), req.body?.base);
    if (r.error) return res.status(r.status).json({ error: r.error });
    if (r.changed) {
      audit(db, 'gateway_binds_set', { userId: req.user?.id, ip: clientIp(req), detail: `${site}/${device} → ${JSON.stringify(r.binds)}`.slice(0, 500) });
      if (hw0.claimedBy) pushToUser(db, hw0.claimedBy, { t: 'Giao diện gateway đã đổi', b: `${site}/${device}: nhà cung cấp đã gắn lại thiết bị trên sơ đồ. Chỉ đổi cách hiển thị — việc điều khiển thiết bị vẫn chỉ do bạn thực hiện.`, tag: 'gw-ui', url: appLink('dash', site, device) }).catch(() => {});
    }
    res.json(r);
  });

  app.patch('/api/admin/hardware/:site/:device', ...writeGate, (req, res) => {
    const site = req.params.site;
    const device = req.params.device;
    let uiMeta = req.body?.uiMeta ?? req.body?.ui_meta;
    // Giải pháp (kiểu UI) của gateway: admin hoặc chủ gateway (PUT /api/v1/gateway/solution) đặt/đổi. Gắn chặt với bộ thiết bị + field cần có nên đổi phải khai báo lại thiết bị.
    let solutionResult = null;
    if (req.body && 'solution' in req.body) {
      const want = solutionParam(req.body.solution);
      if (want === '!') return res.status(400).json({ error: 'invalid_solution' });
      const hw0 = listHardwareDevices(db).find((d) => d.site === site && d.device === device);
      if (!hw0) return res.status(404).json({ error: 'not_found' });
      // chống chọn nhầm gateway: admin phải GÕ LẠI tên tài khoản chủ gateway (hoặc nhãn / site/device nếu chưa có chủ) mới đổi được
      const expect = String(hw0.claimedUsername || hw0.label || `${site}/${device}`).trim().toLowerCase();
      if (want !== gatewaySolution(db, site, device) && String(req.body.confirm ?? '').trim().toLowerCase() !== expect) {
        return res.status(409).json({ error: 'confirm_mismatch', expect: hw0.claimedUsername || hw0.label || `${site}/${device}` });
      }
      const r0 = setGatewaySolution(db, site, device, want);
      if (r0.error) return res.status(r0.status || 400).json({ error: r0.error });
      if (r0.changed) {
        audit(db, 'gateway_solution_set', { userId: req.user?.id, ip: clientIp(req), detail: `${site}/${device} → ${want || 'basic'}` });
        // chủ gateway được báo rõ: đây chỉ là cách hiển thị, không phải quyền điều khiển
        if (hw0.claimedBy) pushToUser(db, hw0.claimedBy, { t: 'Kiểu giao diện gateway đã đổi', b: `${site}/${device}: nay hiển thị theo "${want || 'cơ bản'}" do nhà cung cấp đặt. Chỉ đổi cách hiển thị — việc điều khiển thiết bị vẫn chỉ do bạn thực hiện.`, tag: 'gw-ui', url: appLink('dash', site, device) }).catch(() => {});
      }
      const ui = want ? solutionUi(want) : null;
      solutionResult = { solution: want, changed: r0.changed, required: requiredFields(ui?.spec), why: ui?.spec?.why || '' };
    }
    if (uiMeta !== undefined) {
      const row = db.prepare('SELECT ui_meta FROM hardware_devices WHERE site = ? AND device = ?')
        .get(site, device);
      uiMeta = bumpConfigRev(row?.ui_meta, uiMeta);
    }
    const r = updateHardwareDeviceMeta(db, {
      site, device,
      label: req.body?.label,
      note: req.body?.note,
      profile: req.body?.profile,
      uiMeta,
    });
    if (!r.error) {
      const row = db.prepare('SELECT profile FROM hardware_devices WHERE site = ? AND device = ?')
        .get(site, device);
      try {
        ensureMqttForHardware(db, { site, device, profile: row?.profile, rotate: false });
      } catch { /* mosquitto có thể offline lúc patch */ }
    }
    if (solutionResult && !r.error) return res.json({ ...(typeof r === 'object' ? r : {}), solutionResult });
    sendHw(res, r);
  });

  app.delete('/api/admin/hardware/:site/:device', ...writeGate, (req, res) => {
    if (req.query?.force === '1' || req.body?.force) {
      notifyGateway(db, req.params.site, req.params.device, 'unclaimed');
      revokeDeviceBinding(db, req.params.site, req.params.device, { ip: clientIp(req), adminId: req.user.id });
    }
    const r = deleteHardwareDevice(db, {
      site: req.params.site,
      device: req.params.device,
      force: Boolean(req.query?.force === '1' || req.body?.force),
    });
    if (!r.error) {
      try { revokeDevice(db, 'default', req.params.site, req.params.device); } catch { /* ignore */ }
      audit(db, 'hardware_delete', {
        userId: req.user.id, ip: clientIp(req), detail: `${req.params.site}/${req.params.device}`,
      });
    }
    sendHw(res, r);
  });
}
