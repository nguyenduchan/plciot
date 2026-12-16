# Chế độ LAN only (mạng cô lập, không internet)

Trạng thái (2026-12-14): **bước 1 đã code** — `DEPLOY_MODE` / `LAN_CIDRS` (`cloud/app/src/deployMode.js`), chặn nguồn ở app + Caddy (`Caddyfile.lan`)
+ HAProxy + firewall, gói mở hết (`tagPlans.js`), `scripts/lan-pki.sh`, `scripts/up-lan.sh`; test `smoke-deploy-mode.js`. Bước 2 (firmware `CloudApiCa`) đã code + build, chưa thử board. Chưa làm: ẩn mục cần internet trên webapp (bước 3), gói triển khai USB (bước 4). Chưa thử trọn stack LAN trên máy thật. Mục tiêu: chạy cả hệ thống (broker + app + webapp) trên một máy chủ trong LAN kín,
board Waveshare và trình duyệt nối bằng tên `plc.dieukhientudong.net` được DNS nội bộ trỏ về IP LAN.

## 1. Kết luận chính sau khi đọc code

Ban đầu định thêm "MQTT thuần không TLS" vào firmware. **Không cần.** Hiện trạng đã cho phép giữ TLS mà không cần CA công cộng, đồng hồ hay tên miền:

| Thành phần | Hiện trạng (file) | Hệ quả cho LAN only |
|---|---|---|
| Board → broker, đường thẳng | `ws.cpp:113` `openDirect`: MQTTS thô, `setInsecure()` + **ghim SHA-256 vân tay**, nối tới `ip:port` (`cloud.cpp:1229`, `kDirectOnLan=true`) | Dùng nguyên: cấp vân tay của cert LAN qua kit. Không cần CA, không cần giờ, không kiểm tên miền |
| Lệnh điều khiển / rpc / firmware / giờ | `verifyCmd(raw, mqttId, cmdKey)` — **server ký**, board kiểm (`cloud.cpp:461,500`) | Toàn vẹn lệnh không phụ thuộc TLS |
| Giờ của board | Lấy từ server qua MQTT, có chữ ký (`cloud.cpp:447`) | Không cần NTP internet |
| Control trên broker | Chỉ listener mã hoá 1884/9002 có `acl` điều khiển; 1883/9001 là MONITOR ONLY (`mosquitto.conf`) | LAN only vẫn đi cổng 8883 → 1884, **không mở control trên cổng thuần** |
| HTTPS của board (ghép tài khoản, `refresh`, kit, firmware) | `httpsJson` dùng `esp_crt_bundle_attach` (bộ CA công cộng, `cloud.cpp:743`) | **Chỗ duy nhất phải sửa firmware** (mục 5) |
| Lọc IP Việt Nam | `haproxy-entrypoint.sh:91` — có `vn.lst` thì `reject unless vn.lst`, IP riêng bị từ chối | Profile LAN không bật `vn.lst` (hoặc thêm dải riêng vào `trusted.lst`) |

## 2. Cắt gì, giữ gì

**Cắt** (không có ý nghĩa trong LAN kín): Cloudflare Tunnel/WSS, `vn.lst`, rate-limit đăng ký, HSTS preload, web push, Telegram/Bark,
đăng nhập Google/Facebook/Telegram (`easyLogin`), OTA từ VPS.

**Giữ** (rẻ, chặn rủi ro thật từ người trong LAN): đăng nhập webapp, ACL theo `mqttId`, chữ ký lệnh, **chữ ký firmware + chủ trạm duyệt OTA**,
che bí mật trong nhật ký gói tin, `SESSION`/cookie `Secure`.

Cảnh báo trong LAN only chỉ còn: chuông trong app Android (kết nối thẳng LAN) và banner trên webapp khi đang mở.

## 2b. Một mã nguồn, hai chế độ triển khai (chốt 2026-12-14)

LAN và VPS là **một setting**, không phải nhánh code: `DEPLOY_MODE=vps|lan` trong `cloud/.env` (mặc định `vps`, VPS hiện tại không đổi hành vi).

