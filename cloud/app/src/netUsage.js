/**
 * DỮ LIỆU ĐÃ QUA TỪNG ĐƯỜNG MẠNG của board (Ethernet · Wi-Fi · 4G), theo ngày — docs/NET-USAGE.md.
 *   board → gw/<id>/fwq {q:"net", d:[[ngày, ethTx, ethRx, wifiTx, wifiRx, 4gTx, 4gRx]]} mỗi 15 phút (số CỘNG DỒN của ngày)
 *   webapp → GET /api/v1/net/usage?gw=site/device (chỉ chủ gateway)
 * "ngày" = số ngày Việt Nam kể từ 1970. Gói đến trễ / lặp không làm số nhỏ đi (giữ giá trị lớn nhất).
 */
import { clientIp, rateLimit } from '@plciot/security';
import { gatewaysOfUser } from './mqttIds.js';

const IFACES = ['eth', 'wifi', '4g'];
const KEEP_DAYS = 400;
const MAX_ROWS = 40;                 // một gói: board giữ 40 ngày
const DAY = 86_400_000;
const vnDay = (ms) => Math.floor((ms + 7 * 3_600_000) / DAY);
const okBytes = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

export function initNetUsageTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS net_usage (
      site TEXT NOT NULL, device TEXT NOT NULL, day INTEGER NOT NULL, iface TEXT NOT NULL,
      tx INTEGER NOT NULL DEFAULT 0, rx INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, device, day, iface)
    );
  `);
}

/** mcuOta.onFwRequest: board gửi fwq {q:"net"}. Trả về số dòng đã ghi. */
export function netIngest(db, dev, q, now = Date.now()) {
  if (!Array.isArray(q?.d)) return 0;
  const today = vnDay(now);
  const put = db.prepare(`INSERT INTO net_usage (site, device, day, iface, tx, rx, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, device, day, iface) DO UPDATE SET tx = max(tx, excluded.tx), rx = max(rx, excluded.rx), updated_at = excluded.updated_at`);
  let n = 0;
  db.transaction(() => {
    for (const row of q.d.slice(-MAX_ROWS)) {
      if (!Array.isArray(row) || row.length !== 7) continue;
      const [day, ...v] = row;
      if (!Number.isInteger(day) || day > today + 1 || day <= today - KEEP_DAYS || !v.every(okBytes)) continue;
      IFACES.forEach((iface, i) => {
        const tx = v[i * 2]; const rx = v[i * 2 + 1];
        if (tx || rx) { put.run(dev.site, dev.device, day, iface, tx, rx, now); n += 1; }
      });
    }
    db.prepare('DELETE FROM net_usage WHERE site = ? AND device = ? AND day <= ?').run(dev.site, dev.device, today - KEEP_DAYS);
  })();
  return n;
}

/** {days:[{d, eth:[tx,rx], wifi:[tx,rx], '4g':[tx,rx]}], updatedAt} — ngày cũ trước. */
export function netUsageOf(db, site, device, now = Date.now(), days = 62) {
  const rows = db.prepare('SELECT day, iface, tx, rx, updated_at FROM net_usage WHERE site = ? AND device = ? AND day > ? ORDER BY day').all(site, device, vnDay(now) - days);
  const out = new Map(); let updatedAt = null;
  for (const r of rows) {
    if (!out.has(r.day)) out.set(r.day, { d: r.day });
    out.get(r.day)[r.iface] = [r.tx, r.rx];
    updatedAt = Math.max(updatedAt || 0, r.updated_at);
  }
  return { days: [...out.values()], updatedAt };
}

export function mountNetUsage(app, { db, requireAuth }) {
  const limit = rateLimit({ windowMs: 60_000, max: 60, keyFn: (req) => `${clientIp(req)}:net:${req.user?.id || 'na'}` });
  app.get('/api/v1/net/usage', requireAuth, limit, (req, res) => {
    const g = gatewaysOfUser(db, req.user).find((x) => `${x.site}/${x.device}` === String(req.query.gw));
    if (!g || g.shared) return res.status(403).json({ error: 'forbidden_gateway' });
    res.json(netUsageOf(db, g.site, g.device));
  });
}
