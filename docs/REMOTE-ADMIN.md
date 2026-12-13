# Cài đặt gateway từ xa — GatewayAdmin

GatewayAdmin (`tools/GatewayAdmin`) là app desktop của chủ hệ thống: cài đặt gateway của khách **qua internet**, dùng lại nguyên các trang thiết lập của GatewayApp (`RemoteForm`) — như kỹ thuật viên ngồi tại chỗ. App client thuần: **không chạy gateway** trên máy admin. GatewayApp của khách vẫn chỉ cài đặt trong cùng mạng LAN.

```
GatewayAdmin ──HTTPS, ký bằng khoá máy──▶ server (remoteAdmin.js) ──gw/<mqttId>/rpc, server ký rpc1|…──▶ gateway
             ◀──────────── {status, body} ◀── ghép các phần gw/<mqttId>/rpcr ◀────────────────────────┘
```

## Ai được làm gì

| | |
|---|---|
| Máy admin | Khoá ECDSA tự sinh lần đầu (`%LOCALAPPDATA%\PlciotGatewayAdmin\admin-key.bin`, DPAPI). Server chỉ nhận khoá **đăng ký qua SSH**: nút "🔑 Khoá máy này" chép sẵn lệnh `docker compose exec -T app node scripts/remote-admin-key.js add <tên> <SPKI>`. `list` / `disable <key_id>` để xem / thu hồi. Không có màn hình đăng nhập. |
| Mỗi yêu cầu | Header `X-Radm-Key/Ts/Nonce/Sig`, ký `radm1\|METHOD\|path\|ts\|nonce\|sha256(thân)`. Lệch giờ > 60 s hoặc nonce dùng lại → 401. |
| Chủ gateway | Webapp → Cài đặt → **Hỗ trợ từ xa**: bật/tắt từng gateway (mặc định **TẮT**, tắt có hiệu lực ngay). API `GET/PUT /api/v1/remote-support`. |
| Route được phép | `GET/PUT /api/config`, `GET /api/state`, `GET /api/config-message`, `POST /api/write`, `POST /api/device`, `GET /api/offline` (đổi chương trình logic: đề xuất → chủ trạm duyệt, xem `GATEWAY-LOGIC.md`; thử mất mạng chỉ tại chỗ), `GET /api/network`, `GET /api/wifi` (`ALLOWED` trong `remoteAdmin.js`). Chạy/dừng gateway, đăng ký cloud, đổi mạng/Wi-Fi, OTA, PC quản trị, lease: **chỉ tại chỗ**. |
| Gateway PC | `ScadaHost.RpcHandler` = `MainForm.HandleRpcAsync` (cùng bộ xử lý API LAN). Lưu cấu hình từ xa **giữ nguyên thông số cloud** (site/device/MqttId/host/khoá…) và trả lời trước rồi mới khởi động lại. |
| Nhật ký | `audit_log`: `radmin_rpc` (mọi lệnh ghi + đọc cấu hình: tên máy, route, gateway, mã trả lời), `radmin_consent_on/off`. |

## Gói tin

- `rpc` (server → gateway): `{"rid","ts","m","p","b":<base64 gzip thân>,"adm":<tên máy>,"sig"}`. Gateway kiểm chữ ký `rpc1|<mqttId>|<json>` bằng `CloudCmdKey` (chữ ký `cmd1` của lệnh điều khiển không dùng được ở đây và ngược lại), `ts` ±60 s, `rid` không lặp.
- `rpcr` (gateway → server): `{"rid","i","n","st","z"}` — gzip+base64 của trả lời, chia phần ≤ 3000 ký tự (đường ingest chặn gói > 4 KB). Server chỉ nhận phần từ đúng `mqttId` của yêu cầu, chờ tối đa 25 s.
- ACL broker (`mqttProvision.js`): `ctl` ghi `gw/+/rpc`; `ingest` đọc `gw/+/rpcr`; gateway đọc `gw/<id>/rpc`, ghi `gw/<id>/rpcr`. Người dùng app không đọc/ghi được.

## Kiểm thử

