/**
 * Chuỗi số liệu cảm biến cho biểu đồ webapp (webapp/history-chart.js, docs/HISTORY-CHARTS.md).
 * Server gộp sẵn theo ô `step` (trung bình theo thời gian) nên mỗi đường chỉ tải vài trăm điểm, và webapp chỉ hỏi khoảng nó chưa có.
 *   GET /api/history/series?site=&gw=&step=&since=&until=&s=[["child","field"],…]&rev=
 *   → { history, step, since, until, t:[số thứ tự ô tính từ since], v:[[…giá trị|null] theo từng đường], oldest, rev, bfFrom, storeMs, levels }
 * `levels` = nhịp lưu theo tuổi dữ liệu đúng như gói của gateway mô tả: [[cũ hơn (ms), nhịp (ms), nhãn khoảng]] — biểu đồ vẽ theo đó.
 */
import { gatewayRetentionFloor, gatewayEntitlement } from './gatewayLicense.js';
import { gatewaysOfUser } from './mqttIds.js';
import { historyTiers } from './historyTiers.js';
import { storeRanges } from './tagPlans.js';

export const STEP_MIN = 10_000;   // nhịp lưu dày nhất gói cho chọn
export const STEP_MAX = 86_400_000;
export const MAX_BUCKETS = 2000;
export const MAX_SERIES = 32;
const RAW_W = 60_000;

const nameOk = (x) => typeof x === 'string' && x.length > 0 && x.length <= 64 && !/["\\\u0000-\u001f]/.test(x);
const round = (x) => Number(x.toPrecision(7));

/** `s` = JSON [["child","field"],…]. Trả null nếu sai dạng. */
export function parseSeries(raw) {
  let a;
  try { a = JSON.parse(String(raw || '')); } catch { return null; }
  if (!Array.isArray(a) || !a.length || a.length > MAX_SERIES) return null;
  return a.every((p) => Array.isArray(p) && p.length === 2 && nameOk(p[0]) && nameOk(p[1])) ? a : null;
}

/** Gộp trong SQLite (json_extract) — một lượt quét cho mọi đường, không kéo từng dòng vào JS. since/until phải là bội của step. */
export function querySeries(db, { site, device, series, since, until, step }) {
  const cols = series.map((_, k) => {
    const num = `json_type(payload, @p${k}) IN ('integer','real','true','false')`;
    return `SUM(CASE WHEN ${num} THEN json_extract(payload, @p${k}) * w END) / SUM(CASE WHEN ${num} THEN w END) AS v${k}`;
  }).join(', ');
  const args = { site, device, since, until, step };
  series.forEach(([child, field], k) => { args[`p${k}`] = `$.d."${child}"."${field}"`; });
  const rows = db.prepare(`
    SELECT CAST((ts - @since) / @step AS INTEGER) AS b, ${cols}
    FROM (SELECT CAST(ts AS INTEGER) AS ts, payload, COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.w') END, ${RAW_W}) AS w
          FROM mqtt_events
          WHERE site = @site AND device = @device AND kind = 'telemetry' AND ts >= @since AND ts < @until AND json_valid(payload))
    GROUP BY b ORDER BY b`).all(args);
  const t = [];
  const v = series.map(() => []);
  for (const r of rows) {
    if (series.every((_, k) => r[`v${k}`] == null)) continue;
    t.push(r.b);
    series.forEach((_, k) => v[k].push(r[`v${k}`] == null ? null : round(r[`v${k}`])));
  }
  return { t, v };
}

/** Nhịp của gói theo tuổi dữ liệu, cùng nhãn khoảng như trang Gói dịch vụ. */
export function planLevels(e) {
  const storeMs = e.plan?.storeMs || e.storeEveryMs || 60_000;
  const tiers = historyTiers();
  const labels = storeRanges().map((r) => r.label);
  return [[0, storeMs, labels[0]], ...tiers.map((t, i) => [t.olderThanDays * 86_400_000, e.plan?.tierSecs?.[i] > 0 ? e.plan.tierSecs[i] * 1000 : t.bucketMs, labels[i + 1]])];
}

/** Dấu mốc để webapp biết bộ nhớ đệm còn đúng không: gói BÙ đến sau (bfFrom) và phần đã bị xoá (oldest). */
export function seriesMarks(db, { site, device, rev }) {
  const top = db.prepare('SELECT MAX(id) AS id FROM mqtt_events').get().id || 0;
  const oldest = db.prepare("SELECT ts FROM mqtt_events WHERE site = ? AND device = ? AND kind = 'telemetry' ORDER BY ts LIMIT 1").get(site, device)?.ts ?? null;
  const bfFrom = rev > 0
    ? db.prepare("SELECT MIN(ts) AS t FROM mqtt_events WHERE site = ? AND device = ? AND kind = 'telemetry' AND +id > ? AND src = 'bf'").get(site, device, rev).t ?? null
    : null;
  const newest = db.prepare("SELECT ts FROM mqtt_events WHERE site = ? AND device = ? AND kind = 'telemetry' ORDER BY ts DESC LIMIT 1").get(site, device)?.ts ?? null;
  return { rev: top, oldest, newest: newest != null && oldest != null && newest >= oldest ? newest : null, bfFrom };
}

export function mountHistorySeries(app, { db, requireAuth, scopesOf, now = () => Date.now() }) {
  app.get('/api/history/series', requireAuth, (req, res) => {
    const site = String(req.query.site || '');
    const device = String(req.query.gw || '');
    if (!gatewaysOfUser(db, req.user).some((g) => g.site === site && g.device === device)) return res.status(403).json({ error: 'gateway_not_yours' });
    if (scopesOf && !scopesOf(req.user).includes('telemetry')) return res.status(403).json({ error: 'scope_denied' });
    const series = parseSeries(req.query.s);
    const step = Number(req.query.step);
    if (!series || !Number.isInteger(step) || step < STEP_MIN || step > STEP_MAX || step % 1000) return res.status(400).json({ error: 'bad_request' });
    const at = now();
    const until = Math.ceil(Math.min(Number(req.query.until) || at, at) / step) * step;
    let since = Math.floor(Number(req.query.since) / step) * step;
    if (!Number.isFinite(since) || since < 0 || since >= until) return res.status(400).json({ error: 'bad_range' });
    const e = gatewayEntitlement(db, site, device, at);
    if (!e.history) return res.json({ history: false });
    if ((until - since) / step > MAX_BUCKETS) return res.status(400).json({ error: 'range_too_fine' });
    const floor = gatewayRetentionFloor(db, site, device, at);
    const from = Math.max(since, Math.floor(floor / step) * step);
    const data = from < until ? querySeries(db, { site, device, series, since: from, until, step }) : { t: [], v: series.map(() => []) };
    if (from > since) data.t = data.t.map((b) => b + (from - since) / step);
    const marks = seriesMarks(db, { site, device, rev: Number(req.query.rev) || 0 });
    if (marks.oldest != null) marks.oldest = Math.max(marks.oldest, floor);
    const levels = planLevels(e);
    res.set('Cache-Control', 'no-store').json({
      history: true, step, since, until, ...data, ...marks,
      storeMs: levels[0][1], levels,
    });
  });
}
