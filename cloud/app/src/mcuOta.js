/**
 * Cập nhật firmware board Waveshare CÓ DUYỆT CỦA CHỦ TRẠM + "Lịch sử hệ thống" (minh bạch: ai đổi gì, lúc nào).
 *
 *   1. Nhà phát triển ký bản build (scripts/sign-mcu-firmware.js, khoá riêng NGOÀI repo) → releases/mcu/{manifest.json, firmware-<v>.bin}
 *      → sync-vps. Server KHÔNG ký firmware và không tự đẩy xuống board.
 *   2. Chủ trạm xem "Bản mới" trên webapp → bấm "Cho phép cập nhật" (Face ID / TOTP như lệnh điều khiển)
 *      → server gửi {sys:"ota_allow", ttl:900, by} (ký cmd1) → board mở cửa sổ 15 phút, tự tải /api/v1/mcu-firmware/download,
 *      kiểm chữ ký nhà phát triển (khoá gắn cứng trong firmware) + SHA-256, cài, tự quay về bản cũ nếu bản mới không chạy ổn.
 *   3. Mọi bước ghi nhật ký: server (audit_log: ota_approve, radmin_*), board (cảnh báo sec.* → mqtt_events kind alert).
 * Tải firmware công khai: file là chương trình đã ký, không chứa cấu hình/khoá; board không cài bản sai chữ ký.
 */
import { traceBoardTx } from './cmdTrace.js';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { audit, clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';
import { notifyGateway } from './gatewayNotify.js';
import { queryEvents } from './historyStore.js';
import { signCmd } from './cmdSign.js';
import { withSchema, isValidMqttId } from './contract.js';
import { recordGatewayClient } from './gatewayUpdate.js';
import { publishSigned } from './controlPublisher.js';
import { simIngest } from './simRelay.js';
import { netIngest } from './netUsage.js';
import { dropIngest } from './gatewayDrops.js';
import { healthIngest } from './gatewayHealth.js';
import { pushToGatewayUsers, appLink } from './webPush.js';
import { gatewayName } from './gatewayNames.js';
import crypto from 'node:crypto';
import { isFwHidden, listFwHidden, setFwHidden, isFwLts, setFwLts } from './fwHidden.js';
import { FW_CHANGELOG } from './fwChangelog.js';
import { FW_MIN, fwAtLeast, fwCompare, scriptMinFw, logicMinFw, highestReq } from './fwReq.js';
import { currentLogic } from './gatewayLogic.js';

export const OTA_WINDOW_SEC = 15 * 60;
const FILE_RE = /^firmware-[0-9A-Za-z._-]{1,32}\.bin$/;

/** Kênh phát hành: "" (chính thức, releases/mcu) | "dev" (bản thử cho board build dev, releases/mcu-dev — firmware dev tin thêm khoá ký dev). */
export const channelOf = (v) => (String(v || '') === 'dev' || /-dev$/.test(String(v || '')) ? 'dev' : '');

const channelDir = (releasesDir, channel) => path.join(releasesDir, channel === 'dev' ? 'mcu-dev' : 'mcu');
function readEntry(dir, metaFile) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, metaFile), 'utf8'));
    if (!/^[0-9A-Za-z._-]{1,32}$/.test(String(m.version)) || !FILE_RE.test(String(m.file)) || !/^[0-9a-f]{64}$/.test(String(m.sha256)) || !m.sig) return null;
    const bin = path.join(dir, m.file);
    if (!fs.existsSync(bin)) return null;
    const lines = (a) => (Array.isArray(a) ? a.map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 30) : []);
    const own = { added: lines(m.changes?.added), fixed: lines(m.changes?.fixed) };
    const log = own.added.length || own.fixed.length ? own : FW_CHANGELOG[m.version] || own;
    return { version: m.version, sha256: m.sha256, sig: String(m.sig), size: fs.statSync(bin).size, builtAt: m.builtAt || null, notes: String(m.notes || ''), added: log.added, fixed: log.fixed, bin };
  } catch { return null; }
}

/** Bản đang PHÁT HÀNH của kênh (manifest.json). */
export const readMcuRelease = (releasesDir, channel = '') => readEntry(channelDir(releasesDir, channel), 'manifest.json');

/** Mọi phiên bản server còn giữ của một kênh: bản đang phát hành trước, rồi mới → cũ (firmware-<v>.json cạnh mỗi file .bin). */
export function listMcuReleases(releasesDir, channel = '') {
  const dir = channelDir(releasesDir, channel);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^firmware-[0-9A-Za-z._-]{1,32}\.json$/.test(f)); } catch { return []; }
  const pub = readMcuRelease(releasesDir, channel);
  const rest = files.map((f) => readEntry(dir, f)).filter((r) => r && r.version !== pub?.version)
    .sort((a, b) => String(b.builtAt || '').localeCompare(String(a.builtAt || '')) || b.version.localeCompare(a.version, 'en', { numeric: true }));
  return pub ? [pub, ...rest] : rest;
}

/**
 * Bản được đưa cho người dùng / board: bản đang phát hành; nếu quản trị đã ẩn (lỗi) thì bản mới nhất còn tốt TRƯỚC nó (không bao giờ lấy bản
 * ký sau bản đang phát hành). Không còn bản nào → null. Trang quản trị dùng listMcuReleases để thấy tất cả.
 */
export function offeredRelease(db, releasesDir, channel = '') {
  const pub = readMcuRelease(releasesDir, channel);
  if (!pub || !isFwHidden(db, pub.version)) return pub;
  return listMcuReleases(releasesDir, channel).find((r) => String(r.builtAt || '') <= String(pub.builtAt || '') && !isFwHidden(db, r.version)) || null;
}

/** Một bản cụ thể còn trong kho và chưa bị ẩn (bản chủ trạm đã chọn / duyệt), hoặc null. */
export function releaseByVersion(db, releasesDir, channel, version) {
  if (!version || isFwHidden(db, version)) return null;
  return listMcuReleases(releasesDir, channel).find((r) => r.version === version) || null;
}

