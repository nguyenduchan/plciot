# Trang admin riêng (adminplc.dieukhientudong.net)

Trang admin tách khỏi web app: tên miền riêng, đăng nhập riêng, không nằm trong `plc.dieukhientudong.net`.

- **Cấu hình**: `ADMIN_HOST=<tên miền>` trong `cloud/.env` (+ `.\cloud\scripts\sync-vps.ps1 -Build`).
  Khi đặt, tên miền app trả 404 cho `admin.html`, `console.html`, `/api/admin/*`; tên miền admin chỉ phục vụ trang admin + API admin. Đường hầm SSH (`admin-tunnel.ps1`) vẫn dùng được.
- **Ai vào được**: chỉ tài khoản trong `ADMIN_DASHBOARD_USERS` (hiện: `nguyenduchan`), và từ Internet phải nằm trong `ADMIN_INTERNET_USERS`.
- **Face ID bắt buộc** (`ADMIN_REQUIRE_FACEID`, mặc định `true`): đăng nhập = mật khẩu + Face ID / vân tay (WebAuthn, userVerification bắt buộc, chỉ khoá nền tảng của máy). Khoá gắn với **tên miền admin** (`rpId` = `ADMIN_HOST`), lưu ở bảng riêng `admin_passkeys` — không lẫn với passkey của app và không dùng được cho tên miền khác. Lần đầu (chưa có khoá) sau khi đúng mật khẩu phải đăng ký Face ID ngay; thêm/xoá máy ở *Cài đặt admin → Face ID / vân tay* (thêm máy cần nhập lại mật khẩu; không xoá được khoá cuối cùng). Nên đăng ký ≥ 2 máy. Mất cả hai: vào bằng đường hầm SSH (`ADMIN_SSH_LOGIN`) rồi đăng ký lại. Vào qua đường hầm `localhost:8080` cần `ADMIN_WEBAUTHN_ORIGINS=http://localhost:8080`. Face ID thay cho Authenticator khi bật; sai nhiều lần cũng khoá 15 phút. Test: `node scripts/smoke-admin-faceid.js`.
- **Đăng nhập khi tắt Face ID** (`/admin-login.html`): tên đăng nhập + mật khẩu + mã Authenticator. Lần đầu chưa có Authenticator thì bắt buộc đăng ký ngay (`ADMIN_REQUIRE_TOTP=false` để bỏ). Sai 5 lần → khoá 15 phút. Phiên 8 giờ (`ADMIN_SESSION_HOURS`), token của app thường không dùng được ở đây.
- **Cài đặt** (`/admin-settings.html`): đổi mật khẩu, đổi Authenticator, xem/ngắt phiên, nhật ký đăng nhập admin, trạng thái cờ bảo mật.
- Mất điện thoại Authenticator: vào bằng đường hầm SSH (`ADMIN_SSH_LOGIN=true`) rồi đổi trong Cài đặt, hoặc xoá `totp_*` của user trong DB.

## Menu

| Mục | Nội dung |
|---|---|
| Khách hàng | Tìm, xem, sửa, khoá tài khoản; bấm một gateway của khách để sang trang Gateway |
| Gateway | Tìm một gateway → thẻ đầy đủ + tab Thông tin & sửa, Gói cước, Cài đặt board, Logic, Firmware, Khoá |
| Hỗ trợ | Chat; cấp gói cho đúng gateway của người đang chat |
| Hệ thống | Giám sát server, chặn MQTT, sức chứa & giải pháp, an ninh, cơ sở dữ liệu, firmware |
| Tài khoản của tôi | Mật khẩu, Face ID, Authenticator, phiên đăng nhập của admin |

Ô tìm (Khách hàng, Gateway) khớp mọi thứ đã khai, không cần dấu, nhiều từ phải khớp tất cả: họ tên và địa chỉ người dùng (`userContact.js`; người dùng tự nhập ở Cài đặt → Họ tên & địa chỉ, hoặc admin ghi hộ trên thẻ khách hàng), tên / chức năng / địa chỉ nơi lắp gateway, thiết bị con và tên thẻ, ghi chú, mã. Số điện thoại không tìm được (chỉ lưu mã băm).

## Cloudflare
Zero Trust → Networks → Tunnels → tunnel của dự án → **Published application routes** → thêm hostname `adminplc.dieukhientudong.net` → HTTP `app:3080`.
Lưu ý: Universal SSL miễn phí chỉ phủ tên một cấp (`*.dieukhientudong.net`), nên dùng `adminplc.dieukhientudong.net` (không phải `admin.plc.…`, cần Advanced Certificate Manager trả phí).