| | `vps` (mặc định) | `lan` |
|---|---|---|
| Compose | `docker-compose.yml` như cũ | cùng file, bật `COMPOSE_PROFILES=lan` (profile thay vì file riêng; `cloudflared`, `web-path` thuộc profile `internet`) |
| Chứng chỉ | Let's Encrypt DNS-01 (Caddy) | CA nội bộ từ `lan-pki.sh` (cert tệp) |
| Đường vào | Cloudflare / thẳng | thẳng LAN |
| Lọc nguồn | `vn.lst` (IP Việt Nam) | **chỉ IP trong LAN** (`LAN_CIDRS`, mục 6b) — thay `vn.lst` |
| Dịch vụ internet | bật | app đọc `DEPLOY_MODE` và ẩn / tắt (mục 6) |

Quy tắc:
- Mọi khác biệt nằm ở **cấu hình đọc lúc chạy** (`config.deployMode` trong app, biến môi trường trong entrypoint), không `#ifdef` hay thư mục `lan/` riêng; sửa tính năng một lần dùng cho cả hai.
- Trạng thái chế độ hiện ở **Hệ thống** (admin) để biết máy đang chạy chế độ nào; đổi chế độ = sửa `.env` + `docker compose up -d`, không cần build lại image.
- `sync-vps.ps1` chỉ đẩy lên VPS (chế độ `vps`); site LAN cập nhật bằng cùng mã nguồn qua gói triển khai (`cloud/scripts/package-lan.ps1`, chép bằng USB vì không có internet).
- Firmware **không có chế độ LAN riêng**: cùng một bản chạy mọi nơi. `CloudApiCa` (mục 5) để trống = hành vi VPS (bộ CA công cộng); có giá trị = tin CA nội bộ. Địa chỉ + pin do kit server cấp.
- Test chạy ở cả hai chế độ (`DEPLOY_MODE=vps` và `lan`) trong các smoke liên quan.

## 3. Kiến trúc máy chủ LAN

```
board Waveshare ──MQTTS :48263 (cert LAN, ghim vân tay)──► HAProxy ─► Mosquitto 1884 (control theo acl)
điện thoại/PC   ──HTTPS :443 (cert LAN, CA nội bộ cài vào máy)──► Caddy ─► app
```

- Cùng `docker-compose.yml`: `DEPLOY_MODE=lan` + `COMPOSE_PROFILES=lan` bỏ `cloudflared`, không cần `CF_API_TOKEN`; Caddy dùng cert tệp (`tls /certs/lan.crt /certs/lan.key`) chọn theo `DEPLOY_MODE`.
- `cloud/.env` cho LAN: `DEPLOY_MODE=lan`, `MQTT_PUBLIC_MQTTS=mqtts://<domain>:48263` (hoặc IP), không `MQTT_PUBLIC_WSS`, `CONTROL_STEPUP=false` như cũ.
- Firewall máy chủ: chỉ cho 443 + 48263 từ dải LAN; không NAT ra ngoài.
- **DNS nội bộ**: `plc.dieukhientudong.net → IP máy chủ` (router/dnsmasq). Board dùng DNS của mạng (đúng quy ước firmware).
- **IP cố định** cho máy chủ (DHCP reservation).

## 4. Chứng chỉ: MỘT CA nội bộ cho mọi thứ

Script mới `cloud/scripts/lan-pki.sh` (chạy một lần):
1. Tạo **CA nội bộ** (ECDSA P-256, hạn 10 năm, khoá riêng chỉ ở máy chủ, `chmod 600`, ngoài repo).
2. Ký **cert lá** cho `plc.dieukhientudong.net` + SAN IP máy chủ (hạn 2 năm) → dùng cho cả Caddy (webapp) và HAProxy (`/tmp/mqtt.pem`).
3. In **vân tay SHA-256 của cert lá** → app đưa vào kit `pins` (đã hỗ trợ nhiều pin: pin mới + pin cũ để xoay cert không đứt board).
4. Xuất `lan-ca.crt` để: cài vào điện thoại/PC (webapp cần HTTPS thật để quét QR, PWA) và nạp vào board (mục 5).

Xoay cert lá: thêm pin mới vào kit → đổi cert → bỏ pin cũ (đã có cơ chế trong `docs/MQTT-CERT-ROTATION.md`). CA 10 năm nên ít phải đụng.

## 5. Thay đổi firmware (nhỏ, một chỗ) — ĐÃ CODE (bước 2, build `mcu-0.7.27-dev`, chưa phát hành / chưa thử trên board)