/** Bản chủ trạm chọn được: bản mới nhất đang đưa ra + các bản LTS cũ hơn nó. */
export function selectableReleases(db, releasesDir, channel = '') {
  const latest = offeredRelease(db, releasesDir, channel);
  if (!latest) return [];
  const lts = listMcuReleases(releasesDir, channel)
    .filter((r) => r.version !== latest.version && isFwLts(db, r.version) && !isFwHidden(db, r.version) && String(r.builtAt || '') <= String(latest.builtAt || ''));
  return [latest, ...lts];
}

/** Mức firmware mà thứ ĐANG CHẠY trên gateway đòi hỏi (script đang áp dụng, bảng logic) → { min, why } | null. */
export function gatewayRequirement(db, site, device) {
  const list = [];
  try {
    const last = db.prepare(`SELECT script_id AS id, ver FROM gateway_script_applies
      WHERE site = ? AND device = ? AND result IN ('ok', 'gỡ script') ORDER BY id DESC LIMIT 1`).get(site, device);
    if (last?.id) {
      const req = scriptMinFw(db.prepare('SELECT src FROM logic_script_versions WHERE script_id = ? AND ver = ?').get(last.id, last.ver)?.src);
      if (req) list.push({ ...req, why: `script đang chạy (${req.why})` });
    }
  } catch { /* chưa có bảng script */ }
  try {
    const req = logicMinFw(currentLogic(db, site, device)?.program);
    if (req) list.push({ ...req, why: `logic đang chạy (${req.why})` });
  } catch { /* chưa có bảng logic */ }
  return highestReq(list);
}

/** Các lựa chọn phiên bản của một board; blocked = lý do không chọn được ('' = chọn được). */
function choicesFor(db, releasesDir, site, device, current) {
  const list = selectableReleases(db, releasesDir, channelOf(current));
  const need = gatewayRequirement(db, site, device);
  // Chỉ đưa ra bản MỚI HƠN bản đang chạy hoặc bản LTS (bản đang chạy hiện riêng ở webapp; bản cũ không phải LTS không đề nghị)
  return list.map((r, i) => {
    let blocked = '';
    if (r.version !== current) {
      if (i > 0 && !fwAtLeast(current, FW_MIN.selectVersion)) blocked = `Board đang chạy bản cũ nên chỉ cài được bản mới nhất. Chọn bản khác được từ ${FW_MIN.selectVersion}.`;
      else if (need && !fwAtLeast(r.version, need.min)) blocked = `Cần ${need.min} trở lên cho ${need.why}.`;
    }
    return {
      version: r.version, builtAt: r.builtAt, added: r.added, fixed: r.fixed, notes: r.notes,
      latest: i === 0, lts: isFwLts(db, r.version), current: r.version === current, older: fwCompare(r.version, current) < 0, blocked,
    };
  }).filter((c) => !c.current && (!c.older || c.lts));
}

// ------------------------------------------------------------------ TIẾN ĐỘ cập nhật (thanh % trên webapp)
// Board xin từng đoạn qua MQTT và chỉ xin đoạn kế khi ĐÃ GHI xong đoạn trước → vị trí xin (off) = phần đã tải + ghi, không cần board báo thêm.
// Giữ trong RAM (server khởi động lại giữa chừng: đoạn kế dựng lại). Tải HTTPS dự phòng / qua gateway PC không có tiến độ theo đoạn.
const progress = new Map();   // "site/device" → { from, to, size, off, at, samples, sentAt, rebootAt, newAt, failAt }
const STALL_MS = 45_000;                 // quá lâu không xin đoạn kế → "tạm ngừng"
const FORGET_MS = 20 * 60_000;           // bỏ dở: quên
const CHECK_MS = 75_000;                 // bản mới tự kiểm sức khoẻ (board đòi chạy ≥ 60 s)
const DONE_SHOW_MS = 3 * 60_000;         // giữ dòng "xong / lỗi" trên webapp
const SPEED_WINDOW_MS = 40_000;
const CANCEL_KEEP_MS = 24 * 3_600_000;   // đã hủy: giữ yêu cầu để bấm Tiếp tục
const EXTEND_BELOW_MS = 5 * 60_000;      // đang tải mà cửa sổ cho phép còn dưới ngần này → server cho phép tiếp (không giới hạn tổng thời gian)

function noteChunk(key, from, rel, off, len, now = Date.now()) {
  let p = progress.get(key);
  if (!p || p.to !== rel.version || off < p.off || p.newAt || p.failAt) { p = { from, to: rel.version, size: rel.size, off, samples: [], startedAt: now }; progress.set(key, p); }
  p.off = off; p.at = now; p.rebootAt = 0;
  p.sentAt = off + len >= rel.size ? now : 0;
  p.samples.push([now, off]);
  while (p.samples.length > 2 && now - p.samples[0][0] > SPEED_WINDOW_MS) p.samples.shift();
}

/** mqttIngest: trạng thái board ("rebooting" sau khi nhận đủ = đang khởi động bản mới). */
export function otaNoteStatus(site, device, text, now = Date.now()) {
  const p = progress.get(`${site}/${device}`);
  if (p?.sentAt && String(text).trim() === 'rebooting') p.rebootAt = now;
}

/** mqttIngest: board báo đã tự quay về bản cũ. */
export function otaNoteRollback(site, device, now = Date.now()) {
  const p = progress.get(`${site}/${device}`);
  if (p && !p.failAt) p.failAt = now;
}

