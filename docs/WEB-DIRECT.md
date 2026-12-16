# Webapp đi thẳng VPS, Cloudflare làm dự phòng

Từ 2026-12-14. Lý do: tránh phụ thuộc đường quốc tế (Cloudflare + tunnel đều ở nước ngoài) và tải gói webapp (~45 file) nhanh hơn.

| Chế độ | DNS của `WEB_DOMAIN` (plc.dieukhientudong.net) | VPS |
|---|---|---|
| `direct` (mặc định) | A → `WEB_DIRECT_IP`, DNS only, TTL 60 | Caddy chạy, mở 80/443 (+443/udp) |
| `cf` (bị tấn công) | CNAME → `<tunnel>.cfargotunnel.com`, proxied | Caddy dừng, không mở cổng web nào |

Cùng một tên miền ở cả hai chế độ nên passkey, phiên đăng nhập, PWA, link cảnh báo không đổi. Cloudflare **không** giúp khi đứt cáp quốc tế (cũng đi ra nước ngoài) — chỉ dùng chống tấn công tầng ứng dụng. Tấn công ngập băng thông vào IP VPS thì cần chống DDoS của nhà cung cấp VPS.

## Cài một lần
1. Cloudflare → My Profile → API Tokens: tạo token chỉ quyền **Zone · DNS · Edit** cho zone `dieukhientudong.net`.
2. Trên VPS `cloud/.env`: `CF_API_TOKEN=…`, `WEB_DIRECT_IP=14.225.224.218` (`WEB_DOMAIN` mặc định đúng).
3. `.\cloud\scripts\sync-vps.ps1 -Build` (dựng Caddy kèm plugin DNS Cloudflare + app). Caddy tự xin chứng chỉ Let's Encrypt bằng DNS-01 (không cần cổng 80 mở lúc xin/gia hạn).
4. Giữ nguyên hostname `plc…` trong Cloudflare Tunnel (Public Hostname → `http://app:3080`): đó là đường dự phòng.
5. Admin → Hệ thống → **Đường vào web** → "Chuyển về trực tiếp VPS". Nút chỉ đổi DNS sau khi Caddy trả được chứng chỉ đúng tên miền.

## Khi bị tấn công
- Admin: trang **Đường vào web** → "Chuyển sang Cloudflare" (vào qua tên miền admin, vốn đi Cloudflare).
- Hoặc SSH: `bash cloud/scripts/web-path.sh cf --now` (`status`, `direct`, `apply`).
- Đổi DNS mất 1–5 phút để máy người dùng nhận. Trạng thái chọn lưu ở `app/data/web-path.json`; `sync-vps.ps1` chạy `apply` sau deploy để Caddy đúng chế độ.

## An ninh (đừng bỏ)
- `packages/security` `clientIp` tin `CF-Connecting-IP`/`X-Forwarded-For` từ proxy trong dải Docker. `Caddyfile.web` **xoá** `CF-Connecting-IP`, `CF-Visitor`, `True-Client-IP`, `Forwarded` rồi đặt `X-Forwarded-For` = IP thật; nếu không, người ngoài giả IP để qua rate-limit / allow-list admin.
- Cổng 3080 của app vẫn chỉ trên loopback; `isDirectLocal` không bị lách vì mọi yêu cầu qua Caddy đều mang `X-Forwarded-For`.
- Chưa có giới hạn kết nối theo IP ở tầng Caddy (chỉ rate-limit của app + timeout đọc header 10 s). Nếu thấy bị quét nhiều, thêm HAProxy phía trước như đường MQTT.
- Token Cloudflare nằm trong `.env` VPS và env của app (app đã có docker.sock): giữ quyền tối thiểu (chỉ DNS Edit, một zone).

## Gộp với MQTT thẳng của board (từ 2026-12-14)
- Đổi chế độ web sẽ đổi luôn công tắc MQTT thẳng (`directMqtt.js`, `PUT /api/admin/direct-mqtt`): sang `cf` → board nhận `direct:false` trong ≤ 1 phút và đi WSS qua Cloudflare; về `direct` → board thử lại đường thẳng. Bỏ tích ở ô "Đổi luôn MQTT thẳng của board" (hoặc `--no-mqtt` ở dòng lệnh) nếu chỉ muốn đổi web. Tuỳ chọn lưu ở `data/web-path.json`.
- Board tự có dự phòng riêng: đường thẳng hỏng 3 lần liền thì dùng WSS Cloudflare, thử lại sau 2 / 30 phút (`gateway-mcu/src/cloud.cpp`, `kDirect*`). Mỗi lần nối board chỉ lấy MỘT IP từ DNS; các IP Cloudflare là anycast tương đương nên không cần thử lần lượt.
- Một tên miền KHÔNG thể vừa trỏ VPS (DNS only) vừa trỏ IP Cloudflare làm dự phòng: DNS không có thứ tự ưu tiên, và Cloudflare chỉ phục vụ tên đó khi bản ghi đang proxied. Dự phòng = đổi bản ghi (TTL 60).

