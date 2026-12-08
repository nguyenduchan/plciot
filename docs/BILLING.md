# Gói mua một lần theo mỗi gateway

Mã: `cloud/app/src/tagPlans.js` (quyền), `planQuote.js` (giá), `billing.js` (API). Cấu hình: `plans.json` → `tagPlans`. Test: `node cloud/app/scripts/smoke-tag-plans.js`.
Không thanh toán trong app: khách chat, thu tiền ngoài hệ thống, admin cấp gói ở trang quản trị.
Không có phí tháng / năm. Không có SMS và cuộc gọi.

## Gói (mỗi gateway, mua một lần, chưa VAT)

| Gói | Điểm | Lưu 1 phút (đã gồm) | 30 giây | 10 giây | Người dùng |
|---|---|---|---|---|---|
| Miễn phí (`trial`): chỉ điều khiển | 8 | không lưu | – | – | 1 (chỉ chủ) |
| Cơ bản (`basic`): giám sát + điều khiển | 100 | 120.000đ, không lưu | – | – | 5 |
| Lưu trữ 10 (`s10`) | 10 | 600.000đ | 810.000đ | 1.740.000đ | 5 |
| Lưu trữ 20 (`s20`) | 20 | 900.000đ | 1.180.000đ | 2.580.000đ | 5 |
| Lưu trữ 30 (`station`) | 30 | 1.100.000đ | 1.580.000đ | 3.540.000đ | 5 |
| Lưu trữ 50 (`s50`) | 50 | 1.800.000đ | 2.630.000đ | 5.990.000đ | 5 |
| Lưu trữ 100 (`factory`) | 100 | 3.800.000đ | 5.530.000đ | 12.760.000đ | không giới hạn |

Giá niêm yết làm tròn lên cho đẹp (Cơ bản 10.000đ, gói lưu 100.000đ); giá khi kéo thanh trượt làm tròn lên 10.000đ. Trên giao diện chỉ ghi **“vĩnh viễn theo gateway”** (khoá theo `site/device`), không hiển thị ước lượng 50 năm.
Tuỳ chỉnh duy nhất là **nhịp lưu của từng khoảng tuổi dữ liệu**, kéo thanh trượt chọn tuỳ ý; số điểm và nhịp xem trực tiếp (1 giây) cố định theo gói.

| Tuổi dữ liệu | Đã gồm | Chỉnh được (`tagPlans.store.limits`) |
|---|---|---|
| 30 ngày gần nhất (`storeSec`) | 1 phút | 10 giây – 15 phút |
| 30 ngày – 6 tháng (`t1Sec`) | 10 phút | 1 phút – 1 giờ |
| 6 tháng – 2 năm (`t2Sec`) | 1 giờ | 10 phút – 6 giờ |
| Trên 2 năm (`t3Sec`) | 1 ngày | 1 giờ – 1 ngày |

- Giá = giá Cơ bản + chi phí đĩa ở các nhịp đã chọn, không thấp hơn giá gói. Chỉnh thưa đi không giảm tiền; thưa khoảng này bù dày khoảng khác thì không trả thêm. Ba cột 1 phút / 30 giây / 10 giây ở bảng trên chỉ đổi khoảng đầu.
- Lưu ở `gateway_plans.store_ms` + `tier_secs` (schema v35). Gộp lịch sử (`historyTiers.js`) theo nhịp của từng gateway. Gộp thưa rồi thì chỉnh dày lại không lấy lại được dữ liệu cũ.
- Khi không ai xem, gateway vẫn gửi tối thiểu 1 tin/phút dù nhịp lưu chỉnh thưa hơn.

## Cơ sở giá (chốt 08/12/2026): gói có lưu = giá Cơ bản + chi phí lưu DB 50 năm

