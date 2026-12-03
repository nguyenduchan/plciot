/**
 * MẪU CHUẨN của mọi tin cảnh báo (lời thoại cuộc gọi, SMS, web push) — docs/ALERT-CALL-SMS.md §Mẫu chuẩn.
 * Ba mức:  urgent = KHẨN CẤP  → gọi điện + SMS + web push
 *          normal = CẢNH BÁO  → SMS + web push
 *          light  = THÔNG BÁO → chỉ web push (miễn phí)
 * Thứ tự thông tin luôn là: mức → trạm → sự cố → chi tiết → thời gian.
 */
export const GRADES = ['urgent', 'normal', 'light'];
export const GRADE_LABEL = { urgent: 'KHẨN CẤP', normal: 'CẢNH BÁO', light: 'THÔNG BÁO' };
const PUSH_ICON = { urgent: '🔴', normal: '⚠', light: 'ℹ' };

export const noAccent = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').replace(/[^\x20-\x7e]/g, '');

export const pushTitle = (grade, subject) => `${PUSH_ICON[grade] || PUSH_ICON.normal} ${GRADE_LABEL[grade] || GRADE_LABEL.normal}${subject ? ` · ${subject}` : ''}`;

/** Tên nơi lắp bỏ chữ "Trạm" ở đầu: mẫu tin và kịch bản gọi đã có sẵn chữ này. */
export const stationName = (s) => String(s ?? '').normalize('NFC').replace(/^\s*(trạm|tram)\s+/i, '');

function timeParts(ts) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { hh: p.hour, mm: p.minute, dd: p.day, mo: p.month };
}

/**
 * @param {{station:string,type:string,detail:string,grade:string,at:number,code:string,test?:boolean}} a
 * @returns {{voice:string, sms:string, fields:Record<string,string>}}
 */
export function formatAlert(a, { smsTemplate = '', withSms = false } = {}) {
  const t = timeParts(a.at);
  const time = `${t.hh}:${t.mm} ${t.dd}/${t.mo}`;
  const label = a.test ? 'GỬI THỬ' : GRADE_LABEL[a.grade] || GRADE_LABEL.urgent;
  const place = stationName(a.station);
  const voice = [
    a.test ? 'Đây là cuộc gọi thử của hệ thống giám sát.' : 'Đây là cuộc gọi cảnh báo khẩn cấp từ hệ thống giám sát.',
    `Trạm ${place}.`, `Sự cố: ${a.type}.`, a.detail ? `Chi tiết: ${a.detail}.` : '',
    `Thời gian: ${Number(t.hh)} giờ ${Number(t.mm)} phút, ngày ${Number(t.dd)} tháng ${Number(t.mo)}.`,
    withSms ? 'Nội dung đã được gửi qua tin nhắn.' : '',
  ].filter(Boolean).join(' ');
  const fill = { mucdo: label, tram: a.station, loai: a.type, gio: time, chitiet: a.detail, ma: a.code };
  const plain = smsTemplate
    ? smsTemplate.replace(/\{(\w+)\}/g, (m, k) => fill[k] ?? m)
    : `[${label}] Tram ${place}: ${a.type}. ${a.detail ? `${a.detail}. ` : ''}Luc ${time}.`;
  // chi tiết dài thì cắt chi tiết, giữ nguyên giờ
  let sms = noAccent(plain);
  if (sms.length > 160 && !smsTemplate) sms = `${noAccent(`[${label}] Tram ${place}: ${a.type}.`).slice(0, 138)} Luc ${time}.`;
  return { voice, sms: sms.slice(0, 160), fields: fill };
}
