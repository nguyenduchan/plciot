# Cảnh báo

## Từ thông báo tới cảm biến

Mục Thông báo (webapp) và mục Tin cảnh báo (app Android, `?goto=<mã>`) có nút nhảy tới gateway + cảm biến (mục Thông báo không có nút tắt: muốn tắt phải vào cảm biến). Dưới cảm biến đang báo lỗi (`key` = `<thiết bị con>.<field>`) hiện dòng cảnh báo kèm "Tắt cảnh báo này" (`POST /api/alerts/:site/:device/clear`, quyền như "Đã nhận"): ẩn cho mọi người tới khi có cảnh báo mới, cái đang mở tính là đã nhận; không đổi ngưỡng, không sửa lỗi thật. Dòng cũng tự mất sau 24 giờ hoặc khi cảnh báo được đóng vì giá trị đã về trong ngưỡng.

## ĐÃ BỎ: cảnh báo bằng cuộc gọi tự động / SMS / Zalo (05/12/2026)

Sản phẩm chỉ gửi cảnh báo qua kênh miễn phí: **thông báo app (web push), app Android, Bark (iPhone), Telegram**. Webapp, trang quản trị, trang giới thiệu không còn nhắc tới gọi / SMS / Zalo, gói VIP và điểm.
Mã phía server vẫn còn nhưng nằm im: `ALERT_PAID_CHANNELS` (mặc định tắt, không khai trong compose; bộ test đặt `on`). SMS / Zalo / gọi đọc **mã xác nhận số và mã đăng nhập** không thuộc cảnh báo, giữ nguyên.
GatewayApp (PC) còn trang chữ "Gọi & SMS", chưa đổi. Các mục bên dưới nói về gọi / SMS / Zalo / VIP / điểm chỉ còn giá trị lịch sử.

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

## Dịch vụ: bật / tắt và gói VIP (`cloud/app/src/alertServices.js`)

| Dịch vụ | Gói | Mặc định mỗi gateway |
|---|---|---|
| Thông báo app (web push) | miễn phí | luôn bật |
| Telegram | miễn phí | bật |
| Bark (iPhone) | miễn phí | bật |
| App Android riêng | miễn phí | bật khi có khoá Firebase |
| Zalo · Gọi tự động · SMS | **VIP** + điểm của tài khoản viễn thông (chủ gateway) | **tắt** |

- Một kênh chỉ chạy khi: máy chủ có cấu hình nhà cung cấp **và** quản trị bật toàn hệ thống **và** chủ bật cho gateway **và** (kênh trả phí) chủ còn VIP. Hết điểm thì không gọi / nhắn.
- Quản trị: trang quản trị → tab **Giấy phép**: công tắc toàn hệ thống; nhập tên khách → **Cấp / gia hạn VIP** (30 ngày mỗi tháng), **Nạp điểm**.
- Chủ gateway: Cài đặt → Cảnh báo → tích dịch vụ muốn dùng. API: `POST /api/alerts/:site/:device/services {telegram?,zalo?,voice?,sms?}`; quản trị: `GET|PUT /api/admin/alert-services`, `GET|POST /api/admin/alert-vip`.
- **Khi mới deploy: chưa ai có VIP** → gọi / SMS / Zalo ngừng cho tới khi cấp VIP và chủ bật.
- Số điện thoại dùng chung cho Telegram, Zalo, gọi và SMS là "Số của tôi"; xác nhận qua Telegram có hiệu lực cho cả các kênh trả phí.
- Mã xác nhận số (OTP) theo công tắc toàn hệ thống, không đòi VIP. Mã đăng nhập SMS không đổi.
- `ALERT_GATEWAYS` chỉ giới hạn các kênh tốn tiền; Telegram không bị giới hạn.
- DB schema v19: `alert_switches`, `alert_vip`, `alert_services`. Test: `node cloud/app/scripts/smoke-alert-services.js`.

## Mặc định: ai có gateway đều nhận mọi cảnh báo

- Người có gateway trong tài khoản (chủ, thành viên, người được chia sẻ) nhận **mọi** cảnh báo của nó qua web push và Telegram (nếu đã liên kết), không cần chủ chọn. Cảnh báo chủ chưa chọn: ghi vào lịch sử, gửi mức thường, **không nhắc lại, không bao giờ tốn điểm**; chưa ai liên kết Telegram thì chỉ ghi lịch sử (`push_only`).
- Gọi / SMS / Zalo vẫn chỉ cho người nhận đã mời, với cảnh báo chủ chọn ở "Báo khi nào". Mức "Nhẹ" vẫn chỉ web push.
- Mất kết nối: chủ chưa bật thì server vẫn theo dõi khi có người đã liên kết Telegram (hàng `alert_fallback` cờ `auto`, 5 phút, chỉ kênh miễn phí), tính từ lần gateway báo `online` sau đó.
- Tạm tắt cảnh báo áp dụng cho cả các tin này.

