import fs from 'fs';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { sealSecret, openSecret } from '@plciot/security';
import { userScopes } from './roles.js';
import {
  GW_NS, DEFAULT_TENANT, isValidMqttId,
  sanitizeId, topicBase, mqttPublicEndpoints, contractInfo,
} from './contract.js';
import { mqttIdFor, gatewaysOfUser } from './mqttIds.js';

/** Lưu mqtt_pass dạng AES-GCM (v1.…); plaintext cũ vẫn đọc được và được reseal khi ghi lại. */
export function sealMqttPass(plain) {
  if (!plain) return plain;
  if (String(plain).startsWith('v1.')) return plain;
  return sealSecret(String(plain));
}

export function openMqttPass(stored) {
  if (!stored) return null;
  const s = String(stored);
  if (s.startsWith('v1.')) return openSecret(s);
  return s;
}

// Hai file ACL cho hai nhóm listener của Mosquitto (per_listener_settings):
//   acl          — listener đã mã hoá (qua TLS): monitor + control tuỳ vai trò
//   acl-monitor  — listener KHÔNG mã hoá: chỉ monitor, không ai (trừ gateway) được ghi cmd
// Topic duy nhất: gw/{mqttId}/{kind} — mqttId là id ngẫu nhiên server cấp cho gateway (devices.mqtt_id).
import { shardCount, shardOf, allShards, shardContainer, shardSubdir, shardConfigDirInContainer } from './shards.js';

const DEVICE_WRITE_KINDS = ['telemetry', 'status', 'ack', 'history', 'config', 'alert'];

function staticHeader(secure) {
  const lines = [
    '# plciot ACL — static roles (do not put per-user lines above MARKER)',
    // KHÔNG có role dùng chung (gw/edge) ghi gw/+/…: mỗi gateway có tài khoản riêng khoá vào gw/<mqttId>/# (deviceAclBlock)
  ];
  if (secure) {
    lines.push('user ctl');
    lines.push(`topic write ${GW_NS}/+/cmd`);
    lines.push(`topic write ${GW_NS}/+/rpc`);   // cài đặt từ xa (remoteAdmin.js) — chỉ server
    lines.push(`topic write ${GW_NS}/+/fw`);    // firmware board qua MQTT (mcuOta.js) — chỉ server
    // Gateway no-code (nocode.js): server phát thay telemetry đã chuẩn hoá + status + config (gateway đó chỉ ghi được raw/status)
    lines.push(`topic write ${GW_NS}/+/telemetry`);
    lines.push(`topic write ${GW_NS}/+/status`);
    lines.push(`topic write ${GW_NS}/+/config`);
    lines.push(`topic write ${GW_NS}/+/ack`);      // phản hồi lệnh của gateway no-code đã đổi sang ack chuẩn
    lines.push(`topic write ${GW_NS}/+/cmdraw`);   // lệnh đã dịch sang định dạng của hãng (gateway no-code)
    lines.push('');
  }
  lines.push('user ingest');
  lines.push(...DEVICE_WRITE_KINDS.map((k) => `topic read ${GW_NS}/+/${k}`));
  lines.push(`topic read ${GW_NS}/+/raw`);
  lines.push(`topic read ${GW_NS}/+/ackraw`);
  lines.push(`topic read ${GW_NS}/+/rpcr`);
  lines.push(`topic read ${GW_NS}/+/fwq`);
  lines.push('');
  lines.push('# MARKER_USER_ACL');
  lines.push('');
  return lines.join('\n');
}

function configDir(shard = 0) {
  const base = path.resolve(process.env.MQTT_CONFIG_DIR || path.join(process.env.DATA_DIR || './data', '..', '..', 'config'));
  return shardSubdir(shard) ? path.join(base, shardSubdir(shard)) : base;
}

function aclPath(shard = 0) {
  return path.join(configDir(shard), 'acl');
}

function aclMonitorPath(shard = 0) {
  return path.join(configDir(shard), 'acl-monitor');
}

function passwdPath(shard = 0) {
  return path.join(configDir(shard), 'passwd');
}

export function randomMqttPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

/** true (mặc định): điện thoại KHÔNG ghi cmd trực tiếp; lệnh đi qua /api/control/cmd để kiểm tra step-up. */
export const controlViaServer = () => String(process.env.CONTROL_VIA_SERVER || 'true').toLowerCase() !== 'false';

