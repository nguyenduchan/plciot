# Cảnh báo bằng cuộc gọi tự động / SMS

**Trạng thái (2026-12-04, người nhận theo lời mời: đã test tại chỗ, CHƯA deploy):** nhà cung cấp gọi / SMS là **eSMS**. Tin nhắn ưu tiên **Zalo ZNS** (qua eSMS), SMS nhà mạng là dự phòng (xem §Zalo; chưa deploy; 04/12 đã gửi thử thật một tin ZNS tới được máy). Đã viết và test bằng adapter giả, đã deploy VPS. **Chưa gọi / gửi thật**.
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

## Zalo ZNS (tin nhắn thay SMS nhà mạng)

Cột "SMS" ở bảng trên là **kênh tin nhắn**: bật Zalo thì tin đi Zalo trước.

| Tình huống | Server làm |
|---|---|
| eSMS từ chối ZNS ngay (mẫu sai, OA chưa gắn, hết tiền…) | gửi SMS luôn |
| eSMS nhận, callback báo không tới (số không có Zalo, bị chặn…) khi sự kiện còn mở | gửi SMS thay (vòng quét kế tiếp) |
| Không có callback sau 3 phút | coi như đã gửi, **không** gửi thêm SMS |
| Timeout / 5xx khi gọi eSMS | không gửi lại (tránh gửi đôi) |
| Không bật SMS (`ALERT_SMS_PROVIDER` trống) | chỉ Zalo; không tới thì hoàn điểm + báo đẩy |

Một tin chỉ trừ **1 điểm** và tính một lượt hạn mức, kể cả khi chuyển sang SMS. Mã xác nhận số và mã đăng nhập cũng đi Zalo khi có `ALERT_ZALO_OTP_TEMPLATE`; Zalo không tới thì SMS mang cùng mã (mã giữ trong bộ nhớ 5 phút, khởi động lại server thì mất đường dự phòng này). Mã đăng nhập vẫn cần `LOGIN_SMS_ENABLED=true`.

### Setup (một lần)

