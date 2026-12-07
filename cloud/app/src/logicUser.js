/**
 * CÀI ĐẶT CỦA CHỦ TRẠM trên một đầu ra (JSON "User" trong chương trình logic) — lớp NẰM TRONG giới hạn của quản trị viên:
 *   MaxOnSec  tự tắt sau (không vượt maxon của chương trình)
 *   Mode      "level": {Field,On,Off} — Field và ngưỡng phải nằm trong Allow.Level; On<Off = bật khi thấp, On>Off = bật khi cao
 *             "cycle": {OnSec,OffSec} — cần Allow.Cycle; không có Mode = điều khiển tay / hẹn giờ
 *   Seq       đổi mỗi lần lưu: gateway thấy User đổi thì bỏ trạng thái "tự động tạm nghỉ"
 * Gateway (offline.cpp, GatewayLogic.cs) kiểm lại đúng các giới hạn này. Gateway báo caps "user1" mới cho đặt.
 */
export const USER_CAP = 'user1';
const MIN_CYCLE_SEC = 60;

const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** @returns {{user: object|null} | {error: string}} user null = bỏ hết cài đặt. rule = đầu ra trong chương trình (có thể chỉ có Ch/Out). */
export function cleanUser(input, rule) {
  const u = {};
  const maxOn = input?.maxOnSec ?? 0;
  if (!int(maxOn, 0, 604800)) return { error: 'user_invalid' };
  if (maxOn && rule?.MaxOnSec && maxOn > rule.MaxOnSec) return { error: 'user_over_limit' };
  if (maxOn) u.MaxOnSec = maxOn;
  const limit = Math.min(maxOn || Infinity, rule?.MaxOnSec || Infinity);
  const mode = input?.mode || '';
  if (mode === 'level') {
    const a = (rule?.Allow?.Level || []).find((x) => x.Field === input.field);
    if (!a) return { error: 'user_not_allowed' };
    const on = input.on, off = input.off;
    if (!Number.isFinite(on) || !Number.isFinite(off) || on === off) return { error: 'user_invalid' };
    if (on < a.Min || on > a.Max || off < a.Min || off > a.Max) return { error: 'user_over_limit' };
    Object.assign(u, { Mode: 'level', Field: a.Field, On: on, Off: off });
  } else if (mode === 'cycle') {
    if (!rule?.Allow?.Cycle) return { error: 'user_not_allowed' };
    if (!int(input.onSec, MIN_CYCLE_SEC, 86400) || !int(input.offSec, MIN_CYCLE_SEC, 86400)) return { error: 'user_invalid' };
    if (input.onSec >= limit) return { error: 'user_over_limit' };
    Object.assign(u, { Mode: 'cycle', OnSec: input.onSec, OffSec: input.offSec });
  } else if (mode !== '') return { error: 'user_invalid' };
  return { user: Object.keys(u).length ? u : null };
}

/** Giữ cài đặt cũ của chủ trạm sau khi quản trị viên đổi chương trình: bỏ phần không còn được phép, kẹp "tự tắt sau" theo maxon mới. */
export function carryUser(old, rule) {
  if (!old) return null;
  const maxOnSec = old.MaxOnSec ? Math.min(old.MaxOnSec, rule?.MaxOnSec || old.MaxOnSec) : 0;
  let r = cleanUser({ maxOnSec, mode: old.Mode || '', field: old.Field, on: old.On, off: old.Off, onSec: old.OnSec, offSec: old.OffSec }, rule);
  if (r.error) r = cleanUser({ maxOnSec }, rule);
  return r.user ? { ...r.user, ...(old.Seq ? { Seq: old.Seq } : {}) } : null;
}
