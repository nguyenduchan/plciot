// Giá: gói tài khoản miễn phí (TK) + giấy phép theo gateway (VND / thiết bị theo tháng / năm / trọn đời — plans.json → gatewayLicense.prices).
import { priceByDays, pricesByDays } from '../src/pricing.js';
import { licensePrices } from '../src/gatewayLicense.js';
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); };

const q = priceByDays('free', 3, 365);
ok(q.total === 0 && q.code === 'TK', 'gói tài khoản TK: 0đ');
ok(Object.keys(pricesByDays(11, 30)).join() === 'free', 'chỉ còn một gói tài khoản');
const p = licensePrices();
ok(p.month === 5000 && p.year === 50000 && p.lifetime === 100000, `giá / thiết bị: ${p.month} tháng, ${p.year} năm, ${p.lifetime} trọn đời`);
ok(p.year < p.month * 12 && p.lifetime > p.year, 'trả năm rẻ hơn 12 tháng; trọn đời đắt hơn một năm');
ok(p.freeDevices.mcu === 2 && p.freeDevices.pc === 0, 'board miễn phí 2 thiết bị, PC không có suất miễn phí');
ok(p.unlicensed.mcu.history === false && p.unlicensed.pc.history === false && p.unlicensed.pc.control === false, 'chưa có giấy phép: không lưu lịch sử; PC chỉ xem');
ok(p.licensed.retentionDays === 30 && p.licensed.storeEveryMs === 60000, 'có giấy phép: 1 mẫu/phút, giữ 30 ngày');
console.log(fails ? `${fails} lỗi` : 'smoke-pricing OK');
process.exit(fails ? 1 : 0);
