# Khóa board Waveshare (nhiều phiên / Task cùng máy)

Nhiều phiên Claude (và người) cùng dùng MỘT board + MỘT cổng COM3 trên máy này. Nạp firmware, thang tải, `modem.at`, đọc log USB… không được chạy cùng lúc (cổng bị khóa "Access denied", nạp hỏng, modem bị cấu hình lại, số đo lệch). Mọi việc chạm board qua USB phải lấy **khóa dùng chung** `tools\board-lock.ps1`.

```powershell
.\tools\board-lock.ps1 -Status                                   # ai đang giữ, để làm gì, hết hạn lúc nào
.\tools\board-lock.ps1 -Acquire -Owner loadtest -Purpose loadtest -TtlMin 120 -WaitMin 30
.\tools\board-lock.ps1 -Renew   -Owner loadtest -TtlMin 120      # việc dài: gia hạn định kỳ
.\tools\board-lock.ps1 -Release -Owner loadtest                  # -Force chỉ khi chắc phiên kia đã chết
```
Mã thoát 2 = board đang bị phiên khác giữ → CHỜ hoặc làm việc khác, không tranh. Khóa tự hết hạn theo TTL (mặc định 60 phút), cùng `-Owner` gọi lại = gia hạn. Tệp khóa: `%ProgramData%\plciot-board-lock\board-COM3.json` (đừng đặt tên `COM3.json`: tên thiết bị Windows).

Đã gắn sẵn:
- `gateway-mcu\build.ps1 -Upload`: lấy khóa `flash` (chờ tới 30 phút, TTL 20 phút), trả khóa khi xong / lỗi. Nạp firmware CHỈ qua lệnh này (không `pio run -t upload` trần).
- `tools\board-usb.ps1`: lấy khóa ngắn `usb` mỗi lần gửi lệnh; phiên đang giữ khóa dài đặt `$env:PLCIOT_BOARD_OWNER = <Owner của mình>` để dùng lại khóa của chính nó.
- Việc dài khác (thang tải `board-load-ramp.ps1`, thử 4G…): người chạy lấy khóa `-Purpose loadtest` TRƯỚC khi mở COM, trả sau; ghi rõ firmware (`-Fw`).

Quy tắc phiên: thấy `-Status` có người giữ thì KHÔNG nạp / mở COM / đổi công tắc `direct-mqtt` (đổi đường Cloud của board làm lệch số đo của phiên đang thử). Xong việc nào trả khóa việc đó.

## Build và nạp CHUNG (không phân biệt Task)
Mọi Task build / nạp / ký firmware Waveshare bằng MỘT lệnh, không viết script riêng theo phiên bản (các `gateway-mcu\.release-07xx.ps1` là bản lặp, đừng tạo thêm):
```powershell
.\gateway-mcu\build.ps1 -PioEnv waveshare-dev -Version mcu-0.7.27-dev                    # chỉ build
.\gateway-mcu\build.ps1 -PioEnv waveshare-dev -Version mcu-0.7.27-dev -Upload            # build + nạp USB (khóa COM3)
.\gateway-mcu\build.ps1 -PioEnv waveshare-dev -Version mcu-0.7.27-dev -Sign -Added @('…') -Fixed @('…')   # build + ký + lên VPS (update log bắt buộc)
```
Script tự đặt PlatformIO (`C:\pio`, `PLATFORMIO_OFFLINE=1`, UTF-8 cho esptool), cờ `-DFW_VERSION`, và lấy khóa: `BUILD` (thư mục `.pio\build` dùng chung — hai build chồng nhau làm pio dọn / ghi đè nhau: WinError 32/145, "opening dependency file") rồi `COM3` khi `-Upload`. Khóa `BUILD` xem bằng `tools\board-lock.ps1 -Status -Com BUILD`.
