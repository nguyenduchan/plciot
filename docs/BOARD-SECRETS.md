# Mã hoá thông tin nhạy cảm trên board Waveshare

## Mã hoá những gì

| Mục | Nơi lưu | Bản mã |
|---|---|---|
| Mật khẩu Wi-Fi | NVS `gw` | `s.wifi_pass` |
| Mật khẩu MQTT | NVS `gw` | `s.cloud_pw` |
| Khoá danh tính board | NVS `gw` | `s.gw_key` |
| Mật khẩu APN | `/modem.json` | `PassS` |

Firmware và cài đặt thường (tên thiết bị, thanh ghi, logic, IP, tên Wi-Fi, tên và tài khoản APN) **không** mã hoá.

## Cách làm

- Mỗi board tự sinh một khoá HMAC ngẫu nhiên, ghi vào eFuse (cấm đọc) ở lần chạy đầu. Khoá AES-256-GCM suy ra từ khoá này (`gateway-mcu/src/secretbox.cpp`).
- Ghi eFuse **không hoàn lại**, dùng 1 trong 6 ô khoá. Nạp firmware qua USB vẫn như cũ.
- Giao diện không trả lại mật khẩu: Wi-Fi chỉ hiện tên mạng, API cấu hình trả mật khẩu MQTT rỗng, 4G chỉ báo `HasPass`. Thêm mục bí mật mới thì giữ quy tắc này và thêm vào `isSecretKey` (store.cpp) + `kNvsSecrets` (secretbox.cpp).

## Chống được gì, không chống được gì

- Chống: chép flash qua USB hoặc tháo chip nhớ ra đọc.
- **Không** chống: người tự viết firmware, nạp lên đúng board đó (không xoá flash) rồi dùng khối HMAC để giải mã. Muốn chặn phải bật Secure Boot + Flash Encryption.
- Mật khẩu APN còn được ghi vào modem 4G gắn ngoài; đọc được từ modem bằng lệnh AT.

## Cập nhật và quay về bản cũ

- Bản vừa cài qua OTA **chưa** mã hoá cho tới khi qua kiểm tra sức khoẻ; xác nhận xong board khởi động lại một lần rồi mã hoá (DO tắt trong lúc khởi động lại, lần đó mất khoảng 1 phút để xoá dấu vết cũ).
- Nạp mới qua USB thì mã hoá ngay lần chạy đầu.
- Đã mã hoá rồi mà cài firmware **cũ hơn bản có mã hoá**: bản cũ không đọc được bí mật. Qua OTA thì bản đó không nối được cloud và tự quay về. Qua USB thì phải nhập lại Wi-Fi và đăng ký lại; bản mã vẫn còn, nạp lại bản mới là dùng lại được.
- Xoá toàn bộ flash (`erase_flash`) mất cả bản mã; khoá eFuse còn nguyên và được dùng lại.

## Cần thử trên board thật trước khi phát hành

1. Board đang chạy bản cũ có Wi-Fi + MQTT + APN → OTA lên bản mới → sau khi xác nhận, khởi động lại, vẫn nối được, mã phần cứng không đổi.
2. `esptool read_flash` rồi tìm mật khẩu: không còn chữ thường.
3. Rút điện trong lúc đang xoá dấu vết cũ → bật lại, cấu hình còn đủ.
