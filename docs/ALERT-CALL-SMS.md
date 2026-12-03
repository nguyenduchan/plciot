# Cảnh báo bằng cuộc gọi tự động / SMS

**Trạng thái (2026-12-03):** đã viết server + GatewayApp (gateway PC), đã test bằng adapter giả. **Chưa gọi thật** với nhà cung cấp nào, chưa deploy VPS.
Rà soát pháp lý được chủ dự án quyết định để ngoài phạm vi đợt này.

## 1. Nguyên tắc

- **Số điện thoại lưu trên gateway** (`<cấu hình>.notify.dat`, DPAPI; có trong gói sao lưu).
- Gateway gửi sự kiện **kèm người nhận** lên VPS qua HTTPS ký khoá máy (không đi MQTT: người xem gateway đọc được topic).
- VPS giữ người nhận (AES-256-GCM) chỉ tới khi sự kiện xong.
- Ngoại lệ do chủ gateway bật — **dự phòng trên máy chủ**: lưu (mã hoá) để VPS tự báo khi gateway mất kết nối. Tắt hoặc đổi chủ gateway → xoá.
- Gateway tự tính cảnh báo dữ liệu; VPS chỉ tự phát cảnh báo trạng thái (`offline`, `plc_fault`, `fault`).

## 2. Mã nguồn

| Phần | File |
|---|---|
| Adapter eSMS / Stringee / SpeedSMS / giả lập | `cloud/app/src/alertProviders.js` |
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
ALERT_VOICE_PROVIDER=dryrun     # trống = tắt · dryrun · esms · stringee
ALERT_SMS_PROVIDER=dryrun       # trống = tắt · dryrun · esms · stringee · speedsms
ALERT_GATEWAYS=                 # tuỳ chọn: chỉ cho các site/device này (lúc chạy thử); trống = mọi gateway

# eSMS
ALERT_ESMS_API_KEY=
ALERT_ESMS_SECRET=
ALERT_ESMS_VOICE_TEMPLATE=      # ID kịch bản; biến theo thứ tự: {trạm} {loại cảnh báo}
ALERT_ESMS_SMS_TYPE=8           # 8 đầu số cố định · 2 brandname (cần ALERT_ESMS_BRANDNAME)
ALERT_ESMS_SANDBOX=1            # chỉ cho SMS: kiểm yêu cầu, không gửi, không tính tiền

# Stringee
ALERT_STRINGEE_KEY_SID=
ALERT_STRINGEE_KEY_SECRET=
ALERT_STRINGEE_FROM=            # số thuê, dạng 84…
ALERT_STRINGEE_BRANDNAME=       # cho SMS

# SpeedSMS (chỉ SMS)
ALERT_SPEEDSMS_TOKEN=
ALERT_SPEEDSMS_TYPE=2
ALERT_SPEEDSMS_SENDER=

# SMS: {tram} {loai} {gio} {chitiet}; gửi không dấu
ALERT_SMS_TEMPLATE=
```

Khoá mã hoá lấy từ `ALERT_DATA_KEY`, không đặt thì từ `APP_JWT_SECRET` (đổi khoá → bản dự phòng cũ không đọc được, gateway phải lưu lại).

## 6. Callback

| Nhà cung cấp | URL (server tự đặt cho từng cuộc gọi) |
|---|---|
| eSMS | `GET /api/alerts/cb/esms/<token>?CallStatus=&Ivr=` |
| Stringee | `GET /api/alerts/cb/stringee/answer/<token>` (SCCO), `POST …/input/<token>` (phím) |

Token 128 bit riêng mỗi cuộc gọi, DB chỉ lưu hash, hết hiệu lực khi cuộc gọi xong.

## 7. Chưa kiểm chứng với nhà cung cấp thật

- eSMS: thứ tự / độ dài biến kịch bản, có nhận chữ tự do không; `Ivr` có về khi tạo cuộc gọi bằng API không; phản hồi khi hết tiền.
- Stringee: `answer_url` kèm `input` có chạy với callout ra số di động không; dạng số `from`. Chưa dùng webhook trạng thái cuộc gọi → cuộc không nghe máy chờ hết 3 phút mới chuyển.
- Stringee / SpeedSMS: SMS brandname và mẫu tin phải đăng ký trước.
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
3. Có tài khoản: đổi sang `esms` / `stringee`, đặt `ALERT_GATEWAYS`, gọi thử vào số của chính mình.