/** Trạng thái cập nhật cho webapp; null = không có gì đang diễn ra. approval = { until } khi còn cửa sổ cho phép. */
function otaState(key, version, approval, now = Date.now()) {
  let p = progress.get(key);
  if (p) {
    if (version === p.to && !p.newAt) p.newAt = now;
    const end = p.failAt || (p.newAt ? p.newAt + CHECK_MS : 0);
    if (p.cancelledAt ? now - p.cancelledAt > CANCEL_KEEP_MS : end ? now - end > DONE_SHOW_MS : now - p.at > FORGET_MS) { progress.delete(key); p = null; }
  }
  const remainSec = approval ? Math.max(0, Math.round((approval.until - now) / 1000)) : 0;
  if (!p) return approval && version !== approval.to ? { phase: 'waiting', to: approval.to, remainSec } : null;
  const out = { from: p.from, to: p.to, size: p.size, done: p.sentAt ? p.size : p.off, remainSec };
  if (p.cancelledAt) return { ...out, phase: 'cancelled', done: p.off };
  if (p.failAt) return { ...out, phase: 'failed' };
  if (p.newAt) return now - p.newAt < CHECK_MS ? { ...out, phase: 'check', sec: Math.round((now - p.newAt) / 1000), of: CHECK_MS / 1000 } : { ...out, phase: 'done' };
  if (p.sentAt) return { ...out, phase: 'install', sec: Math.round((now - p.sentAt) / 1000), rebooting: Boolean(p.rebootAt) };
  const [t0, o0] = p.samples[0]; const [t1, o1] = p.samples[p.samples.length - 1];
  const bps = t1 - t0 >= 2000 ? Math.round(((o1 - o0) * 1000) / (t1 - t0)) : 0;
  const stalled = now - p.at > STALL_MS;
  return { ...out, phase: 'download', stalled, bps: stalled ? 0 : bps, etaSec: !stalled && bps > 0 ? Math.round((p.size - p.off) / bps) : null };
}

/** Hủy tải giữa chừng: yêu cầu cập nhật vẫn giữ (phase 'cancelled'), board được bảo dừng, bấm Tiếp tục thì duyệt lại. */
function cancelUpdate(db, g, rel, version, now = Date.now()) {
  const key = `${g.site}/${g.device}`;
  let p = progress.get(key);
  if (p?.sentAt || p?.newAt || p?.failAt) return false;   // đã tải đủ / đang cài: không hủy được nữa
  if (!p) p = { from: version, to: rel.version, size: rel.size, off: 0, samples: [], startedAt: now, at: now, sentAt: 0, rebootAt: 0 };
  p.cancelledAt = now;
  progress.set(key, p);
  return true;
}
const isCancelled = (key) => Boolean(progress.get(key)?.cancelledAt);

/** Lần duyệt còn hiệu lực của một gateway ({ at, until, by, to }) hoặc null. */
function activeApproval(db, key) {
  const ap = db.prepare(`SELECT a.ts, a.detail, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.event = 'ota_approve' AND a.detail LIKE ? ORDER BY a.ts DESC LIMIT 1`).get(`${key} %`);
  const until = ap ? Number(ap.ts) + OTA_WINDOW_SEC * 1000 : 0;
  if (!ap || until <= Date.now()) return null;
  const to = / → (\S+) /.exec(String(ap.detail))?.[1] || '';
  if (isFwHidden(db, to)) return null;   // bản đã duyệt bị ẩn vì lỗi: lần duyệt hết hiệu lực
  return { at: Number(ap.ts), until, by: ap.username || '', to };
}
const versionOf = (db, site, device) => db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(site, device)?.version || null;

// ------------------------------------------------------------------ firmware QUA MQTT (đường chính: tải nền, board vẫn giám sát / điều khiển)
// Board gửi gw/<mqttId>/fwq {q:"info",ch} | {q:"get",ch,ver,off,n}; server trả gw/<mqttId>/fw {t:"info",version,size,sha256,sig} |
// {t:"data",ver,off,z(base64)} | {t:"err",e}. Không cần duyệt ở đây: file đã công khai qua HTTPS; board chỉ CÀI khi chủ trạm đã cho phép
// (cửa sổ ota_allow) và chữ ký nhà phát triển + SHA-256 đúng. Chỉ server (user ctl) ghi được fw (ACL) — người khác không chen gói được.
export const FW_CHUNK_MAX = 8192;   // base64 ~11 KB < 16 KB/gói của broker
let s_releasesDir = null;
const fwRate = new Map();           // mqttId → { t, n } (≤ 300 yêu cầu / 10 s / board: tải song song 3 đoạn trên Wi-Fi cần ~10 yêu cầu / s)
let binCache = { file: '', mtime: 0, buf: null };
function readBin(rel) {
  const st = fs.statSync(rel.bin);
  if (binCache.file !== rel.bin || binCache.mtime !== st.mtimeMs) binCache = { file: rel.bin, mtime: st.mtimeMs, buf: fs.readFileSync(rel.bin) };
  return binCache.buf;
}

