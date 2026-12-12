# Cảnh báo

Kênh: thông báo app (web push), app Android, Bark (iPhone), Telegram.

## Mức độ

| Mức | Ví dụ | Gửi qua | Xác nhận |
|---|---|---|---|
| **Khẩn cấp** | quá nhiệt / tràn / cạn có thể hỏng thiết bị, mất điện trạm quan trọng, đột nhập | web push + Telegram / Bark / app Android (đổ chuông) | nhắc đến khi bấm **Đã nhận** |
| **Cảnh báo** | vượt ngưỡng cần xử lý trong ngày, lỗi PLC | web push + một tin mỗi kênh | không |
| **Thông báo** (nhẹ) | nhắc sớm, thông tin vận hành | chỉ web push | không |

- Chủ gateway chọn mức cho từng điểm, mất kết nối, bảo mật trên webapp. Chưa phân loại = **khẩn cấp**.
- Thông báo tài khoản (đổi cài đặt, có bản mới, có mạng lại): chỉ web push.
- Web push chỉ tới máy đã bật thông báo; không bảo đảm người nhận thấy ngay.

## Kênh (`cloud/app/src/alertServices.js`)

| Kênh | Mặc định mỗi gateway |
|---|---|
| Thông báo app (web push) | luôn bật |
| Telegram | bật khi máy chủ có bot |
| Bark (iPhone) | bật |
| App Android | bật khi có khoá Firebase |

- Một kênh chạy khi: máy chủ đã cấu hình **và** quản trị bật toàn hệ thống **và** chủ bật cho gateway.
- Chủ gateway: Cài đặt → Cảnh báo. API: `POST /api/alerts/:site/:device/services {telegram?,bark?,android?}`; quản trị: `GET|PUT /api/admin/alert-services`.

## Ai nhận

- Người có gateway trong tài khoản (chủ, thành viên, người được chia sẻ) nhận **mọi** cảnh báo của nó qua web push và các kênh đã liên kết. Cảnh báo chủ chưa chọn: ghi lịch sử, gửi mức thường, không nhắc lại; chưa ai liên kết kênh nào thì chỉ ghi lịch sử (`push_only`).
- Mất kết nối: chủ chưa bật thì server vẫn theo dõi khi có người đã liên kết kênh (hàng `alert_fallback` cờ `auto`, 5 phút).
- Tạm tắt áp dụng cho mọi tin.

### Người nhận được mời (`cloud/app/src/alertPeople.js`)

- **Mỗi tài khoản chỉ khai số của chính mình** (một số), xác nhận bằng cách **chia sẻ số cho bot Telegram**. Xác nhận cùng số ở tài khoản khác thì tài khoản cũ mất xác nhận.
- **Mời theo số:** chủ nhập số, đặt quyền, gửi lời mời. Server chỉ giữ HMAC + 3 số cuối (30 ngày), trả lời giống nhau dù số có tài khoản hay chưa. Chỉ tài khoản đã xác nhận đúng số thấy lời mời.
- Người được mời: đồng ý / từ chối / chặn; sau đó thôi nhận / bỏ chặn, theo từng gateway. Vừa từ chối: lời mời mới chỉ hiện sau 24 giờ.
- Quyền chủ đặt: bấm “Đã nhận”, tạm tắt. Người nhận chỉ xem, không điều khiển, không đổi cài đặt.
- Chủ tự thêm mình không cần lời mời. Số thành viên mời được theo gói của từng gateway (`tagPlans.plans.*.members` tính cả chủ: Miễn phí 1 = không mời được, Cơ bản / Lưu trữ 5 = mời 4, Lưu trữ 100 = không giới hạn; hạ gói thì người đã vào vẫn ở lại), 10 lời mời / chủ / ngày (`ALERT_INVITES_PER_DAY`).
- Rời / chặn / bị bỏ có hiệu lực cả với cảnh báo đang chạy. Gateway đổi chủ → bỏ người nhận và lời mời, giữ lựa chọn chặn.
- Gateway chỉ gửi **sự kiện** (HTTPS ký khoá máy). Số mà GatewayApp bản cũ gửi kèm bị bỏ qua.

## Gateway được chia sẻ (`cloud/app/src/gatewayShares.js`)

