/**
 * Theo dõi tải của ĐƯỜNG TRỰC TIẾP (yêu cầu tới qua Caddy, không có header Cloudflare) và tự chuyển sang Cloudflare khi quá tải.
 * Mặc định TẮT (admin bật ở Hệ thống → Đường vào web): chỉ chuyển khi đang ở chế độ direct và quá ngưỡng liên tục.
 * Không tự quay về direct — admin quay về bằng tay sau khi hết tấn công. Docs: docs/WEB-DIRECT.md.
 *
 * Ngưỡng (env, đo mỗi 15 giây, cần WEB_AUTO_SAMPLES lần liền):
 *   WEB_AUTO_RPM  yêu cầu/phút (mặc định 6000)    WEB_AUTO_429  số 429/phút (mặc định 600)    WEB_AUTO_LAG_MS  trễ vòng lặp p99 (mặc định 800)
 * Giới hạn: nếu VPS nghẹt hẳn (băng thông, CPU của máy) thì tiến trình này cũng không chạy được — lúc đó đổi DNS từ ngoài (docs/WEB-DIRECT.md).
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { readState, writeState, setMode, enabled } from './webPath.js';
import { pushToUser } from './webPush.js';

const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const SEC = 15;

let reqs = 0;
let r429 = 0;
let over = 0;
let tripping = false;
let snap = null;
const loop = monitorEventLoopDelay({ resolution: 20 });

/** Đặt sớm trong chuỗi middleware. Chỉ đếm yêu cầu trực tiếp (Cloudflare luôn thêm CF-Connecting-IP; Caddy đã xoá header này từ Internet). */
export function webMeter(req, res, next) {
  if (req.headers['cf-connecting-ip']) return next();
  reqs += 1;
  res.on('finish', () => { if (res.statusCode === 429) r429 += 1; });
  next();
}

export const webSnapshot = () => snap && { ...snap, limits: limits() };
const limits = () => ({ rpm: num('WEB_AUTO_RPM', 6000), r429: num('WEB_AUTO_429', 600), lagMs: num('WEB_AUTO_LAG_MS', 800), samples: num('WEB_AUTO_SAMPLES', 4) });

/** Web push cho mọi admin (dùng chung với pathHealth.js). */
export async function tellAdmins(db, title, text, tag = 'web-path') {
  try {
    const admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled = 0").all();
    for (const a of admins) await pushToUser(db, a.id, { t: title, b: text, tag, url: '/admin-system.html' });
  } catch (e) { console.error('[webWatch] thông báo admin', e.message); }
}
const tell = (db, text) => tellAdmins(db, 'Web đã tự chuyển sang Cloudflare', text);

function tick(db) {
  const lim = limits();
  const rpm = Math.round((reqs * 60) / SEC);
  const rate429 = Math.round((r429 * 60) / SEC);
  const lagMs = Math.round(loop.percentile(99) / 1e6);
  reqs = 0; r429 = 0; loop.reset();
  const hit = rpm >= lim.rpm || rate429 >= lim.r429 || lagMs >= lim.lagMs;
  over = hit ? over + 1 : 0;
  snap = { at: Date.now(), rpm, rate429, lagMs, over };
  const st = readState();
  if (!st.auto || !enabled() || st.mode !== 'direct' || over < lim.samples || tripping) return;
  tripping = true;
  const reason = `quá tải liên tục ${lim.samples * SEC} giây: ${rpm} yêu cầu/phút, ${rate429} lần 429/phút, trễ ${lagMs} ms`;
  console.error(`[webWatch] chuyển sang Cloudflare — ${reason}`);
  setMode('cf', { by: 'auto', stopAfterSec: 0, reason })
    .then(() => { over = 0; return tell(db, `${reason}. Vào Hệ thống → Đường vào web để quay về khi hết tấn công.`); })
    .catch((e) => { console.error('[webWatch] không chuyển được:', e.message); writeState({ reason: `tự chuyển thất bại: ${e.message}` }); })
    .finally(() => { tripping = false; });
}

export function startWebWatch(db) {
  loop.enable();
  setInterval(() => { try { tick(db); } catch (e) { console.error('[webWatch]', e.message); } }, SEC * 1000).unref?.();
}