/** Gọi từ mqttIngest khi có gw/<mqttId>/fwq. publish/releasesDir thay được trong test. */
export async function onFwRequest(db, mqttId, buf, { publish = publishSigned, releasesDir = s_releasesDir } = {}) {
  if (!releasesDir || !isValidMqttId(mqttId)) return;
  let q; try { q = JSON.parse(Buffer.from(buf).toString('utf8')); } catch { return; }
  const now = Date.now();
  const r = fwRate.get(mqttId) || { t: now, n: 0 };
  if (now - r.t > 10_000) { r.t = now; r.n = 0; }
  if (++r.n > 300) return;
  fwRate.set(mqttId, r);
  const dev = db.prepare('SELECT site, device FROM devices WHERE mqtt_id = ?').get(mqttId);
  if (!dev) return;
  const send = (o) => Promise.resolve(publish(mqttId, 'fw', JSON.stringify(o))).catch((e) => console.error('fw publish', e.message));
  // GIỜ cho board (không NTP bên thứ ba, không cần DNS): ký bằng khoá lệnh (cmd1, gắn mqttId), kèm nonce board vừa gửi → không phát lại được
  if (q?.q === 'time') {
    const n = String(q.n || '');
    if (!/^[0-9a-f]{16,64}$/.test(n)) return;
    const ms = Date.now();
    return Promise.resolve(publish(mqttId, 'fw', signCmd(mqttId, withSchema({ sys: 'time', ms, n, ts: ms })))).catch((e) => console.error('fw publish', e.message));
  }
  // Quản lý 4G: kết quả lệnh modem_at / modem_sms hoặc báo hằng ngày — lưu nguyên văn cho webapp (simRelay.js)
  if (q?.q === 'sim') return simIngest(db, dev, q);
  // thời gian phản hồi lệnh chờ trong board trước khi lên modem 4G (cmdTrace.js)
  if (q?.q === 'lat') return traceBoardTx(mqttId, q);
  // bộ đếm byte theo đường mạng, 15 phút một lần (netUsage.js)
  if (q?.q === 'net') return netIngest(db, dev, q);
  // lý do rớt kết nối lần trước (board báo ngay khi nối lại) — chỉ để chẩn đoán, admin xem ở thẻ gateway (gatewayDrops.js)
  if (q?.q === 'dc') return dropIngest(db, dev, q);
  // sức khoẻ board (RAM, flash, stack, watchdog, nhiệt độ, sập) — chỉ gửi khi vượt ngưỡng / đổi mức (gatewayHealth.js)
  if (q?.q === 'hl') return healthIngest(db, dev, q);
  // board báo phiên bản ngay khi nối MQTT (không phải chờ lượt hỏi cấu hình HTTPS) → webapp biết bản mới đã chạy
  if (q?.q === 'ver') {
    const v = String(q.v || '');
    if (!/^mcu-[0-9A-Za-z._-]{1,28}$/.test(v)) return;
    recordGatewayClient(db, dev.site, dev.device, { 'x-gateway-version': v });
    const p = progress.get(`${dev.site}/${dev.device}`);
    if (p?.sentAt && p.rebootAt && v === p.from) otaNoteRollback(dev.site, dev.device);
    return;
  }
  const key = `${dev.site}/${dev.device}`;
  const rel = targetRelease(db, releasesDir, key, channelOf(q?.ch));
  if (!rel) return send({ t: 'err', e: 'no_release' });
  if (isCancelled(key) && (q?.q === 'info' || q?.q === 'get')) return send({ t: 'err', e: 'cancelled' });   // bản board cũ chưa hiểu ota_cancel: dừng ở đây
  if (q?.q === 'info') {
    if (!r.audited || now - r.audited > 600_000) {   // mỗi board ghi lịch sử tối đa 1 lần / 10 phút (board hỏi lại mỗi phút / mỗi 30 s khi kiểm tra sức khoẻ)
      r.audited = now;
      audit(db, 'ota_mqtt', { detail: `${key} tải firmware nền qua MQTT → ${rel.version}` });
    }
    return send({ t: 'info', version: rel.version, size: rel.size, sha256: rel.sha256, sig: rel.sig });
  }
  if (q?.q === 'get') {
    if (String(q.ver || '') !== rel.version) return send({ t: 'err', e: 'version_changed' });
    const off = Number(q.off); const n = Math.min(Math.max(Number(q.n) || FW_CHUNK_MAX, 1), FW_CHUNK_MAX);
    if (!Number.isInteger(off) || off < 0 || off >= rel.size) return send({ t: 'err', e: 'bad_offset' });
    const chunk = readBin(rel).subarray(off, off + n);
    const from = versionOf(db, dev.site, dev.device);
    if (from !== rel.version) noteChunk(key, from, rel, off, chunk.length);
    const pr = progress.get(key);
    if (pr && !pr.sentAt) {
      // không giới hạn tổng thời gian tải: còn dưới 5 phút thì server tự cho phép tiếp (cùng người đã duyệt), bấm Hủy mới dừng
      const t = Date.now();
      if (!pr.until || pr.until <= t) { const ap = activeApproval(db, key); pr.until = ap?.until || 0; pr.by = ap?.by || pr.by || ''; }
      if (pr.until && pr.until - t < EXTEND_BELOW_MS) {
        notifyGateway(db, dev.site, dev.device, 'ota_allow', { ttl: OTA_WINDOW_SEC, by: pr.by, ver: rel.version, id: `oa-${crypto.randomBytes(6).toString('hex')}` });
        pr.until = t + OTA_WINDOW_SEC * 1000;
      }
    }
    if (off + chunk.length >= rel.size) audit(db, 'ota_mqtt', { detail: `${key} đã nhận đủ firmware ${rel.version} qua MQTT (${rel.size} byte)` });
    // crc = CRC-32 của đoạn (zlib.crc32): board kiểm trước khi ghi flash, sai thì hỏi lại đúng đoạn (board cũ bỏ qua trường này)
    return send({ t: 'data', ver: rel.version, off, z: chunk.toString('base64'), ...(typeof zlib.crc32 === 'function' ? { crc: zlib.crc32(chunk) } : {}) });
  }
}

/** Bản board này phải nhận: bản chủ trạm đã duyệt (còn hạn) hoặc đang tải dở, không có thì bản mới nhất. */
function targetRelease(db, releasesDir, key, channel) {
  const p = progress.get(key);
  const want = activeApproval(db, key)?.to || (p && !p.cancelledAt && !p.newAt && !p.failAt ? p.to : '');
  return (want && releaseByVersion(db, releasesDir, channel, want)) || offeredRelease(db, releasesDir, channel);
}

/** Loại gateway theo phiên bản gateway báo lên (board: "mcu-…"). */
const kindOf = (version) => (String(version || '').startsWith('mcu') ? 'mcu' : 'pc');

/** @param security giá trị của mountSecurityRoutes(): authorize(req) = cùng mức xác thực với lệnh điều khiển (Face ID / TOTP). */
/**
 * Đề xuất firmware mới tới MỌI gateway Waveshare trong hệ thống: gateway nào đang chạy bản cũ hơn bản đang đưa ra thì báo chủ trạm (web push) MỘT LẦN cho mỗi
 * (gateway, bản). Chi tiết + nút "Cho phép cập nhật" nằm ở Thông báo → Cập nhật firmware (hiện đủ mọi gateway). Chỉ ghi nhận đã báo khi có thiết bị nhận được,
 * để gateway chưa có chủ / chủ chưa bật thông báo vẫn được báo khi đủ điều kiện. Lịch sử "đã báo" nằm ở audit_log (fw_offer).
 */
