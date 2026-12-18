/**
 * Gộp telemetry schema:2 theo cửa sổ thời gian khi LƯU vào DB (gói miễn phí: mỗi 1 phút một dòng).
 * Gateway chỉ gửi khi dữ liệu ĐỔI (kịp thời) hoặc đủ chu kỳ lưu (không đổi), nên mẫu thưa và KHÔNG đều. Vì vậy trung bình tính THEO THỜI GIAN
 * (giữ giá trị cho tới mẫu kế tiếp — "sample and hold"), không phải theo số mẫu: giá trị đứng yên 55 giây rồi đổi 5 giây vẫn ra trung bình đúng.
 *
 * Mỗi dòng lưu: d = trung bình theo thời gian, w = độ dài cửa sổ; mn / mx = nhỏ nhất / lớn nhất, bg / en = giá trị ĐẦU / CUỐI cửa sổ (từ 18/12/2026,
 * cho biểu đồ nến — trước đó chỉ lưu trung bình). Chỉ ghi cho field CÓ biến thiên (mx > mn): field đứng yên thì mn = mx = bg = en = d, đọc lại tự suy ra,
 * không tốn đĩa. Board gửi kèm mn / mx / bg / en của cả chu kỳ gửi (khi chu kỳ gửi dài hơn nhịp đọc) thì tính cả vào, nên gửi thưa vẫn không mất đỉnh.
 * Cửa sổ căn theo đồng hồ server: [bucket, bucket + everyMs); dòng lưu có ts = bucket (đầu cửa sổ).
 * Giá trị cuối của cửa sổ trước được GIỮ sang đầu cửa sổ sau nếu gateway còn gửi liên tục (mẫu cuối cách cuối cửa sổ <= 1,5 lần chu kỳ);
 * gateway im lặng lâu hơn thì không giữ (khoảng mất liên lạc không bị tính như có dữ liệu).
 * Cửa sổ cuối được đẩy ra khi sample kế tiếp sang cửa sổ mới hoặc khi sweep() thấy cửa sổ đã kết thúc.
 */
const num0 = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const is01 = (x) => x === 0 || x === 1;
export function createTeleAggregator() {
  const states = new Map();   // key -> { bucket, every, fields: Map("child\0field" -> {start,last,lastTs,area}), lastSampleTs, meta }
  const carry = new Map();    // key -> { bucket, every, until, values: Map(fieldKey -> value) }  (giá trị cuối của cửa sổ trước)

  function closeState(key, st) {
    const end = st.bucket + st.every;
    const d = {}, mn = {}, mx = {}, bg = {}, en = {}, sw = {};
    const held = new Map();
    for (const [k, a] of st.fields) {
      const [child, field] = k.split('\0');
      const area = a.area + a.last * Math.max(0, end - a.lastTs);   // giữ giá trị cuối tới hết cửa sổ
      const dur = end - a.start;
      (d[child] ||= {})[field] = round(dur > 0 ? area / dur : a.last);
      if (a.mx > a.mn) { (mn[child] ||= {})[field] = round(a.mn); (mx[child] ||= {})[field] = round(a.mx); (bg[child] ||= {})[field] = round(a.bg); (en[child] ||= {})[field] = round(a.en); }
      if (a.sw > 0) (sw[child] ||= {})[field] = a.sw;
      held.set(k, a.last);
    }
    states.delete(key);
    // giữ giá trị sang cửa sổ kế nếu mẫu cuối còn "mới" (gateway còn gửi)
    if (end - st.lastSampleTs <= st.every * 1.5) carry.set(key, { until: end, every: st.every, values: held });
    else carry.delete(key);
    if (!Object.keys(d).length) return null;
    return { ts: st.bucket, meta: st.meta, payload: JSON.stringify({ schema: 2, ts: st.bucket, w: st.every, d, ...(Object.keys(mn).length ? { mn, mx, bg, en } : {}), ...(Object.keys(sw).length ? { sw } : {}) }) };
  }

  /** Thêm một mẫu tại ts; trả về dòng { ts, meta, payload } cần lưu (cửa sổ trước vừa kết thúc) hoặc null. meta = thông tin người gọi cần để lưu (site/device). */
  function add(key, ts, d, everyMs, meta = null, ext = null) {
    const bucket = Math.floor(ts / everyMs) * everyMs;
    let out = null;
    let st = states.get(key);
    if (st && (st.bucket !== bucket || st.every !== everyMs)) { out = closeState(key, st); st = null; }
    if (!st) {
      if (states.size > 50_000) { states.clear(); carry.clear(); }   // chặn phình bộ nhớ; hệ quả chỉ là mất một cửa sổ
      st = { bucket, every: everyMs, fields: new Map(), lastSampleTs: ts, meta };
      states.set(key, st);
      const c = carry.get(key);
      if (c && c.until === bucket && c.every === everyMs) {   // cửa sổ liền kề: giá trị cũ còn hiệu lực từ đầu cửa sổ
        for (const [k, v] of c.values) st.fields.set(k, { start: bucket, last: v, lastTs: bucket, area: 0, mn: v, mx: v, bg: v, en: v, sw: 0 });
      }
      carry.delete(key);
    }
    st.lastSampleTs = ts;
    for (const [child, fields] of Object.entries(d || {})) {
      if (!fields || typeof fields !== 'object') continue;
      for (const [field, v] of Object.entries(fields)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const k = child + '\0' + field;
        // thống kê board đã tính cho chu kỳ gửi này (nếu có): đỉnh nằm trong chu kỳ không bị mất dù chỉ có một mẫu gửi lên
        const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : v);
        const lo = Math.min(v, num(ext?.mn?.[child]?.[field])), hi = Math.max(v, num(ext?.mx?.[child]?.[field]));
        const first = num(ext?.bg?.[child]?.[field]), end = num(ext?.en?.[child]?.[field]);
        // số lần đổi trạng thái mà board đếm trong chu kỳ gửi (nhịp đọc nhanh hơn nhịp gửi): cộng dồn, kẹp để gói lạ không phá số liệu
        const bsw = Math.max(0, Math.min(100000, Math.round(num0(ext?.sw?.[child]?.[field]))));
        const a = st.fields.get(k);
        if (!a) st.fields.set(k, { start: ts, last: v, lastTs: ts, area: 0, mn: Math.min(lo, first, end), mx: Math.max(hi, first, end), bg: first, en: end, sw: bsw });
        else {
          a.area += a.last * Math.max(0, ts - a.lastTs);
          a.prevEn = a.en; a.last = v; a.lastTs = ts; a.en = end;
          a.mn = Math.min(a.mn, lo, first, end);
          a.mx = Math.max(a.mx, hi, first, end);
          a.sw = (a.sw || 0) + bsw + (is01(a.prevEn) && is01(first) && a.prevEn !== first ? 1 : 0);   // + đổi ở chỗ nối hai chu kỳ gửi liền nhau trong cùng cửa sổ
        }
      }
    }
    return out;
  }

  /** Đẩy mọi cửa sổ đã kết thúc (bucket + every <= now). Trả mảng { key, ts, meta, payload }. */
  function sweep(now = Date.now()) {
    const rows = [];
    for (const [key, st] of [...states]) {
      if (st.bucket + st.every <= now) { const r = closeState(key, st); if (r) rows.push({ key, ...r }); }
    }
    for (const [key, c] of [...carry]) if (now - c.until > c.every * 2) carry.delete(key);   // dọn giá trị giữ đã quá hạn
    return rows;
  }

  return { add, sweep, size: () => states.size };
}

const round = (x) => Math.round(x * 1e6) / 1e6;
