/**
 * LỊCH SỬ LƯU VĨNH VIỄN, THƯA DẦN THEO TUỔI (plans.json → history.tiers, docs/HISTORY-TIERS.md).
 *   mới hơn tầng đầu : giữ nguyên (server lưu 1 dòng / phút / gateway)
 *   cũ hơn tầng N    : gộp còn 1 dòng mỗi bucketSec — trung bình theo thời gian, kèm nhỏ nhất / lớn nhất / đầu / cuối của cả ô (mn / mx / bg / en, từ 18/12/2026; dòng cũ chưa có thì lấy chính giá trị) — biết được cả khoảng 6 giờ hay 1 ngày dao động thế nào, không chỉ trung bình
 * Dữ liệu live và dữ liệu bù (src='bf') không trộn vào nhau. Sự kiện trạng thái / lệnh giữ nguyên; bản tin 'history' (bộ đếm
 * giờ do PLC giữ, mỗi phút một gói chồng lấn) chỉ giữ gói cuối mỗi ngày. Xử lý theo cửa sổ nhỏ, nhớ mốc đã gộp (compact_state).
 */
import { historyConfigRaw } from './entitlements.js';
import { gatewayEntitlement } from './gatewayLicense.js';

const DAY = 86_400_000;
const DEFAULT_TIERS = [{ olderThanDays: 30, bucketSec: 600 }, { olderThanDays: 180, bucketSec: 3600 }, { olderThanDays: 730, bucketSec: 86400 }];
const RAW_W = 60_000;                  // độ dài mà một dòng thô đại diện
const ROWS_PER_WINDOW = 96;            // cửa sổ xử lý = tối đa chừng này ô (≥ 6 giờ)

export function historyTiers() {
  const t = historyConfigRaw()?.tiers;
  const ok = (Array.isArray(t) ? t : DEFAULT_TIERS)
    .filter((x) => Number(x?.olderThanDays) >= 1 && Number.isInteger(x?.bucketSec) && x.bucketSec >= 60 && x.bucketSec <= 86400)
    .sort((a, b) => a.olderThanDays - b.olderThanDays);
  return ok.map((x) => ({ olderThanDays: Number(x.olderThanDays), bucketMs: x.bucketSec * 1000 }));
}

export function initHistoryTierTables(db) {
  db.exec('CREATE TABLE IF NOT EXISTS compact_state (site TEXT NOT NULL, device TEXT NOT NULL, bucket_ms INTEGER NOT NULL, until_ts INTEGER NOT NULL, PRIMARY KEY (site, device, bucket_ms))');
}

/** Gói bù chèn vào vùng đã gộp: lùi mốc để lần sau gộp lại vùng đó. */
export function markHistoryDirty(db, site, device, ts) {
  db.prepare('UPDATE compact_state SET until_ts = MIN(until_ts, (? / bucket_ms) * bucket_ms) WHERE site = ? AND device = ?').run(Math.floor(ts), site, device);
}

const round = (x) => Math.round(x * 1e6) / 1e6;
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Gộp các dòng schema:2 của một ô thời gian thành một payload (trung bình theo thời gian). Dòng cũ còn `agg` thì bỏ. */
export function mergeTelemetry(payloads, bucket, bucketMs) {
  const acc = new Map();   // "child\0field" -> { area, w, lo, hi }
  for (const p of payloads) {
    const w = Number(p.w) > 0 ? Number(p.w) : RAW_W;
    for (const [child, fields] of Object.entries(p.d || {})) {
      if (!fields || typeof fields !== 'object') continue;
      for (const [field, v] of Object.entries(fields)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const k = `${child}\0${field}`;
        const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : v);
        const lo = Math.min(v, num(p.mn?.[child]?.[field])), hi = Math.max(v, num(p.mx?.[child]?.[field]));
        const first = num(p.bg?.[child]?.[field]), end = num(p.en?.[child]?.[field]);
        const a = acc.get(k);
        const own = Number(p.sw?.[child]?.[field]) > 0 ? Number(p.sw[child][field]) : 0;   // số lần đổi 0 ↔ 1 ngay trong dòng này (dòng đã gộp trước đó)
        const is01 = (x) => x === 0 || x === 1;
        const bin = v >= 0 && v <= 1 && is01(lo) && is01(hi);   // dòng đã gộp có v phân số (tỷ lệ bật) nhưng nhỏ nhất / lớn nhất vẫn 0 / 1
        if (!a) acc.set(k, { area: v * w, w, lo, hi, first, end, sw: own, bin });   // payloads theo thứ tự thời gian: dòng đầu cho "đầu", dòng cuối cho "cuối"
        else {
          a.area += v * w; a.w += w;
          if ((a.end >= 0.5) !== (first >= 0.5)) a.sw++;   // đổi trạng thái giữa hai dòng liền nhau
          a.sw += own; a.bin &&= bin; a.end = end; if (lo < a.lo) a.lo = lo; if (hi > a.hi) a.hi = hi;
        }
      }
    }
  }
  const d = {}, mn = {}, mx = {}, bg = {}, en = {}, sw = {};
  for (const [k, a] of acc) {
    const [child, field] = k.split('\0');
    (d[child] ||= {})[field] = round(a.area / a.w);
    if (a.bin && a.sw > 0) (sw[child] ||= {})[field] = a.sw;   // chỉ trường 0 / 1 (DI, DO): số lần đóng cắt trong ô — biểu đồ vẽ cột số lần bật / tắt
    if (a.hi > a.lo) { (mn[child] ||= {})[field] = round(a.lo); (mx[child] ||= {})[field] = round(a.hi); (bg[child] ||= {})[field] = round(a.first); (en[child] ||= {})[field] = round(a.end); }
  }
  return { schema: 2, ...(payloads.some((p) => p.bf) ? { bf: 1 } : {}), ts: bucket, w: bucketMs, d, ...(Object.keys(mn).length ? { mn, mx, bg, en } : {}), ...(Object.keys(sw).length ? { sw } : {}) };
}