1. **Zalo OA doanh nghiệp đã xác thực** (cần giấy đăng ký kinh doanh) tại oa.zalo.me.
2. **Gói OA:** [bảng giá Zalo](https://zalo.solutions/oa/pricing) (xem 04/12/2026) ghi gửi tin mẫu qua API cần gói **Tăng trưởng** (2.500.000đ/năm) hoặc **Toàn diện**; gói Cơ bản không có đường gửi này. Hỏi lại eSMS xem đường qua eSMS có cùng điều kiện không.
3. Liên kết OA vào tài khoản eSMS, nạp tiền; lấy **OA ID**.
4. Đăng ký mẫu qua eSMS, chờ Zalo duyệt. Giá tham khảo ([bảng giá](https://zalo.solutions/zns/pricing)): thông báo 200đ, mã xác thực 300đ mỗi tin tới, chưa VAT, chưa gồm phí của eSMS.
   - Mẫu cảnh báo (loại giao dịch), đúng tên biến: `muc_do`, `tram`, `su_co`, `chi_tiet`, `thoi_gian`, `ma`.
     > Cảnh báo mức <muc_do> tại trạm <tram>. Sự cố: <su_co>. Chi tiết: <chi_tiet>. Thời gian: <thoi_gian>. Mã cảnh báo: <ma>.
   - Mẫu mã xác thực, một biến `otp`.
   - Đặt tên biến khác → khai `ALERT_ZALO_PARAMS="ten_bien=truong,…"` (trường: `mucdo tram loai chitiet gio ma`) và `ALERT_ZALO_OTP_PARAM`.
5. `.\cloud\scripts\set-esms-vps.ps1` (khoá eSMS, nếu chưa nạp) rồi `.\cloud\scripts\set-zalo-vps.ps1`.
6. `.\cloud\scripts\sync-vps.ps1 -Build`, bấm **Gọi thử** trên webapp với số của mình. Thử cả một số không có Zalo để thấy SMS thay.

Tài khoản eSMS hiện tại (truy vấn 04/12/2026) chỉ thấy OA `SVoucher` (4097311281936189049, cũng là OA trong ví dụ của tài liệu eSMS) với mẫu OTP `205644` (biến `otp`) và vài mẫu đơn hàng / đánh giá: dùng được để thử đường gửi, không dùng cho cảnh báo thật (sai tên thương hiệu, sai nội dung mẫu).

**Gửi thử thật 04/12/2026** (OA `SVoucher`, mẫu `205644`, code gửi của repo): `SendZaloMessage_V6` với `TempData` object được nhận; `GetSendStatus` trả `SendStatus=5, SendSuccess=1`, giá **520đ**. Chỉ còn tiền khuyến mãi (2.250đ) thì bị từ chối mã `103`; nạp tiền vào tài khoản chính rồi gửi được.

Chưa kiểm chứng với eSMS thật: tài liệu eSMS bản tiếng Việt dùng `SendZaloMessage_V6` (`TempData` là object, code theo bản này), bản tiếng Anh còn ghi `V5_post` (mảng key/value); callback có về đủ cho tin Zalo không; giới hạn độ dài biến theo mẫu được duyệt (code cắt: trạm 30, sự cố 30, chi tiết 100).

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
- Gọi: tài khoản dùng thử có sẵn kịch bản “Mẫu kịch bản mã xác nhận” (TemplateId `115507`, một biến = mã). Gọi thử 04/12 11:37 qua API: eSMS nhận (`100`), trừ 370đ, hơn 20 phút vẫn `SendStatus=7` (chưa có báo cáo cuối), **người nhận không thấy cuộc gọi**. Chưa chứng minh được gọi tới máy.
- Thử lại SMS đầu số cố định 04/12 16:02, sau khi đã nạp tiền thật: eSMS nhận (`100`), kết quả `SendStatus=5, SendFailed=1` (Viettel), không tính tiền.
- Chưa có kịch bản cảnh báo (trạm / sự cố / thời gian).

## Nhà cung cấp: eSMS

Nạp khoá: `.\cloud\scripts\set-esms-vps.ps1`.
- SMS thường: `ALERT_ESMS_SMS_TYPE=8` (đầu số cố định); `2` + `ALERT_ESMS_BRANDNAME` nếu sau này dùng Brandname. `ALERT_ESMS_SANDBOX=1`: không gửi, không tính tiền.
- Gọi: eVoice theo kịch bản đăng ký trước, biến theo thứ tự `{trạm}||{sự cố}||{thời gian}` (`ALERT_ESMS_VOICE_VARS`). Kịch bản đề xuất: "Đây là cuộc gọi cảnh báo khẩn cấp từ hệ thống giám sát. Trạm {1}. Sự cố: {2}. Thời gian: {3}. Nội dung đã được gửi qua tin nhắn. Bấm phím một để xác nhận."

## 1. Người nhận (đổi 2026-12-04)

- **Mỗi tài khoản chỉ khai số của chính mình** (một số), xác nhận bằng mã OTP, làm ngay hoặc để sau. Số chưa xác nhận không được gọi / nhắn cảnh báo. Xác nhận cùng số ở tài khoản khác thì tài khoản cũ mất xác nhận.
- **Mời theo số:** chủ gateway (người quản lý) nhập số, đặt quyền, gửi lời mời. Server chỉ giữ HMAC + 3 số cuối (30 ngày), không gọi tới số đó, trả lời giống nhau dù số có tài khoản hay chưa. Chỉ tài khoản đã xác nhận đúng số thấy lời mời (web push + thanh báo trên webapp).
- **Người được mời:** đồng ý / từ chối / chặn; sau đó thôi nhận / bỏ chặn, theo từng gateway. Đã chặn: lời mời mới của gateway đó không hiện. Vừa từ chối: lời mời mới chỉ hiện sau 24 giờ.
- **Quyền chủ đặt:** gọi (kèm SMS) hoặc chỉ SMS, bấm “Đã nhận”, tạm tắt. Người nhận luôn xem được cảnh báo; không xem số liệu, không điều khiển, không đổi cài đặt.
- Chủ tự thêm mình không cần lời mời. Tối đa 3 người (kể cả lời mời đang chờ), 10 lời mời / chủ / ngày.
- Số lấy **tại lúc gửi**: rời / chặn / đổi số có hiệu lực cả với cảnh báo đang chạy. Gateway đổi chủ → bỏ người nhận và lời mời, giữ lựa chọn chặn.
- Gateway chỉ gửi **sự kiện** (HTTPS ký khoá máy). Số mà GatewayApp bản cũ gửi kèm bị bỏ qua; số nhập tay trên webapp bản cũ không còn được dùng.
- “Dự phòng trên máy chủ” chỉ là công tắc để server tự báo khi gateway mất kết nối. Server chỉ tự phát cảnh báo trạng thái (`offline`, `plc_fault`, `fault`).

## 2. Mã nguồn

| Phần | File |
|---|---|
| Adapter eSMS / SpeedSMS / giả lập | `cloud/app/src/alertProviders.js` |
| Hàng đợi, leo thang, hạn mức, dự phòng, route, callback | `cloud/app/src/alertCalls.js` |
| Số của tài khoản, OTP, lời mời, quyền | `cloud/app/src/alertPeople.js` |
| Route webapp | `cloud/app/src/alertWeb.js`, `webapp/alert-settings.js` |
| Móc trạng thái MQTT | `cloud/app/src/mqttIngest.js` (`alertOnStatus`) |
| Chuyển cảnh báo / trang "Gọi & SMS" (chỉ xem người nhận) | `tools/GatewayApp/Alerts/`, `MainForm.Alerts.cs`, `Pages/AlertPage.cs` |
| Test | `node cloud/app/scripts/smoke-alerts.js`, `tools/GatewayApp.Tests/AlertTests.cs` |

DB schema v14: `alert_events`, `alert_jobs`, `alert_sends` (HMAC số, đếm hạn mức, giữ 2 ngày), `alert_fallback`; v17: `alert_phones`, `alert_members`, `alert_invites`, `alert_otp_sends` (đều chỉ thêm).

## 3. API gateway

`POST /api/v1/gateway/alert/{send|fallback|info}` — thân `{site, device, pubkey, ts, sig, payload}`; `payload` là chuỗi JSON; chữ ký trên `alert-<op>-<sha256(payload)>|site|device|ts`.

| op | payload | Trả về |
|---|---|---|
| `send` | `{eventId, k, lv, txt, ts, station}` | `{ok, id, state, reason?, duplicate?}` |
| `fallback` | `{on, station, offlineDelaySec}` (bản cũ: `recipients: []` = tắt) | `{ok, stored}` |
| `info` | `{}` | kênh đang bật, người nhận (tên tài khoản / 3 số cuối) + 10 sự kiện gần nhất |

## 4. Quy tắc gửi

- Tối đa 3 người; chỉ số di động Việt Nam. Chưa có người nhận sẵn sàng → sự kiện ghi `no_recipient`.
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

### Webapp (mọi gateway)

Cài đặt → “Cảnh báo bằng cuộc gọi / SMS”: số của tôi, lời mời, người nhận + quyền, điểm được báo, mất kết nối, tạm tắt, “Đã nhận”, gọi thử.
API: `GET /api/alerts/settings` · `POST /api/alerts/me/{phone|phone/code|phone/verify}` · `POST /api/alerts/me/gateways/:site/:device {action}` · `POST /api/alerts/:site/:device/{settings|members|members/remove|members/cancel|members/up|snooze|ack|test}`.

## 5. Cấu hình VPS (`cloud/.env`)

```bash
ALERT_VOICE_PROVIDER=dryrun     # trống = tắt · dryrun · esms
ALERT_SMS_PROVIDER=dryrun       # trống = tắt · dryrun · esms · speedsms
ALERT_ZALO_PROVIDER=            # trống = tắt · dryrun · esms (dùng chung khoá eSMS)
ALERT_ZALO_OA_ID=
ALERT_ZALO_TEMPLATE=            # ID mẫu cảnh báo
ALERT_ZALO_OTP_TEMPLATE=        # ID mẫu mã xác thực (tuỳ chọn)
ALERT_ZALO_SANDBOX=1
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

# Mã xác nhận số: sms | voice (kịch bản một biến = mã)
ALERT_OTP_CHANNEL=
ALERT_ESMS_OTP_VOICE_TEMPLATE=
ALERT_OTP_SMS_TEMPLATE=
ALERT_INVITES_PER_DAY=10

# SMS: {mucdo} {tram} {loai} {gio} {chitiet} {ma}; gửi không dấu
ALERT_SMS_TEMPLATE=
```

Khoá mã hoá lấy từ `ALERT_DATA_KEY`, không đặt thì từ `APP_JWT_SECRET` (đổi khoá → bản dự phòng cũ không đọc được, gateway phải lưu lại).

## 6. Callback

| Nhà cung cấp | URL (server tự đặt cho từng cuộc gọi) |
|---|---|
| eSMS | `GET /api/alerts/cb/esms/<token>?CallStatus=&Ivr=` |
| eSMS Zalo | `GET /api/alerts/cb/esms-zalo/<token>?SendStatus=&SendSuccess=&SendFailed=` (mã OTP: `esms-zalo-otp`) |

Token 128 bit riêng mỗi cuộc gọi, DB chỉ lưu hash, hết hiệu lực khi cuộc gọi xong.

**Kết quả SMS:** mã trả về 100 chỉ nghĩa là eSMS đã nhận yêu cầu. Mỗi tin kèm `CallbackUrl` = `GET /api/alerts/cb/esms-sms/<token>?SendStatus=&SendSuccess=&SendFailed=`. `SendStatus=4`, hoặc `5` mà chỉ có `SendFailed` → hoàn điểm, lịch sử ghi gửi thất bại, báo đẩy. Không nhận được callback thì tin vẫn tính là đã gửi (chưa kiểm chứng eSMS có gọi callback cho SMS đầu số cố định).

**Kết quả cuộc gọi:** `SendStatus=5` + `SentResult=0` (không phải `ANSWERED`) = gọi không được → hoàn điểm, gọi lại một lần. `SentResult=0` khi `SendStatus` còn 2 / 7 chưa có nghĩa. Hết 3 phút không có callback thì server hỏi `GET https://voiceapi.esms.vn/MainService.svc/json/GetSendStatus?ReferenceId=` trước khi kết luận.

Gọi thử thật 04/12 (mẫu `115507`, số dạng `0…` và `84…`, mã viết cách và viết liền): đều `SentResult=0`, máy không đổ chuông; lịch sử giao dịch eSMS ghi hoàn tiền. Chờ eSMS giải thích.

## 7. Chưa kiểm chứng với nhà cung cấp thật

- eSMS: thứ tự / độ dài biến kịch bản, có nhận chữ tự do không; `Ivr` có về khi tạo cuộc gọi bằng API không; phản hồi khi hết tiền.
- SpeedSMS: SMS brandname và mẫu tin phải đăng ký trước.
- Giá, phí số, điều kiện đăng ký cá nhân / hộ kinh doanh.

## 8. Chưa làm

- Board / gateway no-code: cài trên webapp; chưa thử với phần cứng thật.
- Gửi mã xác nhận thật: SMS eSMS chưa tới máy; kênh gọi (`ALERT_OTP_CHANNEL=voice`) chưa chứng minh gọi tới. Chưa có đường nào thì người dùng lưu số được nhưng chưa xác nhận được → chưa ai được gọi.
- Chạy `dotnet test` có Roslyn analyzers bị treo trên PC này (04/12); đạt 62/62 khi tắt analyzers.
- Tính phí: mỗi cuộc gọi / SMS trừ 1 điểm trả trước của chủ gateway, hết điểm thì không gửi ([BILLING.md](BILLING.md)); `ALERT_GATEWAYS` là tuỳ chọn (để trống = mọi gateway).
- Cập nhật `docs/PRIVACY.md` theo mô hình người nhận mới (`webapp/privacy.html` đã sửa).
- Giám sát uptime VPS từ máy khác: VPS chết thì không có cảnh báo nào.

## 9. Thử lần đầu

1. `.env`: hai provider = `dryrun`; deploy bằng `.\cloud\scripts\sync-vps.ps1 -Build`.
2. GatewayApp → **Gọi & SMS**: nhập số, Lưu, **Gửi thử**; xem log container `plciot-app` (dòng `[alert dryrun]`, số đã che).
3. Có tài khoản: đổi sang `esms`, đặt `ALERT_GATEWAYS`, gọi thử vào số của chính mình.

## Sự đồng ý của người nhận (dữ liệu cá nhân)

Người nhận tự đồng ý hai lần: khi lưu số của mình và khi nhận lời mời (hoặc tự thêm mình). Lưu thời điểm + phiên bản
(`ALERT_CONSENT_VERSION`, alertPeople.js); đổi lời xác nhận trong `webapp/alert-settings.js` thì tăng phiên bản. Số mã hoá
AES-256-GCM. Xuất / xoá tài khoản gồm các bảng này. Thông báo cho người dùng: mục 2a của `webapp/privacy.html`.
Cảnh báo không được chèn nội dung quảng cáo (Nghị định 91/2020, xử phạt theo Nghị định 330/2026).
