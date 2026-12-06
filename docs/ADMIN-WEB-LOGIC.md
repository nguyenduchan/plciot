# Chuyển cài đặt từ app C# sang webapp (từ 2026-12-06)

**Quyết định:** không dùng GatewayApp / GatewayAdmin (C#) để cài đặt board Waveshare và làm giao diện quản trị nữa; mọi việc làm trên **webapp** (vẫn tải gói webapp về PC để nhẹ gánh server). Các app C# **chưa xoá**, tạm thời không dùng và không phát triển thêm.

## Đã chuyển
| Việc | Trước | Nay |
|---|---|---|
| Soạn logic offline phức tạp (do/field, need, block, maxon, timer, offline) | GatewayAdmin → 📝 Logic | **`/admin-logic.html`** (admin đăng nhập web; menu quản trị → *Logic offline*) |
| Duyệt + áp xuống board | webapp / GatewayApp | webapp của chủ trạm (không đổi): server gửi rpc PUT `/api/offline` kèm `appr` |
| Cài đặt board: cổng RS485, thiết bị RS485, tên DI/DO, đọc thử | GatewayAdmin → 📱 Cài đặt hiện trường | **`/admin-board.html`** tab *RS485 / thiết bị*, *DI / DO* |
| Thư viện thiết bị mẫu | GatewayAdmin → 📚 Thiết bị mẫu | `/admin-board.html` tab *Thiết bị mẫu* (sửa JSON, nhân bản, xoá, nhập) |
| Cấu hình đầy đủ + nhật ký | GatewayAdmin (cửa sổ cài đặt đầy đủ) | `/admin-board.html` tab *Nâng cao* (`GET/PUT /api/config`, `GET /api/events`) |

## Trang `/admin-logic.html`
Danh sách gateway (lọc theo chủ / mã) · trình soạn text có chèn nhanh + danh sách tên `do1`, `di3`, `tb.field` lấy từ bản tin config của board · kiểm tra tự động khi gõ (server dịch → bảng tiếng Việt, hàng thay đổi tô màu) · **Gửi đề xuất** → chủ trạm duyệt. Cú pháp: `docs/GATEWAY-LOGIC.md`.

## Trang `/admin-board.html` (board Waveshare từ xa)
Gọi API LAN của board qua `POST /api/v1/radmin/rpc` (cùng `/api/m/*` với trang điện thoại tại chỗ). Cần chủ trạm bật **Hỗ trợ từ xa**; board chỉ cho sửa khi *cài đặt hiện trường* đang bật (trang có nút **Bật cài đặt hiện trường** → `PUT /api/mobile`). Hai người sửa cùng lúc: `Rev` xung đột → tải lại. Tự làm mới 4 giây.
**Chỉ tại chỗ (không có trên web):** ghi thử xuống thiết bị, bật/tắt DO, hoàn tất lắp đặt, gắn tài khoản, modem 4G, đổi mạng/Wi-Fi, OTA.

## Bảo mật
- Route `/api/v1/radmin/gateways` và `/api/v1/radmin/logic{,/check,/propose}` nhận **hai cách vào**: khoá máy GatewayAdmin (header `x-radm-key`, như cũ) hoặc **phiên admin web** (`requireAdminAny` trong `remoteAdmin.js`: phải là admin dashboard).
- Phiên web: gửi đề xuất đi qua `reauth` (vân tay / Authenticator khi đã bật). Người soạn ghi `web:<tên>` trong đề xuất + nhật ký.
- Logic: chủ trạm vẫn phải **duyệt** mới áp dụng; `/admin-logic.html` không ghi thẳng xuống board (`PUT /api/offline` bị chặn ở rpc).
- `rpc` và `/api/v1/radmin/templates*` cũng nhận phiên admin web: đọc (GET, `/api/m/catalog`, `/api/m/probe`) không cần reauth, ghi (PUT/POST còn lại, sửa/xoá mẫu) phải reauth; danh sách route cho phép `ALLOWED` giữ nguyên; chủ trạm tắt Hỗ trợ từ xa là chặn ngay.
- Test: `node cloud/app/scripts/smoke-gateway-logic.js` (nhóm "admin vào bằng PHIÊN WEB").

## Đã chuyển thêm (2026-12-06): OTA firmware + giờ board — `/admin-ota.html`
- `GET /api/v1/radmin/ota` (`mountOtaAdmin`, mcuOta.js; phiên admin web hoặc khoá máy): bản phát hành từng kênh (chính thức / dev), mỗi board đang chạy bản nào, có bản mới không, chủ trạm đã duyệt (cửa sổ 15 phút) chưa. **Chỉ đọc**: admin không duyệt thay chủ, không đẩy firmware — vẫn cần chữ ký nhà phát triển + chủ trạm bấm duyệt (`docs/OTA-APPROVAL.md`). Ký bản dev vẫn `cloud/scripts/sign-fw-vps.ps1`.
- **Giờ board không cần admin chỉnh**: board có MQTT/WSS tự hỏi server (`fwq {q:"time"}`) nhận gói giờ ký cmd1 + nonce → không cần `BoardTimeSync` của gateway PC. Trang hiện cột *Nguồn giờ* (`TimeSource` từ `/api/state` qua relay). Board là slave của gateway PC (không lên internet) vẫn cần GatewayApp đẩy giờ/firmware qua LAN — phần C# tạm dừng, chưa có đường thay.
- Test: `node scripts/smoke-ota-admin.js`; mô phỏng NGƯỜI THẬT trên firmware thật (gw-sim): `py tools/offline_logic_human_test.py` (trạm bơm: chủ trạm duyệt/Rev cũ/chương trình sai, need+hold, liên động hai chiều, mất điện có lại giữ chương trình). Cần `.\gateway-mcu\build.ps1 -Sim`.

## Chưa chuyển (còn trong C#)
1. Các trang GatewayAdmin còn lại: hỗ trợ từ xa (khoá máy), chat.
2. Board slave của gateway PC (không có internet): giờ + firmware qua LAN (`BoardTimeSync`, `BoardOtaRelay.cs`) chưa có đường thay.
3. Chỉ tại chỗ như trên (ghi thử, DO, modem 4G, mạng).

## Trang soạn logic — 4 tab + Code nâng cao (2026-12-07)
`admin-logic.html` có tab **🧩 Giao diện** (form theo đầu ra, bộ chọn 📂 thanh ghi/đầu ra theo cây thiết bị kèm giá trị hiện tại, mẫu dựng sẵn), **🗺 Bản đồ I/O** (nguồn đọc → đầu ra, liên động), **🧪 Mô phỏng** (đặt DI/thanh ghi/giờ/mất mạng giả, xem từng đầu ra bật hay tắt và lý do — gần đúng, board mới là chuẩn) và **⌨ Code** (text DSL có tô màu, đánh dấu dòng lỗi, gợi ý tên). Cảnh báo giới hạn/xung đột hiện dưới mọi tab. Mọi tab dùng chung MỘT text (`#lg-text`); form viết lại text nên bỏ chú thích `#`. Phần gì form không biểu diễn được thì viết ở tab Code. Thông tin gateway: `GET /api/v1/radmin/logic/info`. File: `webapp/admin-logic-ui.js` (form), `admin-logic-tools.js` (bản đồ, mô phỏng, cảnh báo, trình soạn Code).
