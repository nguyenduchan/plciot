# Gói theo tag + điểm SMS / cuộc gọi

**05/12/2026:** đã bỏ cảnh báo gọi / SMS / Zalo (docs/ALERT-CALL-SMS.md): không còn bán điểm và gói VIP, phần dưới về điểm chỉ còn giá trị lịch sử. Gói theo tag vẫn áp dụng.

Mã: `cloud/app/src/tagPlans.js`, `billing.js`. Cấu hình: `plans.json` → `tagPlans`, `billing`. Test: `node cloud/app/scripts/smoke-tag-plans.js`.
Không thanh toán trong app: khách chat, thu tiền ngoài hệ thống, admin cấp gói / nạp điểm ở trang quản trị (tab **Giấy phép**).

## Gói (mỗi gateway, tháng, chưa VAT; năm = 10 tháng)

| Gói | Giá | Tag | Lịch sử | Người dùng |
|---|---|---|---|---|
| Dùng thử | 0đ | 8 | 7 ngày | 1 (chỉ chủ) |
| Cơ bản | 49.000đ | 50 | vĩnh viễn | 5 |
| Mở rộng | 99.000đ | 150 | vĩnh viễn | 15 |
| Nhà máy | 299.000đ + 800đ / tag thêm | 300+ | vĩnh viễn | không giới hạn |

- 1 tag = 1 field của thiết bị con, đếm theo thứ tự chủ gateway thêm thiết bị. Tag vượt gói: khoá trên dashboard, không điều khiển, không lưu.
- Hết hạn gói trả phí: tag khoá về mức Dùng thử ngay; lịch sử giữ thêm 90 ngày rồi **bị xoá** phần cũ hơn 7 ngày.
- **Lần đầu deploy:** gateway đang có chủ được gói Nhà máy 30 ngày (`launchGraceDays`). Sau đó về Dùng thử nếu không cấp gói.
- Cấp lại cùng gói khi còn hạn thì cộng nối tiếp; đổi gói thì tính từ hôm cấp (không tự bù phần chưa dùng).

## SMS / cuộc gọi: chỉ trả trước

Zalo, gọi tự động, SMS thuộc **gói VIP** (admin cấp theo tài khoản chủ gateway) và trừ điểm của tài khoản viễn thông đó; Telegram + thông báo app miễn phí. Xem [ALERT-CALL-SMS.md](ALERT-CALL-SMS.md) §Dịch vụ.

1 tin SMS = 1 cuộc gọi = 1 điểm. Hết điểm → không gửi (thông báo đẩy vẫn gửi); còn từ `lowPoints` trở xuống thì báo chủ.

| Nạp điểm | Giá | Mỗi lượt |
|---|---|---|
| 100 | 85.000đ | 850đ |
| 500 | 400.000đ | 800đ |
| 2.000 | 1.500.000đ | 750đ |

- Hoàn điểm khi nhà cung cấp từ chối, hoặc callback báo `NO ANSWER` (hiện chỉ eSMS).
- Giá là đề xuất; giá nhà cung cấp tham khảo 450–550đ / lượt, chưa có báo giá chính thức.
- Trả sau đã bỏ (quyết định 2026-12-03).

## API

Người dùng: `GET /api/billing`, `GET /api/gateway-plans`.
Admin: `GET /api/admin/billing?username=`, `POST /api/admin/billing/points`, `PUT /api/admin/gateway-plans/:site/:device {plan, months, extraTags, note}`.

## Chưa làm

- Khoá tag chưa áp cho lệnh ghi thanh ghi D thô, hẹn giờ / logic trên gateway, và PC trạm.
- Dữ liệu trực tiếp qua MQTT của tag bị khoá vẫn tới trình duyệt (chỉ không hiển thị) — người rành kỹ thuật đọc được.
- Hoá đơn, nhắc hạn tự động. ⚖ Hỏi kế toán khi là hộ kinh doanh.
- Mô hình giấy phép theo thiết bị cũ (`gatewayLicense.enabled`, [PLANS-PRICING.md](PLANS-PRICING.md)) vẫn tắt.
