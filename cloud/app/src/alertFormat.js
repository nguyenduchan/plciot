/**
 * MẪU CHUẨN của mọi tin cảnh báo — docs/ALERTS.md §Mẫu chuẩn.
 * Ba mức:  urgent = KHẨN CẤP  → đổ chuông (app Android, Bark), Telegram + web push, nhắc tới khi bấm "Đã nhận"
 *          normal = CẢNH BÁO  → một tin qua các kênh đã liên kết + web push
 *          light  = THÔNG BÁO → chỉ web push
 * Thứ tự thông tin luôn là: mức → trạm → sự cố → chi tiết → thời gian.
 */
export const GRADES = ['urgent', 'normal', 'light'];
export const GRADE_LABEL = { urgent: 'KHẨN CẤP', normal: 'CẢNH BÁO', light: 'THÔNG BÁO' };
const PUSH_ICON = { urgent: '🔴', normal: '⚠', light: 'ℹ' };

export const pushTitle = (grade, subject) => `${PUSH_ICON[grade] || PUSH_ICON.normal} ${GRADE_LABEL[grade] || GRADE_LABEL.normal}${subject ? ` · ${subject}` : ''}`;

/** Tên nơi lắp bỏ chữ "Trạm" ở đầu: mẫu tin đã có sẵn chữ này. */
export const stationName = (s) => String(s ?? '').normalize('NFC').replace(/^\s*(trạm|tram)\s+/i, '');

function timeParts(ts) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { hh: p.hour, mm: p.minute, dd: p.day, mo: p.month };
}

/** → { fields: { gio, chitiet } } */
export function formatAlert({ detail, at }) {
  const t = timeParts(at);
  return { fields: { gio: `${t.hh}:${t.mm} ${t.dd}/${t.mo}`, chitiet: detail } };
}
