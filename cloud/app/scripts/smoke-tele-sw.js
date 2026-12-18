// Board báo số lần đổi trạng thái (sw) của chu kỳ gửi → bộ gộp cộng dồn vào dòng lưu; node scripts/smoke-tele-sw.js
import { createTeleAggregator } from '../src/aggregate.js';
import { resolveTelemetryMessage, statsOf } from '../src/telemetryNormalize.js';
let bad = 0;
const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } else console.log('ok  ', m); };
const T = 1_000_000 * 60_000, EV = 60_000;
const S = (o) => ({ mn: { c: { di1: o.mn } }, mx: { c: { di1: o.mx } }, bg: { c: { di1: o.bg } }, en: { c: { di1: o.en } }, ...(o.sw != null ? { sw: { c: { di1: o.sw } } } : {}) });

{   // board gửi mỗi 20 giây, mỗi gói kèm thống kê của chu kỳ
  const agg = createTeleAggregator();
  agg.add('k', T + 20_000, { c: { di1: 0.4 } }, EV, {}, S({ mn: 0, mx: 1, bg: 0, en: 0, sw: 2 }));   // 0→1→0: 2 lần đổi
  agg.add('k', T + 40_000, { c: { di1: 0.5 } }, EV, {}, S({ mn: 0, mx: 1, bg: 1, en: 0, sw: 1 }));   // nối từ chu kỳ trước (0) sang bg = 1: +1; trong chu kỳ 1→0: +1
  const row = agg.add('k', T + 70_000, { c: { di1: 0 } }, EV, {}, {});                               // sang cửa sổ mới → đẩy dòng cũ
  const p = JSON.parse(row.payload);
  ok(p.sw?.c?.di1 === 4, `sw cộng dồn: ${JSON.stringify(p.sw)} (2 + 1 chỗ nối + 1)`);
  ok(p.mn.c.di1 === 0 && p.mx.c.di1 === 1, 'mn / mx vẫn đủ');
}
{   // board cũ không gửi sw: không có khoá sw (dòng giữ nguyên như trước)
  const agg = createTeleAggregator();
  agg.add('k', T + 20_000, { c: { di1: 0.4 } }, EV, {}, S({ mn: 0, mx: 1, bg: 0, en: 0 }));
  const row = agg.add('k', T + 70_000, { c: { di1: 0 } }, EV, {}, {});
  ok(JSON.parse(row.payload).sw === undefined, 'board cũ không có sw: dòng lưu không thêm khoá sw');
}
{   // giá trị lạ bị kẹp, số âm / chữ không phá dòng
  const agg = createTeleAggregator();
  agg.add('k', T + 20_000, { c: { di1: 0.4 } }, EV, {}, S({ mn: 0, mx: 1, bg: 0, en: 0, sw: -5 }));
  agg.add('k', T + 30_000, { c: { di1: 0.4 } }, EV, {}, S({ mn: 0, mx: 1, bg: 0, en: 0, sw: 1e12 }));
  const p = JSON.parse(agg.add('k', T + 70_000, { c: { di1: 0 } }, EV, {}, {}).payload);
  ok(p.sw.c.di1 === 100000, `sw bị kẹp: ${p.sw?.c?.di1}`);
}
{   // đi qua chuẩn hoá: gói có sw được giữ trong statsOf (kể cả đường ghi bù)
  const r = resolveTelemetryMessage(null, { payloadBuf: Buffer.from(JSON.stringify({ schema: 2, d: { c: { di1: 0.5 } }, mn: { c: { di1: 0 } }, mx: { c: { di1: 1 } }, bg: { c: { di1: 0 } }, en: { c: { di1: 1 } }, sw: { c: { di1: 3 } } })) });
  ok(r.ok && r.canonical?.sw?.c?.di1 === 3 && statsOf(r.canonical).sw?.c?.di1 === 3, 'chuẩn hoá giữ sw (kể cả đường ghi bù: statsOf)');
}
process.exit(bad ? 1 : 0);