export async function sweepFirmwareOffers(db, releasesDir) {
  let rows = [];
  try { rows = db.prepare("SELECT site, device, version FROM gateway_clients WHERE version LIKE 'mcu-%'").all(); } catch { return 0; }
  let told = 0;
  for (const g of rows) {
    const rel = offeredRelease(db, releasesDir, channelOf(g.version));
    if (!rel || rel.version === g.version || fwCompare(rel.version, g.version) <= 0) continue;
    const tag = `${g.site}/${g.device} ${rel.version}`;
    if (db.prepare("SELECT 1 FROM audit_log WHERE event = 'fw_offer' AND detail = ? LIMIT 1").get(tag)) continue;
    const name = gatewayName(db, g.site, g.device) || g.device;
    const n = await pushToGatewayUsers(db, g.site, g.device, { t: '⬆ Firmware mới cho gateway', b: `${name}: có bản ${rel.version} (đang chạy ${g.version}). Mở Thông báo → Cập nhật firmware để cho phép.`, tag: `${g.site}/${g.device}/fwoffer`, url: appLink('alm', g.site, g.device, 'upd') }).catch(() => 0);
    if (n > 0) { audit(db, 'fw_offer', { detail: tag }); told += 1; }
  }
  return told;
}

export function mountMcuOta(app, { db, requireAuth, security, releasesDir }) {
  const { authorize } = security;
  s_releasesDir = releasesDir;
  // đề xuất firmware mới tới mọi gateway: quét sau khi khởi động rồi mỗi 10 phút
  let sweeping = false;
  const sweep = () => { if (sweeping) return; sweeping = true; sweepFirmwareOffers(db, releasesDir).catch((e) => console.error('[fw_offer]', e.message)).finally(() => { sweeping = false; }); };
  setTimeout(sweep, 90_000).unref();
  setInterval(sweep, 10 * 60_000).unref();
  const limit = rateLimit({ windowMs: 60_000, max: 20, keyFn: (req) => `${clientIp(req)}:ota:${req.user?.id || 'na'}` });
  const out = (res, st, b) => res.status(st).json(b);
  const mine = (req, gw) => gatewaysOfUser(db, req.user).find((g) => `${g.site}/${g.device}` === gw);

  // ?v= : board (mcu-0.6.10+) hỏi đúng bản chủ trạm đã chọn; không có thì bản mới nhất
  const asked = (req) => (req.query.v ? releaseByVersion(db, releasesDir, channelOf(req.query.ch), String(req.query.v)) : offeredRelease(db, releasesDir, channelOf(req.query.ch)));

  app.get('/api/v1/mcu-firmware', (req, res) => {
    const r = asked(req);
    if (!r) return out(res, 404, { error: 'no_release' });
    res.json({ version: r.version, size: r.size, sha256: r.sha256, sig: r.sig, builtAt: r.builtAt, notes: r.notes });
  });

  app.get('/api/v1/mcu-firmware/download', (req, res) => {
    const r = asked(req);
    if (!r) return out(res, 404, { error: 'no_release' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(r.size));
    res.setHeader('Content-Disposition', `attachment; filename="firmware-${r.version}.bin"`);
    fs.createReadStream(r.bin).on('error', () => res.destroy()).pipe(res);
  });

  /** Chủ trạm cho phép cập nhật 15 phút. Thân: {gw:"site/device", version?} (version: bản chọn trong danh sách, bỏ trống = mới nhất). */
  app.post('/api/v1/ota/approve', requireAuth, limit, async (req, res) => {
    const gw = typeof req.body?.gw === 'string' ? req.body.gw.trim() : '';
    const g = mine(req, gw);
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device);
    if (kindOf(cl?.version) !== 'mcu') return out(res, 400, { error: 'not_mcu' });
    const choices = choicesFor(db, releasesDir, g.site, g.device, cl?.version);   // board build dev ("…-dev") dùng kênh dev
    if (!choices.length) return out(res, 409, { error: 'already_latest', version: cl?.version });   // không có bản mới hơn / LTS để cài
    const wanted = typeof req.body?.version === 'string' ? req.body.version.trim() : '';
    const rel = wanted ? choices.find((c) => c.version === wanted) : choices[0];
    if (!rel) return out(res, 409, { error: 'version_not_offered' });
    if (rel.current) return out(res, 409, { error: 'already_latest', version: rel.version });   // webapp đã ẩn nút; chặn cả gọi thẳng API
    if (rel.blocked) return out(res, 409, { error: 'fw_blocked', message: rel.blocked });
    const a = authorize(req);
    if (a.error) { audit(db, 'control_denied', { userId: req.user.id, ip: clientIp(req), detail: `ota_approve ${a.reason || a.error}` }); return out(res, a.status || 401, a); }
    const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
    const prev = progress.get(`${g.site}/${g.device}`);
    if (prev && (prev.cancelledAt || prev.to !== rel.version)) progress.delete(`${g.site}/${g.device}`);   // tiếp tục sau khi hủy / đổi bản: tải lại từ đầu
    notifyGateway(db, g.site, g.device, 'ota_allow', { ttl: OTA_WINDOW_SEC, by, ver: rel.version, id: `oa-${crypto.randomBytes(6).toString('hex')}` });
    audit(db, 'ota_approve', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device} ${cl?.version || '?'} → ${rel.version} (${OTA_WINDOW_SEC / 60} phút)` });
    res.json({ ok: true, until: Date.now() + OTA_WINDOW_SEC * 1000, version: rel.version });
  });

  /**
   * Chủ trạm KHỞI ĐỘNG LẠI board từ xa (gỡ kẹt: mạng/HTTPS hỏng, RAM phân mảnh…): {gw}. Cùng mức xác thực với lệnh điều khiển (Face ID /
   * TOTP). Server gửi {sys:"reboot", by, id} ký cmd1; board TẮT mọi DO rồi khởi động lại sau ~3 s, ghi sự kiện + cảnh báo đỏ.
   * Chỉ board Waveshare (gateway PC là máy tính — khởi động lại bằng cách khác).
   */
  /**
   * Chủ trạm MỞ CÀI ĐẶT TẠI CHỖ từ webapp: {gw} — thợ cài đặt không phải mở tủ nhấn BOOT. Mở quyền cho người ở gần board nên cần cùng mức
   * xác thực với khởi động lại (Face ID / TOTP). Phiên mở kiểu này không ghép PC / đổi tài khoản được (firmware chặn).
   */
  app.post('/api/v1/gateway/setup-begin', requireAuth, limit, (req, res) => {
    const gw = typeof req.body?.gw === 'string' ? req.body.gw.trim() : '';
    const g = mine(req, gw);
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device);
    if (kindOf(cl?.version) !== 'mcu') return out(res, 400, { error: 'not_mcu' });
    if (!fwAtLeast(cl.version, FW_MIN.remoteSetup)) return out(res, 409, { error: 'fw_too_old', min: FW_MIN.remoteSetup });
    const a = authorize(req);
    if (a.error) { audit(db, 'control_denied', { userId: req.user.id, ip: clientIp(req), detail: `gateway_setup_begin ${a.reason || a.error}` }); return out(res, a.status || 401, a); }
    const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
    notifyGateway(db, g.site, g.device, 'setup_begin', { by, id: `sb-${crypto.randomBytes(6).toString('hex')}` });
    audit(db, 'gateway_setup_begin', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device}` });
    res.json({ ok: true });
  });

  /**
   * Chủ trạm KẾT THÚC CÀI ĐẶT TẠI CHỖ từ webapp: {gw}. Ai đó đã nhấn BOOT (board phát Wi-Fi cài đặt, KTV đăng nhập được) mà không cài nữa →
   * board về chạy bình thường ngay (đóng cửa sổ, huỷ phiên KTV, tắt Wi-Fi cài đặt). Lệnh chỉ THU HẸP quyền nên không cần Face ID/TOTP.
   */
  app.post('/api/v1/gateway/setup-end', requireAuth, limit, (req, res) => {
    const gw = typeof req.body?.gw === 'string' ? req.body.gw.trim() : '';
    const g = mine(req, gw);
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device);
    if (kindOf(cl?.version) !== 'mcu') return out(res, 400, { error: 'not_mcu' });
    const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
    notifyGateway(db, g.site, g.device, 'setup_end', { by, id: `se-${crypto.randomBytes(6).toString('hex')}` });
    audit(db, 'gateway_setup_end', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device}` });
    res.json({ ok: true });
  });

  app.post('/api/v1/gateway/reboot', requireAuth, limit, (req, res) => {
    const gw = typeof req.body?.gw === 'string' ? req.body.gw.trim() : '';
    const g = mine(req, gw);
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const cl = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device);
    if (kindOf(cl?.version) !== 'mcu') return out(res, 400, { error: 'not_mcu' });
    const a = authorize(req);
    if (a.error) { audit(db, 'control_denied', { userId: req.user.id, ip: clientIp(req), detail: `gateway_reboot ${a.reason || a.error}` }); return out(res, a.status || 401, a); }
    const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
    notifyGateway(db, g.site, g.device, 'reboot', { by, id: `rb-${crypto.randomBytes(6).toString('hex')}` });
    audit(db, 'gateway_reboot', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device} (${cl?.version || '?'})` });
    res.json({ ok: true });
  });

  /**
   * Board là SLAVE của gateway PC (giữ lease → board tạm dừng MQTTS, không nhận được ota_allow): gateway PC hỏi thay.
   * Thân: { id: mqttId của board, nonce: mã dùng một lần board vừa cấp (GET /api/ota/nonce), version: bản board đang chạy }.
   * Chủ trạm đã cho phép (ota_approve trong 15 phút qua, ghi ở audit_log nên deploy lại không mất) → trả gói {sys:"ota_allow", ttl còn lại,
   * by, nonce} KÝ bằng khoá lệnh server (miền cmd1, gắn mqttId board). Gateway PC chỉ chuyển gói — không tự tạo được (không có khoá),
   * nonce chặn phát lại, board vẫn đòi chữ ký nhà phát triển trên firmware. Chưa cho phép → 404 not_approved (kèm thông tin bản mới).
   * Phiên bản board gửi kèm được ghi vào gateway_clients để webapp hiện "Bản mới" + nút cho phép cho board không tự lên cloud.
   */
  const relayLimit = rateLimit({ windowMs: 60_000, max: 30, keyFn: (req) => `${clientIp(req)}:otarelay` });
  app.post('/api/v1/mcu-firmware/allow', relayLimit, (req, res) => {
    const id = String(req.body?.id || ''); const nonce = String(req.body?.nonce || ''); const ver = String(req.body?.version || '');
    if (!isValidMqttId(id) || !/^[0-9a-f]{16,64}$/.test(nonce)) return out(res, 400, { error: 'bad_request' });
    const dev = db.prepare('SELECT site, device FROM devices WHERE mqtt_id = ?').get(id);
    if (!dev) return out(res, 404, { error: 'unknown_gateway' });
    if (/^mcu-[0-9A-Za-z._-]{1,28}$/.test(ver)) recordGatewayClient(db, dev.site, dev.device, { 'x-gateway-version': ver });
    const key = `${dev.site}/${dev.device}`;
    const rel = targetRelease(db, releasesDir, key, channelOf(ver));
    const release = rel ? { version: rel.version, size: rel.size, sha256: rel.sha256, sig: rel.sig } : null;
    const ap = activeApproval(db, key);
    const left = ap ? Math.floor((ap.until - Date.now()) / 1000) : 0;
    if (left < 30 || isCancelled(key)) return out(res, 404, { error: 'not_approved', release });
    const by = String(ap.by || 'chủ trạm').slice(0, 40);
    const packet = signCmd(id, withSchema({ sys: 'ota_allow', ttl: left, by, nonce, ver: release?.version, ts: Date.now() }));
    audit(db, 'ota_relay', { ip: clientIp(req), detail: `${key} ${ver || '?'} → ${release?.version || '?'} (qua gateway PC, còn ${Math.ceil(left / 60)} phút)` });
    res.json({ ok: true, packet, ttl: left, release });
  });

  /** Hủy cập nhật đang tải: {gw}. Chỉ THU HẸP quyền nên không cần Face ID/TOTP. Yêu cầu giữ lại để Tiếp tục. */
  app.post('/api/v1/ota/cancel', requireAuth, limit, (req, res) => {
    const gw = typeof req.body?.gw === 'string' ? req.body.gw.trim() : '';
    const g = mine(req, gw);
    if (!g || g.shared) return out(res, 403, { error: g ? 'view_only_share' : 'forbidden_gateway' });
    const version = versionOf(db, g.site, g.device);
    const rel = targetRelease(db, releasesDir, `${g.site}/${g.device}`, channelOf(version));
    if (!rel) return out(res, 404, { error: 'no_release' });
    if (!cancelUpdate(db, g, rel, version)) return out(res, 409, { error: 'not_cancellable' });
    const by = String(req.user.username || `user${req.user.id}`).slice(0, 40);
    notifyGateway(db, g.site, g.device, 'ota_cancel', { by, id: `oc-${crypto.randomBytes(6).toString('hex')}` });
    audit(db, 'ota_cancel', { userId: req.user.id, ip: clientIp(req), detail: `${g.site}/${g.device} huỷ cập nhật ${version || '?'} → ${rel.version} (yêu cầu vẫn giữ)` });
    res.json({ ok: true });
  });

  /** Tiến độ cập nhật (webapp hỏi mỗi vài giây khi đang cài — nhẹ hơn nhiều so với system-history). */
  const progressLimit = rateLimit({ windowMs: 60_000, max: 120, keyFn: (req) => `${clientIp(req)}:otaprog:${req.user?.id || 'na'}` });
  app.get('/api/v1/ota/progress', requireAuth, progressLimit, (req, res) => {
    const g = mine(req, String(req.query.gw || ''));
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const key = `${g.site}/${g.device}`;
    res.json({ progress: otaState(key, versionOf(db, g.site, g.device), activeApproval(db, key)), canApprove: !g.shared });
  });

  /** Lịch sử hệ thống của một gateway (chủ xem): phiên bản, bản mới, sự kiện server + cảnh báo bảo mật của board. */
  app.get('/api/v1/system-history', requireAuth, (req, res) => {
    const gw = String(req.query.gw || '');
    const g = mine(req, gw);
    if (!g) return out(res, 403, { error: 'forbidden_gateway' });
    const cl = db.prepare('SELECT version, last_seen AS lastSeen FROM gateway_clients WHERE site = ? AND device = ?').get(g.site, g.device);
    const kind = kindOf(cl?.version);
    const rel = kind === 'mcu' ? offeredRelease(db, releasesDir, channelOf(cl?.version)) : null;   // đúng kênh của board (dev / chính thức)
    const events = [];
    const key = `${g.site}/${g.device}`;
    for (const r of db.prepare(`SELECT ts, event, detail FROM audit_log
        WHERE (event IN ('ota_approve', 'ota_cancel', 'ota_relay', 'ota_mqtt', 'gateway_reboot', 'gateway_setup_begin', 'gateway_setup_end', 'logic_propose', 'logic_approve', 'logic_reject', 'logic_timer', 'logic_user', 'radmin_rpc', 'radmin_consent_on', 'radmin_consent_off', 'gateway_lost_report'))
          AND (detail LIKE ? OR detail LIKE ?) ORDER BY ts DESC LIMIT 60`).all(`% ${key} %`, `%${key}%`)) {
      events.push({ ts: Number(r.ts), src: 'server', type: r.event, text: r.detail });
    }
    try {
      for (const e of queryEvents(db, { site: g.site, device: g.device, since: Date.now() - 90 * 86_400_000, until: Date.now() + 60_000, kinds: ['alert'], limit: 5000 })) {
        let a; try { a = JSON.parse(e.payload); } catch { continue; }
        if (!String(a?.k || '').startsWith('sec.')) continue;
        events.push({ ts: Number(e.ts), src: 'gateway', type: String(a.k).slice(4), text: String(a.txt || '').slice(0, 300), alert: true });
      }
    } catch { /* chưa có bảng lịch sử */ }
    events.sort((x, y) => y.ts - x.ts);
    const updateAvailable = Boolean(rel && cl?.version && rel.version !== cl.version);
    // Đã cho phép (≤ 15 phút) đúng bản mới này mà board chưa báo phiên bản mới → webapp hiện "đang chờ board cài", KHÔNG hiện lại nút duyệt
    let pending = null;
    const ap = activeApproval(db, key);
    if (ap?.to && cl?.version && ap.to !== cl.version && !isCancelled(key)) pending = { at: ap.at, until: ap.until, by: ap.by, to: ap.to };
    res.json({
      site: g.site, device: g.device, kind, version: cl?.version || null, lastSeen: cl?.lastSeen || null,
      release: rel ? { version: rel.version, builtAt: rel.builtAt, notes: rel.notes, added: rel.added, fixed: rel.fixed } : null,
      choices: kind === 'mcu' ? choicesFor(db, releasesDir, g.site, g.device, cl?.version) : [],
      minFw: kind === 'mcu' ? gatewayRequirement(db, g.site, g.device) : null,
      updateAvailable, pending,
      progress: kind === 'mcu' ? otaState(key, cl?.version || null, ap) : null,
      events: events.slice(0, 100),
    });
  });
}