`httpsJson` chỉ tin bộ CA công cộng nên không nối được HTTPS của máy chủ LAN. Thêm **`CloudApiCa`** (PEM của CA nội bộ, ≤ 2048 B, `Config` trong `/config.json`):
- có `CloudApiCa` → `esp_http_client_config_t.cert_pem = CA` và **bỏ** `crt_bundle_attach` (chỉ tin CA nội bộ, không tin CA công cộng); không có → như cũ (VPS không đổi) (`cloud.cpp` `httpsJson`);
- **chỉ nạp tại chỗ**: route `PUT /api/cloud-ca {"Ca":"<PEM>"}` (rỗng = xoá) KHÔNG nằm trong danh sách rpc từ xa, và khoá `Cloud*` bị ghim khi sửa cấu hình từ xa → không đặt được qua MQTT. Đường nạp: USB `tools\board-set-ca.ps1 -Ca cloud\lan-certs\lan-ca.crt` (lệnh `api` của `serialcfg`), hoặc PC admin trong LAN;
- **không** nạp từ kit: kit đi qua chính kênh HTTPS cần CA (gà – trứng) và ai chen vào được kit thì đổi được CA; `CloudApiUrl` vẫn chỉ `https://` (`cloud.cpp:1021,1030`);
- `apiCaCheck` (store.cpp) kiểm đúng MỘT chứng chỉ PEM, ký tự hợp lệ, ≤ `kApiCaMaxBytes`; CA được GIỮ khi đổi chủ / reset (`wipeOwnerData`) vì là hạ tầng nơi lắp, không phải dữ liệu chủ;
- URL mặc định vẫn `SERVER_API_URL` (`https://plc.dieukhientudong.net`): DNS nội bộ trỏ tên đó về máy chủ LAN thì không cần đổi `CloudApiUrl`.

**Cần kiểm trên board thật**: (1) kiểm chứng chỉ theo GIỜ — board chưa có giờ (epoch 1970) thì chứng chỉ lá "chưa có hiệu lực" và HTTPS đầu tiên (lấy giờ từ header `Date`, `claim.cpp`) sẽ hỏng; cần nguồn giờ LAN (`--lantime`) trước khi ghép, hoặc dùng đường mã kích hoạt lấy trước (không cần HTTPS lúc cài); (2) RAM cho phiên HTTPS với `cert_pem`; (3) `netResolve` có nhận IP literal cho `CloudHost` không. Phát hành bản này theo cổng giai đoạn (develop: chỉ khi người dùng yêu cầu), ký bản mới BẮT BUỘC có update log.

## 6. Webapp / app

- `DEPLOY_MODE=lan` (một setting chung, mục 2b): app ẩn các mục cần internet (đăng nhập Telegram/Google/Facebook, web push, Bark), không gọi dịch vụ ngoài khi khởi động,
  `/api/gateway/update` trả bản gateway đã có sẵn trên máy chủ (hoặc tắt).
- Android: nối `https://plc.dieukhientudong.net` qua DNS nội bộ + CA đã cài; chuông cuộc gọi của app vẫn chạy khi webapp trong app mở.
- Gói cước/giấy phép (chốt 2026-12-14): `DEPLOY_MODE=lan` **mở hết tính năng**: mọi gateway coi như gói đầy đủ (lưu lịch sử, đủ điểm, không giới hạn), không hiện giá / nút mua. Chỉ áp dụng cho máy chủ LAN; mô hình tính tiền của VPS không đổi. Giới hạn kỹ thuật (kích thước DB, số điểm tối đa của board `kFieldsMax`) vẫn giữ.

## 6b. Chỉ cho IP trong LAN (chốt 2026-12-14)

