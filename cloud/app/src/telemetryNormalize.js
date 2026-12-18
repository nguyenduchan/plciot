/**
 * Chuẩn hoá telemetry về contract dùng cho monitor / history / UI.
 * Canonical: { schema: 2, d: { childId: { field: number } } }
 * Legacy conveyor: { schema: 1, r: [...] } — chấp nhận, không phải format cần cấu hình.
 * Không còn “ingest map” / format thương mại trên admin — gateway phải đóng gói đúng pack[].
 */
/**
 * Thống kê của một chu kỳ gửi (board tính khi chu kỳ gửi dài hơn nhịp đọc): mn / mx = nhỏ nhất / lớn nhất, bg / en = giá trị đầu / cuối
 * của chu kỳ, sw = số lần đổi trạng thái 0 ↔ 1 (chỉ DI / DO), còn `d` = trung bình. Cùng hình với d: { child: { field: số } }. Chỉ giữ số hữu hạn; sai hình thì bỏ.
 */
export const STAT_KEYS = ['mn', 'mx', 'bg', 'en', 'sw'];   // sw = số lần đổi trạng thái 0 ↔ 1 trong chu kỳ gửi (DI / DO; board đếm ở nhịp đọc nhanh hơn nhịp gửi) — là SỐ ĐẾM, cộng dồn chứ không lấy nhỏ nhất / lớn nhất
export function cleanStats(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined;
  const out = {};
  for (const [child, fields] of Object.entries(x)) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
    for (const [f, v] of Object.entries(fields)) if (typeof v === 'number' && Number.isFinite(v)) (out[child] ||= {})[f] = v;
  }
  return Object.keys(out).length ? out : undefined;
}
/** { mn, mx, bg, en } có mặt của một gói (để truyền cho bộ gộp / giữ lại khi lọc). */
export const statsOf = (c) => Object.fromEntries(STAT_KEYS.filter((k) => c?.[k]).map((k) => [k, c[k]]));
/** Bỏ thống kê của field không còn trong d (thiết bị chưa mua bị lọc khỏi d). */
export function restrictStats(c, d) {
  const out = { ...c, d };
  for (const k of STAT_KEYS) {
    if (!c[k]) continue;
    const r = {};
    for (const [child, fields] of Object.entries(c[k])) if (d?.[child]) for (const [f, v] of Object.entries(fields)) if (f in d[child]) (r[child] ||= {})[f] = v;
    if (Object.keys(r).length) out[k] = r; else delete out[k];
  }
  return out;
}

export function normalizeTelemetryPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'not_object' };
  }

  // Giao thức Dynamic Discovery gửi `data`; `d` là tên canonical — chấp nhận cả hai.
  const dd = data.d ?? data.data;
  if (dd && typeof dd === 'object' && !Array.isArray(dd)) {
    return {
      schema: 2,
      d: dd,
      r: Array.isArray(data.r) ? data.r : undefined,
      adapted: false,
    };
  }
  if (Array.isArray(data.r)) {
    return { schema: 1, r: data.r, adapted: false };
  }
  return { error: 'policy_telemetry_shape' };
}

/**
 * Parse buffer → canonical object cho policy + lưu history.
 */
export function resolveTelemetryMessage(_db, { payloadBuf }) {
  const text = payloadBuf.toString();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json', detail: 'telemetry' };
  }

  const norm = normalizeTelemetryPayload(data);
  if (norm.error) {
    return { ok: false, reason: 'policy_telemetry_shape', detail: norm.error };
  }

  const canonical = { schema: norm.schema };
  if (norm.d) canonical.d = norm.d;
  if (norm.d) for (const k of STAT_KEYS) { const x = cleanStats(data[k]); if (x) canonical[k] = x; }
  if (norm.r) canonical.r = norm.r;
  if (data.ts != null) canonical.ts = data.ts;
  if (data.bf === 1 || data.bf === true) canonical.bf = 1;   // gói bù dữ liệu lúc gateway offline (xem mqttIngest)

  return {
    ok: true,
    canonical,
    text: JSON.stringify(canonical),
    adapted: false,
    originalText: text,
  };
}