## Gateway được chia sẻ (`cloud/app/src/gatewayShares.js`)

- Chủ mời theo số, người được mời **đồng ý** → gateway cùng thiết bị hiện trong tài khoản họ. Chủ bỏ, họ rời / chặn / tự gỡ gateway, gateway đổi chủ, chủ gỡ gateway hoặc xoá tài khoản → **biến mất ngay**, người kia không phải xác nhận.
- Quyền: **chỉ xem** (số liệu, lịch sử, cảnh báo). Không điều khiển (server trả `view_only_share`, broker không cho ghi `cmd`), không đổi tên, logic / hẹn giờ, cập nhật firmware, khởi động lại, báo mất, hỗ trợ từ xa. "Đã nhận" / tạm tắt theo quyền trong lời mời.
- Tài khoản vốn đã có gateway (thành viên nhà máy, tự quét tem) không bị đổi quyền.
- Bảng `gateway_shares` (schema v20) đánh dấu phần do chia sẻ cấp; `syncShares()` đối chiếu với `alert_members` sau mỗi thay đổi và mỗi giờ. Test: `node cloud/app/scripts/smoke-gateway-share.js`.

## Bark (iPhone, miễn phí, đánh thức ban đêm) — `cloud/app/src/alertBark.js`

- Người dùng: cài app **Bark** (App Store), webapp → Cài đặt → Cảnh báo → dán đường dẫn / khoá → đồng ý → **Liên kết** → **Thử chuông khẩn**. Không cần số điện thoại.
- Cảnh báo **khẩn**: `level=critical` + `call=1`, nhắc dồn như Telegram (chung `ALERT_TELEGRAM_REPEAT_SEC` / `ALERT_TELEGRAM_TIMES`). Mức thường: một tin `level=active`. Không có nút trong thông báo: chạm mở webapp, bấm **Đã nhận**.
- Khoá lưu mã hoá (bảng `alert_bark`, schema v21; cột `alert_services.bark`). Server chỉ gọi máy chủ đã cấu hình (`ALERT_BARK_SERVER`, mặc định `https://api.day.app`), đường dẫn máy chủ khác bị từ chối. `ALERT_BARK=off` để tắt.
- Test: `node cloud/app/scripts/smoke-bark.js` (máy chủ Bark giả). **Thử iPhone thật 04/12/2026** (tài khoản ndhan1, một tin thử `critical` + `call=1`, hẹn gạt im lặng và khoá máy): người dùng xác nhận chuông **to, kéo dài**. Chuỗi nhắc dồn thật cùng ngày: Bark + Telegram gửi 22:44:56 và 22:45:56, bấm **Đã nhận** trên app 22:46:06 → tin thứ 3 bị huỷ; người dùng xác nhận chuông gọi liên tục. Chế độ **Ngủ** cùng ngày (cảnh báo khẩn thử, dặn gạt im lặng + khoá máy): người dùng xác nhận Bark **kêu to**. Chưa thử: để qua đêm. Máy chủ công cộng của tác giả Bark: không có SLA, chưa thấy công bố hạn mức.

## App Android riêng (bản thử) — `android/` + `cloud/app/src/alertAndroid.js`