export function mqttUsernameFor(userId) {
  return `u${userId}`;
}

/**
 * ACL block: user chỉ đọc được topic của các gateway (mqttId) mà họ được xem.
 * @param {string[]} mqttIds id MQTT của gateway user được xem (devices.mqtt_id)
 * @param {string[]} scopes nhóm topic được đọc (monitor)
 * @param {boolean} secure true = listener mã hoá (cho phép control theo vai trò); false = chỉ monitor
 */
export function userAclBlock(mqttUser, mqttIds, role = 'operator', scopes = ['telemetry', 'status', 'ack', 'history'], secure = true, viewOnly = []) {
  const u = sanitizeId(mqttUser);
  const control = secure;
  const directWrite = control && !controlViaServer();
  const readKinds = ['telemetry', 'status', 'ack', 'history', 'config', 'link'].filter((k) => scopes.includes(k) || (control && k === 'ack') || (k === 'config' && scopes.includes('telemetry')) || (k === 'link' && scopes.includes('status')));
  const lines = [`user ${u}`];
  for (const id of (mqttIds || []).filter(isValidMqttId)) {
    const base = topicBase({ mqttId: id });
    for (const k of readKinds) lines.push(`topic read ${base}/${k}`);
    if (directWrite && !viewOnly.includes(id)) lines.push(`topic write ${base}/cmd`);
  }
  lines.push('');
  return lines.join('\n');
}

/** ACL cho gateway/thiết bị IoT: chỉ ghi vào topic CỦA id mình (telemetry/status/…), đọc cmd của id mình. */
export function deviceAclBlock(mqttUser, { mqttId }) {
  const u = sanitizeId(mqttUser);
  const base = topicBase({ mqttId });
  const lines = [
    `user ${u}`,
    ...DEVICE_WRITE_KINDS.map((k) => `topic write ${base}/${k}`),
    `topic write ${base}/link`,   // kênh đang dùng (4g / wifi / eth) — server không cần đọc, webapp đọc thẳng
    `topic write ${base}/rpcr`,
    `topic write ${base}/fwq`,
    `topic read ${base}/cmd`,
    `topic read ${base}/rpc`,
    `topic read ${base}/fw`,
    '',
  ];
  return lines.join('\n');
}

/**
 * ACL cho gateway no-code (mua sẵn): GHI raw (payload của hãng) + status (LWT) + ackraw (phản hồi lệnh của hãng),
 * ĐỌC cmdraw (lệnh server đã dịch). Không ghi telemetry/config/ack (server phát thay), không đọc cmd/rpc/fw. Chỉ có trên kênh mã hoá.
 */
export function nocodeAclBlock(mqttUser, { mqttId }) {
  const base = topicBase({ mqttId });
  return [`user ${sanitizeId(mqttUser)}`, `topic write ${base}/raw`, `topic write ${base}/status`,
    `topic write ${base}/ackraw`, `topic read ${base}/cmdraw`, ''].join('\n');
}

function nocodeIdSet(db) {
  try {
    return new Set(db.prepare(`SELECT d.mqtt_id FROM nocode_gateways n JOIN devices d ON d.site = n.site AND d.device = n.device
      WHERE d.mqtt_id IS NOT NULL`).all().map((r) => r.mqtt_id));
  } catch { return new Set(); }   // chưa có bảng (DB cũ / chưa mount nocode)
}

/**
 * Rebuild acl file from DB users + devices.
 * Keeps gw + ingest (+ ctl trên kênh mã hoá); drops shared wildcard "app".
 */