Máy chủ `lan` từ chối mọi nguồn ngoài LAN, nhiều lớp (phòng trường hợp ai đó lỡ NAT / mở cổng ra ngoài):
1. **Firewall máy chủ**: chỉ cho 443 + 48263 từ `LAN_CIDRS` (mở rộng `cloud/scripts/firewall-vps.sh` theo `DEPLOY_MODE`).
2. **HAProxy**: thay `vn.lst` bằng `lan.lst` sinh từ `LAN_CIDRS` — `tcp-request connection reject unless { src -f /tmp/lan.lst }`, áp cho mọi frontend (kể cả `ws_plain` 9001, `mqtt_plain` 1883).
3. **Caddy**: matcher `remote_ip {$LAN_CIDRS}`, ngoài danh sách `abort` (đóng kết nối, không trả trang).
4. **App** (lớp cuối, không tin header ngoài): middleware từ chối nếu IP kết nối không thuộc `LAN_CIDRS`; chỉ đọc `X-Forwarded-For` khi kết nối đến từ Caddy/HAProxy nội bộ (chống giả IP, như quy tắc `CF-Connecting-IP`).
- `LAN_CIDRS` mặc định `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7,fe80::/10,127.0.0.0/8`; thu hẹp xuống đúng dải site (ví dụ `192.168.10.0/24`) khi triển khai. Khởi động app/HAProxy **từ chối chạy** nếu `DEPLOY_MODE=lan` mà `LAN_CIDRS` chứa dải công cộng (chặn cấu hình nhầm `0.0.0.0/0`).
- Test: kết nối từ IP ngoài dải (giả lập bằng `LAN_CIDRS` hẹp) bị từ chối ở cả 4 lớp; board/trình duyệt trong dải vẫn nối.

**Chặn đưa máy chủ LAN ra Internet** (vì chế độ này mở hết tính năng, không được thành "VPS miễn phí"):
- App từ chối chạy nếu `.env` còn `TUNNEL_TOKEN` / `CF_API_TOKEN` / `WEB_DIRECT_IP` / `MQTT_PUBLIC_WSS`; `up-lan.sh` cũng chặn và không chạy `cloudflared`.
- Yêu cầu mang dấu vết Cloudflare (`CF-Ray`, `CF-Connecting-IP`…) hoặc `X-Forwarded-For` có hop công cộng bị đóng kết nối — Caddy kiểm TRƯỚC khi xoá header, app kiểm lần nữa.
- **Giới hạn thật**: người cố tình dựng VPN / đường hầm riêng vào LAN thì IP nguồn vẫn là IP riêng, phần mềm không phân biệt được. Muốn chặn hẳn
  cần giấy phép gắn máy (khoá ký, hết hạn) — chưa làm, cần chủ dự án quyết định.

**Quy mô**: không còn trần theo gói, chỉ bị phần cứng giới hạn (một máy chủ ≈ vài trăm tới ~1000 widget như VPS hiện tại; mỗi board tối đa `kFieldsMax` = 1024 field).

## 7. Rủi ro còn lại (chấp nhận)

- Ai chiếm được máy chủ LAN lấy được khoá riêng CA/cert lá và `cmdKey`: máy chủ phải đặt nơi kín, đĩa mã hoá nếu cần.
- CA nội bộ bị lộ → ký cert giả cho trình duyệt của mọi máy đã cài CA. Dùng **name constraints** (`permitted;DNS:plc.dieukhientudong.net`) khi tạo CA để thu hẹp.
- Không có OTA từ VPS: nạp firmware ký sẵn qua máy chủ LAN (đường OTA qua MQTT có sẵn) hoặc USB.

## 8. Kiểm thử

- `bash cloud/scripts/test-broker-acl.sh` trên stack LAN (control chỉ ở 1884/9002).
- Smoke: board giả lập (`GW_SIM`) nối `mqtts://<IP>:48263` bằng pin, không DNS công cộng, giờ lệch → vẫn nối được.
- Kịch bản sanity mới: ngắt hẳn internet máy chủ, `full_sanity` các màn đăng nhập/điều khiển/OTA có duyệt (chỉ khi người dùng yêu cầu, theo cổng giai đoạn).
- Thử cert hết hạn / pin sai: board phải từ chối và báo `fwq dc` lý do.

## 9. Thứ tự làm

1. `DEPLOY_MODE` (app + compose profile + entrypoint) + `lan-pki.sh` + `package-lan.ps1` (không đụng firmware) → thử với board bản hiện tại bằng đường thẳng + pin.
2. Firmware `CloudApiCa` (một bản `mcu-0.7.x`), `/m` nhập CA, cập nhật `docs/MOBILE-SETUP.md`.
3. Ẩn mục cần internet trên webapp + gói cước LAN.
4. Tài liệu triển khai tại site (checklist DNS/IP/NTP/cài CA).

## 10. Câu hỏi mở

- ~~Gói cước LAN~~ → đã chốt: mở hết tính năng, chỉ IP trong LAN (mục 6, 6b).
- Có cần nhiều site LAN dùng chung một CA (cho kỹ thuật viên mang theo một CA) hay mỗi site một CA riêng? (khuyến nghị: mỗi site một CA)
