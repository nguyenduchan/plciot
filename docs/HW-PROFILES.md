# Mã phần cứng nối với board (hồ sơ cài đặt)

Thêm một loại module / thiết bị mới **không nạp firmware**: dò từ xa → lưu thành dữ liệu → chủ trạm chọn mã.

| Loại | Dữ liệu | Chủ trạm chọn ở |
|---|---|---|
| Module RS485 → Ethernet (`kind: eth`) | `cloud/app/src/hw/*.json`, bảng `hw_profiles` | Thiết bị → **＋ Thêm thiết bị qua Ethernet** → **Module mới? Cài bằng board** |
| Modem 4G (`kind: modem`) | như trên; mặc định trong `gateway-mcu/src/modem_profile.h` | Thiết bị → **＋ Modem 4G** |
| Thiết bị Modbus sau module (công tơ, cảm biến…) | thiết bị mẫu `device_templates` | ô **Thiết bị mẫu có sẵn** khi thêm thiết bị |

Phần đọc số liệu giống nhau với mọi module đã đặt chế độ **Modbus TCP ↔ RTU** (IP, cổng, Slave ID). Phần **cài đặt** khác nhau theo hãng / đời → mỗi mã một hồ sơ. Module chỉ truyền trong suốt (RTU qua TCP) chưa đọc được. Đã kiểm trên thật: Waveshare RS485 TO ETH (B).

## Thiết bị mới

1. Chủ trạm bật **Debug phần cứng**; admin dò ở tab cùng tên (`docs/REMOTE-ADMIN.md`).
2. Thiết bị Modbus: **Dò thiết bị lạ** → đối chiếu → **Lưu thành thiết bị mẫu**.
3. Module / modem: tìm lệnh cài bằng ô gửi thô, sửa JSON ở **Mã module / modem** → **Lưu mã**.

## Lần sau, gateway khác

Mã thiết bị mẫu lưu trên máy chủ cả thanh ghi, Slave ID, baud, parity. Chủ trạm: **Thêm thiết bị qua Ethernet** → chọn mã → **Lưu**. Module còn mới: bấm **Cài bằng board** (baud / parity lấy sẵn theo mã) rồi Lưu.

## Tự nhận loại

Chủ trạm để **Tự nhận loại module**: board đọc trang cấu hình ở IP nhập vào (không nhập thì IP đích rồi IP xuất xưởng) và khớp `detect.find` của từng hồ sơ. Không khớp thì mới phải chọn mã. Loại module chưa có hồ sơ thì chưa cài được.

## Hồ sơ

`eth`: `factory {ip, boardIp}`, bảng mã `baud` / `parity` của module, `steps` = các HTTP POST (`port`, `path`, `form` có `{newIp} {gateway} {baud} {parity} {password}`, `find` = chữ phải có trong trả lời).
`modem`: `profile.set` = `[{at, v, opt}]` → `AT+<at>=<v>` (không đặt được đường dữ liệu, mật khẩu, lưu / xoá). `profile.cmd` = tập lệnh của mã: vào / thoát chế độ lệnh, lưu, khởi động lại, khôi phục gốc, tên lệnh đọc (`csq`, `imei`…), chuỗi lệnh chế độ SMS (`smsMode`, `{to}`), đầu số (3 chữ số) và cú pháp tra cứu `balance` / `data` / `promo`. Khoá thiếu dùng mặc định. Tin SMS gửi theo kiểu chế độ trong suốt (ghi thẳng ra cổng nối tiếp); modem chỉ gửi SMS bằng `AT+CMGS` cần firmware mới.

## Board làm gì

Chỉ lệnh chung, gói rpc server ký: `tcp` (kèm `Find`), `tcp.scan`, `net.temp` (đổi tạm IP Ethernet ≤ 120 s để với module còn IP xuất xưởng — chỉ khi board cắm thẳng, không router), `modem.profile` (hồ sơ mới không nối được cloud trong 10 phút thì tự bỏ).
Chủ trạm chỉ gửi được mã + IP / baud / parity / mật khẩu module (`POST /api/v1/gateway/hw`); lệnh luôn dựng từ hồ sơ.

Còn nằm trong firmware: giao thức ghép kênh đường dữ liệu và cách đặt socket của USR DR502-E, APN, định dạng trả lời `+TAG:`. Modem **hãng khác** ghép kênh kiểu khác vẫn cần firmware mới.
