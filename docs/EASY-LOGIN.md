# Đăng nhập dễ: mã SMS, Google, Facebook

Mã: `cloud/app/src/easyLogin.js`, `webapp/easy-login.js`, phần liên kết trong `webapp/account-login.js` (Cài đặt → Thông tin tài khoản; `oauth-return.js` giữ vé khi app khoá lúc quay về). Test: `node cloud/app/scripts/smoke-easy-login.js`.

## Quy tắc

- Không lưu số điện thoại: chỉ HMAC + 3 số cuối. Google / Facebook: chỉ mã định danh.
- Không tự gộp tài khoản. Người đã có tài khoản: đăng nhập như cũ rồi **Liên kết**; nếu bấm đăng nhập kiểu mới trước thì sẽ thành tài khoản mới (trống).
- Tài khoản quản trị không dùng được.
- Lỡ đăng nhập kiểu mới trước rồi mới liên kết: tài khoản sinh ra còn RỖNG (không mật khẩu / vân tay, không gateway, thiết bị, điểm) thì định danh được chuyển sang tài khoản đang đăng nhập và tài khoản rỗng bị khoá; có dữ liệu thì từ chối (`identity_taken`).
- **Điều khiển thiết bị vẫn cần vân tay / Face ID hoặc TOTP** như trước. Các thao tác nhạy cảm (xuất / xoá tài khoản, liên kết) cần xác thực lại; tài khoản tạo bằng SMS / Google / Facebook không có mật khẩu nên phải thêm vân tay / Face ID trước — chưa thử trên điện thoại thật.
- Rủi ro của SMS: bị chiếm SIM thì kẻ gian xem được dữ liệu (không điều khiển được nếu không có vân tay).

## Giữ đăng nhập

Phiên đăng nhập bằng SMS / Google / Facebook không khoá khi app ở nền hay mở lại; chỉ hết sau `EASY_KEEP_DAYS` (30) ngày không dùng, hoặc khi đăng xuất / "Đăng xuất mọi máy". Phiên này chỉ để **xem**: điều khiển vẫn cần vân tay / Face ID / TOTP. Mất máy không khoá màn hình = người nhặt được xem được dữ liệu và sửa được cài đặt cảnh báo → dùng "Đăng xuất mọi máy". Tài khoản mật khẩu giữ luật khoá cũ.

## Bật (`cloud/.env`)

```bash
LOGIN_SMS_ENABLED=true          # gửi qua ALERT_SMS_PROVIDER (dryrun = mã chỉ in ra log, đừng dùng trên production)
LOGIN_SMS_TEMPLATE=             # mặc định "Ma xac nhan cua ban la {code}" — phải khớp mẫu đăng ký với nhà cung cấp
LOGIN_SMS_PER_DAY=200           # trần chi phí toàn hệ thống; thêm: 3/số/giờ, 6/số/ngày, 40/IP/ngày
LOGIN_GOOGLE_CLIENT_ID=
LOGIN_GOOGLE_CLIENT_SECRET=
LOGIN_FACEBOOK_APP_ID=
LOGIN_FACEBOOK_APP_SECRET=
LOGIN_FACEBOOK_BUTTON=          # false = ẩn nút Facebook trên webapp, vẫn giữ khoá
```

**Facebook đang ẩn:** ứng dụng Meta "Giám sát PLC" chưa Publish được vì chưa xác minh doanh nghiệp, người ngoài ứng dụng bấm nút sẽ lỗi. Sau khi Publish: xoá dòng `LOGIN_FACEBOOK_BUTTON=false` trong `.env` rồi `docker compose up -d app`. Khi nút ẩn, tài khoản chỉ có Facebook cũng không có nút để đăng nhập lại.

Bạn tự tạo ứng dụng và dán khoá vào `.env`:

- Google Cloud Console → OAuth client loại *Web*, redirect URI `https://plc.dieukhientudong.net/api/login/oauth/google/callback`.
- Meta for Developers → Facebook Login, redirect URI `…/api/login/oauth/facebook/callback`; cần URL chính sách quyền riêng tư và chuyển app sang chế độ Live.

## Chưa kiểm chứng

- Google / Facebook thật (test dùng máy chủ giả).
- iPhone mở webapp từ màn hình chính: chuyển sang Google / Facebook rồi quay về có thể mở bằng Safari → báo hết phiên.
- `PRIVACY_NOTICE_VERSION` chưa tăng dù nội dung `privacy.html` đã thêm mục mới.