export function rebuildAclFromUsers(db) {
  const N = shardCount();
  for (const k of allShards(N)) fs.mkdirSync(configDir(k), { recursive: true });
  // passwd của nhóm 0 là bản gốc (mọi người dùng/gateway/ingest/ctl): chép sang các nhóm còn lại để ingest, ctl và gateway đăng nhập được ở nhóm của mình
  if (N > 1 && fs.existsSync(passwdPath(0))) {
    for (const k of allShards(N)) if (k > 0) fs.copyFileSync(passwdPath(0), passwdPath(k));
  }
  const users = db.prepare(`
    SELECT id, mqtt_user, notify_site, notify_device, role, monitor_scopes, tenant_id FROM users
    WHERE mqtt_user IS NOT NULL AND mqtt_user != '' AND disabled = 0
  `).all();
  let devices = [];
  try {
    devices = db.prepare(`
      SELECT mqtt_user, tenant_id, site, device, mqtt_id FROM devices
      WHERE mqtt_user IS NOT NULL AND mqtt_user != '' AND mqtt_id IS NOT NULL AND status = 'active'
    `).all();
  } catch {
    devices = [];
  }
  const nocode = nocodeIdSet(db);
  // Mỗi nhóm có ACL riêng: người xem chỉ có mặt ở nhóm nào chứa gateway của họ (xem nhiều nhóm = có mặt ở nhiều nhóm),
  // gateway chỉ có mặt ở đúng nhóm của nó. N=1: giống hành vi cũ (mọi user đều có khối ACL).
  const userIds = users.map((u) => {
    const tenant = u.tenant_id || DEFAULT_TENANT;
    const gws = gatewaysOfUser(db, { ...u, tenant_id: tenant });   // mọi gateway user đã thêm hoặc được chia sẻ
    return { u, ids: gws.map((g) => g.mqttId).filter(Boolean), viewOnly: gws.filter((g) => g.shared).map((g) => g.mqttId) };
  });
  for (const k of allShards(N)) {
    let secure = staticHeader(true);
    let plain = staticHeader(false);
    for (const { u, ids, viewOnly } of userIds) {
      const mine = N > 1 ? ids.filter((id) => shardOf(id, N) === k) : ids;
      if (N > 1 && !mine.length) continue;
      const scopes = userScopes(u);
      secure += userAclBlock(u.mqtt_user, mine, u.role, scopes, true, viewOnly);
      plain += userAclBlock(u.mqtt_user, mine, u.role, scopes, false, viewOnly);
    }
    for (const d of devices) {
      if (shardOf(d.mqtt_id, N) !== k) continue;
      if (nocode.has(d.mqtt_id)) { secure += nocodeAclBlock(d.mqtt_user, { mqttId: d.mqtt_id }); continue; }   // no-code: chỉ MQTTS
      const block = deviceAclBlock(d.mqtt_user, { mqttId: d.mqtt_id });
      // Thiết bị được publish trên cả listener (monitor-only vẫn nhận telemetry)
      secure += block;
      plain += block;
    }
    fs.writeFileSync(aclPath(k), secure, 'utf8');
    fs.writeFileSync(aclMonitorPath(k), plain, 'utf8');
  }
  return users.length + devices.length;
}

/** Set/update password in mosquitto passwd (shared config volume). */
export function setMosquittoPassword(username, password) {
  // Ghi vào passwd của MỌI nhóm: quyền thật do ACL từng nhóm quyết định (không có khối ACL ở nhóm nào thì không đọc/ghi được gì ở đó)
  const user = sanitizeId(username, 60);
  let last = { ok: true, via: 'local' };
  for (const k of allShards()) {
    const pp = passwdPath(k);
    try {
      if (!fs.existsSync(pp)) fs.writeFileSync(pp, '');
      execFileSync('mosquitto_passwd', ['-b', pp, user, password], { stdio: 'pipe' });
      last = { ok: true, via: 'local' };
    } catch (e1) {
      try {
        execFileSync('docker', [
          'exec', shardContainer(), 'mosquitto_passwd', '-b', shardConfigDirInContainer(k) + '/passwd', user, password,
        ], { stdio: 'pipe' });
        last = { ok: true, via: 'docker' };
      } catch (e2) {
        return { ok: false, error: e2.message || e1.message || 'mosquitto_passwd failed' };
      }
    }
  }
  return last;
}

export function reloadMosquitto() {
  // Một container chứa mọi nhóm: SIGHUP tới container, mqtt-entrypoint.sh chuyển cho từng tiến trình Mosquitto
  return reloadOne(shardContainer());
}

function reloadOne(container) {
  // Gửi HUP bằng `docker exec … kill -HUP 1`, KHÔNG dùng `docker kill`: kill (kể cả -s HUP) đánh dấu container là "dừng thủ công",
  // nên nếu PID 1 thoát vì lý do nào đó, restart policy unless-stopped sẽ không khởi động lại.
  try {
    execFileSync('docker', ['exec', container, 'kill', '-HUP', '1'], { stdio: 'pipe', timeout: 10000 });
    return { ok: true };
  } catch (e0) {
    try {
      execFileSync('docker', ['kill', '-s', 'HUP', container], { stdio: 'pipe' });
      return { ok: true };
    } catch (e) {
      return reloadViaSocket(container, e);
    }
  }
}

