# Keep-alive MQTT và chống báo "mất kết nối" giả

Áp dụng cho board Waveshare (MQTT qua WSS). Tính ngày 10/12/2026 từ số liệu thật của u15/gw03 (đi 4G).

## Đường đi và hạn đóng đường im

Board → (4G: RS485 → modem USR-DR502 → CGNAT nhà mạng) → Cloudflare (WebSocket) → cloudflared → HAProxy `:9002` → Mosquitto `:9002`

| Chặng | Đóng khi im (không có byte nào) | Nguồn |
|---|---|---|
| Mosquitto | 1,5 × keep-alive board báo trong CONNECT | chuẩn MQTT; `max_keepalive 120` (lớn hơn bị từ chối) |
| HAProxy | 120 s | `timeout tunnel` trong `cloud/config/haproxy.cfg` |
| Cloudflare | ~100 s | WebSocket qua proxy Cloudflare (giả định an toàn) |
| Modem USR | không đóng | `HEARTEN OFF`, `RSTIM 0`, socket `LONG` (modem.cpp) |
| NAT nhà mạng 4G | chưa đo, thường vài phút | |

Gọi **P** là khoảng board tự ping khi không nhận gì, **K** là keep-alive báo broker, **S** là thời gian 4G đọng gói (không có byte nào đi qua).

- Cloudflare / HAProxy: `P + S < 100`
- Broker: `P + S < 1,5 K`
- Board: PINGRESP phải về trong P (PubSubClient đặt mốc lúc gửi ping), nên `S < P`

## Trước và sau

| | P | K | Broker ngắt sau | 4G đọng tối đa chịu được | Board tự phát hiện đường chết | Ping/tháng |
|---|---|---|---|---|---|---|
| Trước (`mcu-0.5.1`) | 60 s | 60 s | 90 s | **~30 s** (broker là chặng hẹp nhất: 60 + S < 90) | ≤ 120 s | ~11,7 MB |
| Từ `mcu-0.5.2-dev` | 50 s | 75 s | 112 s | **~50 s** (board: S < 50; Cloudflare: 50 + S < 100) | ≤ 100 s | ~14 MB |

Mỗi lượt ping qua WSS/TLS/TCP tốn khoảng 270 byte (PINGREQ + PINGRESP + 2 ACK). Phần tăng thêm ~2 MB/tháng, dưới 1% của lưu lượng dữ liệu đo được (~350 MB/tháng, docs/MODEM-4G.md).

K = 75 giữ cho broker ngắt (112 s) trước HAProxy (120 s), như ghi chú trong haproxy.cfg. Board đặt `setKeepAlive(75)` trước CONNECT rồi `setKeepAlive(50)` sau khi nối (`cloud.cpp`, `consts.h`).

## Ngưỡng báo mất kết nối

Số liệu 30 ngày (258 lần server thấy offline): trung vị 7,6 s, p90 40 s, p95 63 s; chỉ 12 lần quá 90 s. Thời gian board nối lại sau một lần rớt: chờ ngẫu nhiên 0–30 s (chống bão nối lại) + mở đường 4G (~4–6 s) + bắt tay TLS 4G (≤ 12 s), tức ~50 s xấu nhất, ~75 s nếu thử hỏng một lần.

- **Web push**: chờ 90 s (`PUSH_OFFLINE_DELAY_SEC`, pushAlerts.js), có lại trước đó thì không gửi. Bỏ được ~95% báo giả, mất kết nối thật chỉ báo trễ 90 s.
- **Telegram / Bark / app Android**: giữ ngưỡng 5 phút (chủ trạm đặt được, alertCalls.js).
- **Có kết nối trở lại** (mọi gateway, gồm board Waveshare): kênh nào đã gửi tin "mất kết nối" thì gửi thêm một tin "Đã kết nối lại"; rớt ngắn chưa báo thì có lại cũng im. Web push theo trạng thái trong bộ nhớ (server khởi động lại giữa đợt mất thì không báo lại qua web push).

## Đọc lý do rớt

Board ghi lý do lúc phát hiện đứt vào hộp thư chẩn đoán kèm giờ xảy ra (cloud.cpp `noteLost`, diag.cpp), gửi `gw/<id>/fwq {q:"dc"}` khi nối lại. Lỗi nghiêm trọng (`/errors.log`) và sự kiện lỗi cập nhật cũng đi đường này.

- Chưa gửi được quá 60 s thì ghi flash (`/diag.log`), hai lần ghi cách nhau ít nhất 10 phút (trừ trước khi khởi động lại). Rớt chớp nhoáng không ghi flash.
- Giữ tối đa 24 bản; gửi mỗi 5 s một bản; xoá sau khi đường còn sống thêm 150 s, đứt sớm hơn thì gửi lại (server bỏ trùng theo `ref`).
- Lỗi cùng nội dung: tối đa một lần mỗi giờ. Server lưu vào bảng `gateway_drops` (gatewayDrops.js). Admin xem ở thẻ gateway, tab **Kết nối**.

| Mã | Ý nghĩa | Hướng xử lý |
|---|---|---|
| `modem` | 4G: mất byte RS485, modem báo không gửi được, hoặc đường dữ liệu bị đóng | dây RS485, sóng, nhà mạng |
| `ping` | không có PINGRESP trong 50 s | 4G đọng lâu, đường chết im lặng |
| `tcp` | TCP/TLS bị đóng, không có khung đóng WebSocket | xem cột "im trước khi đứt": gần 100–120 s là một chặng đóng đường im |
| `ws_close` | server gửi khung đóng (mã 1001 = Cloudflare / server tắt) | phía server / Cloudflare |
| `stall` / `tx` / `proto` | đứng giữa gói / gửi lỗi / khung sai | |
| `restart` | board tự nối lại vì đổi cấu hình / đường mạng | bình thường |
| `boot` | lần nối đầu sau khởi động; chi tiết = lý do khởi động (power_on, brownout, panic, wdt:…) | mất điện / treo |

Mosquitto ghi log từng lần nối / ngắt (`connection_messages true`). Dòng `has exceeded timeout` nghĩa là broker ngắt vì keep-alive hết hạn: đó là bằng chứng trực tiếp rằng cần nới thêm.

```bash
docker logs --since 24h plciot-mqtt 2>&1 | grep -E "exceeded timeout|scada-"
```
