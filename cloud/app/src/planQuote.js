/**
 * Giá mua vĩnh viễn một gateway (docs/BILLING.md). Giá gói niêm yết trong plans.json; số điểm cảm biến cố định theo gói.
 * Giá gói có lưu = giá gói Cơ bản + chi phí đĩa trong store.years năm ở nhịp đã gồm, làm tròn lên cho đẹp (giá niêm yết). Tuỳ chỉnh DUY NHẤT là nhịp lưu của từng khoảng
 * tuổi dữ liệu (storeRanges): giá = giá Cơ bản + chi phí đĩa ở các nhịp đã chọn, làm tròn lên store.roundTo, KHÔNG thấp hơn giá gói
 * (chỉnh thưa đi không được giảm tiền; thưa chỗ này bù dày chỗ khác thì không phải trả thêm).
 * store.copies = bản đang chạy + bản sao lưu: tiền sao lưu nằm trong giá.
 *   chi phí = tiền VPS cả kỳ × dung lượng trung bình theo từng ngày × số bản dữ liệu ÷ đĩa dùng được.
 */
import { tagPlanConfig, parseChoice, storeRanges } from './tagPlans.js';
import { historyTiers } from './historyTiers.js';

const GB = 1024 ** 3;
const DAY_S = 86_400;

/** Số dòng DB một gateway đang giữ ở ngày thứ `end`. */
function rowsAt(end, storeSec, tiers) {
  let rows = (Math.min(end, tiers[0]?.olderThanDays ?? end) * DAY_S) / storeSec;
  let every = storeSec;   // tầng sau không thể dày hơn dữ liệu đã gộp ở tầng trước
  tiers.forEach((t, i) => {
    every = Math.max(every, t.bucketMs / 1000);
    const span = Math.min(end, tiers[i + 1]?.olderThanDays ?? end) - t.olderThanDays;
    if (span > 0) rows += (span * DAY_S) / every;
  });
  return rows;
}

/** Byte một dòng lịch sử theo số điểm: nội suy giữa các mức đã đo, ngoài khoảng thì kéo dài đoạn gần nhất. */
export function rowBytesOf(tags) {
  const m = Object.entries(tagPlanConfig().store.rowBytes).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0]);
  if (tags <= m[0][0]) return m[0][1];
  let i = 1;
  while (i < m.length - 1 && tags > m[i][0]) i += 1;
  const [[x0, y0], [x1, y1]] = [m[i - 1], m[i]];
  return y0 + ((tags - x0) * (y1 - y0)) / (x1 - x0);
}

/** { dbGb: dung lượng một bản sau cả kỳ, cost: tiền đĩa VPS gateway này chiếm trong cả kỳ (VND) }. */
export function storageCost(tags, storeSec, tierSecs = []) {
  const s = tagPlanConfig().store;
  const tiers = historyTiers().map((t, i) => (tierSecs[i] > 0 ? { ...t, bucketMs: tierSecs[i] * 1000 } : t));
  const days = s.years * 365;
  let sum = 0;
  for (let d = 1; d <= days; d += 1) sum += rowsAt(d, storeSec, tiers);
  const bytes = rowBytesOf(tags);
  const vps = s.vpsVndMonth * 12 * s.years;
  return { dbGb: (rowsAt(days, storeSec, tiers) * bytes) / GB, cost: (vps * (sum / days) * bytes * s.copies) / (s.usableDiskGb * GB) };
}

/** { value, price (VND, một lần), extra (phần trả thêm cho nhịp lưu) } hoặc { error, status }. */
export function quote(choice) {
  const r = parseChoice(choice);
  if (r.error) return r;
  const { value } = r;
  const { plans, store } = tagPlanConfig();
  const p = plans[value.plan];
  const ranges = storeRanges();
  const used = p.history ? storageCost(p.tags, value.storeSec, ranges.slice(1).map((x) => value[x.key])) : { dbGb: 0, cost: 0 };
  const denser = ranges.some((x) => value[x.key] < x.includedSec);
  const price = denser ? Math.max(p.price, Math.ceil((plans.basic.price + used.cost) / store.roundTo) * store.roundTo) : p.price;
  return { value, price, extra: price - p.price };
}

/** Bảng giá công khai: gói đang bán + các khoảng tuổi dữ liệu chỉnh được nhịp lưu. */
export function priceList() {
  const { plans } = tagPlanConfig();
  return {
    plans: Object.values(plans).filter((p) => !p.hidden).map(({ id, label, price, tags, history, controlOnly, members }) => ({ id, label, price, tags, history, controlOnly, members })),
    ranges: storeRanges(),
  };
}
