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

## Kẹt cổng USB — ĐÃ SỬA (2026-12-16)
`HWCDC::begin()` xoá cờ ngắt mà không đọc FIFO nhận: gói máy tính gửi lúc board đang khởi động nằm lại, cổng từ chối mọi gói sau.
Tái hiện: khởi động im lặng 3/3 ổn, ghi trong lúc khởi động 4/4 kẹt; sau sửa 6/6 ổn (`serialCfgUnstick`, `serialcfg.cpp`).

## `wdt:cloud` khi DNS hỏng (2026-12-16)
Một lời gọi `connect()` TLS đã dài tới ~15 s (nối TCP 5 s + bắt tay 8–10 s), không báo sống giữa chừng được → hạn watchdog task cloud **30 s** (`kCloudWdMs`).
Đo đường dây với DNS hỏng thật: task cloud từng im 18,4 s (hạn cũ 15 s sẽ khởi động lại); sau sửa 190 field 10 phút + 10 field 3 phút: 0 lần khởi động lại.
Task `dns` im tới ~14 s là đúng thiết kế (lwIP chặn ≤ 7 s × tối đa 3 máy chủ = 21 s, hạn 25 s), không sửa.

## Còn tồn đọng
- Luồng đọc Modbus TCP đã hai lần im quá hạn (`wdt:pollt2`, `wdt:pollt4`, đường `dwg`, máy giả lập qua Ethernet) — chưa tái hiện lại được (20 phút ở 190/150 field: 0 lần).
  Nay watchdog ghi bước kẹt vào nhật ký lỗi (`GET /api/errors`, dòng `WATCHDOG: … · bước cuối: …`): lần sau xem ở đó.
- Ở 190 field chu kỳ đọc ~1 s, health "không đạt"; RAM trong thấp nhất 26 KB; task `loop` từng im 5,6 s (hạn 8 s). **Tối đa khuyến nghị vẫn là 150 field.**
- Chỉ 16 socket lwIP: 6 máy Modbus TCP là trần thực tế (13/16 ở 4 máy).

## Chạy lại
```powershell
.\tools\board-load-ramp.ps1 -SimHost <IP PC> -Fast -FastHosts 4 -FastGroups 100 -From 1 -Only -UsbLineMax 400000 -Quick -NoTele -Continue
.\tools\board-soak.ps1 -Minutes 10        # CSV: %TEMP%\board-soak.csv; tóm tắt: khởi động lại, RAM, socket, chu kỳ, task im lâu nhất
.\tools\board-find-limit.ps1 -Mode wifi  # tìm số field tối đa bằng chia đôi
```
Mọi việc chạm COM3 phải qua khoá `tools\board-lock.ps1` (xem `docs/BOARD-LOCK.md`).
