# Giới hạn tải board Waveshare (Modbus TCP) — đo 2026-12-16

Cấu hình đo: board `mcu-0.7.27-dev`, bộ giả lập nhanh `PlciotModbusSimFast` (cổng 530–537, `tcp:1:128:8`, `--nodelay`, trả lời ~0,07 ms),
**mỗi field một nhóm đọc riêng** (xấu nhất: 1 giao dịch / field), poll 1000 ms, 4 máy giả lập (mỗi luồng đọc đúng một máy).

| Số field | Chu kỳ đọc | Tải (chu kỳ ÷ 1000 ms) | Ghi chú |
|---:|---:|---:|---|
| 48 | 176 ms | 18 % | |
| 100 | 394 ms | 39 % | **chạy ổn 8 phút**: 0 lần khởi động lại, đọc đủ 102/102, RAM thấp nhất 33,7 KB, 13/16 socket |
| 190 | 796 ms | 80 % | ngưỡng cảnh báo `load warn`; ở mức này task cloud bị đói CPU → `wdt:cloud` lặp (xem dưới) |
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

## Còn tồn đọng
- **`wdt:cloud` lặp ở tải ≥ ~80 %**: task cloud (bắt tay TLS tốn CPU) chung ưu tiên 1 với 4 luồng đọc trên lõi 1 → khoảng im 10–14 s sát hạn 15 s.
  Nâng ưu tiên luồng đọc lên 2 làm TỆ hơn (đói `loop`/`sync`/`cloud`) — đã hoàn tác (`kPrioLane = 1`).
- Khi DNS hỏng (7 s mỗi lần) ở đường dây/Wi-Fi, `connectMqtt` có thể im > 15 s; cần `wdtFeedSelf()` giữa các bước chặn trong `tryDirect` (phụ thuộc phần tái cấu trúc đường thẳng của phiên khác, chưa commit).
- Cổng USB kẹt không nhận lệnh ghi sau mỗi lần nạp / khi board khởi động lại liên tục (đọc vẫn được): reset bằng `esptool ... read_mac`.
- Chỉ 16 socket lwIP: 6 máy Modbus TCP là trần thực tế (13/16 ở 4 máy).

## Chạy lại
```powershell
.\tools\board-load-ramp.ps1 -SimHost <IP PC> -Fast -FastHosts 4 -FastGroups 100 -From 1 -Only -UsbLineMax 400000 -Quick -NoTele -Continue
.\tools\board-soak.ps1 -Minutes 10        # CSV: %TEMP%\board-soak.csv; tóm tắt: khởi động lại, RAM, socket, chu kỳ, task im lâu nhất
.\tools\board-find-limit.ps1 -Mode wifi  # tìm số field tối đa bằng chia đôi
```
Mọi việc chạm COM3 phải qua khoá `tools\board-lock.ps1` (xem `docs/BOARD-LOCK.md`).
