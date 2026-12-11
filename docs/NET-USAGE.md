# Đo dữ liệu qua 4G / dây mạng / Wi-Fi (board Waveshare)

Xem ở webapp: ⚙ gateway → **Data mạng**. Chỉ chủ gateway.

## Đo thế nào

| Đường | Cách đo | Độ chính xác |
|---|---|---|
| Dây mạng, Wi-Fi | chen vào `netif` của lwIP (`gateway-mcu/src/netmeter.cpp`), đếm mọi gói IP vào / ra | đúng số byte IP qua board: gồm tiêu đề IP/TCP, gói gửi lại, DNS, DHCP, ARP và **cả truy cập trong LAN** (GatewayApp, trang cài đặt điện thoại). Không tính hotspot cài đặt |
| 4G | byte qua cầu RS485 + tiêu đề gói, ACK, mở phiên (`consts.h`: `kNet4g*`) | **ước lượng**: TCP/IP nằm trong modem USR-DR502 nên board không thấy gói gửi lại, DNS, lưu lượng riêng của modem, cách nhà mạng làm tròn |

Data 4G còn lại = hạn mức chủ trạm nhập − đã dùng; sau khi bấm *Kiểm tra data với nhà mạng* thì lấy số nhà mạng báo làm mốc rồi cộng phần board đếm thêm (`webapp/sim-4g.js`).

## Gửi lên server

- Mỗi 15 phút (`kNetReportMs`), khi cloud đang nối: `gw/<id>/fwq {q:"net", d:[[ngày, ethTx, ethRx, wifiTx, wifiRx, 4gTx, 4gRx]]}`; ngày = số ngày Việt Nam kể từ 1970; số là **cộng dồn của ngày** nên mất gói không mất số.
- Gửi hôm qua + hôm nay; sau mất mạng lâu / khởi động lại thì gửi bù (tối đa 40 ngày).
- Board ghi flash trước khi gửi → mất điện chỉ mất phần đếm sau lần ghi cuối (≤ 15 phút).
- Server: bảng `net_usage` (schema 39), giữ giá trị lớn nhất, giữ 400 ngày; đọc qua `GET /api/v1/net/usage?gw=site/device`.
- Chi phí của chính việc báo qua 4G: khoảng 1 MB/tháng.
- Firmware cũ (không gửi `q:"net"`): webapp vẫn tính 4G theo bộ đếm trong gói `q:"sim"` × 1,1 như trước.

Test server: `node cloud/app/scripts/smoke-net-usage.js`.
