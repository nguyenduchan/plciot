# Cảnh báo bằng cuộc gọi tự động / SMS

**Trạng thái (2026-12-04):** nhà cung cấp gọi / SMS là **eSMS** (SMS thường, đầu số cố định). Không dùng Zalo. Đã viết và test bằng adapter giả, đã deploy VPS. **Chưa gọi / gửi thật**.
Rà soát pháp lý được chủ dự án quyết định để ngoài phạm vi đợt này.

## Kênh gửi theo mức độ

| Mức | Ví dụ nên xếp vào | Web push (miễn phí) | SMS | Gọi | Xác nhận |
|---|---|---|---|---|---|
| **Khẩn cấp** | quá nhiệt / tràn / cạn có thể hỏng thiết bị, mất điện trạm quan trọng, đột nhập | có | **bắt buộc kèm gọi** | có | bấm 1 / "Đã nhận", nhắc lại |
| **Cảnh báo** | vượt ngưỡng cần xử lý trong ngày, lỗi PLC, cảm biến bất thường | có | có | không | không nhắc lại |
| **Thông báo** (nhẹ) | ngưỡng nhắc sớm, thông tin vận hành | có | không | không | không |

- Thông báo tài khoản (đổi cài đặt, sắp hết điểm, có bản mới, có mạng lại): chỉ web push.
- Mã đăng nhập: SMS.
- Chủ gateway chọn mức cho từng điểm, mất kết nối, bảo mật trên webapp. Chưa phân loại = **khẩn cấp** (không tự bỏ cuộc gọi).
- Chưa bật kênh SMS: mức Cảnh báo vẫn gọi như cũ. Mức Thông báo luôn chỉ web push.
- Web push chỉ tới máy đã bật thông báo; không bảo đảm người nhận thấy ngay.

## Mẫu chuẩn (`cloud/app/src/alertFormat.js`)

Thứ tự: mức → trạm → sự cố → chi tiết → thời gian.

- **Lời thoại:** "Đây là cuộc gọi cảnh báo khẩn cấp từ hệ thống giám sát. Trạm …. Sự cố: …. Chi tiết: …. Thời gian: … giờ … phút, ngày … tháng …. Nội dung đã được gửi qua tin nhắn. Bấm phím một để xác nhận."
- **SMS** (không dấu, ≤160): `[KHAN CAP] Tram X: su co. chi tiet. Luc 14:05 03/12.`
- **Web push:** tiêu đề `🔴 KHẨN CẤP · …` / `⚠ CẢNH BÁO · …` / `ℹ THÔNG BÁO · …`.

## Tình trạng gửi thật với eSMS (thử 2026-12-04)

Chủ dự án quyết định **chỉ dùng eSMS**.
- Đầu số cố định (`SmsType=8`): 4 tin eSMS báo thất bại. FAQ helpcenter.esms.vn: đã ngưng cho khách hàng mới; trang hàm gửi tin còn ghi phải đăng ký mẫu tin trước.
- Đầu số ngẫu nhiên (`SmsType=7`, `3`): API từ chối, mã 118 (loại tin không hỗ trợ).
- Tin mẫu Brandname thử `Baotrixemay` (`SmsType=2`): eSMS báo thành công, trừ 820đ, máy nhận không thấy.
- Gọi: chưa có TemplateId eVoice.

## Nhà cung cấp: eSMS

Nạp khoá: `.\cloud\scripts\set-esms-vps.ps1`.
- SMS thường: `ALERT_ESMS_SMS_TYPE=8` (đầu số cố định); `2` + `ALERT_ESMS_BRANDNAME` nếu sau này dùng Brandname. `ALERT_ESMS_SANDBOX=1`: không gửi, không tính tiền.
- Gọi: eVoice theo kịch bản đăng ký trước, biến theo thứ tự `{trạm}||{sự cố}||{thời gian}` (`ALERT_ESMS_VOICE_VARS`). Kịch bản đề xuất: "Đây là cuộc gọi cảnh báo khẩn cấp từ hệ thống giám sát. Trạm {1}. Sự cố: {2}. Thời gian: {3}. Nội dung đã được gửi qua tin nhắn. Bấm phím một để xác nhận."

## 1. Nguyên tắc

- **Số điện thoại lưu trên gateway** (`<cấu hình>.notify.dat`, DPAPI; có trong gói sao lưu).
- Gateway gửi sự kiện **kèm người nhận** lên VPS qua HTTPS ký khoá máy (không đi MQTT: người xem gateway đọc được topic).
- VPS giữ người nhận (AES-256-GCM) chỉ tới khi sự kiện xong.
- Ngoại lệ do chủ gateway bật — **dự phòng trên máy chủ**: lưu (mã hoá) để VPS tự báo khi gateway mất kết nối. Tắt hoặc đổi chủ gateway → xoá.
- Gateway tự tính cảnh báo dữ liệu; VPS chỉ tự phát cảnh báo trạng thái (`offline`, `plc_fault`, `fault`).