- Server: `node cloud/app/scripts/smoke-remote-admin.js` (26 kiểm tra: chữ ký, phát lại, lệch giờ, sửa thân, quyền chủ, route bị chặn, tách miền chữ ký, ghép trả lời lớn, gateway khác trả lời, ACL).
- Qua internet thật (bản Debug): `GatewayAdmin.exe --relaytest KQ --gw site/device` — đọc trạng thái/cấu hình, lưu cấu hình (gateway khởi động lại và nối lại cloud), thông số cloud không đổi được, route bị chặn, mở cửa sổ. 2026-11-26: 11/11 với gateway PC thử trên VPS, ~390 ms mỗi vòng.
- Board Waveshare (từ `mcu-0.3.9`): nghe `rpc`, thân gói base64 thường (`"enc":"b64"`). Route mở từ xa (`kRemote` trong `gateway-mcu/src/api.cpp`): xem trạng thái/cấu hình/nhật ký,
  `PUT /api/config` (cửa sổ cài đặt đầy đủ — board GIỮ mọi khoá `Cloud*`, `Site`, `Device`, `Mobile`, `MqttId`, `GatewayQr`, `Solution`, mật khẩu MQTT như gateway PC),
  `PUT /api/offline` có mã duyệt của chủ trạm (`GATEWAY-LOGIC.md`), `/api/mobile` + `/api/m/*` cài đặt hiện trường (`MOBILE-SETUP.md`). Ghi thử, DO, hoàn tất, gắn tài khoản: chỉ tại chỗ.
- Board qua internet thật (bản Debug): `GatewayAdmin.exe --fieldtest KQ --gw site/device [--child c]` — xem toàn bộ cấu hình, lưu từ cửa sổ cài đặt đầy đủ (tuỳ chọn mẫu + `Model`
  không mất), 📱 Cài đặt hiện trường (sửa, xung đột `Rev`, đọc thử, ghi thử bị chặn), chụp hai cửa sổ. 2026-11-28: đạt hết với board giả lập (gw-sim) nối VPS thật, ~130 ms mỗi vòng.

## Chế độ debug phần cứng (board Waveshare)

USB-C chỉ dùng cho lần nạp đầu. Sau đó: đọc lỗi bằng debug (`console`, `log`, `info`) → sửa mã → build → ký
(`cloud/scripts/sign-fw-vps.ps1`) → chủ trạm duyệt trên webapp → board tự tải, hỏng thì tự quay về bản cũ
(`OTA-APPROVAL.md`). File `firmware.elf` của mỗi bản được giữ cạnh `.bin` để giải mã backtrace trong `errors.log`.

Thay việc cắm cáp USB khi cần đọc / dò thiết bị nối với board từ xa.