function reloadViaSocket(container, e) {
  const sock = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
  if (!fs.existsSync(sock)) return { ok: false, error: e.message };
  const req = http.request({ socketPath: sock, method: 'POST', path: `/containers/${encodeURIComponent(container)}/kill?signal=HUP` },
    (res) => { res.resume(); });
  req.on('error', (err) => console.error('mosquitto reload', err.message));
  req.end();
  return { ok: true, via: 'socket' };
}

/**
 * Provision (or rotate) per-user MQTT credentials scoped to site/device.
 * Stores mqtt_user + mqtt_pass on the user row; rebuilds ACL; HUPs broker when possible.
 */
export function provisionUserMqtt(db, user, { site, device, rotate = false, tenant } = {}) {
  const u = typeof user === 'object' ? user : db.prepare('SELECT * FROM users WHERE id = ?').get(user);
  if (!u) throw new Error('user_not_found');
  const siteName = site || u.notify_site || 'factory1';
  const deviceName = device || u.notify_device || 'plc01';
  const tenantId = tenant || u.tenant_id || DEFAULT_TENANT;
  const mqttUser = u.mqtt_user || mqttUsernameFor(u.id);
  let mqttPassPlain = openMqttPass(u.mqtt_pass);
  if (rotate || !mqttPassPlain) mqttPassPlain = randomMqttPassword();
  const mqttPassStored = sealMqttPass(mqttPassPlain);

  db.prepare(`
    UPDATE users
    SET mqtt_user = ?, mqtt_pass = ?, notify_site = ?, notify_device = ?, tenant_id = ?
    WHERE id = ?
  `).run(mqttUser, mqttPassStored, siteName, deviceName, tenantId, u.id);

  const pw = setMosquittoPassword(mqttUser, mqttPassPlain);
  rebuildAclFromUsers(db);
  const reload = reloadMosquitto();

  return {
    user: findFresh(db, u.id),
    provision: { password: pw, reload },
  };
}

function findFresh(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

export function mqttClientConfig(db, user) {
  const pass = openMqttPass(user?.mqtt_pass);
  if (!user?.mqtt_user || !pass) return null;
  const tenant = user.tenant_id || DEFAULT_TENANT;
  const mqttId = mqttIdFor(db, tenant, user.notify_site, user.notify_device);   // id ngẫu nhiên của gateway user đang xem
  const base = mqttId ? topicBase({ mqttId }) : null;
  const bases = [...new Set([base, ...gatewaysOfUser(db, user).map((g) => (g.mqttId ? topicBase({ mqttId: g.mqttId }) : null))].filter(Boolean))];   // mọi gateway user đã thêm
  return {
    user: user.mqtt_user,
    pass,
    scopes: userScopes(user),
    canControl: true,
    controlVia: controlViaServer() ? 'server' : 'mqtt',
    site: user.notify_site,
    device: user.notify_device,
    tenant,
    mqttId,
    topicBase: base || bases[0] || null,   // chưa có gateway của riêng mình (chỉ được chia sẻ): dùng gateway đầu tiên
    topicBases: bases,
    endpoints: mqttPublicEndpoints(shardOf(mqttId)),
    shards: shardCount() > 1 ? clientShards(db, user, mqttId) : undefined,
    contract: contractInfo(),
  };
}

/** Nhiều nhóm broker: webapp mở một kết nối MQTT tới mỗi nhóm có gateway của user. { <mqttId>: <nhóm> } + endpoint từng nhóm. */
function clientShards(db, user, currentId) {
  const N = shardCount();
  const ids = [...new Set([currentId, ...gatewaysOfUser(db, user).map((g) => g.mqttId)].filter(Boolean))];
  const of = {};
  for (const id of ids) of[id] = shardOf(id, N);
  const used = [...new Set(Object.values(of))].sort((a, b) => a - b);
  return { count: N, of, endpoints: Object.fromEntries(used.map((k) => [k, mqttPublicEndpoints(k)])) };
}
