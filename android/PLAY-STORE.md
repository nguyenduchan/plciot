# Đưa app lên Google Play

Rà ngày 05/12/2026. Quy định đổi thường xuyên: đối chiếu lại trong Play Console trước khi nộp.

## Đã chỉnh trong mã (0.3.0)
| Mục | Cách làm |
|---|---|
| Miễn tối ưu pin | Bỏ quyền `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`; chỉ gợi ý mở trang cài đặt chung, không bắt buộc |
| Dịch vụ nền đổ chuông | `shortService` (tối đa ~3 phút, chuông 55 giây) thay `mediaPlayback`; bỏ quyền `FOREGROUND_SERVICE_MEDIA_PLAYBACK` |
| Liên kết bằng đường dẫn | Hỏi xác nhận và nói rõ dữ liệu gửi đi trước khi liên kết; Firebase không tự sinh mã đẩy trước đó |
| Quyền riêng tư, xoá tài khoản | Nút trong màn cài đặt chuông; trang `privacy.html#xoa-du-lieu`; webapp có Cài đặt → Xoá tài khoản |
| Thanh toán | Trong app ẩn bảng giá, Nạp điểm, Chat để mua, kênh Nâng cấp (`webapp/inapp.js`) |
| Sao lưu hệ thống | Khoá thiết bị và tin cảnh báo không sao lưu / chuyển máy |
| Bản phát hành | `gradle :app:bundleRelease` ra `.aab`; ký khi có `~/.plciot/android-signing.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`), ngoài repo |

Quyền còn lại: INTERNET, POST_NOTIFICATIONS, USE_FULL_SCREEN_INTENT, FOREGROUND_SERVICE, WAKE_LOCK, VIBRATE (Firebase thêm ACCESS_NETWORK_STATE, C2DM RECEIVE).

## Còn thiếu trước khi nộp
1. **targetSdk 36** (bắt buộc cho app mới từ 31/08/2026; đang 35): cần tải SDK platform 36 và nâng Android Gradle Plugin, rồi thử lại chuông.
2. Tạo khoá ký (giữ ngoài repo, sao lưu), bật Play App Signing, **thêm vân tay khoá của Play** vào `webapp/.well-known/assetlinks.json`.
3. Biểu tượng chính thức 512×512, ảnh giới thiệu, ảnh chụp màn hình, mô tả.
4. Trang quyền riêng tư phải có **đầu mối liên hệ thật** (`DPO_CONTACT` / `DPO_EMAIL`).
5. Tài khoản demo cho người duyệt (App access), vì app cần đăng nhập.

## Khai trong Play Console
- App content → **Full-screen intent**: chức năng chính là chuông báo động sự cố (loại alarm). Nếu Google không cấp sẵn, app đã có nút xin quyền và vẫn hiện thông báo khi bị từ chối.
- Foreground service: `shortService` không kèm quyền theo loại; kiểm tra xem Console có yêu cầu khai không.
- **Data safety**: thông tin tài khoản (tên đăng nhập, số điện thoại nếu khai), mã đẩy và tên máy; gửi qua Firebase của Google; mã hoá khi truyền; xoá được. URL xoá: `https://plc.dieukhientudong.net/privacy.html#xoa-du-lieu`.
- Tài khoản nhà phát triển **cá nhân** tạo sau 13/11/2023: thử nghiệm kín tối thiểu 12 người trong 14 ngày trước khi phát hành (tổ chức được miễn).

## Rủi ro cần biết
- Thanh toán: dịch vụ số bán trong app phải dùng Play Billing và không được dẫn sang cách trả khác. Đã ẩn trong app; đừng thêm lại giá hay lời mời mua.
- Bỏ miễn tối ưu pin: **phải thử để qua đêm** trên vài hãng máy.
- Webapp chạy bằng trình duyệt của máy (TWA).

Nguồn: developer.android.com (target SDK, foreground service types, Doze), Play Console Help 13392821 (FGS, full-screen intent), 13327111 (xoá tài khoản), 9858738 (thanh toán).