| | |
|---|---|
| Ai bật | Chủ trạm: Cài đặt → Hỗ trợ từ xa → **Debug phần cứng** (cần đang bật hỗ trợ từ xa). KHÔNG tự tắt (tránh gián đoạn lúc quản trị đang quét / sửa): server nhắc chủ trạm bằng web push mỗi giờ, chủ tự tắt khi xong; tắt hỗ trợ từ xa là tắt luôn. |
| Admin dùng | `admin-board.html` → tab **Debug phần cứng** (`webapp/admin-debug.js`) → `POST /api/v1/radmin/debug` `{site, device, req:{Op}}`. |
| Thiết bị lạ | Tab debug → **Dò thiết bị lạ** (Modbus TCP: địa chỉ → vùng thanh ghi → gợi ý theo số đo điện lưới) → đối chiếu → **Lưu thành thiết bị mẫu** (`device_templates`). Chủ trạm thêm thiết bị cùng loại chỉ cần chọn mẫu. Thanh ghi đang bằng 0 không nhận ra được. |
| Đường đi | rpc `POST /api/debug`, server gắn `appr:"debug"` vào phần được ký. Board không nhận lệnh này qua LAN. |
| Lệnh (`Op`) | `info` (kèm lý do khởi động), `log`, `console` (dòng console mà trước đây phải cắm USB mới thấy, 32 KB gần nhất, mất khi khởi động lại), `wifi.scan`, `serial` (gửi / nhận thô RS485), `rtu.scan`, `tcp` (thô, chỉ IP nội bộ), `tcp.scan` — `gateway-mcu/src/debug.cpp`. |
| Bản firmware dev (`FW_DEV_PUBKEY2`) | Thêm các lệnh như cáp USB: `modem.at` (kết quả ở `console`), `modem.status`, `modem.run` (`Op2`), `dev.wifi`, `dev.https`, `dev.probe`, `dev.otadry`, `do.set` (`Ch`, `On` — cùng liên động / chế độ an toàn như lệnh tay). Bản phát hành không có. Không có nút trên giao diện: Claude / quản trị gọi thẳng `POST /api/v1/radmin/debug` bằng phiên admin. |
| Không làm được | (bản phát hành) Đóng / ngắt DO, đổi mạng / Wi-Fi / cloud / chủ, nạp firmware, xoá cấu hình, lệnh AT ghi vào modem, `wifi.set` / `dev.boot` từ xa, đọc RS485 khi modem 4G đang dùng cổng. |
| Lưu ý | Gửi thô qua RS485 / TCP tới được **mọi** thiết bị nối ngoài, kể cả lệnh làm thiết bị hoạt động — không qua giới hạn của chương trình logic. |
| Nhật ký | `audit_log`: `radmin_debug_on/off`, `radmin_debug` (từng lệnh); board ghi log từng lệnh. |


## Đo bộ nhớ từ xa

- `mem`: RAM trong / DMA / PSRAM (trống, thấp nhất, khối liền lớn nhất) và stack còn dư của từng task.
- `mem.detail`: khối heap đang dùng theo nhóm kích thước (≤64 … >4096 B) tách RAM trong và PSRAM, cùng kích thước cấu trúc cấu hình (`sizeof(Field)`, số field, số mục bảng tra, số ô đọc) — dùng để biết cấp phát nhỏ nào ngốn RAM trong khi có nhiều thiết bị. Tự động báo khi vượt ngưỡng: `docs/BOARD-HEALTH.md`.

## Chỉ làm khi đứng tại board (cửa sổ BOOT / USB), không làm từ xa

Nguyên tắc: thao tác mà làm sai thì board mất liên lạc (không cứu từ xa được) hoặc đổi trạng thái thiết bị thật → phải có người ở cạnh board.
Từ xa (rpc) chỉ cho xem, dò, sửa cấu hình thiết bị / logic (logic cần chủ trạm duyệt), OTA có duyệt, debug do chủ bật.

| Thao tác | Từ xa | Ghi chú |
|---|---|---|
| Chọn thứ tự đường mạng dây / Wi-Fi / 4G (`Route`), APN | KHÔNG | `PUT /api/m/modem`, `modem.set` (USB) — sai là board offline |
| IP / DHCP / đường ưu tiên (`/api/network`) | KHÔNG | không nằm trong `kRemote` (api.cpp) |
| SSID / mật khẩu Wi-Fi (`/api/wifi`, `wifi.set`) | KHÔNG | |
| Thông số cloud, danh tính, MqttId, đổi chủ / ghép PC / gắn tài khoản | KHÔNG | `PUT /api/config` từ xa giữ nguyên các khoá ghim; đổi chủ cần BOOT (`needBootForAccount`) |
| Đóng / ngắt DO, ghi thử (`/api/write`, `/api/m/do`, `do.set`) | KHÔNG | `do.set` (bản dev) cần cửa sổ BOOT |
| Gửi khung Modbus GHI (FC05/06/0F/10/16/17) qua debug `serial` / `tcp` | KHÔNG | trả `press_boot` 403; đọc (FC01-04) và quét vẫn từ xa được |
| Xoá cấu hình (giữ BOOT 10 s), `dev.boot` | KHÔNG | USB / tại chỗ |
| Nạp firmware trực tiếp qua LAN (`/api/ota`) | KHÔNG | từ xa chỉ qua OTA có chủ trạm duyệt |
