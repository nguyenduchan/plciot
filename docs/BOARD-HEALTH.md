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

## Thêm một số đo

1. Đo trong `sample()` (health.cpp), khai ngưỡng ở `consts.h`, thêm `M_…` vào bảng `s_m`.
2. Thêm loại vào `HEALTH_KINDS` / `UNIT` / `adviceFor` (gatewayHealth.js) và cột ở `healthPane` (webapp/admin-find.js).
