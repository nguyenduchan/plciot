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

**Đường + dải**: đường trung bình mỗi ô và dải mờ nhỏ nhất – lớn nhất của ô. Lý do: khung rộng thì đường trung bình phẳng đi (điện áp 11,4 V ở khung 24 giờ chỉ còn ~4,8 V ở khung 10 ngày) còn dải giữ biên độ thật. Số đo thường chỉ còn hai kiểu: **Đường + dải** và Nến (đã bỏ kiểu Đường thuần, chốt 2026-12-18; lựa chọn cũ "line" tự về mặc định); số đếm cộng dồn vẫn Cột / Đường; dữ liệu trước 18/12/2026 không có nhỏ nhất / lớn nhất nên dải trùng đường. Trục Y có khung nhìn tối thiểu 2% độ lớn số đo (`yRange`).

Giới hạn số ô: kiểu này chỉ vẽ ~400 ô mỗi khung (`BAND_PTS`; dải đã giữ nhỏ nhất / lớn nhất nên không cần dày hơn — 1.460 ô trên màn rộng ~300 px thành một khối đặc). (Số điểm thực tế còn bị giới hạn theo bề rộng màn, xem mục "số điểm theo bề rộng".) Mã biểu đồ nến đã được gỡ hẳn khỏi `history-chart.js` (2026-12-19).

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

## Mỗi loại số liệu một kiểu, số điểm theo bề rộng màn (chốt 2026-12-18)

- **Không còn nút đổi kiểu** (đã bỏ luôn Nến, Đường thuần, Cột / Đường của số đếm, Giờ chạy dạng cột của bật / tắt). `typesOf` trả đúng một kiểu theo loại: **mã trạng thái** (widget `kind:"state"` + `states:[{v,t,c?}]`) → dòng thời gian nhiều màu + chú giải · **bật / tắt** → dòng thời gian + giờ chạy (4 số) · **giá trị đặt** → bậc thang · **số đếm cộng dồn** → cột lượng dùng · **số đo thường** → đường + dải. Mã vẽ nến còn trong file nhưng không còn đường vào (dọn sau).
- **Mã trạng thái**: server khai ở cấu hình trường (`gatewayConfig.js` giữ tối đa 12 mã nguyên, trùng mã / chỉ một mã thì bỏ; màu `#rrggbb` tuỳ chọn) → `widgetsFromFields` đổi widget sang `kind:"state"`. Biểu đồ lấy giá trị CUỐI của ô (`cl`; dữ liệu cũ chưa có thì làm tròn trung bình — trung bình các mã vô nghĩa), tính thời gian ở từng mã + số lần đổi (cận dưới). Mã lạ hiện "Mã N" xám. **Chủ gateway khai nhãn ở Cài đặt thiết bị** (`webapp/board-add.js`, thanh ghi chỉ đọc → ô "Mã trạng thái (tuỳ chọn)", gõ `0=Dừng, 1=Chạy, 2=Lỗi`; để trống = về số đo thường): lưu **phía server** (bảng `field_display`, schema v56, `cloud/app/src/fieldDisplay.js`; API `GET|PUT /api/gateways/:site/:device/children/:child/display` chỉ chủ gateway, PUT `{ key, states }`) nên KHÔNG đổi firmware / cấu hình board; lưu cùng lúc bấm Lưu thiết bị (board offline → hàng chờ thì chưa lưu nhãn, lưu lại sau). Server gộp vào field lúc dựng dashboard (`withFieldDisplay` ở `userDevices.js`), ghi đè `states` của cấu hình nếu có; gateway không còn ai giữ thì xoá. Chú giải chỉ liệt kê mã đã khai + một dòng "Mã khác (N giá trị)" (khai nhầm trường số đo liên tục thành mã không làm chú giải dài hàng trăm dòng). Test: `node scripts/smoke-field-display.js`.
- **Số điểm theo bề rộng**: `ptsFor` = bề rộng / 8 px, kẹp 32–160 (điện thoại 300 px ≈ 37 điểm, 24 giờ mỗi ~40 phút; máy tính ~137), để ngón tay rê chọn từng điểm được và đường không thành khối đặc. Dải giữ nhỏ nhất / lớn nhất của ô nên đỉnh nhọn không mất. Xoay ngang / đổi cỡ làm số điểm lệch > 1,6 lần thì dựng lại. Bật / tắt và mã trạng thái giữ mịn (không vẽ điểm; giờ chạy và đổi trạng thái đếm đúng); cột 48; đường nhỏ 24 giờ 120 cột (chỉ bấm để phóng to).

## DI / DO: số lần bật / tắt trong từng cột (2026-12-18)

