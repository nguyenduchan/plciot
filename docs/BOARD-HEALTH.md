# Sức khoẻ board (health-manager)

Board Waveshare (`gateway-mcu/src/health.cpp`) tự đo và **chỉ báo lên server khi có chuyện**, giống health-manager trong telematics — không gửi liên tục (tiết kiệm data 4G).

## Board đo gì (mỗi 30 giây, thread cloud)

| Loại (`k`) | Số đo | warn | crit |
|---|---|---|---|
| `heap` | RAM trong trống | < 24 KB | < 16 KB (dưới 12 KB trong 60 s = tự khởi động lại `wdt:mem`) |
| `block` | Khối RAM liền lớn nhất (bắt tay TLS cần ~17 KB) | < 14 KB | < 9 KB |
| `psram` | PSRAM trống | < 25 % | < 10 % |
| `fs` | Flash LittleFS đã dùng | > 80 % | > 92 % |
| `stack` | Stack task còn dư ít nhất | < 1024 B | < 512 B |
| `gap` | Task im lâu / hạn watchdog (trong cửa sổ đo) | ≥ 50 % | ≥ 80 % |
| `temp` | Nhiệt độ chip | > 75 °C | > 85 °C |
| `crash` | Khởi động lại bất thường LIÊN TIẾP (`panic`, `int_wdt`, `task_wdt`, `wdt`, `wdt:*`, `brownout`) | 1 lần | ≥ 3 lần |
| `dev` | Số thiết bị Modbus / RS485 không phản hồi (đọc lỗi từ 10 lần liền; `t` = tên thiết bị) | ≥ 1 | ≥ 3 |
| `cpu0` / `cpu1` | Tải CPU TỪNG NHÂN (% bận trung bình cửa sổ đo, từ thời gian chạy của IDLE0 / IDLE1; `t` = task ngốn nhiều nhất trên nhân đó) | ≥ 70 % | ≥ 90 % |
| `nvs` | Bộ nhớ cấu hình (NVS) đã dùng — đầy thì không lưu được cấu hình / khoá máy | > 80 % | > 95 % |
| `sig` | Sóng đường ĐANG dùng (dBm; Wi-Fi: RSSI, 4G: CSQ → dBm; dây: không đo) | Wi-Fi ≤ −75 · 4G ≤ −95 | Wi-Fi ≤ −85 · 4G ≤ −105 |
| `drops` | Số lần rớt cloud trong 1 giờ (đường chập chờn) | ≥ 4 | ≥ 10 |
| `mbe` | Tỉ lệ lỗi đọc GIÁN ĐOẠN của thiết bị tệ nhất (% trong ~16 lần đọc gần nhất; chưa tới mức không phản hồi; `t` = tên) | ≥ 20 % | ≥ 50 % |
| `mbl` | Thời gian đọc (EMA) của thiết bị chậm nhất, ms (`t` = tên) | ≥ 600 | ≥ 1500 |
| `load` | Chu kỳ đọc dài nhất / chu kỳ đặt — board đọc có kịp không (quan trọng khi nhiều thiết bị) | ≥ 80 % | ≥ 100 % |
| `queue` | Hàng đợi gửi (điều khiển / giám sát / cập nhật) đầy nhất — đầy là mất dữ liệu | ≥ 50 % | ≥ 90 % |
| `time` | Đồng hồ chưa đồng bộ (phút) dù đã có mạng | ≥ 10 | ≥ 60 |

Ảnh chụp kèm mọi bản tin có thêm: `c0`/`c1` (% CPU từng nhân), `fk`/`tk` (flash còn lại / tổng, KB), `nv` (NVS %), `sg`+`lk` (dBm + đường), `dr` (rớt/giờ), `me` (% lỗi đọc), `ml` (ms), `lo` (% chu kỳ), `qb` (% hàng đợi), `tu` (phút chưa đồng bộ). Tổng hợp ngày thêm `cpu0`, `cpu1`, `lat`, `load`.

Ngưỡng ở `consts.h` (`kHealth*`). Có trễ 10 % khi hạ mức để không nhấp nháy. Đang `crit` kéo dài thì nhắc lại mỗi giờ. `crash` hết khi chạy ổn 10 phút.

## Gửi gì

