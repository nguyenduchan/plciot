/**
 * LÝ DO RỚT KẾT NỐI do board báo (docs/KEEPALIVE.md). Board ghi lý do lúc phát hiện đứt, nối lại được thì gửi gw/<id>/fwq
 *   {q:"dc", ref, ts, c, t, off, up, rx, tx, n, e, via, lost}
 *   ref  mã bản ghi board đặt: bản ghi được lưu trên board tới khi gửi chắc chắn nên CÓ THỂ gửi lại — server bỏ bản trùng
 *   ts   giờ xảy ra (epoch giây, theo đồng hồ board; 0 = board chưa có giờ) · lost  số bản ghi board phải bỏ vì đầy
 *   c    còn có: err (lỗi nghiêm trọng /errors.log) · ota_fail · ota_badsig · ota_rollback · ota_denied · safe_mode (n = số lần lặp)
 *   c   mã lý do: ws_close (server gửi khung đóng) · tcp (TCP/TLS đóng, không có khung đóng) · ping (không có PINGRESP) · stall (đứng giữa gói)
 *       · tx (gửi lỗi) · proto (khung sai) · modem (4G: mất byte RS485 / modem không gửi được / đóng đường dữ liệu) · net (mạng dây/Wi-Fi mất)
 *       · restart (board tự nối lại vì đổi cấu hình) · lease · off · cfg · lost · boot (lần nối đầu sau khởi động: t = lý do khởi động)
 *   t   chi tiết dạng chữ · off  ms từ lúc đứt tới lúc nối lại (boot: từ lúc khởi động) · up  giây đã nối trước khi đứt
 *   rx/tx  giây kể từ lần cuối nhận / gửi được trước khi đứt (đường im lâu rồi đứt = có chặng đóng đường im → xem keep-alive)
 *   n   số lần nối hỏng trước khi được · e  lý do lần nối hỏng gần nhất · via  4g | wifi | eth
 * Chỉ để chẩn đoán: admin xem ở thẻ gateway (tab Thông tin), không cảnh báo ai. Mỗi gateway giữ KEEP lần, tối đa KEEP_DAYS ngày.
 */
const KEEP = 300;
const KEEP_DAYS = 90;
const RATE_MAX = 30, RATE_MS = 10 * 60_000;   // một board báo tối đa ngần này lần / 10 phút (board nối lại có lùi dần, quá nữa là bất thường)
const rate = new Map();

export const DROP_LABELS = Object.freeze({
  ws_close: 'Server đóng WebSocket',
  tcp: 'Đường TCP/TLS bị đóng',
  ping: 'Không có phản hồi ping',
  stall: 'Gói tin đứng giữa chừng',
  tx: 'Gửi lỗi',
  proto: 'Khung WebSocket sai',
  modem: 'Modem 4G',
  net: 'Mất mạng dây / Wi-Fi',
  restart: 'Board tự nối lại',
  lease: 'Gateway PC giữ board',
  off: 'Tắt kết nối cloud',
  cfg: 'Thiếu cấu hình',
  lost: 'Mất kết nối',
  boot: 'Khởi động',
  err: 'Lỗi nghiêm trọng',
  ota_fail: 'Cập nhật lỗi',
  ota_badsig: 'Firmware sai chữ ký',
  ota_rollback: 'Quay về bản cũ',
  ota_denied: 'Từ chối nạp firmware',
  safe_mode: 'Chế độ an toàn',
});

export function initGatewayDropTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_drops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL, device TEXT NOT NULL,
      at INTEGER NOT NULL,          -- server nhận báo (= lúc board nối lại)
      down_at INTEGER,              -- ước lượng lúc đứt = at - off
      cause TEXT NOT NULL, detail TEXT,
      off_ms INTEGER, up_s INTEGER, rx_idle_s INTEGER, tx_idle_s INTEGER,
      tries INTEGER, last_err TEXT, via TEXT, fw TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_drops ON gateway_drops(site, device, at);
  `);
  if (!db.prepare('PRAGMA table_info(gateway_drops)').all().some((c) => c.name === 'ref')) db.exec('ALTER TABLE gateway_drops ADD COLUMN ref TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_gateway_drops_ref ON gateway_drops(site, device, ref)');
}

const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '') || null;
const int = (v, max) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.min(Math.round(Number(v)), max) : null);

/** mcuOta.onFwRequest: board gửi fwq {q:"dc", …}. Trả về true khi đã lưu. */
export function dropIngest(db, dev, q, now = Date.now()) {
  const cause = String(q?.c || '');
  if (!/^[a-z_]{2,12}$/.test(cause)) return false;
  const k = `${dev.site}/${dev.device}`;
  const ref = /^[0-9a-f]{8,24}$/.test(String(q.ref || '')) ? String(q.ref) : null;
  // board gửi lại bản đã nhận (đứt trước khi board chắc là đã tới): bỏ qua, không tính vào hạn mức
  if (ref && db.prepare('SELECT 1 FROM gateway_drops WHERE site = ? AND device = ? AND ref = ?').get(dev.site, dev.device, ref)) return false;
  const r = rate.get(k) || { t: now, n: 0 };
  if (now - r.t > RATE_MS) { r.t = now; r.n = 0; }
  if (++r.n > RATE_MAX) return false;
  rate.set(k, r);
  if (rate.size > 20000) rate.clear();
  const off = int(q.off, 30 * 86_400_000);
  const fw = db.prepare('SELECT version FROM gateway_clients WHERE site = ? AND device = ?').get(dev.site, dev.device)?.version || null;
  const ts = int(q.ts, 4_102_444_800);
  const at = ts && ts > 1_700_000_000 && ts * 1000 <= now + 86_400_000 ? ts * 1000 : null;   // giờ board; không có thì ước theo off
  const lost = int(q.lost, 9999);
  const detail = [text(q.t, 160), lost ? `(board đã bỏ ${lost} bản ghi cũ vì đầy)` : null].filter(Boolean).join(' ') || null;
  db.prepare(`INSERT INTO gateway_drops (site, device, at, down_at, cause, detail, off_ms, up_s, rx_idle_s, tx_idle_s, tries, last_err, via, fw, ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(dev.site, dev.device, now, at ?? (off == null ? null : now - off), cause, detail, off,
      int(q.up, 10 * 365 * 86_400), int(q.rx, 10 * 365 * 86_400), int(q.tx, 10 * 365 * 86_400), int(q.n, 65_535), text(q.e, 120),
      /^(4g|wifi|eth)$/.test(String(q.via || '')) ? q.via : null, fw, ref);
  db.prepare(`DELETE FROM gateway_drops WHERE site = ? AND device = ? AND (at < ? OR id NOT IN
      (SELECT id FROM gateway_drops WHERE site = ? AND device = ? ORDER BY id DESC LIMIT ${KEEP}))`)
    .run(dev.site, dev.device, now - KEEP_DAYS * 86_400_000, dev.site, dev.device);
  return true;
}

/** Các lần rớt gần nhất của một gateway (mới trước), kèm nhãn tiếng Việt. */
export function recentDrops(db, site, device, limit = 20) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), KEEP);
  return db.prepare(`SELECT at, down_at AS downAt, cause, detail, off_ms AS offMs, up_s AS upS, rx_idle_s AS rxIdleS, tx_idle_s AS txIdleS,
      tries, last_err AS lastErr, via, fw FROM gateway_drops WHERE site = ? AND device = ? ORDER BY id DESC LIMIT ?`).all(site, device, n)
    .map((r) => ({ ...r, label: DROP_LABELS[r.cause] || r.cause }));
}

export function resetDropRate() { rate.clear(); }
