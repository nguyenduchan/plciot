/**
 * Chế độ triển khai: MỘT mã nguồn, hai kiểu chạy (docs/LAN-ONLY.md).
 *   vps  — mặc định: máy chủ ra Internet (hành vi cũ, không đổi).
 *   lan  — mạng cô lập: chỉ nhận IP trong LAN_CIDRS, mở hết tính năng (không giới hạn gói), không dịch vụ internet.
 * Đọc từ biến môi trường DEPLOY_MODE / LAN_CIDRS. Đổi chế độ = sửa .env + khởi động lại, không build lại.
 */
import { clientIp, ipInCidrs } from '@plciot/security';

/** Dải mặc định của LAN: IP riêng RFC 1918 + loopback + link-local. */
export const DEFAULT_LAN_CIDRS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16'];

const toInt = (a) => ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
function v4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || '').trim());
  if (!m) return null;
  const a = m.slice(1).map(Number);
  return a.every((x) => x <= 255) ? a : null;
}
const maskOf = (bits) => (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0);
const inRange = (ip, cidr) => { const [b, n] = cidr.split('/'); return (ip & maskOf(Number(n))) === (toInt(v4(b)) & maskOf(Number(n))); };

export function deployMode(env = process.env) {
  return String(env.DEPLOY_MODE || 'vps').trim().toLowerCase() === 'lan' ? 'lan' : 'vps';
}
export const isLan = (env = process.env) => deployMode(env) === 'lan';

/** Danh sách LAN_CIDRS đã tách (mặc định DEFAULT_LAN_CIDRS). */
export function lanCidrs(env = process.env) {
  const raw = String(env.LAN_CIDRS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return raw.length ? raw : DEFAULT_LAN_CIDRS;
}

/** Lỗi của LAN_CIDRS: dải không hợp lệ hoặc không nằm hoàn toàn trong dải IP riêng. [] = hợp lệ. */
export function lanCidrProblems(list = lanCidrs()) {
  const problems = [];
  for (const c of list) {
    const [base, bitsStr] = c.split('/');
    const a = v4(base);
    if (!a) {
      // IPv6: chỉ nhận loopback và dải riêng (fc00::/7, fe80::/10)
      if (!/^(::1|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(base) || /^::$/.test(base)) problems.push(`${c}: không phải dải IP riêng`);
      continue;
    }
    const bits = bitsStr === undefined ? 32 : Number(bitsStr);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) { problems.push(`${c}: độ dài tiền tố sai`); continue; }
    const lo = toInt(a) & maskOf(bits);
    const hi = (lo | (~maskOf(bits) >>> 0)) >>> 0;
    const okRange = DEFAULT_LAN_CIDRS.some((r) => inRange(lo, r) && inRange(hi, r));
    if (!okRange) problems.push(`${c}: có IP công cộng (chỉ nhận dải trong ${DEFAULT_LAN_CIDRS.join(', ')})`);
  }
  return problems;
}

/** IP (đã qua clientIp) có thuộc LAN_CIDRS không. IPv6 chỉ khớp chính xác (như ipInCidrs). */
export function ipInLan(ip, env = process.env) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return ipInCidrs(s, lanCidrs(env));
}

/**
 * Khởi động: chế độ lan mà LAN_CIDRS chứa IP công cộng (vd. 0.0.0.0/0) → từ chối chạy (chống cấu hình nhầm mở ra Internet).
 */
export function assertDeployMode(env = process.env) {
  if (!isLan(env)) return;
  const bad = lanCidrProblems(lanCidrs(env));
  if (bad.length) throw new Error(`DEPLOY_MODE=lan: LAN_CIDRS không hợp lệ — ${bad.join('; ')}`);
  // Chế độ lan mở hết tính năng nên KHÔNG được đưa ra Internet: có cấu hình đường hầm / đường vào công khai thì không chạy
  const tunnel = ['TUNNEL_TOKEN', 'CF_API_TOKEN', 'WEB_DIRECT_IP', 'MQTT_PUBLIC_WSS'].filter((k) => String(env[k] || '').trim());
  if (tunnel.length) throw new Error(`DEPLOY_MODE=lan không dùng đường vào Internet — bỏ ${tunnel.join(', ')} khỏi .env`);
}

/** Dấu vết đi qua proxy / đường hầm công khai (Cloudflare…): máy chủ lan không bao giờ đứng sau chúng. */
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-ipcountry', 'true-client-ip', 'forwarded'];

/**
 * Middleware lớp ngoài cùng (chế độ lan): đóng kết nối (không trả trang) nếu nguồn ngoài LAN_CIDRS, hoặc yêu cầu mang dấu vết
 * đi qua Cloudflare / proxy ngoài, hoặc X-Forwarded-For có hop công cộng. Chế độ vps: bỏ qua.
 */
export function lanOnlyGate(req, res, next) {
  if (!isLan()) return next();
  const viaProxy = PROXY_HEADERS.some((h) => req.headers[h]);
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const publicHop = xff.some((h) => !ipInLan(h));
  if (!viaProxy && !publicHop && ipInLan(clientIp(req))) return next();
  req.socket?.destroy();
  return undefined;
}

export function deployModeInfo(env = process.env) {
  return { mode: deployMode(env), lanCidrs: isLan(env) ? lanCidrs(env) : [], problems: isLan(env) ? lanCidrProblems(lanCidrs(env)) : [] };
}
