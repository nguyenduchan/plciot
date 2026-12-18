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

Giới hạn số ô: kiểu này chỉ vẽ ~400 ô mỗi khung (`BAND_PTS`; dải đã giữ nhỏ nhất / lớn nhất nên không cần dày hơn — 1.460 ô trên màn rộng ~300 px thành một khối đặc). Kiểu Đường vẫn vẽ đến `CHART_PTS` (1500).

**Đường nhỏ 24 giờ** ngoài màn giám sát cũng là đường + dải (`bandSvg`): dải lấy nhỏ nhất / lớn nhất của mỗi cột ~12 phút từ các điểm đã có, không tải thêm.

**Khoá lưu lựa chọn kiểu** là `plc.chart2.<id>` (trước là `plc.chart.`): đổi khoá có chủ đích để lựa chọn cũ ("Đường" bấm lúc so sánh) không đè mặc định mới. Đổi mặc định lần sau mà muốn áp cho mọi máy → đổi số khoá (`typeKey`). Mỗi lần sửa `history-chart.js` / `devices.js` / `ios-app.css` phải tăng `?v=` trong `index.html`, không thì trình duyệt giữ bản cũ.

## Màu biểu đồ chi tiết (2026-12-18)

Biểu đồ lớn tô theo **loại số đo** (`qColor`, tra `PlcQIcons.forField` rồi bảng `Q_COLORS` cùng nhóm màu với ô số đo ở `ios-app.css`): nhiệt độ cam đỏ · độ ẩm xanh da trời · mức / lưu lượng xanh dương · áp suất / pH tím · điện cam vàng · tần số / tốc độ xanh lá · cảnh báo đỏ · **bật / tắt xanh lá** · không rõ loại = màu chính. Màu được **pha dịu 32%** về xám cùng độ sáng (`soften`), nét 1,75 px, dải nhạt — nền tối nhìn lâu không chói. Áp cho đường, dải, cột, dòng thời gian, nút đang chọn (`--hq`), số "Hiện tại", viền ô thống kê. **Nến** giữ xanh dương / cam cố định (tăng / giảm) để không lẫn với màu loại. Ô số đo ngoài màn giám sát giữ màu gốc (chủ dự án chọn giữ nguyên).

## Màn giám sát: lưới ô 2 cột trên điện thoại (2026-12-18)

Kiểu iOS mặc định (`body.ui-simple`, màn < 900 px): thẻ chỉ có **một widget, không khoá, không slider** thành ô nhỏ (`devices.js` `cardHtml` thêm class `tile`; `tile-same` khi nhãn widget chỉ lặp tên thiết bị → ô bỏ nhãn). Lưới 2 cột ở `ios-app.css` (khối cuối file):

- **Rơ-le / đầu ra:** biểu tượng + tên + công tắc + ⏰ hẹn giờ + khiên phản hồi, băng chạy / dừng mảnh và "Chạy … · %". 8 rơ-le = 4 hàng thay vì 8 thẻ ~170 px.
- **Số đo:** số lớn + đơn vị, đường + dải, dòng thấp nhất – cao nhất; bỏ đồng hồ tròn và biểu tượng tròn. Mức bồn có hình bồn nhỏ cạnh số.
- **Vượt ngưỡng:** viền ô vàng (thấp) / đỏ (cao).
- Thẻ nhiều widget, bị khoá, slider vẫn rộng cả hàng. Màn PC (≥ 900 px) và các kiểu giao diện khác (Grafana, ThingsBoard, Carbon, SCADA) không đổi.

Chưa làm: tiêu đề nhóm ("Đầu ra" / "Số đo"), gom ⚙ vào menu nhóm, kiểm chế độ sáng và màn 375 px thật.
