# Giao diện PC ngang + đăng nhập bằng QR (xác nhận trên điện thoại)

Áp dụng cho **mọi giải pháp** (solutions/<id>): lớp PC nằm trong `webapp/index.html` nên theme/spec của từng giải pháp vẫn nạp như cũ; trang đăng nhập dùng chung.

## Giao diện PC ngang (`webapp/pc.css`, `webapp/pc.js`)
- Tự bật khi màn **≥1000 px, nằm ngang, có chuột** (`html.pc`). Điện thoại / máy tính bảng dọc: không đổi gì. `?pc=0` tắt, `?pc=1` bật lại (nhớ trong localStorage `pc-ui`; khi tắt có nút nhỏ "🖥 Giao diện PC" ở góc dưới).
- Thanh trên: đồng hồ, cỡ chữ A−/A+ (zoom 85–175 %), thu gọn thanh bên ◧, toàn màn hình ⛶ (phím F), **màn treo** 📺 (phím W: ẩn thanh bên, toàn màn hình, giữ màn hình sáng bằng Wake Lock; Esc thoát), 📱 về giao diện điện thoại. Phím 1–5 chuyển tab.
- Thẻ thiết bị xếp nhiều cột (`repeat(auto-fill, minmax(360px, 1fr))`), nội dung rộng hết màn thay vì khung 1180 px. Dữ liệu / điều khiển vẫn là `app.js` + `devices.js`; không có logic riêng.

## Đăng nhập bằng QR
```
PC (login.html, pc-login.js)        Server (qrLogin.js)                     Điện thoại (đã đăng nhập, pc-approve.js)
secret ← ngẫu nhiên (chỉ trong RAM)
start {sha256(secret)}  ───────────► id + pin 4 số (băm), hạn 2 phút
hiện QR = /qr.html#c=<id> + pin
                                                                    ◄─ quét QR (trong app hoặc camera máy)
                                    ◄─ lookup {id}: gắn với tài khoản, trả IP + trình duyệt của PC
                                                                       người dùng GÕ 4 số trên màn PC → Cho phép
                                    ◄─ approve {id, pin} (sensitiveStrict + reauth; 3 lần sai = huỷ)
poll {id, secret} ──────────────────► so sha256(secret); đã duyệt → cấp phiên MỘT lần (UPDATE nguyên tử)
◄── token (phiên giữ đăng nhập, EASY_KEEP_DAYS) → finishLogin
```
Bảo mật:
- `secret` không nằm trong QR → chụp lén QR không lấy được phiên. Server chỉ lưu băm của secret và pin.
- **Số đối chiếu**: điện thoại bắt người dùng gõ 4 số hiện trên màn PC → quét nhầm QR do người khác dựng thì không có số để gõ; điện thoại cũng hiện IP + trình duyệt của máy xin vào.
- Tài khoản quản trị (role admin / dashboard admin / đang khôi phục) KHÔNG dùng QR (kiểm lại lúc cấp phiên).
- Rate-limit theo IP (`QR_LOGIN_START_PER_10MIN`, mặc định 30) và theo người dùng; tối đa `QR_LOGIN_MAX_PENDING` yêu cầu cùng lúc; `QR_LOGIN_ENABLED=false` tắt hẳn.
- Phiên PC ghi nhận trong `qr_logins` (+ `sid`): Cài đặt → **Máy tính đã đăng nhập** liệt kê và **đăng xuất từng máy** (xoá `app_sessions`). Đăng nhập xong server báo "thiết bị mới" như mọi lần đăng nhập (`noteLogin`).
- Điều khiển vẫn theo `CONTROL_STEPUP` (hiện `false`: đã đăng nhập là đủ), không đổi.

Bảng: `qr_logins` (schema v26, chỉ thêm). Test: `node cloud/app/scripts/smoke-qr-login.js`.