- **Mời bằng mã QR / link, không dùng số điện thoại** (thông tin cá nhân): chủ đặt quyền → tạo mã (một lần, 24 giờ, `alert_links` chỉ giữ mã băm) → người được mời quét bằng nút QR / mở link, xem quyền rồi xin vào → chủ thấy tên tài khoản và đồng ý. Số điện thoại chỉ còn dùng để liên kết Telegram nhận cảnh báo.
- Người được mời **đồng ý** → gateway cùng thiết bị hiện trong tài khoản họ. Chủ bỏ, họ rời / chặn / tự gỡ gateway, gateway đổi chủ, chủ gỡ gateway hoặc xoá tài khoản → **biến mất ngay**.
- Quyền chủ đặt cho từng **thành viên** (Cài đặt gateway → **Thành viên**): luôn **giám sát** (số liệu, lịch sử, cảnh báo); **điều khiển** chỉ khi chủ cho (`alert_members.can_control`, mặc định không — server kiểm ở `/api/control/cmd`, đổi là có hiệu lực ngay, broker vẫn không cho ghi `cmd`); **nhận cảnh báo** bật / tắt (`can_alert`). Không bao giờ được: đổi tên, logic / hẹn giờ, firmware, khởi động lại, báo mất, hỗ trợ từ xa, cài đặt thiết bị.
- Tài khoản vốn đã có gateway (thành viên nhà máy, tự quét tem) không bị đổi quyền.
- Bảng `gateway_shares` (schema v20); `syncShares()` đối chiếu với `alert_members` sau mỗi thay đổi và mỗi giờ. Test: `node cloud/app/scripts/smoke-gateway-share.js`.

## Telegram (bot) — `cloud/app/src/alertTelegram.js`

- Người dùng lưu số của mình → tích đồng ý → **Liên kết Telegram** → mở `t.me/<bot>?start=<mã>` (10 phút) → chia sẻ số. Số Telegram phải **trùng số đã lưu**; trùng thì số được coi là **đã xác nhận**.
- Cảnh báo khẩn có nút **Đã nhận** (người có quyền).
- **Nhắc dồn (đánh thức ban đêm):** cảnh báo khẩn gửi lại mỗi `ALERT_TELEGRAM_REPEAT_SEC` (60, tối thiểu 30) giây, tổng `ALERT_TELEGRAM_TIMES` (15) tin mỗi người. Dừng khi bấm Đã nhận, sự cố hết, tạm tắt. Người không có quyền Đã nhận chỉ nhận một tin. Gửi thử, mức thường và mất kết nối diện rộng không dồn. Qua 5 tin chưa ai nhận: báo đẩy một lần. Hết lượt → `unconfirmed` + báo đẩy mọi người. Chế độ im lặng / Không làm phiền vẫn chặn được: người dùng phải cho phép chat của bot.
- Ngừng: **Bỏ liên kết** trên webapp hoặc `/stop`. Đổi / xoá số làm liên kết hết hiệu lực.
- Bật: tạo bot ở @BotFather → `.\cloud\scripts\set-telegram-vps.ps1` → `.\cloud\scripts\sync-vps.ps1 -Build`. Một token chỉ một tiến trình long polling (lỗi 409 trong log = nơi khác đang dùng).
- Test: `node cloud/app/scripts/smoke-telegram.js` (Bot API giả).

## Bark (iPhone, đánh thức ban đêm) — `cloud/app/src/alertBark.js`

- Người dùng: cài app **Bark** (App Store), webapp → Cài đặt → Cảnh báo → dán đường dẫn / khoá → đồng ý → **Liên kết** → **Thử chuông khẩn**. Không cần số điện thoại.
- Cảnh báo **khẩn**: `level=critical` + `call=1` (chuông kéo dài trên máy), nhắc dồn như Telegram (chung `ALERT_TELEGRAM_REPEAT_SEC` / `ALERT_TELEGRAM_TIMES`). Mức thường: một tin `level=active`. Chạm thông báo mở webapp, bấm **Đã nhận**.
- Khoá lưu mã hoá (bảng `alert_bark`, schema v21). Server chỉ gọi máy chủ đã cấu hình (`ALERT_BARK_SERVER`, mặc định `https://api.day.app`). `ALERT_BARK=off` để tắt.
- Test: `node cloud/app/scripts/smoke-bark.js` (máy chủ Bark giả). Thử iPhone thật 04/12/2026: chuông to, kéo dài, kêu cả khi gạt im lặng và ở chế độ Ngủ; chuỗi nhắc dồn dừng khi bấm **Đã nhận**. Chưa thử để qua đêm. Máy chủ công cộng của tác giả Bark không có SLA.