- Dưới dòng thời gian của điểm bật / tắt có **cột "Số lần bật / tắt mỗi cột"** (`swBars`, `HistCore.switchBars`): cột cao = chỗ đóng cắt dày; chạm / rê vào cột đọc "N lần · giờ". Cột rộng ≥ ~12 px (≈ 24–48 cột), có số trên cột khi đủ rộng. Tổng ở tiêu đề khớp ô "Đóng cắt ≥ N lần"; đường nhỏ 24 giờ ghi thêm "· N lần".
- **Server đếm** (`historySeries.js`, chỉ khi `mm=1`, trả `sw` cùng hình với `v`, null = 0): số lần đổi 0 ↔ 1 TRONG ô = đổi giữa hai dòng liền nhau trong ô (`LAG` của "cuối" dòng trước so với "đầu" dòng sau) + `sw` đã ghi sẵn trong dòng đã gộp. Lúc gộp tầng (`mergeTelemetry`) trường chỉ 0 / 1 (DI / DO) ghi `payload.sw.<child>.<field>` để không mất số lần khi dữ liệu thưa dần; số đo thường không có `sw`.
- **Webapp** ghép thêm lần đổi ở chỗ nối hai ô liền nhau (cuối ô trước ≠ đầu ô sau, tính vào cột của ô sau). Điểm dữ liệu `[t, v, nhỏ nhất, lớn nhất, đầu, cuối, sw]`; khoá cache `|mm2` (bản `|mm` cũ thiếu `sw` bị bỏ).
- **Cận dưới:** chỉ đếm được đổi trạng thái giữa các mẫu gateway đã gửi — đổi nhanh hơn nhịp báo thì không thấy. Dòng đã gộp TRƯỚC 18/12/2026 không có `sw` nên suy từ nhỏ nhất / lớn nhất (≥ 1 hoặc 2 mỗi ô có cả tắt lẫn bật).
- Test: `smoke-history-series.js` (truy vấn `sw`, `switchBars`, `runStats`), `smoke-history-tiers.js` (gộp giữ `sw`).

## Bật / tắt khung dài: cột giờ chạy tự theo khung (2026-12-18)

Khung > 2 ngày thì dưới dòng thời gian (dày đặc, khó đọc) có thêm **cột "Giờ chạy mỗi ngày / tuần / tháng"** (`runBarsUi`, `HistCore.runUnit` / `runBuckets`), không có nút chọn: ≤ 35 ngày theo **ngày**, ≤ 120 ngày theo **tuần** (bắt đầu thứ Hai), dài hơn theo **tháng**, giờ máy. Đủ mọi cột của khung (chỗ chưa có số liệu để trống, không dồn cột); chiều cao theo giờ chạy (tối thiểu thang = 1/4 cột để không phóng số nhỏ thành đầy); tiêu đề ghi giờ chạy trung bình mỗi ngày / tuần / tháng; chạm / rê một cột đọc "5 giờ 12 phút · Thứ 2, 14/12" kèm "(có số liệu x/y giờ)" khi cột thiếu dữ liệu. Khung ≤ 2 ngày giữ như cũ (chỉ dòng thời gian + cột số lần bật / tắt). Test trong `smoke-history-series.js`.

## Đếm "số lần bật" thay cho "số lần đổi" (chốt 2026-12-18)

Bảo trì quen **số lần khởi động** (tắt → bật), nên webapp hiện số lần BẬT (`HistCore.startsList`: từ số lần đổi 0 ↔ 1 và trạng thái đầu ô — đổi lẻ bắt đầu từ tắt thì làm tròn lên, từ bật thì xuống; lần đổi ở chỗ nối ô tính theo chiều). Server vẫn lưu số lần ĐỔI (`sw`, hai chiều), webapp suy ra số lần bật. Ô thống kê "Số lần bật ≥ N · tắt → bật".
- Khung ≤ 2 ngày: cột "Số lần bật mỗi cột" dưới dòng thời gian, **chỉ hiện khi có ít nhất một lần bật**.
- Khung > 2 ngày: số lần bật **nhập vào cột giờ chạy** (tiêu đề "Trung bình 6 giờ 4 phút/ngày · ≥ 21 lần bật", chạm cột đọc "11 giờ 49 phút · 1 lần bật · Thứ 5, 17/12"), bỏ hàng cột riêng.
- Dưới cột luôn ghi: số tối thiểu theo nhịp báo của gateway (đổi nhanh hơn nhịp báo thì không thấy).

## Bật / tắt: nhiều kiểu vẽ, ẩn / hiện, cùng khung thời gian (2026-12-19)