/**
 * ADMIN (phiên web hoặc khoá máy GatewayAdmin): tổng quan OTA mọi board — bản phát hành từng kênh, bản board đang chạy, chủ trạm đã duyệt
 * chưa (cửa sổ 15 phút). Admin không duyệt thay chủ, không đẩy firmware (cần chữ ký nhà phát triển + chủ trạm bấm duyệt); việc duy nhất admin
 * GHI được là ẨN / hiện lại một phiên bản lỗi — chỉ thu hẹp thứ người dùng cài được.
 * Giờ board KHÔNG cần admin chỉnh: board tự hỏi server qua MQTT (fwq q:"time"), gói giờ ký cmd1 + nonce; nguồn giờ xem ở /api/state → TimeSource.
 */
export function mountOtaAdmin(app, { db, admin, releasesDir }) {
  /** Bản vừa ẩn mà chủ trạm đã duyệt và board chưa tải xong: bảo board dừng, ghi vào lịch sử của chủ trạm. Trả số board bị dừng. */
  function stopUpdates(version) {
    const latest = new Map();   // "site/device" → bản của lần duyệt MỚI NHẤT còn hạn
    for (const r of db.prepare("SELECT detail FROM audit_log WHERE event = 'ota_approve' AND ts > ? ORDER BY ts DESC").all(Date.now() - OTA_WINDOW_SEC * 1000)) {
      const hit = /^(\S+) .* → (\S+) /.exec(String(r.detail));
      if (hit && !latest.has(hit[1])) latest.set(hit[1], hit[2]);
    }
    let n = 0;
    for (const [key, to] of latest) {
      const p = progress.get(key);
      const [site, device] = key.split('/');
      if (to !== version || p?.sentAt || p?.newAt || versionOf(db, site, device) === version) continue;   // đã tải đủ / đã chạy: không dừng được
      progress.delete(key);
      notifyGateway(db, site, device, 'ota_cancel', { by: 'quản trị', id: `oc-${crypto.randomBytes(6).toString('hex')}` });
      audit(db, 'ota_cancel', { detail: `${key} dừng cập nhật: firmware ${version} đã bị quản trị gỡ vì lỗi` });
      n++;
    }
    return n;
  }

  /** Ẩn / hiện lại một phiên bản firmware. Thân: {version, hidden, reason}. */
  app.post('/api/v1/radmin/ota/hide', admin.limit, admin.requireAdminAny, admin.writeGuard, (req, res) => {
    const version = typeof req.body?.version === 'string' ? req.body.version.trim() : '';
    if (!/^[0-9A-Za-z._-]{1,32}$/.test(version) || typeof req.body?.hidden !== 'boolean') return res.status(400).json({ error: 'bad_request' });
    const reason = String(req.body.reason || '').trim().slice(0, 300);
    setFwHidden(db, version, req.body.hidden, { by: req.radmin.label, reason });
    const stopped = req.body.hidden ? stopUpdates(version) : 0;
    audit(db, req.body.hidden ? 'fw_hide' : 'fw_unhide', { userId: req.user?.id, ip: clientIp(req), detail: `${version} (${req.radmin.label})${reason ? `: ${reason}` : ''}` });
    res.json({ ok: true, stopped, hidden: listFwHidden(db) });
  });

  /** Đánh dấu / bỏ đánh dấu LTS. Thân: {version, lts}. */
  app.post('/api/v1/radmin/ota/lts', admin.limit, admin.requireAdminAny, admin.writeGuard, (req, res) => {
    const version = typeof req.body?.version === 'string' ? req.body.version.trim() : '';
    if (!/^[0-9A-Za-z._-]{1,32}$/.test(version) || typeof req.body?.lts !== 'boolean') return res.status(400).json({ error: 'bad_request' });
    if (req.body.lts && !['', 'dev'].some((ch) => listMcuReleases(releasesDir, ch).some((r) => r.version === version))) return res.status(404).json({ error: 'no_release' });
    setFwLts(db, version, req.body.lts, { by: req.radmin.label });
    audit(db, req.body.lts ? 'fw_lts' : 'fw_unlts', { userId: req.user?.id, ip: clientIp(req), detail: `${version} (${req.radmin.label})` });
    res.json({ ok: true });
  });

  app.get('/api/v1/radmin/ota', admin.limit, admin.requireAdminAny, (req, res) => {
    const rels = { stable: readMcuRelease(releasesDir, ''), dev: readMcuRelease(releasesDir, 'dev') };
    const pub = (r) => (r ? { version: r.version, size: r.size, builtAt: r.builtAt, notes: r.notes, added: r.added, fixed: r.fixed, signed: Boolean(r.sig), hidden: isFwHidden(db, r.version), lts: isFwLts(db, r.version) } : null);
    const offered = { stable: offeredRelease(db, releasesDir, ''), dev: offeredRelease(db, releasesDir, 'dev') };
    const rows = db.prepare(`SELECT d.site, d.device, g.version, g.last_seen AS lastSeen FROM devices d
      JOIN gateway_clients g ON g.site = d.site AND g.device = d.device WHERE d.mqtt_id IS NOT NULL AND d.mqtt_id != '' AND g.version LIKE 'mcu%'
      ORDER BY g.last_seen DESC`).all();
    const now = Date.now();
    // số lượng rất lớn: chỉ liệt kê khi có từ khoá q (mặc định tối đa 30); luôn trả tổng và số board có bản mới
    const q = String(req.query.q || '').trim().toLowerCase();
    const lim = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const updatable = rows.filter((r) => { const rel = offered[channelOf(r.version) === 'dev' ? 'dev' : 'stable']; return rel && rel.version !== r.version; }).length;
    const terms = q.split(/\s+/).filter(Boolean);
    const pickRows = !req.radmin?.web ? rows : terms.length ? rows.filter((r) => terms.every((t) => `${r.site}/${r.device} ${r.version}`.toLowerCase().includes(t))) : [];
    const boards = pickRows.slice(0, req.radmin?.web ? lim : 5000).map((r) => {
      const ch = channelOf(r.version) === 'dev' ? 'dev' : 'stable';
      const rel = offered[ch];   // bản đang ẩn không tính là "có bản mới"
      const ap = db.prepare(`SELECT a.ts, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.event = 'ota_approve' AND a.detail LIKE ? ORDER BY a.ts DESC LIMIT 1`).get(`${r.site}/${r.device} %`);
      const until = ap ? Number(ap.ts) + OTA_WINDOW_SEC * 1000 : 0;
      return {
        site: r.site, device: r.device, version: r.version, lastSeen: r.lastSeen, channel: ch, latest: rel?.version || null, latestHidden: Boolean(rels[ch] && !rel), runningHidden: isFwHidden(db, r.version),
        updateAvailable: Boolean(rel && rel.version !== r.version), approval: until > now ? { by: ap.username || '', until } : null,
      };
    });
    const all = (ch) => listMcuReleases(releasesDir, ch).map((r) => ({ ...pub(r), published: r.version === rels[ch || 'stable']?.version, offered: r.version === offered[ch || 'stable']?.version }));
    res.json({ releases: { stable: pub(rels.stable), dev: pub(rels.dev) }, versions: { stable: all(''), dev: all('dev') }, hidden: listFwHidden(db), windowSec: OTA_WINDOW_SEC, total: rows.length, updatable, matched: pickRows.length, boards });
  });
}