## 2. Mã nguồn

| Phần | File |
|---|---|
| Adapter eSMS / SpeedSMS / giả lập | `cloud/app/src/alertProviders.js` |
| Hàng đợi, leo thang, hạn mức, dự phòng, route, callback | `cloud/app/src/alertCalls.js` |
| Móc trạng thái MQTT | `cloud/app/src/mqttIngest.js` (`alertOnStatus`) |
| Lưu số / chuyển cảnh báo / trang "Gọi & SMS" | `tools/GatewayApp/Alerts/`, `MainForm.Alerts.cs`, `Pages/AlertPage.cs` |
| Test | `node cloud/app/scripts/smoke-alerts.js`, `tools/GatewayApp.Tests/AlertTests.cs` |

DB schema v14 (chỉ thêm): `alert_events`, `alert_jobs`, `alert_sends` (HMAC số, đếm hạn mức, giữ 2 ngày), `alert_fallback`.

## 3. API gateway

`POST /api/v1/gateway/alert/{send|fallback|info}` — thân `{site, device, pubkey, ts, sig, payload}`; `payload` là chuỗi JSON; chữ ký trên `alert-<op>-<sha256(payload)>|site|device|ts`.

| op | payload | Trả về |
|---|---|---|
| `send` | `{eventId, k, lv, txt, ts, station, recipients:[{name,phone,voice,sms}]}` | `{ok, id, state, reason?, duplicate?}` |
| `fallback` | `{recipients, station, offlineDelaySec}` (`recipients: []` = xoá) | `{ok, stored}` |
| `info` | `{}` | kênh đang bật + 10 sự kiện gần nhất (không có số) |

## 4. Quy tắc gửi

- Tối đa 3 người; chỉ số di động Việt Nam.
- SMS gửi ngay cho mọi người chọn SMS. Cuộc gọi lần lượt: không xác nhận → gọi lại 1 lần sau 2 phút → người kế tiếp. Bấm **1** = đã nhận.
- Chờ kết quả cuộc gọi tối đa 3 phút. Nhà cung cấp từ chối rõ ràng → không gọi lại số đó. Không rõ đã gửi hay chưa (timeout, 5xx) → không gửi lại ngay.
- Cùng gateway + điểm + mức: một lần mỗi 30 phút. Sự kiện cũ hơn 15 phút: chỉ ghi.
- Hạn mức mặc định: gọi 4/số/giờ, 20/gateway/ngày; SMS 10/số/giờ, 20/gateway/ngày; toàn hệ thống 200/ngày.
- Mất kết nối: chờ 5 phút (chỉnh 1–60); có lại trước hạn → huỷ. `plc_fault`/`fault`: 2 phút.
- Khởi động lại server không gửi đôi.

### Chống báo giả, nhắc lại (bổ sung sau review)

- Cảnh báo ngưỡng chờ `ALERT_CONFIRM_SEC` (60) rồi mới gửi; server xem telemetry sống, giá trị về trong ngưỡng (đệm `ALERT_HYSTERESIS_PCT` 2%) thì huỷ.
- Chưa ai xác nhận mà sự cố còn → nhắc lại, tổng `ALERT_ROUNDS` (3) vòng cách `ALERT_REPEAT_MIN` (10) phút; có người gọi thì chỉ gọi lại, chỉ-SMS thì nhắn lại (mỗi lượt vẫn trừ điểm). Hết vòng → `unconfirmed` + báo đẩy mọi người.
- Nghe máy không bấm phím: không gọi lại ngay người đó, chuyển người kế tiếp.
- Sự cố diện rộng: cần ≥ `ALERT_MASS_OFFLINE` (5) **và** ≥ `ALERT_MASS_RATIO_PCT` (60%) gateway có dự phòng; khi đó chỉ chặn cuộc gọi, SMS và báo đẩy vẫn gửi.

### Cài trên điện thoại (mọi gateway)

Webapp → Cài đặt → "Cảnh báo bằng cuộc gọi / SMS" (`webapp/alert-settings.js`, `cloud/app/src/alertWeb.js`): 3 người nhận, chọn điểm có ngưỡng, mất kết nối, bảo mật, tạm tắt 1/8 giờ, "Đã nhận", gọi thử. Số lưu **mã hoá trên VPS** (bảng `alert_web`). Đổi cài đặt không đòi xác thực lại (tài khoản SMS không có mật khẩu) — có audit và báo đẩy cho chủ.
API: `GET /api/alerts/settings`, `POST /api/alerts/:site/:device/{settings|snooze|ack|test}`.

## 5. Cấu hình VPS (`cloud/.env`)