## App Android (bản thử) — `android/` + `cloud/app/src/alertAndroid.js`

- Vỏ TWA mở webapp + chuông báo thức (toàn màn hình, chuông lặp 55 giây qua âm lượng Báo thức, nút **Đã nhận**, danh sách tin). Cảnh báo khẩn nhắc dồn như Telegram / Bark.
- Đẩy qua Firebase (FCM v1, tin chỉ-dữ-liệu ưu tiên cao). Bật khi có `data/fcm-sa.json` trên VPS; `ALERT_ANDROID=off` để tắt.
- Liên kết: webapp tạo mã một lần (10 phút) → `plciot://link?code=` → `POST /api/alerts/cb/android-register`; thêm `android-refresh`, `android-unlink`, `android-received` (máy đã đổ chuông → kết quả `delivered`), `android-ack`. Bảng `alert_android`, `alert_android_codes` (schema v23).
- Đọc lại sau khi tắt chuông: tin đẩy mang đủ mục (`station`, `fault`, `detail` ≤ 300 ký tự, `time`, `gateway`, `code`, `event`, `attempt`). Mỗi sự cố để lại một thông báo trên thanh thông báo và một mục trong màn **Tin cảnh báo** (`plciot://messages`, lưu 100 cảnh báo trên máy).
- Lên Google Play: `android/PLAY-STORE.md`.
- Test server: `node cloud/app/scripts/smoke-android.js` (Firebase giả). Galaxy A36 5G (Android 15), 05/12/2026: chuông từ server khi máy khoá reo, màn đỏ, bấm Đã nhận huỷ tin nhắc mọi kênh. Chưa thử: reo lại mỗi phút khi không bấm, gạt im lặng, Không làm phiền, qua đêm.

## Mất mạng

Mất internet thì tin không tới được, nên phải nhắc để người dùng tự kiểm tra.

| Tình huống | Xử lý |
|---|---|
| Trạm có kết nối trở lại | Đợt mất đã gửi tin thì gửi thêm một tin "Đã kết nối lại" (kênh nào chưa báo mất thì không gửi) |
| Trạm còn mất kết nối | Chủ đã bật báo mất kết nối: sau lần báo đầu, nhắc lại mỗi `ALERT_OFFLINE_REMIND_MIN` (60) phút, mỗi lượt một tin, tới khi trạm có lại hoặc đang tạm tắt |
| Điện thoại mất mạng (app Android) | App hỏi máy chủ mỗi 15 phút (`Watchdog.kt`); không được thì kêu qua âm lượng Báo thức, nhắc mỗi 30 phút. Android có thể trễ vài phút |
| Điện thoại tắt / app bị hệ điều hành tắt | Máy chủ thấy app im quá `ALERT_PHONE_SILENT_MIN` (60) phút: báo một lần cho người đó (web push, Telegram, Bark) và chủ trạm. Chỉ áp dụng app từ 0.5.0 |
| Webapp đang mở | `webapp/offline-watch.js`: mất máy chủ quá 15 phút thì thông báo, nhắc mỗi 30 phút. Đã đóng trang thì không chạy |

Đặt biến về `0` để tắt. Máy chủ vừa khởi động lại chờ đủ một khoảng rồi mới kết luận app im. Test: `node cloud/app/scripts/smoke-alert-offline.js` (bot, Firebase giả). Phần chạy trên điện thoại **chưa build, chưa thử**.

## Từ thông báo tới cảm biến

Mục **Thông báo** trên webapp (`webapp/notif.js`, `GET /api/alerts/history`, 100 cảnh báo gần nhất của gateway mình xem được) và mục Tin cảnh báo của app Android (`?goto=<mã>`) có nút nhảy tới gateway + cảm biến. Dưới cảm biến đang báo lỗi (`key` = `<thiết bị con>.<field>`) hiện dòng cảnh báo kèm "Tắt cảnh báo này" (`POST /api/alerts/:site/:device/clear`, quyền như "Đã nhận"): ẩn cho mọi người tới khi có cảnh báo mới, cái đang mở tính là đã nhận; không đổi ngưỡng, không sửa lỗi thật. Dòng tự mất sau 24 giờ hoặc khi giá trị đã về trong ngưỡng.