- Biểu đồ chi tiết của điểm bật / tắt có hàng nút **Dòng thời gian · Giờ chạy · Tỷ lệ bật · Số lần bật** (`LAYERS`): bấm để ẩn / hiện từng kiểu, luôn còn ít nhất một kiểu; lựa chọn nhớ theo cảm biến ở `plc.chart2v.<id>` (chưa chọn: dòng thời gian + giờ chạy khi khung > 2 ngày, hoặc + số lần bật khi khung ≤ 2 ngày).
- **Cùng khung thời gian:** mọi kiểu theo trục thời gian dùng đúng khoảng [từ, đến] của dòng thời gian và đúng lề trái / phải của vùng vẽ (`alignPanels`, biến `--pl` / `--pr`); cột giờ chạy / tỷ lệ bật / số lần bật (`bucketUi`) đặt từng cột THEO THỜI GIAN (cột đầu / cuối bị cắt đúng mép khung) nên thẳng hàng dọc với dòng thời gian. Khung ≤ 2 ngày cột theo giờ.
- Test: `smoke-history-series.js` (cột theo giờ, `runUnitAny`).

- 2026-12-19: đã BỎ kiểu "Giờ × ngày" (bản đồ giờ trong ngày) — không dùng chung trục thời gian.

## Mọi khung cùng số ô + mốc "Tất cả" (2026-12-19)

- **Mọi khung thời gian vẽ CÙNG số ô** (`ptsFor`: 1 ô mỗi ~10 px màn, 24–120; điện thoại ~30). Điểm lấy về theo bậc lớn nhất ≤ khung / N (`HistCore.fetchStepFor`, không mịn hơn nhịp lưu), rồi gộp thành đúng N ô đều nhau từ mép trái khung (`HistCore.rebin`: trung bình, nhỏ nhất / lớn nhất, đầu / cuối, tổng số lần đổi; số cộng dồn và giá trị đặt lấy giá trị muộn nhất). Cột giờ chạy / tỷ lệ bật / số lần bật dùng cùng lưới (`runBuckets` với `unit` là số mili giây) — không còn theo lịch giờ / ngày / tuần / tháng; cột số lần bật riêng cho khung ngắn đã bỏ. Dữ liệu lưu thưa hơn ô vẽ (hoặc khung dài hơn số liệu đang có) thì ô chưa có số liệu để trống / ô vẽ rộng bằng nhịp lưu: không bịa điểm.
- **Nút "Tất cả"** ở hàng khung thời gian: từ số liệu cũ nhất còn lưu của gateway (`oldest` do server trả, lùi về đầu giờ, tối đa 5 năm) đến nay.

## Bật / tắt: mỗi biểu đồ MỘT thông tin, không gộp (2026-12-19)

- Điểm bật / tắt hiện mặc định đủ bốn biểu đồ riêng, cùng trục thời gian: **Dòng thời gian** (trạng thái) · **Giờ chạy** · **Tỷ lệ bật** · **Số lần bật**. Nút chọn chỉ để ẩn / hiện từng cái (còn ít nhất một).
- Không còn vẽ gộp nhiều thông tin trong một biểu đồ: dòng thời gian chỉ vẽ trạng thái từng đoạn (khung rộng cũng vậy, không phủ ô thô kèm số lần đổi); giờ chạy không kèm số lần bật; số lần bật chỉ ở biểu đồ của nó.
- **Board báo đủ thông tin dù gửi thưa** (mỗi phút một gói): ngoài `mn / mx / bg / en`, field DI / DO có thêm **`sw`** = số lần đổi 0 ↔ 1 giữa các mẫu ĐỌC trong chu kỳ gửi (đếm ở nhịp đọc nhanh, nên xung ngắn giữa hai lần gửi không mất). Server (`aggregate.js`) cộng dồn `sw` của các gói trong cùng ô lưu (kèm +1 ở chỗ nối hai chu kỳ nếu đổi đúng ở đó), kẹp 0…100000; board cũ không gửi `sw` thì ô lưu không có khoá `sw` như trước. Test: `node cloud/app/scripts/smoke-tele-sw.js`. Firmware: `gateway-mcu/src/engine.cpp` (`accSw`, `engineTelemetryParts` tách 6 phần d/mn/mx/bg/en/sw), kiểm sim `--swtest` (cần build sim chạy được).

## Không cho chọn kiểu; nhiều biểu đồ cùng khung, mỗi biểu đồ có tên (2026-12-19)

- Bỏ HẾT nút chọn kiểu / ẩn hiện. Mỗi loại số liệu có bộ biểu đồ CỐ ĐỊNH xếp chồng, cùng khung thời gian và cùng lề trái / phải (`alignPanels`): bật / tắt = dòng thời gian + giờ chạy + tỷ lệ bật + số lần bật · số đo thường = đường + dải, **biên độ dao động mỗi ô** (cao nhất − thấp nhất; ẩn nếu không biến động) · số đếm = cột lượng dùng + **giá trị tích luỹ** · giá trị đặt = bậc thang · mã trạng thái = dòng thời gian nhiều màu. Lựa chọn lưu cũ (`plc.chart2`, `plc.chart2v`) không còn được đọc.
- ĐẦU MỖI biểu đồ có dòng tên + câu giải thích cách đọc (biểu đồ chính: `.hc-ttl` / `.hc-ttls`; biểu đồ phụ: dòng `.hd`). Biểu đồ mới phải có tên ở đầu.
