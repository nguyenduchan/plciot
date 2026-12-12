# Đo dữ liệu qua 4G / dây mạng / Wi-Fi (board Waveshare)

Xem ở webapp: ⚙ gateway → **Data mạng**. Chỉ chủ gateway.

## Đo thế nào

| Đường | Cách đo | Độ chính xác |
|---|---|---|
| Dây mạng, Wi-Fi | chen vào `netif` của lwIP (`gateway-mcu/src/netmeter.cpp`), đếm mọi gói IP vào / ra | đúng số byte IP qua board: gồm tiêu đề IP/TCP, gói gửi lại, DNS, DHCP, ARP và **cả truy cập trong LAN** (GatewayApp, trang cài đặt điện thoại). Không tính hotspot cài đặt |
| 4G | byte qua cầu RS485 + tiêu đề gói, ACK, mở phiên (`consts.h`: `kNet4g*`) | **ước lượng**: TCP/IP nằm trong modem USR-DR502 nên board không thấy gói gửi lại, DNS, lưu lượng riêng của modem, cách nhà mạng làm tròn |

### 4G đo thấp hơn nhà mạng (đo ngày 12/12/2026, u15/gw03, SIM Viettel KIDMAX30)

| Khoảng | Nhà mạng trừ (tin KTTK, làm tròn MB) | Board đếm |
|---|---|---|
| 09/12 23:13 → 10/12 17:52 | 9 MB | 3,8 MB |
| 10/12 17:52 → 11/12 08:44 | 4 MB | 2,4 MB |
| Cả hai | 13 MB | 6,2 MB (cộng 10 % tiêu đề: 6,8 MB) |

Board đo được khoảng **một nửa** (firmware cũ, chưa cộng tiêu đề; mẫu nhỏ, lúc đang phát triển). Chỗ thiếu:

- **Mất khi khởi động lại** (đã thấy trong số liệu): bộ đếm nằm trong RAM, chỉ ghi flash lúc báo server và mỗi 15 phút. Board khởi động liên tục thì chỉ còn phần đếm tới lúc vừa nối cloud (~3–10 KB mỗi lần).
- **Không nhìn thấy được** (chưa tách riêng được từng phần): gói TCP gửi lại, tuỳ chọn TCP, SYN của lần nối hỏng, modem tự nối lại 3 socket, DNS / giờ của modem, cách nhà mạng làm tròn theo phiên.

Bù ở webapp: server giữ 20 lần nhà mạng trả lời (`sim_check_log`, schema 44); hai lần trong cùng một đợt gói (cùng tên, số còn lại không tăng), chênh ≥ 10 MB → hệ số = nhà mạng ÷ board (1–3), nhân vào phần board đếm (sau mốc nhà mạng, hoặc cả chu kỳ khi chưa có mốc). Hệ số giữ qua chu kỳ cước, tính từ các lần báo trong 62 ngày gần nhất. Bảng theo đường mạng vẫn là số board đo.

Data 4G còn lại = hạn mức chủ trạm nhập − đã dùng; sau khi bấm *Kiểm tra data với nhà mạng* thì lấy số nhà mạng báo làm mốc rồi cộng phần board đếm thêm (`webapp/sim-4g.js`).

Kiểm tra lại 12/12/2026 21:27 (cùng SIM): nhà mạng còn 893 MB.

| Khoảng | Nhà mạng trừ | Board đếm | Tỷ lệ |
|---|---|---|---|
| 11/12 08:44 → 12/12 01:20 | 8 MB | 3,9 MB | 2,1 |
| 12/12 01:20 → 21:27 | 6 MB | 5,0 MB | 1,2 |
| Cả hai (hệ số webapp đang dùng) | 14 MB | 8,8 MB | 1,6 |

## Gửi lên server

- Mỗi 15 phút (`kNetReportMs`), khi cloud đang nối: `gw/<id>/fwq {q:"net", d:[[ngày, ethTx, ethRx, wifiTx, wifiRx, 4gTx, 4gRx]]}`; ngày = số ngày Việt Nam kể từ 1970; số là **cộng dồn của ngày** nên mất gói không mất số.
- Gửi hôm qua + hôm nay; sau mất mạng lâu / khởi động lại thì gửi bù (tối đa 40 ngày).
- Board ghi flash trước khi gửi → mất điện chỉ mất phần đếm sau lần ghi cuối (≤ 15 phút).
- Khởi động lại không mất điện (phần mềm, panic, watchdog): bộ đếm 2 ngày gần nhất còn trong RTC RAM (cập nhật mỗi giây), chỉ mất ~1 giây cuối. **Chưa phát hành** (sửa 12/12/2026, chưa nạp board nào).
- Server: bảng `net_usage` (schema 39), giữ giá trị lớn nhất, giữ 400 ngày; đọc qua `GET /api/v1/net/usage?gw=site/device`.
- Chi phí của chính việc báo qua 4G: khoảng 1 MB/tháng.
- Firmware cũ (không gửi `q:"net"`): webapp vẫn tính 4G theo bộ đếm trong gói `q:"sim"` × 1,1 như trước.

Test server: `node cloud/app/scripts/smoke-net-usage.js`.

### Đối chiếu với VPS (12/12/2026, đường thẳng, 10 phút, 40 lệnh bật/tắt)

Đếm gói ở VPS (iptables, gồm tiêu đề IP/TCP) cho cổng 8883 của đúng IP board, so với bộ đếm của board trong cùng khoảng:

| Chiều | VPS đo thật | Board tính | Lệch |
|---|---|---|---|
| Lên (board → VPS) | 39 123 B | 40 683 B | +4 % |
| Xuống (VPS → board) | 22 429 B | 22 261 B | −0,7 % |
| Cả hai | 61 552 B | 62 944 B | +2,3 % |

Cách tính của board đúng với phần lưu lượng tới VPS (modem hay gộp nhiều khung vào một gói nên cộng thừa chút ít tiêu đề chiều lên). Phần lệch lớn với nhà mạng (bảng trên) nằm ở thứ board không thấy; đối chiếu chính xác cần số nhà mạng (nút *Kiểm tra data với nhà mạng*).