- Vỏ TWA mở webapp + chuông báo thức (màn hình toàn màn hình, chuông lặp 55 giây qua âm lượng Báo thức, nút **Đã nhận**, danh sách tin). Cảnh báo khẩn nhắc dồn như Telegram / Bark.
- Đẩy qua Firebase (FCM v1, tin chỉ-dữ-liệu ưu tiên cao). Bật khi có `data/fcm-sa.json` trên VPS; `ALERT_ANDROID=off` để tắt.
- Liên kết: webapp tạo mã một lần (10 phút) → `plciot://link?code=` → `POST /api/alerts/cb/android-register`; thêm `android-refresh`, `android-unlink`, `android-received` (máy đã đổ chuông → kết quả `delivered`), `android-ack`. Bảng `alert_android`, `alert_android_codes` (schema v23).
- Đọc lại sau khi tắt chuông (thay cho Telegram trên Android): tin đẩy mang đủ mục (`station`, `fault`, `detail` ≤ 300 ký tự giữ ký hiệu đo, `time`, `gateway`, `code`, `event`, `attempt`). Màn chuông hiện nơi lắp, sự cố, chi tiết cỡ lớn. Mỗi sự cố để lại **một thông báo trên thanh thông báo** (đọc được ở màn khoá, các lần nhắc gộp lại) và một mục trong màn **Tin cảnh báo** (`plciot://messages`, nhấn giữ biểu tượng, hoặc nút trên webapp), bấm **Đã nhận** được ở đó. Lưu 100 cảnh báo trên máy; gỡ app là mất; nhận ở thiết bị khác không đổi trạng thái trên máy. **05/12/2026 Galaxy A36 (app 0.2.0): ảnh chụp màn chuông (#17) và danh sách tin đúng nội dung.**
- **Mục Thông báo trên đỉnh webapp / app** (`webapp/notif.js`, `GET /api/alerts/history`, 100 cảnh báo gần nhất của gateway mình xem được; "đã đọc" nhớ trên máy). Chuẩn bị lên Google Play: `android/PLAY-STORE.md` (app 0.3.0: dịch vụ `shortService`, bỏ quyền miễn pin, hỏi xác nhận khi liên kết, ẩn mua gói trong app). Thử 05/12 01:25: màn tắt → chuông server làm sáng màn đỏ.
- Test server: `node cloud/app/scripts/smoke-android.js` (Firebase giả). **05/12/2026, Galaxy A36 5G (Android 15): cài được; chuông thử tại máy hẹn 15 giây khi khoá màn hình reo và hiện màn hình đỏ. Chưa thử: gạt im lặng, Không làm phiền, qua đêm, tin đẩy từ server. Dự án Firebase `plciot-canhbao`; khoá dịch vụ đã ở VPS, Google chấp nhận đăng nhập. Liên kết ndhan1 và **chuông thử từ server khi máy khoá (00:35): người dùng xác nhận reo, màn đỏ**. Cảnh báo khẩn thử #14 (00:38): app đổ chuông sau 2 giây, bấm Đã nhận trong app sau 9 giây → huỷ tin nhắc của cả 4 kênh. Chưa thử: app reo lại mỗi phút khi không bấm, gạt im lặng, qua đêm.** Bấm biểu tượng app nay vào thẳng webapp (đủ quyền + đã liên kết); sửa lỗi bản trước không mở được webapp; thêm `/.well-known/assetlinks.json`, Samsung Internet xác thực tên miền thành công; người dùng xác nhận webapp đã hiện trong app. Cuộc gọi chuông thử #15 chỉ tới app (00:55): đổ chuông sau 1 giây, bấm Đã nhận sau 6 giây (vẫn chưa thấy lần reo thứ hai).

## Đã bỏ: kênh ntfy (Android)

Làm thử 04/12/2026, gỡ 05/12/2026 trước khi commit: trên máy Android thật, thông báo nền đến không tin cậy (có lúc chỉ hiện khi mở lại ntfy). Thay bằng app Android riêng.

## Telegram (bot, miễn phí)

Khôi phục từ bot cũ (commit `b4c1b64`, gỡ ở `a0f3e74`), viết lại trong `cloud/app/src/alertTelegram.js` (gọi thẳng Bot API, không thêm thư viện, không cần Postgres / `mqtt_server`).

- Người dùng lưu số của mình trong cài đặt cảnh báo → tích đồng ý → **Liên kết Telegram** → mở đường `t.me/<bot>?start=<mã>` (10 phút) → chia sẻ số. Số Telegram phải **trùng số đã lưu**; trùng thì số được coi là **đã xác nhận** (không cần OTP).
- Người đã liên kết nhận thêm tin Telegram cho mọi cảnh báo mức Khẩn / Cảnh báo của gateway họ nhận. **Không thay** cuộc gọi / SMS, không trừ điểm, không tính hạn mức số.
- Cảnh báo khẩn có nút **Đã nhận** (người có quyền).
- **Nhắc dồn (đánh thức ban đêm):** cảnh báo khẩn gửi lại mỗi `ALERT_TELEGRAM_REPEAT_SEC` (60, tối thiểu 30) giây, tổng `ALERT_TELEGRAM_TIMES` (15) tin mỗi người, dù có gọi / SMS hay không. Dừng khi bấm Đã nhận, sự cố hết, tạm tắt. Người không có quyền Đã nhận chỉ nhận một tin. Gửi thử, mức thường và mất kết nối diện rộng không dồn. Qua 5 tin chưa ai nhận: báo đẩy một lần. Vòng gọi / SMS (`ALERT_ROUNDS`) chạy theo nhịp riêng. Chế độ im lặng / Không làm phiền vẫn chặn được: người dùng phải cho phép chat của bot.
- Ngừng: **Bỏ liên kết** trên webapp hoặc `/stop`. Đổi / xoá số làm liên kết hết hiệu lực.
- Bật: tạo bot ở @BotFather → `.\cloud\scripts\set-telegram-vps.ps1` → `.\cloud\scripts\sync-vps.ps1 -Build`. Một token chỉ một tiến trình long polling (lỗi 409 trong log = nơi khác đang dùng).
- Test: `node cloud/app/scripts/smoke-telegram.js` (Bot API giả; **chưa thử với Telegram thật**).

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
   - Kiểm lại 04/12/2026 (có tài liệu từ nguồn khác nói gói Cơ bản 0đ gửi được ZNS qua eSMS / Abenla): câu hỏi thường gặp trên trang giá ghi ZBS Template Message qua ZBS Account là tính năng OpenAPI, chỉ cho OA doanh nghiệp xác thực gói Tăng trưởng / Toàn diện; gói Tiêu chuẩn chỉ gửi có hạn chế bằng công cụ chiến dịch (không phải API). Chưa thấy tài liệu eSMS nói đường qua đối tác được miễn. Code không phụ thuộc gói: nếu eSMS xác nhận gói Cơ bản gửi được thì chỉ cần làm bước 3–6.
   - Câu hỏi gửi eSMS (0901 888 484): "OA doanh nghiệp / hộ kinh doanh đã xác thực, đang ở gói Cơ bản 0đ, liên kết vào tài khoản eSMS thì gọi `SendZaloMessage_V6` gửi mẫu ZNS được không, hay bắt buộc gói Tăng trưởng? Có phí gói hoặc sản lượng tối thiểu phía eSMS không?"
3. Liên kết OA vào tài khoản eSMS (`account.esms.vn/Account/ZaloOAManager`), nạp tiền; lấy **OA ID**.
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

Ban đầu chủ dự án chọn chỉ dùng eSMS; sau các lần thử dưới đây đã thêm Stringee cho gọi tự động.
- Đầu số cố định (`SmsType=8`): 4 tin eSMS báo thất bại. FAQ helpcenter.esms.vn: đã ngưng cho khách hàng mới; trang hàm gửi tin còn ghi phải đăng ký mẫu tin trước.
- Đầu số ngẫu nhiên (`SmsType=7`, `3`): API từ chối, mã 118 (loại tin không hỗ trợ).
- Tin mẫu Brandname thử `Baotrixemay` (`SmsType=2`): eSMS báo thành công, trừ 820đ, máy nhận không thấy.
- Gọi: tài khoản dùng thử có sẵn kịch bản “Mẫu kịch bản mã xác nhận” (TemplateId `115507`, một biến = mã). Gọi thử 04/12 11:37 qua API: eSMS nhận (`100`), trừ 370đ, hơn 20 phút vẫn `SendStatus=7` (chưa có báo cáo cuối), **người nhận không thấy cuộc gọi**. Chưa chứng minh được gọi tới máy.
- Thử lại SMS đầu số cố định 04/12 16:02, sau khi đã nạp tiền thật: eSMS nhận (`100`), kết quả `SendStatus=5, SendFailed=1` (Viettel), không tính tiền.
- Thử lại cả ba 04/12 16:48: Zalo `SendSuccess=1` (520đ); gọi `SendStatus=5, SentResult=0`; SMS đầu số cố định `SendFailed=1`. Số dư giảm 890đ (520 Zalo + 370, bằng giá một cuộc gọi). Người nhận xác nhận máy **không đổ chuông** (ref `f222ce8f-dbc6-486d-a939-6506c7ac1d9f`).
- Thử lại 04/12 16:53 (số dư giảm 1.710đ): Zalo `SendSuccess=1` (520đ); SMS Brandname thử `Baotrixemay` `SendSuccess=1` (820đ, người nhận xác nhận **đã nhận** mã 986844; lần thử trưa cùng ngày không thấy tin, chưa rõ vì sao); SMS đầu số cố định `SendFailed=1`; gọi `SentResult=0` (370đ).
- Stringee, SpeedSMS: chưa có khoá. Gọi từ VPS bằng khoá giả: Stringee trả 403 `keySid invalid`, SpeedSMS trả 401; adapter ghi `rejected` cả hai. Chỉ chứng minh API tới được, chưa chứng minh gửi được.
- 04/12 17:31: tin **dạng cảnh báo** qua Brandname thử `Baotrixemay` bị từ chối mã `146` (sai template Brandname CSKH): cảnh báo thật cần mẫu tin được đăng ký.
- Stringee (tài khoản dùng thử 30 ngày, 0 dự án, 0 số): mục Buy number không bán trực tiếp, yêu cầu liên hệ info@stringee.com. Chưa gọi thử được.
- Stringee 17:41–17:43 (khoá thật, kiểm tra khoá `r=0`): gọi thử lần đầu trả `r=13 WAIT_TEXT_TO_SPEECH` (đang tạo giọng đọc, chưa đặt cuộc gọi), gửi lại sau 15 giây trả `r=4 FROM_NUMBER_NOT_FOUND` vì chưa có đầu số Stringee; nhật ký cuộc gọi trống. Adapter giờ tự gửi lại tối đa 3 lần khi gặp `r=13` (chờ 5, 10, 15 giây) — chưa deploy.
- Chưa có kịch bản cảnh báo (trạm / sự cố / thời gian).

## Cấu hình eSMS

Nạp khoá: `.\cloud\scripts\set-esms-vps.ps1`.
- SMS thường: `ALERT_ESMS_SMS_TYPE=8` (đầu số cố định); `2` + `ALERT_ESMS_BRANDNAME` nếu sau này dùng Brandname. `ALERT_ESMS_SANDBOX=1`: không gửi, không tính tiền.
- Gọi: eVoice theo kịch bản đăng ký trước, biến theo thứ tự `{trạm}||{sự cố}||{thời gian}` (`ALERT_ESMS_VOICE_VARS`). Kịch bản đề xuất: "Đây là cuộc gọi cảnh báo khẩn cấp từ hệ thống giám sát. Trạm {1}. Sự cố: {2}. Thời gian: {3}. Nội dung đã được gửi qua tin nhắn. Bấm phím một để xác nhận."

## So sánh nhà cung cấp (xem 04/12/2026)

“Thật” = gửi thử tới máy; “tài liệu” = chỉ đọc trang công bố, chưa thử.

| Nhà cung cấp | Gọi tự động đọc cảnh báo | SMS | Zalo ZNS | Trong repo |
|---|---|---|---|---|
| eSMS | Thật: **chưa tới máy** (`SentResult=0`); chỉ đọc theo kịch bản đăng ký trước | Thật: **chưa tới máy** (đầu số cố định thất bại; Brandname thử báo thành công nhưng không thấy tin) | Thật: **tới máy** (OA mẫu); cảnh báo thật cần OA riêng | gọi, SMS, Zalo |
| Stringee | Tài liệu: đọc chữ tự do tiếng Việt, nhận phím bấm | Tài liệu: có, **bắt buộc Brandname** ([API](https://developer.stringee.com/docs/stringee-sms-rest-api)) | không kiểm tra | gọi, SMS (chưa thử thật) |
| SpeedSMS | Tài liệu: gọi **chỉ đọc mã OTP**, không dùng cho cảnh báo | Tài liệu: có (loại 2 / 3 / 4 / 5) | không kiểm tra | SMS (chưa thử thật) |
| Abenla | Công bố có Voice OTP từ 290đ chưa VAT; đọc chữ tự do là lời quảng bá, không thấy nói nhận phím | Công bố: SMS Brandname | Công bố: có | **chưa có** (không có tài liệu API công khai) |

Hướng chọn: gọi = Stringee (cần thử thật trước khi tin), tin nhắn = Zalo ZNS qua eSMS, SMS dự phòng = SpeedSMS hoặc Brandname.

## Thủ tục duyệt và chi phí tối thiểu (tra 04/12/2026)

**Số khách ít không phải điều kiện loại:** không thấy yêu cầu sản lượng tối thiểu cho tin CSKH. Điều kiện là tư cách pháp lý.

| Kênh | Cá nhân không có GPKD | Hộ kinh doanh / công ty | Thời gian |
|---|---|---|---|
| SMS Brandname riêng | Không ([eSMS](https://esms.vn/huong-dan/huong-dan-su-dung/huong-dan-thu-tuc-ho-so-khai-bao-brandname)) | Được: GPKD + công văn; hộ KD thêm CCCD chủ hộ; tên ≤11 ký tự theo GPKD / tên miền / nhãn hiệu | 5–10 ngày làm việc |
| Zalo ZNS qua API | Không (cần OA doanh nghiệp xác thực) | OA xác thực + gói Tăng trưởng / Toàn diện ([Zalo](https://zalo.solutions/oa/pricing)); hộ KD: nguồn bên thứ ba nói được, cần xác nhận | OA 2–3 ngày, mẫu duyệt riêng |
| Gọi tự động eSMS | Chưa rõ | Trang giá ghi "doanh nghiệp đăng ký số"; phải liên hệ kinh doanh | chưa rõ |

- Tên miền `dieukhientudong` dài hơn 11 ký tự: Brandname phải rút gọn và có căn cứ (tên trên GPKD hoặc nhãn hiệu). Danh sách đuôi miền eSMS nêu không có `.net`.
- Mẫu Zalo: tiếng Việt có dấu, không link / số điện thoại, không viết tắt, chỉ gửi người đã giao dịch; [quy định](https://zalo.solutions/news/quy-dinh-chung-khi-kiem-duyet-mau-tin-zns/xdygqtrjjm97k28rsh07wr72) nêu ví dụ Tag 2 “Cảnh báo rủi ro liên quan đến quá trình sử dụng dịch vụ”.

**Giá:** gói OA Tăng trưởng 2.500.000đ/năm (1.400.000đ/6 tháng), đã VAT; tin ZBS mẫu tuỳ chỉnh 300đ, mã xác thực 400đ, chưa VAT (qua eSMS đo được 520đ cho OTP). Brandname: phí khai báo 50.000đ + duy trì 50.000đ/tháng mỗi nhà mạng (nguồn đại lý, **chưa có báo giá eSMS**); tin khoảng 520–900đ. Gọi: eSMS công bố 100đ cho 6 giây đầu + 18đ/giây ([bảng giá](https://esms.vn/chinh-sach-gia)), đo được 370đ/cuộc; **tiền số gọi ra chưa có giá**.

Ước tính năm đầu, 3 nhà mạng, mỗi tháng 100 Zalo + 100 SMS + 50 cuộc gọi: cố định ≈4.450.000đ, cước ≈1,3–2,0 triệu, tổng **≈5,7–6,5 triệu đồng**, chưa gồm số gọi ra và lệ phí đăng ký kinh doanh.

### Dùng chính thức, hàng nghìn khách (ước tính)

Giả định mỗi khách mỗi tháng 5 tin (80% Zalo, 20% SMS) + 2 cuộc gọi → cước 2.580–4.040đ/khách/tháng. Cố định/năm 4,9–23,4 triệu (Zalo 2,5–6 triệu, Brandname 4 mạng 2,4 triệu, phần mềm gọi 0–15 triệu); chưa gồm số gọi ra, VPS, thuế chưa cộng.

| Khách | Tổng năm |
|---|---|
| 1.000 | ≈36–71 triệu |
| 3.000 | ≈98–169 triệu |
| 5.000 | ≈160–266 triệu |

Giá điểm hiện tại (`plans.json` → `billing.packs`) 750–850đ; SMS ở mức 900đ sẽ lỗ.

Trước khi mở rộng: bỏ giới hạn `ALERT_GATEWAYS`; nâng `ALERT_TOTAL_PER_DAY`; chỉnh `ALERT_SEND_PARALLEL` theo hạn mức yêu cầu của nhà cung cấp (gói OA Tăng trưởng ghi giới hạn Open API 100 yêu cầu/phút; chưa rõ có áp cho tin ZNS qua eSMS); mua đủ kênh gọi (100 cuộc cùng lúc, 30–60 giây/cuộc: 4 kênh mất 13–25 phút, 20 kênh 3–5 phút); giám sát VPS từ máy khác.

## Nhà cung cấp gọi: Stringee

1. Đăng ký tại developer.stringee.com, xác thực tài khoản, nạp tiền, **thuê / khai một số gọi ra**.
2. Triển khai code: `.\cloud\scripts\sync-vps.ps1 -Build`.
3. `.\cloud\scripts\set-provider-vps.ps1 -Provider stringee` (gõ API key SID / Secret, số gọi ra, số cuộc đồng thời). Chưa có số thì Enter: chỉ lưu và kiểm tra khoá (`r=0` là đúng), không đổi kênh. Có số thì script đặt `ALERT_VOICE_PROVIDER=stringee`, `ALERT_OTP_CHANNEL=voice`, sinh khoá sự kiện.
4. Dán **Event URL** script in ra (`…/api/alerts/cb/stringee/event/<khoá>`) vào cấu hình số / dự án trên Stringee. Thiếu bước này server không biết cuộc gọi có được nghe không (không hoàn điểm, không gọi lại đúng).
5. Bấm **Gọi thử** trên webapp.

- Lời gọi: `POST /v1/call2/callout`; kịch bản server trả ở `/api/alerts/cb/stringee/answer/<token>`, phím bấm về `/input/<token>`. Mã xác nhận số gửi kèm `actions` ngay trong lời gọi.
- Kết quả: sự kiện `call_status=ended`; `answerDuration=0` → hoàn điểm, gọi lại một lần.
- `ALERT_VOICE_CHANNELS` = số cuộc đồng thời của gói (0 = không giới hạn); hết kênh thì cuộc gọi chờ, tin nhắn vẫn đi.
- Giá công bố ([stringee.com](https://stringee.com)): gói Free 0đ/phút phí phần mềm, 1500 phút, 4 kênh; Chuẩn 15.000.000đ/năm; Tăng trưởng 78.000.000đ/năm. **Cước nhà mạng và tiền thuê số tính thêm**, chưa có bảng.
- Chưa kiểm chứng: điều kiện KYC (cá nhân / doanh nghiệp), giới hạn khi dùng thử, cước thực, giọng đọc.

## SMS qua SpeedSMS hoặc Stringee

Nạp khoá và gửi thử một tin (bạn tự gõ khoá): `.\cloud\scripts\set-provider-vps.ps1 -Provider speedsms` hoặc `-Provider stringee-sms`. Mặc định **không đổi** kênh SMS đang chạy; thêm `-Activate` để chuyển.
- SpeedSMS: đăng ký tại connect.speedsms.vn, token ở menu Tài khoản; `POST /index.php/sms/send` ([API](https://speedsms.vn/sms-api/)), `sms_type` 2 CSKH · 3 Brandname · 4 Brandname mặc định Notify · 5 app Android · 6 đầu số cố định. Số gửi dạng `84…`.
- Stringee: chỉ gửi bằng Brandname đã đăng ký (`ALERT_STRINGEE_BRANDNAME`).
- **Thử thật SpeedSMS 04/12/2026** (token hợp lệ, số dư 2.000đ): loại 2, 4, 6 với sender trống và 3 / 4 / 2 với sender `Notify`, `Verify`, `SPEEDSMS` đều bị từ chối `sender not found`, không trừ tiền. Tài khoản chưa có nguồn gửi: cần đăng ký Brandname (công văn, đăng ký kinh doanh, CCCD người đại diện) hoặc dùng loại 5 (app Android, gửi từ SIM của máy đó; chưa thử). Bảng giá trong tài khoản: Việt Nam 350–830đ.

Brandname CSKH: khoảng 450–790đ/tin (Vietnamobile tới 1.500đ), phí khai báo 200.000đ + duy trì 200.000đ/tháng. Chưa biết: cá nhân có đăng ký được không, mức nạp tối thiểu.

## Quy mô vài nghìn gateway

Trước khi mở rộng: nâng `ALERT_TOTAL_PER_DAY` (mặc định 200 cho toàn hệ thống) và mua đủ kênh gọi đồng thời cho lúc nhiều trạm cùng sự cố.

## 1. Người nhận (đổi 2026-12-04)

- **Mỗi tài khoản chỉ khai số của chính mình** (một số), xác nhận bằng mã OTP, làm ngay hoặc để sau. Số chưa xác nhận không được gọi / nhắn cảnh báo. Xác nhận cùng số ở tài khoản khác thì tài khoản cũ mất xác nhận.
- **Mời theo số:** chủ gateway (người quản lý) nhập số, đặt quyền, gửi lời mời. Server chỉ giữ HMAC + 3 số cuối (30 ngày), không gọi tới số đó, trả lời giống nhau dù số có tài khoản hay chưa. Chỉ tài khoản đã xác nhận đúng số thấy lời mời (web push + thanh báo trên webapp).
- **Người được mời:** đồng ý / từ chối / chặn; sau đó thôi nhận / bỏ chặn, theo từng gateway. Đã chặn: lời mời mới của gateway đó không hiện. Vừa từ chối: lời mời mới chỉ hiện sau 24 giờ.
- **Quyền chủ đặt:** gọi (kèm SMS) hoặc chỉ SMS, bấm “Đã nhận”, tạm tắt. Người nhận xem được cảnh báo và số liệu của gateway (chỉ xem, §Gateway được chia sẻ); không điều khiển, không đổi cài đặt.
- Chủ tự thêm mình không cần lời mời. Tối đa 3 người (kể cả lời mời đang chờ), 10 lời mời / chủ / ngày.
- Số lấy **tại lúc gửi**: rời / chặn / đổi số có hiệu lực cả với cảnh báo đang chạy. Gateway đổi chủ → bỏ người nhận và lời mời, giữ lựa chọn chặn.
- Gateway chỉ gửi **sự kiện** (HTTPS ký khoá máy). Số mà GatewayApp bản cũ gửi kèm bị bỏ qua; số nhập tay trên webapp bản cũ không còn được dùng.
- “Dự phòng trên máy chủ” chỉ là công tắc để server tự báo khi gateway mất kết nối. Server chỉ tự phát cảnh báo trạng thái (`offline`, `plc_fault`, `fault`).

## 2. Mã nguồn

| Phần | File |
|---|---|
| Adapter eSMS / Stringee / SpeedSMS / giả lập | `cloud/app/src/alertProviders.js` |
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
- Gửi song song (từ 04/12/2026): tối đa `ALERT_SEND_PARALLEL` (8) yêu cầu đang bay **mỗi kênh**, nên SMS / Zalo chậm không chặn cuộc gọi; cảnh báo khẩn được lấy trước. Chưa giới hạn tốc độ theo phút.

### Chống báo giả, nhắc lại (bổ sung sau review)

- Cảnh báo ngưỡng chờ `ALERT_CONFIRM_SEC` (60) rồi mới gửi; server xem telemetry sống, giá trị về trong ngưỡng (đệm `ALERT_HYSTERESIS_PCT` 2%) thì huỷ.
- Chưa ai xác nhận mà sự cố còn → nhắc lại, tổng `ALERT_ROUNDS` (3) vòng cách `ALERT_REPEAT_MIN` (10) phút; có người gọi thì chỉ gọi lại, chỉ-SMS thì nhắn lại (mỗi lượt vẫn trừ điểm). Telegram nhắc dồn riêng (§Telegram). Hết vòng → `unconfirmed` + báo đẩy mọi người.
- Nghe máy không bấm phím: không gọi lại ngay người đó, chuyển người kế tiếp.
- Sự cố diện rộng: cần ≥ `ALERT_MASS_OFFLINE` (5) **và** ≥ `ALERT_MASS_RATIO_PCT` (60%) gateway có dự phòng; khi đó chỉ chặn cuộc gọi, SMS và báo đẩy vẫn gửi.

### Webapp (mọi gateway)

Cài đặt → “Cảnh báo bằng cuộc gọi / SMS”: số của tôi, lời mời, người nhận + quyền, điểm được báo, mất kết nối, tạm tắt, “Đã nhận”, gọi thử.
API: `GET /api/alerts/settings` · `POST /api/alerts/me/{phone|phone/code|phone/verify}` · `POST /api/alerts/me/gateways/:site/:device {action}` · `POST /api/alerts/:site/:device/{settings|members|members/remove|members/cancel|members/up|snooze|ack|test}`.

## 5. Cấu hình VPS (`cloud/.env`)

```bash
ALERT_VOICE_PROVIDER=dryrun     # trống = tắt · dryrun · esms · stringee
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

# Stringee (chỉ gọi)
ALERT_STRINGEE_KEY_SID=
ALERT_STRINGEE_KEY_SECRET=
ALERT_STRINGEE_FROM=            # số gọi ra
ALERT_STRINGEE_VOICE=female
ALERT_STRINGEE_EVENT_KEY=       # ≥16 ký tự, nằm trong Event URL
ALERT_VOICE_CHANNELS=0          # số cuộc đồng thời; 0 = không giới hạn

# SpeedSMS (chỉ SMS)
ALERT_SPEEDSMS_TOKEN=
ALERT_SPEEDSMS_TYPE=2
ALERT_SPEEDSMS_SENDER=

# Mã xác nhận số: sms | voice (kịch bản một biến = mã)
ALERT_OTP_CHANNEL=
ALERT_ESMS_OTP_VOICE_TEMPLATE=
ALERT_OTP_SMS_TEMPLATE=
ALERT_INVITES_PER_DAY=10
ALERT_SEND_PARALLEL=8           # yêu cầu gửi song song mỗi kênh (1–100)

# SMS: {mucdo} {tram} {loai} {gio} {chitiet} {ma}; gửi không dấu
ALERT_SMS_TEMPLATE=
```

Khoá mã hoá lấy từ `ALERT_DATA_KEY`, không đặt thì từ `APP_JWT_SECRET` (đổi khoá → bản dự phòng cũ không đọc được, gateway phải lưu lại).

## 6. Callback

| Nhà cung cấp | URL (server tự đặt cho từng cuộc gọi) |
|---|---|
| eSMS | `GET /api/alerts/cb/esms/<token>?CallStatus=&Ivr=` |
| eSMS Zalo | `GET /api/alerts/cb/esms-zalo/<token>?SendStatus=&SendSuccess=&SendFailed=` (mã OTP: `esms-zalo-otp`) |
| Stringee | `/api/alerts/cb/stringee/answer/<token>` (kịch bản) · `POST …/input/<token>` (phím) · `POST …/event/<khoá cố định>` (kết quả) |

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