```bash
ALERT_VOICE_PROVIDER=dryrun     # trống = tắt · dryrun · esms
ALERT_SMS_PROVIDER=dryrun       # trống = tắt · dryrun · esms · speedsms
ALERT_GATEWAYS=                 # tuỳ chọn: chỉ cho các site/device này (lúc chạy thử); trống = mọi gateway

# eSMS
ALERT_ESMS_API_KEY=
ALERT_ESMS_SECRET=
ALERT_ESMS_VOICE_TEMPLATE=      # ID kịch bản; biến theo thứ tự: {trạm} {loại cảnh báo}
ALERT_ESMS_SMS_TYPE=8           # 8 đầu số cố định · 2 brandname (cần ALERT_ESMS_BRANDNAME)
ALERT_ESMS_SANDBOX=1            # chỉ cho SMS: kiểm yêu cầu, không gửi, không tính tiền

# SpeedSMS (chỉ SMS)
ALERT_SPEEDSMS_TOKEN=
ALERT_SPEEDSMS_TYPE=2
ALERT_SPEEDSMS_SENDER=

# SMS: {mucdo} {tram} {loai} {gio} {chitiet} {ma}; gửi không dấu
ALERT_SMS_TEMPLATE=
```

Khoá mã hoá lấy từ `ALERT_DATA_KEY`, không đặt thì từ `APP_JWT_SECRET` (đổi khoá → bản dự phòng cũ không đọc được, gateway phải lưu lại).

## 6. Callback

| Nhà cung cấp | URL (server tự đặt cho từng cuộc gọi) |
|---|---|
| eSMS | `GET /api/alerts/cb/esms/<token>?CallStatus=&Ivr=` |

Token 128 bit riêng mỗi cuộc gọi, DB chỉ lưu hash, hết hiệu lực khi cuộc gọi xong.

**Kết quả SMS:** mã trả về 100 chỉ nghĩa là eSMS đã nhận yêu cầu. Mỗi tin kèm `CallbackUrl` = `GET /api/alerts/cb/esms-sms/<token>?SendStatus=&SendSuccess=&SendFailed=`. `SendStatus=4`, hoặc `5` mà chỉ có `SendFailed` → hoàn điểm, lịch sử ghi gửi thất bại, báo đẩy. Không nhận được callback thì tin vẫn tính là đã gửi (chưa kiểm chứng eSMS có gọi callback cho SMS đầu số cố định).

## 7. Chưa kiểm chứng với nhà cung cấp thật

- eSMS: thứ tự / độ dài biến kịch bản, có nhận chữ tự do không; `Ivr` có về khi tạo cuộc gọi bằng API không; phản hồi khi hết tiền.
- SpeedSMS: SMS brandname và mẫu tin phải đăng ký trước.
- Giá, phí số, điều kiện đăng ký cá nhân / hộ kinh doanh.

## 8. Chưa làm

- Board / gateway no-code: cài trên webapp; chưa thử với phần cứng thật.
- Xác thực số người nhận bằng mã.
- Tính phí: mỗi cuộc gọi / SMS trừ 1 điểm trả trước của chủ gateway, hết điểm thì không gửi ([BILLING.md](BILLING.md)); `ALERT_GATEWAYS` là tuỳ chọn (để trống = mọi gateway).
- Cập nhật chính sách quyền riêng tư (`docs/PRIVACY.md`, `webapp/privacy.html` đang ghi không thu số điện thoại).
- Giám sát uptime VPS từ máy khác: VPS chết thì không có cảnh báo nào.

## 9. Thử lần đầu

1. `.env`: hai provider = `dryrun`; deploy bằng `.\cloud\scripts\sync-vps.ps1 -Build`.
2. GatewayApp → **Gọi & SMS**: nhập số, Lưu, **Gửi thử**; xem log container `plciot-app` (dòng `[alert dryrun]`, số đã che).
3. Có tài khoản: đổi sang `esms`, đặt `ALERT_GATEWAYS`, gọi thử vào số của chính mình.

## Sự đồng ý của người nhận (dữ liệu cá nhân)

Lưu **số mới** ở webapp phải tích ô "người nhận đã đồng ý" (`consent: true`), thiếu thì server trả `consent_required`. Mỗi số giữ
`consentAt`, `consentVersion` (`ALERT_CONSENT_VERSION`, alertCalls.js), `consentBy` trong dữ liệu mã hoá; audit `alert_settings` ghi lại.
Đổi lời xác nhận (`CONSENT` trong webapp/alert-settings.js) thì tăng phiên bản. Số lưu từ trước vẫn nhận cảnh báo, xác nhận ở lần lưu sau.
Người nhận cài trên GatewayApp **chưa** có ô này. Thông báo cho người dùng: mục 2a của `webapp/privacy.html`.
Cảnh báo không được chèn nội dung quảng cáo (Nghị định 91/2020, xử phạt theo Nghị định 330/2026).
