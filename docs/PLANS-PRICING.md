# Gói dịch vụ: GIẤY PHÉP THEO GATEWAY (từ 2026-11-29)

Đã bỏ các gói tháng theo tài khoản (DK10–DK300). Tính tiền **theo từng gateway, theo số thiết bị con** (`cloud/app/src/gatewayLicense.js`, cấu hình `plans.json` → `gatewayLicense`, sửa file là đổi, không cần build).

| Gateway | Chưa có giấy phép | Có giấy phép |
|---|---|---|
| **Board Waveshare** | Miễn phí **2 thiết bị**: xem trực tiếp + điều khiển, **không lưu gì trên VPS** | 2 miễn phí + số thiết bị đã trả; lưu 1 mẫu/phút, giữ 30 ngày |
| **Gateway PC (C#)** | Chỉ **xem** trực tiếp 2 thiết bị, **không điều khiển**, không lưu | Số thiết bị đã trả (không có suất miễn phí); lưu 1 mẫu/phút, giữ 30 ngày |

- **Luôn được thêm tối đa 2 thiết bị miễn phí**: gateway đã mua N thiết bị dùng được N + 2 (`freeWithLicense`, board và PC). Thiết bị miễn phí chỉ có dữ liệu trực tiếp, **không lưu cloud** (server chỉ lưu phần `d` của N thiết bị đã mua đầu tiên theo thứ tự chủ thêm — `storedChildren`). Vượt N + 2 → thẻ **"Chưa đăng ký"**: không giám sát, không điều khiển, nút **Mua gói / Kích hoạt** mở trang Gói dịch vụ (`annotateDashboard` gắn `lic.state` free | licensed | unregistered cho từng thiết bị).
- Trang Gói dịch vụ: bộ chọn **thời gian lưu** (30 / 90 / 365 ngày, `retentionOptions`) ở đầu trang áp giá cho mọi gói; không có bộ chọn tần suất (cố định 1 mẫu/phút). Mỗi gateway có **gợi ý mua** (cần mua bao nhiêu để giám sát đủ / để lưu cloud đủ, mốc hoà vốn tháng–năm–trọn đời).
- Dữ liệu trực tiếp: **1 giây/lần** khi đang mở webapp (`telemetryMinMs`), **1 phút/lần** khi không ai xem (gateway giãn theo `storeEveryMs`).
- Giá / thiết bị (gợi ý, chưa VAT): **5.000đ/tháng · 50.000đ/năm · 100.000đ trọn đời gateway**.
- **Trọn đời = vòng đời gateway**: gateway mất kết nối liên tục 365 ngày → giấy phép hết hiệu lực vĩnh viễn (`lapsed_at`, kết nối lại không sống lại). Gateway hỏng: admin chuyển giấy phép sang máy mới **1 lần**.
- Loại gateway (board / PC) **ghim lần đầu** server thấy phiên bản (`X-Gateway-Version`), không đổi theo header về sau; admin sửa được. Chưa chống giả mạo tuyệt đối (cần khoá chứng thực nạp từ xưởng cho board).
- Cấp giấy phép: trang admin → tab **Giấy phép** (số thiết bị đã trả + kỳ hạn + số kỳ; cùng kỳ hạn còn hiệu lực thì cộng nối tiếp; 0 = thu hồi). Không thanh toán trong app: khách chat, admin xác nhận rồi cấp (ghi audit `admin_gateway_license`).
- Người dùng xem giấy phép từng gateway + bảng giá ở *Cài đặt → Gói dịch vụ* (`GET /api/gateway-licenses`).
- Áp dụng ở: lưu lịch sử (`mqttIngest`), xoá/bù dữ liệu (`retention.js`, `backfill.js`), khoá thiết bị vượt hạn mức theo từng gateway (`applyWidgetLimit` + `deviceLimitFn`), chặn điều khiển (`/api/control/cmd`, `/api/station/cmd`, hẹn giờ) với lỗi `license_view_only`.
- Chi phí vận hành (VPS 260.000đ/tháng, 15 GiB, 252 byte/dòng): 1 thiết bị lưu 1 mẫu/phút giữ 30 ngày ≈ 10 MiB → ~176đ/tháng (đĩa) + ~173đ/tháng (CPU nhận 1 tin/giây) → ~15–30 nghìn đồng cho 7 năm. Một VPS chứa ~1.500 thiết bị.
- Test: `node scripts/smoke-gateway-license.js`.

---

# (CŨ) Gói tháng theo tài khoản — đã bỏ, giữ để tham khảo


Mọi gói đều có **giám sát + điều khiển**; các gói khác nhau về số widget, độ mịn và thời gian lưu lịch sử. Giá chỉ là **gợi ý cho admin** (khung "Xử lý yêu cầu đổi gói"), **không hiện trong app người dùng**, không tạo đơn, không thanh toán (xem `CHAT-COMPLIANCE.md`).

| Gói | Dành cho | Widget tối đa | Lịch sử | Gợi ý giá (chưa VAT) |
|---|---|---|---|---|
| **Miễn phí** | Dùng thử, 1 trạm bơm nhỏ | 5 | 1 mẫu/2 giây, lưu 1 ngày | 0đ |
| **Cơ bản** | Trạm bơm, xưởng nhỏ | 30 | 1 mẫu/10 giây, lưu 7 ngày | 99.000đ/tháng trọn gói (~1.188.000đ/năm) |
| **Nâng cao** | Xưởng vừa, nhiều trạm, cần xem lại cả tháng | 100 | 1 mẫu/10 giây, lưu 30 ngày | 8.000đ/widget/tháng, tối thiểu 199.000đ/tháng |
| **Nhà máy / partner** | Hệ thống lớn, lưu dài hạn | 300 | chi tiết 30 ngày, sau đó 1 mẫu/5 phút đủ 10 năm | **Trả một lần cho 10 năm** ≈ 1.910.000đ/widget (3 × chi phí vận hành 10 năm) |

Ví dụ thực tế: trạm bơm 6–10 widget → gói Cơ bản 99.000đ/tháng; xưởng 25 widget cần xem lại báo cáo cả tháng → Nâng cao 199.000đ/tháng; hệ thống 11 widget muốn trả một lần cho 10 năm → ~21 triệu (≈175.000đ/tháng).

## Cách tính giá sàn (đo thật trên VPS 2 CPU / 2 GB, 260.000đ/tháng)

- Đo bằng `cloud/app/scripts/bench-capacity.js`: mỗi widget 1 tin/giây, CPU còn dư rất nhiều (≥ 4.000 widget), **đĩa là giới hạn thật**: ~252 byte/dòng trong DB.
- Mỗi widget chiếm đĩa = số dòng × 252 byte. Số dòng: Miễn phí 43.200; Cơ bản 60.480; Nâng cao 259.200; Nhà máy 259.200 (30 ngày chi tiết) + 1.042.560 (gộp 1 mẫu/5 phút trong 3.620 ngày) ≈ 1,30 triệu dòng ≈ **313 MiB**.
- Phần chi phí 1 widget = chi phí VPS × (đĩa của widget ÷ 15 GB đĩa dùng được); lấy giá trị lớn hơn giữa phần đĩa và phần CPU (1/1.500 sức chứa an toàn).
- Giá sàn/widget/tháng: Cơ bản ~246đ, Nâng cao ~1.054đ, Nhà máy ~5.296đ.
- **Nhà máy trả một lần** = giá sàn 10 năm × 3, làm tròn lên 10.000đ. Giá niêm yết Cơ bản/Nâng cao cao hơn giá sàn nhiều lần vì còn phải trả công hỗ trợ, thuế và rủi ro.

Tất cả có thể đặt lại bằng biến môi trường: `PRICING_VPS_VND_MONTH`, `PRICING_DISK_USABLE_GB`, `PRICING_BYTES_PER_ROW`, `PRICING_CPU_CAPACITY_WIDGETS`, `PRICE_BASIC_MONTH`, `PRICE_PRO_PER_WIDGET_MONTH`, `PRICE_PRO_MIN_MONTH`. Nếu nâng VPS lên 600.000đ/tháng thì đổi `PRICING_VPS_VND_MONTH` (và `PRICING_DISK_USABLE_GB` nếu đĩa lớn hơn).

## Phần mềm thực hiện

- `entitlements.js` (`PLAN_CATALOG`): widget tối đa, `telemetryMinMs` (khoảng cách tối thiểu giữa hai mẫu lịch sử), thời gian lưu. Chỉ **lịch sử lưu DB** thưa đi; xem trực tiếp trên app vẫn theo thời gian thực.
- `retention.js` → `thinOldTelemetry`: mỗi giờ gộp telemetry cũ hơn 30 ngày của gói không giới hạn còn 1 mẫu/5 phút (`smoke-thin.js`).
- `pricing.js`: tính gợi ý giá; admin chọn gói là thấy giá và có nút điền sẵn vào ô soạn.
- Tài khoản đã được gán gói trước đây giữ nguyên số ngày lưu đã ghi lúc gán; gán lại gói để áp dụng thời gian lưu mới (Cơ bản 7 ngày).

## Giá theo số ngày lưu hiển thị cho người dùng
- Trong *Cài đặt → Gói dịch vụ* mỗi thẻ gói hiện giá cho số widget của chính người dùng; ô chọn **Thời gian lưu lịch sử** (7/30/90/180/365 ngày) đổi giá của gói Cơ bản và Nâng cao. Nhà máy/partner là giá trả một lần cho 10 năm (chi tiết 30 ngày), không đổi theo ô chọn. Cơ bản lưu tối đa 30 ngày, Nâng cao tối đa 365 ngày (`BASIC_MAX_DAYS`, `PRO_MAX_DAYS`); vượt thì thẻ báo "không phù hợp".
- Giá/widget/tháng = làm tròn lên (giá sàn(ngày) × K + `PRICE_FEE_PER_WIDGET`), tháng = MAX(mức tối thiểu của gói, widget × giá/widget). Xem `pricing.js: priceByDays`, kiểm tra `scripts/smoke-pricing.js`, bảng tính `BANG-TINH-GIA.xlsx`.
- **Giá chỉ để tham khảo; gói KHÔNG tự kích hoạt.** Người dùng chọn gói (✓, không nhảy sang chat), bấm *Chat để nâng cấp* → tin nhắn có gói và số ngày → admin xác nhận và gán trong khung thông tin người dùng (gói, hạn, **số ngày lưu**). Không có giỏ hàng, nút mua hay thanh toán trong app.
- Cần xác minh quy định thương mại điện tử hiện hành (Nghị định 52/2013 sửa bởi 85/2021; có nguồn nói đã được thay bằng 248/2026/NĐ-CP) trước khi công khai giá.
