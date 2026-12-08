# plciot — ghi chú cho Claude / agent

Repo SCADA + cloud IoT. Khi code trên **PC nhà hoặc cơ quan**, deploy lên VPS bằng sync (không bắt buộc GitHub).

## VPS

| | |
|---|---|
| IP | `14.225.224.218` |
| SSH | Host `plciot-vps` (xem `~/.ssh/config`) |
| Path | `/root/plciot` |
| Web | `https://plc.dieukhientudong.net` |
| MQTTS | `mqtts://14.225.224.218:48263` |

## Setup PC mới (1 lần)

```powershell
.\cloud\scripts\setup-dev-pc.ps1 -Test
```

Gắn `~/.ssh/id_ed25519_plciot.pub` vào VPS `authorized_keys`. Hướng dẫn đầy đủ: `docs/MAY-CHU-VIET-NAM.md` (mục *Code trên PC local / nhà*).

## Sync sau khi sửa code

```powershell
.\cloud\scripts\sync-vps.ps1           # cloud/ + webapp/ + packages/security
.\cloud\scripts\sync-vps.ps1 -Build    # đổi cloud/app hoặc packages/security
```

`sync-vps.ps1` cũng build GatewayApp (`cloud/scripts/publish-gateway.ps1` → `releases/gateway/`, tắt bằng `-SkipGateway`): gateway hỏi `GET /api/gateway/update`, version khác `version.txt` của nó thì hiện nút **Cập nhật** (tải zip, kiểm sha256, tự chép đè, giữ `server.json`, mở lại). Đổi route/compose → dùng `-Build`.

**Cập nhật gateway an toàn (quy tắc):**
- DB VPS phục vụ MỌI phiên bản còn chạy (số phiên bản schema = `PRAGMA user_version`, hằng `DB_SCHEMA_VERSION` trong cloud/app/src/db.js — tăng 1 mỗi migration mới): migration chỉ THÊM (bảng/cột mới có mặc định/NULL), cấm DROP/RENAME (`node cloud/app/scripts/smoke-db-compat.js` canh). Muốn bỏ gì: xem bảng `gateway_clients` (version/api_level/last_seen của từng gateway) xác nhận không còn bản cũ rồi mới làm.
- Đổi KHÔNG tương thích ngược giữa gateway↔server → tăng cùng lúc `AppUpdate.ApiLevel` (tools/GatewayApp/AppUpdate.cs) và `GATEWAY_API_LEVEL` (cloud/app/src/gatewayUpdate.js); bản gateway có apiLevel cao hơn = cập nhật bắt buộc; server cũ hơn thì không phát bản đó (409). `sync-vps.ps1` kiểm lại sau deploy.
- Cấu hình cục bộ: `ScadaConfig.ConfigSchema` + `tools/GatewayApp/ConfigMigrations.cs` (thêm bước, tăng `Current`; file gốc được sao lưu `config.json.bak-v<n>`).
- Sao lưu gateway (`tools/GatewayApp/Backup/BackupService.cs`, trang **Sao lưu**): gói `.gwbackup` mã hoá AES-GCM bằng **khoá khôi phục** (PBKDF2, KHÔNG dùng DPAPI) nên khôi phục được sang máy khác; bí mật được mã hoá lại bằng DPAPI máy mới. Tự động mỗi ngày + trước mỗi lần cập nhật + trước khi khôi phục; giữ 7 ngày + 4 tuần (auto), 10 (manual), 3 (pre-update/pre-restore); tuỳ chọn chép thêm sang thư mục USB/ổ mạng. Gateway báo `X-Gateway-Backup` → `gateway_clients.last_backup_at`. Thêm file cần sao lưu → `BackupService.Sources()`. Test: `BackupTests.cs`, `--backuptest KQ.txt` (cần `GATEWAYAPP_SETTINGS` riêng).
- GatewayApp (bản Release) **không có tuỳ chọn dòng lệnh**: chỉ mở bằng double-click, mọi tham số bị bỏ qua (`tools/GatewayApp/RunOptions.cs`). Cờ kiểm thử (`--selftest`, `--boarddo`, `--lanui`, `--wifisetup`, `--updatetest`, `--rollbacktest`…) chỉ có ở bản **Debug** — luôn test bằng `dotnet build -c Debug` (thêm `-o bin/dbg` nếu exe Debug đang chạy). Cài/đổi cấu hình qua giao diện, không qua cờ.
- Gói cập nhật GatewayApp **có chữ ký** (ECDSA, khoá riêng TRÊN VPS `/root/.plciot/gw-sign.pem` — ngoài repo/container, đưa lên một lần bằng `cloud/scripts/push-gw-key-vps.ps1`; khoá công khai `UpdateSignature.TrustedKeys`); `publish-gateway.ps1` ký qua SSH trên VPS (PC build không cần khoá/node, `-LocalSign` = ký bằng khoá trên máy), VPS thiếu khoá thì dừng (dùng `-SkipGateway`). App từ chối gói không ký và server không phải https (trừ http trong LAN). Chi tiết + ghim nhiều chứng chỉ MQTTS + HTTPS/HSTS: `docs/MQTT-CERT-ROTATION.md`.
- Rollback gateway: bản cũ nằm ở `ProgramData\PlciotScadapp-prev`. Tự quay về khi bản mới chết trong 25 giây đầu hoặc khởi động 3 lần liền chưa chạy đủ 90 giây; người dùng bấm **↩ Bản trước**. Bản bị bỏ được ghi vào `update-failed.txt` để không đề nghị lại. Test không giao diện: `--updatetest KQ.txt [bad]`, `--rollbacktest KQ.txt`.

