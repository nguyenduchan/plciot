# Giới hạn tải board Waveshare (Modbus TCP) — đo 2026-12-16

Cấu hình đo: board `mcu-0.7.27-dev`, bộ giả lập nhanh `PlciotModbusSimFast` (cổng 530–537, `tcp:1:128:8`, `--nodelay`, trả lời ~0,07 ms),
**mỗi field một nhóm đọc riêng** (xấu nhất: 1 giao dịch / field), poll 1000 ms, 4 máy giả lập (mỗi luồng đọc đúng một máy).

| Số field | Chu kỳ đọc | Tải (chu kỳ ÷ 1000 ms) | Ghi chú |
|---:|---:|---:|---|
| 48 | 176 ms | 18 % | |
| 100 | 394 ms | 39 % | ổn 8 phút: 0 lần khởi động lại, đọc đủ 102/102, RAM thấp nhất 33,7 KB, 13/16 socket |
| **150** | tb 737 ms (15/16 mẫu < 1 s, một cú vọt 1866 ms) | ~74 % | **cấu hình tối đa khuyến nghị** (cloud đang kết nối + gửi telemetry): ổn 8 phút, 0 khởi động lại, đọc đủ 152/152, gói giám sát 0,93/s |
| 190 | 741 ms lúc nạp; 0,8–1,2 s khi cloud gửi telemetry | 74–120 % | ổn 10 phút, 0 khởi động lại, cloud luôn Connected, đọc 191/192, gói giám sát 0,88/s |
| 200 | 840 ms | 84 % | |
| 240 | 938 ms | 94 % | |

**Tuyến tính ~4 ms mỗi giao dịch** (`Diag.Poll.Tcp`: ghi 3–6 ms + chờ trả lời 6–10 ms mỗi giao dịch, 4 luồng song song → ~270 giao dịch/giây cho cả board,
Ethernet W5500 và Wi-Fi giống nhau). Hai pha chiếm gần hết thời gian là ghi gói đi và chờ gói về qua ngăn xếp lwIP, không phải CPU thuần.
Field cùng thiết bị, địa chỉ liền nhau được gộp thành MỘT giao dịch → cấu hình thật nhiều field hơn con số trên.

## Lỗi tìm thấy và đã sửa
- `g_tcpBus` chỉ khởi tạo 2/4 khoá: luồng đọc 3 và 4 chạy KHÔNG khoá (`store.cpp`).
- Dòng lệnh USB dài (cấu hình ~1000 field) nối chuỗi từng ký tự làm task `loop` im > 8 s → `wdt:loop` (`serialcfg.cpp`, giữ chỗ theo cấp số nhân).
- Bản tin MQTT lớn hơn bộ đệm (cấu hình từ ~350 field) bị gửi lại không dừng (nghẽn log + CPU, kẹt USB): nay bị bỏ kèm log lỗi (`cloud.cpp txSend`).
- Rò socket: khe Modbus TCP bỏ không giữ socket mãi (commit `ee90305`).

## `wdt:cloud` ở tải cao — ĐÃ SỬA (2026-12-16)
Task cloud (bắt tay TLS tốn CPU) cùng ưu tiên 1 với 4 luồng đọc trên lõi 1 → ở ~190 field chỉ nhận ~1/6 lõi, khoảng im 10–14 s sát hạn 15 s,
board khởi động lại liên tục (16 lần / 12 phút). Sửa: **task cloud ưu tiên 2** (`kPrioCloud`, `main.cpp`; nó chủ yếu ngủ chờ mạng). Kết quả: 190 field ổn 10 phút, 0 khởi động lại.
Nâng ưu tiên LUỒNG ĐỌC lên 2 thì tệ hơn (đói `loop`/`sync`/`cloud`) — `kPrioLane = 1`.
Watchdog nay in kèm bước task đang ở (`wdtWhere`, vd `WATCHDOG: task "cloud" không phản hồi 15043 ms (hạn 15000) · bước cuối: ws.open`) để lần sau không phải đoán.

## Còn tồn đọng
- Khi DNS hỏng (7 s mỗi lần) ở đường dây/Wi-Fi, `connectMqtt` có thể im > 15 s; cần `wdtFeedSelf()` giữa các bước chặn trong `tryDirect` (phụ thuộc phần tái cấu trúc đường thẳng của phiên khác, chưa commit).
- Task `dns` im tới 13,9 s (hạn 25 s) khi DNS hỏng ở tải cao.
- Cổng USB kẹt không nhận lệnh ghi sau khi nạp / khi board khởi động lại liên tục (đọc vẫn được): reset bằng `esptool ... read_mac` (script thử tải tự làm).
- Chỉ 16 socket lwIP: 6 máy Modbus TCP là trần thực tế (13/16 ở 4 máy).

## Chạy lại
```powershell
.\tools\board-load-ramp.ps1 -SimHost <IP PC> -Fast -FastHosts 4 -FastGroups 100 -From 1 -Only -UsbLineMax 400000 -Quick -NoTele -Continue
.\tools\board-soak.ps1 -Minutes 10        # CSV: %TEMP%\board-soak.csv; tóm tắt: khởi động lại, RAM, socket, chu kỳ, task im lâu nhất
.\tools\board-find-limit.ps1 -Mode wifi  # tìm số field tối đa bằng chia đôi
```
Mọi việc chạm COM3 phải qua khoá `tools\board-lock.ps1` (xem `docs/BOARD-LOCK.md`).
