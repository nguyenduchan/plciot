# Lịch sử lưu vĩnh viễn, thưa dần theo tuổi

Mã: `cloud/app/src/historyTiers.js` (chạy mỗi giờ cùng việc dọn dữ liệu). Test: `node cloud/app/scripts/smoke-history-tiers.js`.

## Tầng lưu (mặc định, sửa trong `plans.json` → `history.tiers`)

| Tuổi dữ liệu | Độ dày | Số dòng / gateway |
|---|---|---|
| 0 – 30 ngày | 1 dòng / phút (như server đang ghi) | 43.200 |
| 30 – 180 ngày | 1 dòng / 10 phút | 21.600 |
| 180 ngày – 2 năm | 1 dòng / giờ | ≈ 13.200 |
| trên 2 năm | 1 dòng / ngày | 365 mỗi năm, mãi mãi |

Ước tính khoảng 80.000 dòng cho 2 năm đầu mỗi gateway (vài chục MB tuỳ số field — là ước tính, chưa đo trên DB thật), sau đó tăng rất chậm.

## Cách gộp

- Mỗi dòng chỉ giữ trung bình theo thời gian (`d`). Không lưu nhỏ nhất / lớn nhất (từ 08/12/2026, giảm đĩa) nên đỉnh ngắn bị san phẳng; dòng cũ còn `agg` thì bị bỏ khi gộp.
- Dữ liệu bù (`src='bf'`) gộp riêng, không trộn với live; gói bù rơi vào vùng đã gộp thì vùng đó được gộp lại.
- Dòng kiểu thanh ghi cũ (không có `d`): giữ dòng cuối của ô, bit cảnh báo gộp OR.
- Bản tin `history` (bộ đếm giờ PLC): giữ gói cuối mỗi ngày. Sự kiện trạng thái, lệnh, cảnh báo: giữ nguyên.
- Gộp là **không đảo ngược được**: chi tiết từng phút của dữ liệu cũ bị bỏ. Muốn giữ lâu hơn thì sửa tầng **trước** khi deploy.
- Dung lượng file SQLite không tự co lại; trang trống được dùng lại.

Lưu vĩnh viễn áp dụng cho gói Trạm giám sát, Doanh nghiệp và Tuỳ chỉnh có lưu; Miễn phí và Cơ bản không lưu lịch sử ([BILLING.md](BILLING.md)). Dữ liệu của gateway đã bị gỡ khỏi hệ thống (mồ côi) vẫn xoá sau `HISTORY_DEFAULT_DAYS`; người dùng vẫn tự xoá được lịch sử của mình.
