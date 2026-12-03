# Đề xuất gói dịch vụ (2026-12-03) — ĐÃ DUYỆT và đã code, xem [BILLING.md](BILLING.md)

> Phần dưới là bản đề xuất gốc, giữ để biết lý do. Thay đổi sau khi duyệt: **bỏ trả sau**, SMS / cuộc gọi chỉ dùng điểm nạp trước.

Giá đang hiển thị ở `site/bang-gia.html`.

## Đơn vị tính

**1 tag = 1 giá trị đo hoặc 1 điểm điều khiển** trên gateway (một field trong cấu hình). Ví dụ board 8DI + 8DO dùng hết = 16 tag; một cảm biến RS485 nhiệt độ + độ ẩm = 2 tag. Tính theo gateway, theo tháng; trả năm tính 10 tháng. Chưa VAT.

| Gói | Giá / tháng | Tag | Lịch sử | Người dùng | Ghi chú |
|---|---|---|---|---|---|
| Dùng thử | 0đ | 8 | 7 ngày | 1 | đủ để thử thật |
| **Cơ bản** | 49.000đ / gateway | 50 | không giới hạn (thưa dần) | 5 | hẹn giờ, liên động, xuất Excel |
| Mở rộng | 99.000đ / gateway | 150 | không giới hạn | 15 | |
| Nhà máy | từ 299.000đ | 300, thêm 800đ/tag | không giới hạn | nhiều | nhiều gateway, API, hỗ trợ ưu tiên |
| VPS riêng | liên hệ | | | | |

Vì sao 50 tag cho gói Cơ bản: board 8DI/8DO (16) còn dư khoảng 34 tag cho cảm biến RS485. Con số "phủ 90% ứng dụng phổ thông" là **ước tính**, chưa có số liệu khách. Sau vài tháng đếm tag thật trong `user_devices` rồi chỉnh.

## SMS / cuộc gọi trả sau

- 900đ / lượt (giá nhà cung cấp tham khảo 450–550đ; chưa có báo giá chính thức, chưa gồm phí thuê số / brandname).
- Chốt theo tháng, thu đầu tháng sau. Trần mặc định 200.000đ / tài khoản / tháng; chạm trần thì ngừng gửi.
- Rủi ro của trả sau: khách không trả thì mất tiền đã trả cho tổng đài. Đề nghị: tài khoản mới trần 50.000đ, quá hạn 15 ngày thì khoá gửi.

## Việc phải code sau khi duyệt

1. Đếm tag theo gateway; vượt gói thì tag thừa hiện khoá (dùng lại cơ chế `gatewayLicense.js`).
2. Gói theo tháng: admin cấp / gia hạn, nhắc hết hạn.
3. Lịch sử 7 ngày cho gói Dùng thử (đổi so với "lưu vĩnh viễn cho mọi người" của đợt trước — gói trả tiền vẫn vĩnh viễn).
4. Đổi điểm trả trước → sổ nợ trả sau: trần, chốt tháng, đánh dấu đã thu.
5. Hoá đơn: cần hỏi kế toán khi là hộ kinh doanh.