function compactWindow(db, site, device, from, end, bucketMs) {
  const rows = db.prepare("SELECT * FROM mqtt_events WHERE site = ? AND device = ? AND kind = 'telemetry' AND ts >= ? AND ts < ? ORDER BY ts, id").all(site, device, from, end);
  const groups = new Map();
  for (const r of rows) {
    const p = parse(r.payload);
    const shape = p?.d && typeof p.d === 'object' ? 'd' : 'r';   // 'r' = dòng kiểu cũ (thanh ghi / không có d)
    const bucket = Math.floor(r.ts / bucketMs) * bucketMs;
    const k = `${bucket}|${r.src || ''}|${shape}`;
    if (!groups.has(k)) groups.set(k, { bucket, shape, rows: [], payloads: [] });
    const g = groups.get(k); g.rows.push(r); g.payloads.push(p);
  }
  const del = db.prepare('DELETE FROM mqtt_events WHERE id = ?');
  let removed = 0;
  for (const g of groups.values()) {
    if (g.rows.length < 2) continue;
    if (g.shape === 'd') {
      const merged = mergeTelemetry(g.payloads, g.bucket, bucketMs);
      db.prepare("INSERT INTO mqtt_events (ts, site, device, kind, payload, o, i, a, c, s, src) VALUES (?, ?, ?, 'telemetry', ?, NULL, NULL, NULL, NULL, NULL, ?)")
        .run(g.bucket, site, device, JSON.stringify(merged), g.rows[0].src);
      for (const r of g.rows) del.run(r.id);
      removed += g.rows.length - 1;
    } else {
      // bộ đếm cộng dồn: giữ dòng cuối của ô; bit cảnh báo gộp (OR) để không mất cảnh báo thoáng qua
      const last = g.rows[g.rows.length - 1];
      const alarm = g.rows.reduce((x, r) => (r.a == null ? x : (x ?? 0) | r.a), null);
      db.prepare('UPDATE mqtt_events SET a = ? WHERE id = ?').run(alarm, last.id);
      for (const r of g.rows.slice(0, -1)) del.run(r.id);
      removed += g.rows.length - 1;
    }
  }
  // bản tin bộ đếm giờ của PLC: tầng nào cũng chỉ cần gói cuối mỗi ngày (mỗi gói đã chứa 49 giờ)
  removed += db.prepare(`DELETE FROM mqtt_events WHERE site = @site AND device = @device AND kind = 'history' AND ts >= @from AND ts < @end
    AND id NOT IN (SELECT MAX(id) FROM mqtt_events WHERE site = @site AND device = @device AND kind = 'history' AND ts >= @from AND ts < @end GROUP BY CAST(ts AS INTEGER) / ${DAY})`).run({ site, device, from, end }).changes;
  return removed;
}

function* compactSteps(db, now) {
  initHistoryTierTables(db);
  const gateways = db.prepare('SELECT site, device FROM hardware_devices').all()
    .map((g) => ({ ...g, e: gatewayEntitlement(db, g.site, g.device, now) }))
    .filter((g) => g.e.history && !(g.e.retentionDays > 0));
  const get = db.prepare('SELECT until_ts FROM compact_state WHERE site = ? AND device = ? AND bucket_ms = ?');
  const set = db.prepare('INSERT INTO compact_state (site, device, bucket_ms, until_ts) VALUES (?, ?, ?, ?) ON CONFLICT(site, device, bucket_ms) DO UPDATE SET until_ts = excluded.until_ts');
  const next = db.prepare("SELECT MIN(ts) AS t FROM mqtt_events WHERE site = ? AND device = ? AND kind IN ('telemetry','history') AND ts >= ?");
  for (const [i, tier] of historyTiers().entries()) {
    for (const g of gateways) {
      // gói chỉnh nhịp riêng cho tầng này thì gộp theo nhịp đó
      const bucketMs = g.e.plan?.tierSecs?.[i] > 0 ? g.e.plan.tierSecs[i] * 1000 : tier.bucketMs;
      const span = Math.ceil(Math.max(6 * 3_600_000, bucketMs * ROWS_PER_WINDOW) / bucketMs) * bucketMs;
      const limit = Math.floor((now - tier.olderThanDays * DAY) / bucketMs) * bucketMs;
      let from = get.get(g.site, g.device, bucketMs)?.until_ts ?? 0;
      while (from < limit) {
        const t = next.get(g.site, g.device, from)?.t;   // nhảy qua khoảng trống (gateway tắt lâu)
        if (t == null || t >= limit) break;
        from = Math.floor(t / bucketMs) * bucketMs;
        const end = Math.min(limit, from + span);
        const n = db.transaction(() => { const k = compactWindow(db, g.site, g.device, from, end, bucketMs); set.run(g.site, g.device, bucketMs, end); return k; })();
        from = end;
        yield n;
      }
    }
  }
}

/** Chạy hết một mạch (test). Trả số dòng đã bớt. */
export function compactHistory(db, now = Date.now()) { let t = 0; for (const n of compactSteps(db, now)) t += n; return t; }
/** Nhường vòng lặp sự kiện giữa các cửa sổ để nhận MQTT không đứng khi DB lớn. */
export async function compactHistoryAsync(db, now = Date.now()) {
  let t = 0;
  for (const n of compactSteps(db, now)) { t += n; await new Promise((r) => setImmediate(r)); }
  return t;
}