## Mẫu chuẩn (`cloud/app/src/alertFormat.js`)

Thứ tự: mức → trạm → sự cố → chi tiết → thời gian. Tiêu đề: `🔴 KHẨN CẤP · …` / `⚠ CẢNH BÁO · …` / `ℹ THÔNG BÁO · …`. Không chèn nội dung quảng cáo.

## Quy tắc gửi

- Cùng gateway + điểm + mức: một lần mỗi 30 phút (`ALERT_COOLDOWN_MIN`). Sự kiện cũ hơn 15 phút: chỉ ghi.
- Cảnh báo ngưỡng chờ `ALERT_CONFIRM_SEC` (60) rồi mới gửi; server xem telemetry sống, giá trị về trong ngưỡng (đệm `ALERT_HYSTERESIS_PCT` 2%) thì huỷ.
- Mất kết nối: chờ 5 phút (chỉnh 1–60); có lại trước hạn → huỷ. `plc_fault` / `fault`: 2 phút. Server chỉ tự phát cảnh báo trạng thái.
- Sự cố diện rộng: ≥ `ALERT_MASS_OFFLINE` (5) **và** ≥ `ALERT_MASS_RATIO_PCT` (60%) gateway có dự phòng → mỗi trạm một tin, không nhắc dồn.
- Gửi song song tối đa `ALERT_SEND_PARALLEL` (8) yêu cầu mỗi kênh, cảnh báo khẩn trước.
- Khởi động lại server không gửi đôi.

## Mã nguồn

| Phần | File |
|---|---|
| Hàng đợi, nhắc dồn, dự phòng, route gateway (tên file giữ từ bản cũ) | `cloud/app/src/alertCalls.js` |
| Số của tài khoản, lời mời, quyền | `cloud/app/src/alertPeople.js` |
| Kênh | `alertTelegram.js`, `alertBark.js`, `alertAndroid.js`, `pushAlerts.js` |
| Webapp | `cloud/app/src/alertWeb.js`, `webapp/alert-settings.js` |
| Móc trạng thái MQTT | `cloud/app/src/mqttIngest.js` (`alertOnStatus`) |
| Test | `node cloud/app/scripts/smoke-alerts.js`, `smoke-alert-services.js` |

## API gateway

`POST /api/v1/gateway/alert/{send|fallback|info}` — thân `{site, device, pubkey, ts, sig, payload}`; `payload` là chuỗi JSON; chữ ký trên `alert-<op>-<sha256(payload)>|site|device|ts`.

| op | payload | Trả về |
|---|---|---|
| `send` | `{eventId, k, lv, txt, ts, station}` | `{ok, id, state, reason?, duplicate?}` |
| `fallback` | `{on, station, offlineDelaySec}` | `{ok, stored}` |
| `info` | `{}` | kênh đang bật, người nhận + 10 sự kiện gần nhất (`voice` luôn `false`, giữ cho GatewayApp đã phát hành) |

## Cấu hình VPS (`cloud/.env`)

`TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `ALERT_DATA_KEY`, `ALERT_PUBLIC_URL` và các biến `ALERT_*` ở trên. Khoá mã hoá lấy từ `ALERT_DATA_KEY`, không đặt thì từ `APP_JWT_SECRET` (đổi khoá → dữ liệu mã hoá cũ không đọc được).

## Dữ liệu cá nhân

Người dùng tự đồng ý khi lưu số của mình và khi nhận lời mời (hoặc tự thêm mình). Lưu thời điểm + phiên bản (`ALERT_CONSENT_VERSION`, alertPeople.js); đổi lời xác nhận trong `webapp/alert-settings.js` thì tăng phiên bản. Số mã hoá AES-256-GCM. Xuất / xoá tài khoản gồm các bảng này. Thông báo cho người dùng: `webapp/privacy.html`.

## Chưa làm

- Giám sát uptime VPS từ máy khác: VPS chết thì không có cảnh báo nào.
- Cập nhật `docs/PRIVACY.md` theo mô hình người nhận hiện tại.
