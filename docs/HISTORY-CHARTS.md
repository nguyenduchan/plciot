# Biểu đồ số liệu cảm biến

Mã: `webapp/history-chart.js`, `cloud/app/src/historySeries.js`. Test: `node cloud/app/scripts/smoke-history-series.js`.

Chỉ gateway có gói lưu lịch sử. Mỗi ô số đo trên thẻ thiết bị có đường nhỏ 24 giờ; chạm vào mở biểu đồ lớn (1 giờ … 1 năm, khoảng trước / sau, chọn ngày,
kéo / chụm / lăn để phóng to, vạch ngưỡng, thấp – trung bình – cao). Giá trị là **trung bình theo ô thời gian** (DB không lưu nhỏ nhất / lớn nhất).

## Tải ít nhất

- Khoảng cách giữa hai điểm = **đúng nhịp lưu của gói** theo tuổi dữ liệu (`levels` trong phản hồi, cùng nhãn với trang Gói dịch vụ); khung xem rộng quá 1500 điểm mới gộp thưa hơn và biểu đồ ghi rõ. Đường nhỏ 24 giờ dùng 5 phút.
- Server gộp sẵn trong SQLite: `GET /api/history/series`.
- Có lịch sử nhưng 24 giờ qua không có số: thẻ hiện nút “Xem lịch sử”, mở vào khoảng có số mới nhất.
- Trình duyệt giữ số đã tải trong IndexedDB `plc-hist` kèm danh sách khoảng "đã có"; lần sau chỉ hỏi khoảng còn thiếu. Ô mới nhất (server còn đang ghi) hỏi lại.
- Độ dày thưa dựng lại được từ độ dày mịn đã có thì không tải.
- Đang mở app: số trực tiếp qua MQTT vẽ tiếp đuôi đường, 10 phút mới hỏi server một lần phần còn thiếu.
- `bfFrom` (gói bù đến sau) và `oldest` (server đã xoá) làm bộ nhớ trên máy bỏ đúng phần đó. Đăng xuất xoá `plc-hist`.

Chưa áp dụng: số liệu hiện trong sơ đồ của giao diện giải pháp (chỉ các thẻ thiết bị có đường biểu đồ).

## Ô số đo và đường nhỏ

Mỗi số đo là một ô (`.dw.vt` trong `webapp/ios-app.css`): đồng hồ / bồn / biểu tượng đại lượng hiện giá trị hiện tại, bên dưới là đường nhỏ 24 giờ với **đúng nhịp lưu nhỏ nhất của gói** (`storeMs`, vd mỗi 1 phút). 24 giờ qua không có số thì vẽ 24 giờ cuối cùng có số đã lưu, ghi ngày.

Đường luôn vẽ liền (nối qua cả chỗ thiếu số) và kết thúc ở số trực tiếp mới nhất. Biểu đồ phóng to luôn hiện giá trị hiện tại ở đầu; đang xem tới "nay" thì khung giờ trôi theo số mới.

## Loại biểu đồ

| Số liệu | Mặc định |
|---|---|
| bật / tắt, giá trị đặt | bậc thang (ghi % thời gian bật) |
| số đếm cộng dồn (kWh, m³, xung…), mưa | cột; số chỉ tăng thì vẽ lượng dùng từng khoảng |
| mức bồn / mức chứa | miền (từ 0) |
| nhiệt độ, độ ẩm | đường mượt |
| còn lại | đường |

Ở biểu đồ phóng to đổi được loại; lựa chọn nhớ trên máy theo từng cảm biến.

## Tab có nhiều cảm biến

- Chỉ thẻ ở gần khung nhìn được vá số liệu và đọc / tải biểu đồ (IntersectionObserver); thẻ khác giữ chỗ, cuộn tới mới dựng.
- `content-visibility:auto` cho thẻ; trên 40 thiết bị, số liệu dồn dập vẽ tối đa ~1,4 lần/giây.
- Đường nhỏ vẽ gọn 120 cột (giữ thấp nhất + cao nhất mỗi cột); số liệu vẫn đúng nhịp của gói.


## Điểm bật / tắt: dòng thời gian + giờ chạy (2026-12-18)

- Mặc định của điểm bật / tắt (`toggle`, `status`, `chip`, kpi 0–1) là **Dòng thời gian**: một băng ngang, đoạn bật tô màu chính (đậm theo tỷ lệ bật của ô), tắt xám, chỗ không có số để trống. Thẻ nhỏ cũng là băng 24 giờ + "Chạy 5 giờ 12 phút · 22%".
- Biểu đồ lớn có 4 số: **Giờ chạy**, **Tỷ lệ bật**, **Đóng cắt (≥ N lần)**, **Chạy liền dài nhất**; nút **Giờ chạy** vẽ cột giờ chạy theo giờ (khung ≤ 2 ngày) hoặc theo ngày.
- Tính trong `HistCore` (`segments`, `runStats`, `runBars`, `fmtDur`), test trong `smoke-history-series.js`. Chỗ thiếu số không tính vào giờ chạy và cắt đoạn chạy liền.
- Số lần đóng cắt chỉ là **cận dưới**: đếm đổi trạng thái giữa hai ô liền nhau, cộng thêm trong ô nếu có nhỏ nhất / lớn nhất (`mm`, server ghi từ 18/12/2026; dữ liệu cũ hơn chỉ có trung bình).

## Lưu không đều theo tuổi (2026-12-18)

Dữ liệu cũ đã thưa (1 phút → 10 phút → giờ → ngày, `HISTORY-TIERS.md`). Khung xem vắt qua mốc đổi tầng thì **cả khung vẽ theo độ dày của tầng thưa nhất nó chạm tới** (`HistCore.frameStep`, tính từ mép CŨ của khung) — không trộn điểm mỗi phút với điểm mỗi 10 phút. Nhờ vậy giờ chạy, lượng dùng, cột và nến không bị lệch ×10 ở chỗ đổi tầng; ghi chú dưới biểu đồ nói rõ khi khung có hai độ dày. Đường nhỏ 24 giờ của gateway mất kết nối lâu (24 giờ cuối có số đã nằm ở tầng thưa) cũng vẽ theo độ dày thưa đó (`oldStep`).

## Kiểu mặc định của số đo thường (chốt 2026-12-18)

**Đường + dải**: đường trung bình mỗi ô và dải mờ nhỏ nhất – lớn nhất của ô. Lý do: khung rộng thì đường trung bình phẳng đi (điện áp 11,4 V ở khung 24 giờ chỉ còn ~4,8 V ở khung 10 ngày) còn dải giữ biên độ thật. Kiểu Đường và Nến vẫn chọn được; dữ liệu trước 18/12/2026 không có nhỏ nhất / lớn nhất nên dải trùng đường. Trục Y có khung nhìn tối thiểu 2% độ lớn số đo (`yRange`).
