# App Android (bản thử)

Vỏ TWA mở `https://plc.dieukhientudong.net` (giao diện đổi theo server) + chuông báo thức kiểu cuộc gọi. Server: `cloud/app/src/alertAndroid.js`, tài liệu `docs/ALERT-CALL-SMS.md` §App Android.

**Trạng thái (05/12/2026): build debug được; đã cài và mở được trên Galaxy A36 5G (Android 15, cài qua gỡ lỗi Wi-Fi, phải tắt tạm Trình chặn tự động); chuông thử hẹn 15 giây khi khoá máy: reo và hiện màn hình đỏ (chưa thử im lặng / Không làm phiền / qua đêm); đã gắn Firebase (dự án `plciot-canhbao`, khoá dịch vụ trên VPS), chuông thử gửi từ server khi máy khoá: reo, hiện màn đỏ; cảnh báo khẩn thử: nút Đã nhận dừng nhắc cả 4 kênh; chưa thử reo lại mỗi phút, im lặng, qua đêm** (không có `google-services.json` vẫn build, chỉ thử chuông tại máy). Bộ build trên PC cơ quan: `C:\Users\Admin\android-tools` (JDK 17, SDK, Gradle 8.11.1); đặt `JAVA_HOME` và `android/local.properties` (`sdk.dir`).

## Cần trước khi build
1. JDK 17, Android SDK (platform 35, build-tools 35), Gradle 8.9+.
2. Dự án Firebase: thêm app Android `net.dieukhientudong.plc`, tải `google-services.json` vào `android/app/` (không commit).
3. Khoá tài khoản dịch vụ của dự án đó (lưu NGOÀI repo) → `.\cloud\scripts\push-fcm-key-vps.ps1 -KeyFile <tệp>` (chép lên VPS thành `cloud/app/data/fcm-sa.json` và khởi động lại app).

## Build
```
cd android
gradle :app:assembleDebug
```
APK: `app/build/outputs/apk/debug/app-debug.apk`.

## Việc còn lại sau lần build đầu
- Khoá ký bản phát hành (giữ ngoài repo), biểu tượng chính thức. Đổi khoá ký → thêm vân tay mới vào `webapp/.well-known/assetlinks.json` (đang là khoá debug của PC cơ quan).

## Chi tiết lỗi và đọc lại
`AlarmActivity` (màn chuông), `Notices.record` (thông báo nằm lại, một tin mỗi sự cố), `MessagesActivity` (danh sách, `plciot://messages`). Dữ liệu từng mục do server gửi (`alertCalls.js`), lưu ở `Store` (100 cảnh báo).

## Google Play
Xem [PLAY-STORE.md](PLAY-STORE.md).

## Cài đặt cảnh báo trong app
`HomeActivity` ("Cài đặt cảnh báo"): trạng thái sẵn sàng; liên kết tài khoản và chọn cảnh báo (mở webapp `?panel=alerts`); cấp quyền thông báo, toàn màn hình, kênh chuông, pin, Không làm phiền; chỉnh âm lượng Báo thức, âm chuông, rung, thời gian mỗi lần reo (`Ringing.kt`, chỉ lưu trên máy); thử chuông tại máy và từ máy chủ (`cb/android-test`, bằng khoá thiết bị). Chọn mức cảnh báo và người nhận vẫn ở webapp (cần đăng nhập tài khoản).

Khi đổ chuông, app tự đẩy âm Báo thức lên tối đa rồi trả về mức cũ (tắt được). Bấm Đã nhận / Tắt chuông → nhảy thẳng vào mục tin cảnh báo (`MessagesActivity`), tin vừa báo trên cùng; máy còn khoá thì chỉ hiện tin đó, mở khoá mới xem tất cả. Nút ✕ góc phải đóng mục này (đến từ màn chuông và đã mở khoá → về bảng điều khiển). Mỗi tin có nút "📍 Vào gateway có cảm biến báo lỗi" (webapp `?goto=<mã>`).

## Nút quay lại
Mọi màn đều có đường về màn cha: Cài đặt cảnh báo có nút ‹ (về bảng điều khiển), Tin cảnh báo có ✕. Màn chuông thì thoát bằng Đã nhận / Tắt chuông.

## Mở app
Bấm biểu tượng: đã liên kết và đủ điều kiện đổ chuông (`Readiness.kt`) → vào thẳng webapp; còn thiếu → màn cài đặt chuông. Mở màn đó lúc khác: nhấn giữ biểu tượng → **Cài đặt chuông**, hoặc từ webapp (`plciot://setup`).
Webapp chạy trong trình duyệt hỗ trợ TWA của máy (Galaxy A36: Samsung Internet), đăng nhập theo trình duyệt đó. Mở `LauncherActivity` phải kèm `FLAG_ACTIVITY_NEW_TASK` (`Web.kt`), thiếu thì app chớp rồi đóng (lỗi của bản trước 05/12/2026).