`gw/<id>/fwq {q:"hl", ref, ts, k, lv, v, th, t, s:{…}}` khi **đổi mức** (ok ↔ warn ↔ crit), kèm ảnh chụp `s` (hf, hb, hm, pf, fu, sf, sn, gp, gn, tc, up, rb, cc). Chưa gửi được (mất mạng) thì giữ tối đa 8 bản; server bỏ bản trùng theo `ref`.

**Mỗi ngày một lần** (dù không vượt ngưỡng): `{q:"hl", k:"day", a:{heap|block|psram|fs|stack|gap|temp: [trung bình, min, max]}}`.

## Server (`cloud/app/src/gatewayHealth.js`)

- Bảng `gateway_health_state` (mức hiện tại theo gateway + loại), `gateway_health_events` (nhật ký đổi mức, giữ 400 / 90 ngày), `gateway_health_daily` (tổng hợp ngày), `gateway_health_snap` (ảnh chụp mới nhất). Schema 54.
- Mỗi lỗi có **hướng xử lý** (`adviceFor`): điều tra bằng debug `mem` / `mem.detail` / `log` / `console` (`docs/REMOTE-ADMIN.md`).
- Admin: tab **Kết nối** của thẻ gateway (phần "Sức khoẻ board"); API `GET /api/admin/gateway-health?site=&device=` và `GET /api/admin/health-fleet` (cả đội, nhóm theo loại).
- Chỉ để chẩn đoán / lập kế hoạch sửa. **Chỉ admin thấy (tab Kết nối của thẻ gateway); vô hình với người dùng** — không web push / Telegram / mục trên webapp người dùng (chốt 2026-12-13). Admin sửa từ xa qua debug / OTA.
- Test: `node cloud/app/scripts/smoke-health.js`.

## Tổng quan live cho chủ gateway (2026-12-17)

Đầu tab **Thiết bị** của webapp có khung *Tình trạng gateway* (`webapp/gw-live.js`, `cloud/app/src/gatewayLive.js`, `POST /api/v1/gateway/live`, chỉ chủ gateway). Đây là ngoại lệ của dòng "chỉ admin thấy" ở trên: chủ xem các **số đo cơ bản** (CPU, RAM, flash, NVS, nhiệt độ, sóng, thời gian chạy, số lần rớt); sự cố, nhận định, log, tên task vẫn chỉ admin.

- Tốc độ gói / dữ liệu / nhịp số liệu: server đếm trong 60 s gần nhất (RAM), không gồm tiêu đề MQTT / TLS.
- CPU / RAM…: khi khung đang mở, server gửi debug op `health.live` (`By:"owner"`, giữ 180 s, 10 s một mẫu; 4G 30 s). Thu gọn hoặc rời tab thì hết hạn và board về nhịp thường. Board ghi một dòng sự kiện "Cài phần cứng từ webapp" mỗi phiên xem (nhãn của firmware hiện có).
- **Kèm gói giám sát, tối đa 10 s một lần (4G: 30 s)** (firmware từ `mcu-0.7.34-dev`): `{"schema":2,"hw":{hf,ht,up,pf,pt,fu,fk,tk,nv,nu,nt,c0,c1,dr,tc,sg,lk},"d":{…}}` (`healthAttach`, chỉ phần đầu khi gói bị tách; gói gửi bù không có). `hw` phải đứng trước `d`. Server không lưu `hw` vào lịch sử. Có `hw` thì server không xin `health.live` nữa; board cũ vẫn theo dòng trên. Thêm khoảng 130 B mỗi lần kèm (10 s ≈ 1,1 MB/ngày, 30 s ≈ 0,4 MB/ngày, giám sát 1 gói/phút ≈ 190 KB/ngày); số đo gốc chỉ cập nhật mỗi 30 s nên gửi dày hơn không thêm thông tin.
- Test: `node cloud/app/scripts/smoke-gateway-live.js`.

## Thêm một số đo

1. Đo trong `sample()` (health.cpp), khai ngưỡng ở `consts.h`, thêm `M_…` vào bảng `s_m`.
2. Thêm loại vào `HEALTH_KINDS` / `UNIT` / `adviceFor` (gatewayHealth.js) và cột ở `healthPane` (webapp/admin-find.js).