Không ghi đè: `cloud/.env`, `cloud/config/passwd`, `cloud/app/data`.

## Quy ước khác

- MQTT topic **một dạng**: `gw/<mqttId>/<kind>`. `mqttId` = id ngẫu nhiên (16 hex) **server cấp** khi enroll/ghép cặp, lưu `devices.mqtt_id` và ánh xạ site/device/cấu hình; gateway ghép id này vào mọi topic (`ScadaConfig.MqttId`). Đã bỏ `plc/…` và `iot/…` trên cloud. Test ACL trên broker thật: `bash cloud/scripts/test-broker-acl.sh`. Chi tiết: `docs/PROTOCOL.md`.
- **ID gateway do hệ thống cấp** lúc đăng ký, suy từ mã phần cứng: `g` + 10 ký tự đầu của hw (băm khoá công khai) — `gatewayIdFor` trong cloud/app/src/gatewayPairing.js; không tái dùng cho máy khác. Người dùng chỉ đặt **tên hiển thị** (bảng `gateway_names`, `PUT /api/gateways/:site/:device/name`, nút ✎ Đổi tên trên webapp). Gateway cũ (gw01, gw02…) giữ nguyên ID. Thẻ thiết bị (`user_devices`) khoá theo (user, site, gateway, thiết bị con) từ schema v7 — hai gateway trùng id thiết bị con không giành thẻ nhau.
- MQTT telemetry **một shape**: `schema:2` + `d` (monitor/UI). Control: `cmd`/`ack`. Gateway enroll → `pack[]` + topics — **không** quản lý format/map thừa.
- Type/widget chỉ trên server (tem + `/api/v1/ui/dashboard`). Chi tiết: `docs/PROVISIONING-FLOW.md`.
- UI contract: `GET /api/v1/ui/dashboard` — web + C# cùng schema (`docs/UI-CONTRACT.md`).
- **TỪ 2026-12-06 không dùng app C# (GatewayApp / GatewayAdmin) để cài đặt board Waveshare và quản trị nữa — làm trên webapp** (app C# chưa xoá, tạm dừng, không phát triển thêm; vẫn tải webapp về PC). Đã chuyển: soạn logic offline → `/admin-logic.html` (phiên admin web, chủ trạm vẫn duyệt). Còn lại cần chuyển dần: `docs/ADMIN-WEB-LOGIC.md`. Các mục bên dưới nhắc GatewayAdmin/GatewayApp là mô tả cũ.
- Cài đặt gateway từ xa: CHỈ app **GatewayAdmin** (`tools/GatewayAdmin`, client thuần, khoá máy đăng ký qua SSH) qua relay MQTT `rpc`/`rpcr`; chủ gateway bật "Hỗ trợ từ xa" trên webapp (mặc định tắt). Chi tiết: `docs/REMOTE-ADMIN.md`.
- Chương trình logic (gateway PC: `Plciot.Scada.Core/GatewayLogic.cs`, đầu ra theo field; board: `/offline.json`, doN): MỘT chương trình / gateway. Làm ổn định trên gateway PC trước rồi mới tới Waveshare. Chủ trạm duyệt trên webapp HOẶC trang Logic của GatewayApp. Admin soạn TEXT trong GatewayAdmin (📝 Logic, cú pháp `cloud/app/src/logicDsl.js`) → đề xuất → chủ trạm xem BẢNG và DUYỆT trên webapp (step-up) → server gửi rpc PUT kèm `appr`. Webapp chỉ XEM logic, ngoại lệ: chủ trạm tự cài HẸN GIỜ (⏰ cạnh nút bật/tắt). Kiểu luật mới của chương trình này = firmware mới. Chi tiết: `docs/GATEWAY-LOGIC.md`.
- **Script logic (Berry) — được phép từ 2026-12-07**, firmware giống nhau trên mọi gateway (script là dữ liệu). Soạn ở `/admin-logic.html` → 📜 Berry script: testcase phải đạt mới gửi được đề xuất → **chủ trạm duyệt trên webapp** rồi mới nạp qua internet (nạp, gỡ, quay về bản cũ đều phải duyệt; admin không ghi thẳng); kho phiên bản, quay về bản cũ. **Script chỉ làm logic tầng cao; mọi tương tác với phần cứng nằm trong firmware.** Script không vượt giới hạn đặt lúc thêm thiết bị và các lớp chặn của chương trình logic (`packages/script-engine`, `gateway-mcu/src/script.cpp`, `cloud/app/src/logicScripts.js`). Chi tiết: `docs/GATEWAY-SCRIPT.md`.
- Firmware board Waveshare: chỉ cài bản **có chữ ký** (bản dev: khoá trên VPS, ký bằng `cloud/scripts/sign-fw-vps.ps1`; bản phát hành: khoá riêng NGOÀI repo `~/.plciot/fw-sign.pem`, ký bằng `cloud/app/scripts/sign-mcu-firmware.js`, khoá công khai `gateway-mcu/src/fwkey.h`) và — board có chủ — sau khi **chủ trạm bấm duyệt** trên webapp (cửa sổ 15 phút). Tự quay về bản cũ nếu bản mới không khoẻ. Board tự lên internet → tự tải; board là SLAVE của gateway PC (lease) → GatewayApp chuyển lệnh cho phép (server ký, kèm nonce board) + đẩy firmware qua LAN (`BoardOtaRelay.cs`). Chi tiết: `docs/OTA-APPROVAL.md`.
- **Gateway mua sẵn (no-code)**: CHỈ cài đặt trên GatewayApp (trang *Gateway mua sẵn*, gateway PC ký khoá máy, route `/api/v1/gateway/nocode/*`) — webapp KHÔNG có giao diện này; tạo → tem không khoá máy + MQTT cho chủ của gateway PC, gateway mua sẵn nối thẳng VPS; gateway chỉ ghi `gw/<id>/raw` (JSON của hãng) + `status`, server áp ánh xạ (`nocodeMap.js`, bảng `nocode_gateways`) rồi `ctl` phát lại `telemetry`/`config` đúng hợp đồng — ngoại lệ có chủ đích với "không ingest map", CHỈ cho gateway no-code. Điều khiển chỉ khi ánh xạ có `control` (hiện `usr_rw_prot` — hỗ trợ trước USR-M100, hãng khác chưa làm): lệnh qua `/api/control/cmd` như cũ → `ctl` gửi `cmdraw` (KHÔNG ký), phản hồi `ackraw` → `ack`. Chi tiết: `docs/NOCODE-GATEWAY.md`.
- **Board Waveshare nối cloud CHỈ qua WSS** (từ `mcu-0.5.0`): `wss://plc-mqtt…/mqtt` (Cloudflare Tunnel → `haproxy:9002` → Mosquitto 9002), lớp WebSocket `gateway-mcu/src/ws.cpp` dưới PubSubClient, TLS kiểm CA (bộ CA của ESP-IDF) + tên miền — không ghim chứng chỉ. Địa chỉ lấy từ kit `mqtt.wss` (`MQTT_PUBLIC_WSS`); board lên từ bản MQTTS tự hỏi server (HTTPS) lấy địa chỉ. Board cũ + gateway PC vẫn MQTTS cổng 48263 — KHÔNG đóng cổng này khi còn board cũ (chúng cần nó để nhận bản cập nhật). Nối lại: lùi dần ±50% ngẫu nhiên, mất kết nối chờ 0–30 s, khởi động chờ 0–15 s (chống bão nối lại).
- **Cài đặt board Waveshare bằng điện thoại** (kỹ thuật viên không mang laptop): `https://<IP board>/m` (`gateway-mcu/src/mobile.cpp`), nhấn BOOT → phiên KTV chỉ sửa RS485/DI/DO + đọc/ghi thử, không xoá dữ liệu chủ, cảnh báo chủ trạm. Thiết bị RS485 chọn từ **thư viện mẫu** kỹ sư soạn trên GatewayAdmin (📚 Thiết bị mẫu → `device_templates`, `cloud/app/src/deviceLibrary.js`); board tải mỗi lần mở danh sách. Nhấn BOOT → board phát Wi-Fi cài đặt `PLCIOT-xxxx` (captive portal, trang qua HTTP chỉ cho máy nối hotspot). KTV bấm "▶ Chạy bình thường" → kết thúc phiên (BOOT vào lại được); chủ trạm cũng kết thúc được trên webapp (`/api/v1/gateway/setup-end`); khoá hẳn chỉ khi PC quản trị / GatewayAdmin tắt (`PUT /api/mobile`). Mất điện có lại = chạy bình thường (chỉ board mới tinh tự mở cửa sổ). Tab "Tài khoản": mã 8 số → chủ trạm duyệt trên webapp → board tự đăng ký (không nhập mật khẩu trên điện thoại). GatewayAdmin **📱 Cài đặt hiện trường** xem + sửa cùng KTV qua relay (`/api/m/*`, chỉ khi đang lắp đặt; ghi thử/DO/hoàn tất/gắn tài khoản chỉ tại chỗ; xung đột → `Rev` 409). Địa chỉ Modbus 0–65535 (I/O board vẫn D0–D299). Chi tiết: `docs/MOBILE-SETUP.md`.
- **Gói theo SỐ TAG mỗi gateway** (Dùng thử 8 tag/7 ngày · Cơ bản 50 · Mở rộng 150 · Nhà máy 300+; `tagPlans.js`); `plans.json` → `tagPlans`; admin cấp ở tab Giấy phép: `docs/BILLING.md`. Giới hạn theo thiết bị (mô hình cũ, `docs/PLANS-PRICING.md`) đang TẮT (`gatewayLicense.enabled=false`); test của nó import `scripts/fixtures/license-enabled.js`.
- **Trang giới thiệu** `site/` ở `dieukhientudong.net` (`publicSite.js`, `SITE_HOSTS`); dashboard `plc.dieukhientudong.net`. Giao diện kiểu iPhone: `webapp/ios-app.css`.
- **Lịch sử lưu VĨNH VIỄN, thưa dần theo tuổi** (`historyTiers.js`, `plans.json` → `history`): `docs/HISTORY-TIERS.md`.
- **Đăng nhập dễ** (mã qua bot Telegram / SMS / Google / Facebook, `easyLogin.js`, `webapp/easy-login.js`): chỉ lưu HMAC số điện thoại / mã chat Telegram; tài khoản admin không được dùng. `docs/EASY-LOGIN.md`.
- **Điều khiển: đã đăng nhập là đủ** (`CONTROL_STEPUP=false`, chủ dự án quyết định 05/12/2026) — không thêm lại bước xác nhận / ép bật yếu tố khi chưa được yêu cầu. `docs/CONTROL-SECURITY.md`.
- Đăng ký có rate-limit chống spam DB (`RATE_LIMIT_REGISTER*`, `REGISTER_MAX_*`).
- QR mẫu test: `tools/sample-qrs/` (gen: `cd cloud/app && node scripts/gen-sample-device-qrs.js`).
- **Firmware board (gateway-mcu): trước khi phát hành firmware lên VPS phải chạy `.\gateway-mcu\analyze.ps1` và đạt; không bắt buộc cho từng commit** (g++ -Werror, -fanalyzer, Cppcheck, clang-tidy CERT/AUTOSAR/Clang Static Analyzer, Flawfinder, cpplint). Tuân thủ quy tắc do công cụ quyết định, không review tay. Mọi thông số cố định: `gateway-mcu/src/consts.h`. Logic chạy trên hàng đợi main (`actions.cpp`), thread khác chỉ chờ I/O. Chi tiết: `docs/CODING-STANDARD-MCU.md`.
- **Cổng phát hành**: trước MỌI bản chính thức cho người dùng chạy `.\quality\release-gate.ps1 -Version <bản>` — phải ĐẠT (Gitleaks, firmware analyze + sim, C# analyzers + test, ESLint/Semgrep/Trivy trên VPS, sanity server). Báo cáo `quality/reports/<bản>/` commit cùng bản phát hành; cảnh báo không được tăng so với `quality/baseline/`. Chính sách: `docs/CODE-QUALITY-GATE.md`.
- **Cảnh báo**: CHỈ kênh miễn phí — web push, app Android (`android/`, chuông kiểu cuộc gọi), Bark (iPhone), Telegram; ba mức: khẩn = đổ chuông, nhắc đến khi bấm Đã nhận, thường = một tin, nhẹ = web push. **Gọi tự động / SMS / Zalo cho cảnh báo ĐÃ BỎ** (05/12/2026; mã nằm im sau `ALERT_PAID_CHANNELS`, không bật production, không đưa lại vào giao diện); SMS mã xác nhận / đăng nhập giữ nguyên. Người nhận: mỗi tài khoản chỉ khai SỐ CỦA MÌNH (+ OTP, mã hoá trên VPS); chủ gateway mời THEO SỐ + đặt quyền, chỉ tài khoản đã xác nhận đúng số và bấm đồng ý mới nhận (từ chối / chặn được). Cài đặt chuông và quyền Android làm ở màn của app (`HomeActivity.kt`), webapp trong app chỉ dẫn sang đó. Gateway chỉ gửi sự kiện (HTTPS ký khoá máy), không giữ số. Test: `node cloud/app/scripts/smoke-alerts.js`, `smoke-android.js`. Chi tiết: `docs/ALERT-CALL-SMS.md`.
- **Giao diện PC ngang + đăng nhập QR** (mọi solution): lớp `webapp/pc.css|pc.js` trong index.html (màn ≥1000px nằm ngang, màn treo, zoom); đăng nhập PC bằng QR + gõ 4 số xác nhận trên điện thoại đã đăng nhập (`cloud/app/src/qrLogin.js`, `pc-login.js`, `pc-approve.js`, bảng `qr_logins`, quản trị không dùng được). `docs/PC-QR-LOGIN.md`. Test: `node cloud/app/scripts/smoke-qr-login.js`.
- Rule Cursor: `.cursor/rules/vps-dev-sync.mdc`.
