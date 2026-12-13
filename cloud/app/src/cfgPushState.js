// Trạng thái dùng chung của cfgPush.js, tách riêng (không import gì) để gatewayEnroll.js / gatewayLogin.js gọi mà không tạo vòng import.
// Board đăng ký lại (xoá cấu hình rồi ghép lại tài khoản) mất cấu hình đã nhận, nhưng băm cấu hình trên server không đổi →
// cfgPush tưởng board còn giữ và không đẩy lại (board im lặng, không có telemetry). Gọi cfgPushForget để lần quét sau đẩy lại.
const forgotten = new Set();
export function cfgPushForget(site, device) { if (site && device) forgotten.add(`${site}/${device}`); }
export function cfgPushTakeForgotten(key) { return forgotten.delete(key); }