- Hoà vốn nếu một gateway chạy 50 năm; tuổi gateway dự kiến khoảng 7 năm, phần chênh là lãi và dự phòng.
- Gói có lưu: giá = **giá Cơ bản** + tiền VPS 50 năm × dung lượng trung bình theo từng ngày × **2 bản dữ liệu** (bản đang chạy + 1 sao lưu) ÷ đĩa dùng được. Tính ở `planQuote.js` (`storageCost`), số liệu ở `tagPlans.store`.
- VPS 260.000đ/tháng (**chưa đối chiếu hoá đơn**), 2 CPU / 2 GB / đĩa 38 GB; đĩa dùng cho dữ liệu 22 GB (trừ hệ thống ~8 GB, chừa trống 20%).
- Byte một dòng lịch sử kể cả chỉ mục: 10 điểm 404 · 20: 616 · 30: 856 · 50: 1.472 · 100: 3.170 — đo bằng đúng cấu trúc DB với **dữ liệu giả lập**.
- Mỗi dòng chỉ lưu **giá trị trung bình**, không lưu nhỏ nhất / lớn nhất.
- Cơ bản không tốn đĩa: tiền VPS 50 năm ÷ 1.500 gateway gửi liên tục ≈ 104.000đ → 120.000đ.
- Sức chứa khi đầy (lưu 1 phút): khoảng 300 gateway Lưu trữ 10 … 39 gateway Lưu trữ 100 mỗi VPS. Sao lưu hằng ngày cần chỗ trống ≈ 1,2 × DB, nên khi DB vượt khoảng 40% đĩa phải nâng đĩa hoặc chuyển sao lưu ra ngoài.
- Bản sao ngoài VPS: `cloud/scripts/schedule-pull-backup.ps1` (chỉ giữ 1 bản trên VPS nên **nên bật**).
- Chưa tính thuế, tên miền, công hỗ trợ, VPS đổi giá. Đổi VPS thì tính lại và sửa giá niêm yết trong `plans.json`.

## Giới hạn một gateway

Một board Waveshare chạy mượt đến **khoảng 100 điểm** (≈ 20 thiết bị RS485 ở 9600 baud, vòng đọc khoảng 1 giây); đây là số điểm của gói cao nhất (chốt 08/12/2026). Trần kỹ thuật khoảng 200 điểm vì bản tin cấu hình tối đa 16 KB. Cả hai là ước tính từ mã, chưa đo trên board. Cần hơn thì thêm gateway.

## Quy tắc

- Trên giao diện gọi là **điểm cảm biến** (trong mã là `tag`). 1 điểm = 1 field của thiết bị con, đếm theo thứ tự chủ gateway thêm thiết bị. Tag ngoài gói: khoá trên dashboard, không điều khiển, không lưu.
- Miễn phí: chỉ field có lệnh ghi (và field phản hồi `fb` của nó) được mở.
- Cấp gói mới thay gói đang có. “Miễn phí” = kết thúc gói đang có.
- Mất quyền lưu lịch sử (hạ gói, kết thúc gói): ngừng ghi ngay, dữ liệu cũ giữ thêm 90 ngày rồi **bị xoá**.
- Gói đã cấp theo tháng trước đây: chạy tới hết hạn cũ; khi nâng cấp DB được giữ lịch sử 90 ngày. Gói Mở rộng (`plus`) không bán nữa.
- **Lần đầu deploy:** gateway đang có chủ được gói Doanh nghiệp 30 ngày (`launchGraceDays`).
- Nhịp gửi / lưu theo gói đi xuống gateway trong gói đăng ký (`telemetryMinMs`, `storeEveryMs`), có hiệu lực khi gateway lấy lại cấu hình.

## Bảo hành

Gateway hỏng **trong thời gian bảo hành**: chuyển gói miễn phí sang gateway thay thế của cùng chủ (nút trong form cấp gói, `POST /api/admin/gateway-plans/:site/:device/transfer {toSite, toDevice}`). Máy cũ về Miễn phí; lịch sử không chuyển. Hệ thống không lưu hạn bảo hành: quản trị viên tự kiểm. Ngoài bảo hành: mua gói mới.

## API

- Người dùng: `GET /api/gateway-plans` (kèm `ranges`), `GET /api/gateway-plans/quote?plan=&storeSec=&t1Sec=&t2Sec=&t3Sec=`.
- Trang giới thiệu (không đăng nhập): `GET /bang-gia.json?plan=…`.
- Admin: `GET /api/admin/billing?username=`, `PUT /api/admin/gateway-plans/:site/:device {plan, storeSec, t1Sec, t2Sec, t3Sec, note}`.

## Chưa làm

- Khoá tag chưa áp cho lệnh ghi thanh ghi D thô, hẹn giờ / logic trên gateway, và PC trạm.
- Dữ liệu trực tiếp qua MQTT của tag bị khoá vẫn tới trình duyệt (chỉ không hiển thị) — người rành kỹ thuật đọc được, kể cả ở gói Miễn phí.
- Hoá đơn. ⚖ Hỏi kế toán khi là hộ kinh doanh.
- Mô hình giấy phép theo thiết bị cũ (`gatewayLicense.enabled`, [PLANS-PRICING.md](PLANS-PRICING.md)) vẫn tắt.