## Tự động chuyển khi quá tải (mặc định TẮT)
Bật ở Hệ thống → Đường vào web ("Tự chuyển sang Cloudflare khi quá tải"). `webWatch.js` đo mỗi 15 giây trên yêu cầu đi trực tiếp: yêu cầu/phút (`WEB_AUTO_RPM`, 6000), số 429/phút (`WEB_AUTO_429`, 600), trễ vòng lặp Node p99 (`WEB_AUTO_LAG_MS`, 800); quá ngưỡng `WEB_AUTO_SAMPLES` (4) lần liền → chuyển sang `cf` (Caddy dừng ngay), ghi lý do, web push cho admin. KHÔNG tự quay về — admin quay về bằng tay khi hết tấn công. Đặt ngưỡng theo tải thật trước khi bật (đăng nhập tải ~45 file/lần).
Giới hạn: VPS nghẹt hẳn (băng thông / CPU máy) thì tiến trình này cũng không chạy; lúc đó đổi DNS từ ngoài bằng API Cloudflare (hoặc Worker chạy định kỳ — chưa làm).

## Luôn có hai đường (từ 2026-12-15)

Yêu cầu: board / gateway và webapp luôn có **hai đường tới server** — trực tiếp tới VPS và qua Cloudflare — mất một đường thì đường kia còn sẵn sàng. Ngoại lệ có chủ đích: admin bấm "đang bị tấn công" (`cf --now`) thì đường trực tiếp ĐÓNG.

| Đường | Board / gateway (MQTT) | Webapp |
|---|---|---|
| Trực tiếp | MQTTS tới IP VPS cổng 48263 (HAProxy, ghim chứng chỉ, chỉ IP Việt Nam) — không cần DNS | `https://<tên miền>` → bản ghi A → Caddy :443 |
| Cloudflare | WSS `wss://plc-mqtt…/mqtt` qua Cloudflare Tunnel — cần DNS | bản ghi CNAME → tunnel → app:3080 |

**Board Waveshare** (`gateway-mcu/src/cloud.cpp`, `connectMqtt`): thử đường thẳng trước, hỏng thì sang Cloudflare ngay trong lượt đó (3 lần hỏng liền → Cloudflare 30 phút). Hai chỗ trước đây làm mất cả hai đường, đã sửa:
1. Wi-Fi / dây: tên WSS không phân giải được (DNS của mạng hỏng, log `DNS: không phân giải được plc-mqtt…`) thì board trả về TRƯỚC khi thử đường thẳng (đường thẳng dùng IP, không cần DNS). Nay vẫn thử đường thẳng.
2. Đường thẳng đang bị hoãn 30 phút mà Cloudflare cũng hỏng → board chỉ chờ. Nay thử đường thẳng MỘT lần (không tính vào số lần hỏng).
Hai khối "đường thẳng" 4G + Wi-Fi/dây gom thành một lambda `tryDirect`. Cần nạp firmware mới (≥ bản sau `mcu-0.7.27-dev`) mới có.

**GatewayApp (C#)**: không dùng nữa (CLAUDE.md, 2026-12-15) nên không xét. (Mã cũ chỉ chọn MỘT trong `mqtts` / `wss` qua `ScadaConfig.CloudTransport`, không tự chuyển khi đường hỏng.)

**Webapp**: một tên miền nên DNS chỉ trỏ một đường tại một thời điểm; đường còn lại phải sẵn sàng để đổi được. `cloud/app/src/pathHealth.js` đo mỗi phút từ trong VPS:

| Probe | Đo |
|---|---|
| `mqttDirect` | TLS tới `MQTT_PUBLIC_IP:48263`, chứng chỉ khớp pin của board, còn hạn |
| `mqttWss` | nâng cấp WebSocket tới `MQTT_PUBLIC_WSS` (ra Cloudflare rồi qua tunnel về broker) |
| `webDirect` | HTTPS tới `WEB_DIRECT_IP` với tên miền web: Caddy + chứng chỉ còn hạn + `/api/health` (chế độ `cf`: "đóng", không phải lỗi) |
| `webCf` | `https://ADMIN_HOST/api/health` — tên admin luôn đi Cloudflare Tunnel → app, chứng minh tunnel đang thông |
| `cfToken` | `CF_API_TOKEN` còn hiệu lực (10 phút/lần) — không có thì nút đổi đường không đổi được DNS |

Hỏng 3 lần đo liền → web push cho admin (một lần mỗi sự cố, báo cả khi phục hồi; cả hai đường cùng hỏng ⇒ tiêu đề "CẢ HAI"). Kết quả hiện ở **Hệ thống → Đường vào web** (khối "Hai đường tới server"). Ô "Tự chuyển" (`auto`) nay cũng chuyển sang Cloudflare khi `webDirect` hỏng liên tục mà `webCf` còn tốt (tối đa một lần/giờ; không tự quay về).

Lưu ý khi vận hành:
- Probe chạy TRONG VPS nên không thấy lỗi mạng bên ngoài (đứt cáp quốc tế, ISP chặn) — chỉ thấy lỗi của chính VPS (Caddy / HAProxy / chứng chỉ / tunnel / token).
- `cloud/config/trusted.lst` có dải Docker `172.18.0.0/16` để app đo được cổng thẳng mà không bị bộ lọc IP Việt Nam chặn. Subnet đổi thì sửa. File này bind-mount một tệp: sửa xong phải `docker compose up -d --no-deps --force-recreate haproxy` (reload `USR2` vẫn đọc inode cũ).
- Tên web đi Cloudflare chỉ kiểm được bằng tên admin; ingress riêng của tên web đã kiểm bằng lần chuyển `cf` thật (2026-12-14).
