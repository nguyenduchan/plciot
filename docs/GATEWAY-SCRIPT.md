# Script logic trên board Waveshare (Berry)

Từ 2026-12-07 cho phép logic bằng **script**. Firmware vẫn **giống nhau trên mọi gateway**: script là dữ liệu (`/script.json` trên board),
không phải firmware. Chương trình logic cũ (`docs/GATEWAY-LOGIC.md`, `/offline.json`) giữ nguyên và **đứng trên** script.

## Trạng thái
- Có: soạn, kiểm, testcase, kho phiên bản, **chủ trạm duyệt**, gửi qua internet, gỡ, quay về bản cũ, nhật ký trên board.
- Chỉ board Waveshare (khai năng lực `script1` trong bản tin `config`). Gateway PC chưa có.
- Hàm đợt 1 (sườn DI, xung DO, chất lượng số liệu…) cần thêm năng lực `script2`; board chưa có thì server không cho kiểm / gửi / duyệt script dùng chúng.

## Admin gửi, chủ trạm duyệt
**Admin** (`/admin-logic.html` → 📜 Berry script): viết script + testcase → **Kiểm tra** → **Lưu phiên bản** → viết **mô tả cho chủ trạm** → **Gửi chủ trạm duyệt**.
Testcase chạy theo bảng thiết bị đang có trên board; không đạt thì không gửi được. Điều kiện: admin đăng nhập web (ghi cần xác nhận lại), chủ trạm bật **Hỗ trợ từ xa**.
Quay về bản cũ và gỡ script cũng là đề xuất. Admin **không có đường nào ghi thẳng** xuống board.

**Chủ trạm** (webapp → Cài đặt → *Logic điều khiển gateway*): đọc mô tả, tên testcase đã đạt, mã → **Duyệt và áp dụng** hoặc **Từ chối**.
Duyệt cần xác thực như lệnh điều khiển; người được chia sẻ gateway chỉ xem. Khi duyệt, server chạy lại testcase theo board lúc đó
(thiết bị đổi mà không còn đạt → đề xuất lỗi), rồi gửi `PUT /api/script` kèm mã duyệt `appr`. Board mất mạng → đề xuất vẫn chờ.
Đề xuất mới thay đề xuất đang chờ. Script lưu thành danh sách dùng chung, mỗi lần lưu là một phiên bản.

## Kịch bản (2026-12-12)
Board chỉ có một chương trình chung, nên mỗi **kịch bản** của một gateway là **một bảng logic hoặc một phiên bản script**.
- Quản trị viên: `/admin-logic.html` → khung *Kịch bản của gateway này* → lưu bảng logic đang soạn hoặc phiên bản script đang mở (đã đạt testcase). Lưu không gửi gì xuống board.
- Chủ trạm: webapp → Cài đặt → *Logic điều khiển gateway* → ô **Kịch bản** → xem → **Áp dụng** (xác nhận như lệnh điều khiển, đó là bước duyệt).
- Áp dụng bảng logic → gửi bảng (giữ hẹn giờ / cài đặt tự động của chủ trạm) rồi gỡ script. Áp dụng script → bỏ luật "khi mất mạng" của bảng, giữ điều kiện / liên động / tự tắt / hẹn giờ, rồi nạp script.
- Bản gốc ở server (`gateway_scenarios`, schema 41); trình duyệt giữ bản sao (`localStorage` `scn:…`) để xem khi không nối được server.
- Server `cloud/app/src/logicScenarios.js`; test `node cloud/app/scripts/smoke-logic-scenarios.js`.
- Đề xuất bảng logic / script kiểu cũ (duyệt từng đề xuất) vẫn giữ nguyên và không tự gỡ chương trình kia.

## Soạn bằng hàng NẾU – THÌ (2026-12-08)
Tab **🧩 Giao diện** → **＋ Thêm logic** → loại "Điều khiển (chạy bằng script)" (`webapp/admin-logic-rows.js`); nút **📜 Tạo script từ giao diện**
sinh mã Berry + testcase rồi đưa sang tab 📜 Berry script (tab này chỉ có mã); firmware không đổi.
- Liên động, điều kiện cho bật, tự tắt, mất mạng, hẹn giờ trong form và hẹn giờ / tự động / tự tắt chủ trạm đã đặt **do firmware thực hiện**;
  script chỉ ghi chú lại. Đầu ra đang chạy tự động hoặc đang trong giờ hẹn: board cho script nhường, hàng NẾU – THÌ của đầu ra đó được cảnh báo.
- Đầu tab Giao diện liệt kê hẹn giờ / cài đặt chủ trạm đang chạy (`GET /api/v1/radmin/logic` → `current.owner`).
- Tạo script không tự cập nhật: đổi giao diện thì phải bấm tạo lại (tab script có nhắc).
- Mỗi đầu ra (DO1..8, hoặc thiết bị ghi được): `THÌ BẬT` và `THÌ TẮT` (ưu tiên hơn), mỗi bên nhiều điều kiện nối VÀ / HOẶC (VÀ xét trước).
- Điều kiện: DI đóng / hở; giá trị thiết bị `> ≥ < ≤ = ≠`, trong / ngoài khoảng, mất số liệu; DO đang bật / tắt; khung giờ; thứ trong tuần;
  mất / có kết nối; mỗi điều kiện có thể yêu cầu đúng **liên tục N giây**.
- Không điều kiện nào đúng: tắt hoặc giữ nguyên. Mất số liệu / mất giờ: tắt (mặc định) hoặc coi điều kiện đó là sai.
- Các hàng được cất ở dòng chú thích `# rows:` đầu script (tính vào 6000 byte, cả phần ghi chú) nên mở lại bản đã lưu là sửa tiếp được.
  Mã đang có không phải do lần tạo trước viết ra thì bấm tạo sẽ hỏi trước khi thay.
- Testcase tự sinh dùng cùng quy tắc với mã sinh ra: chỉ kiểm mã đúng với các hàng, **không** kiểm các hàng đúng ý muốn. Muốn kiểm ý định thì
  sửa thêm testcase bằng tay.

## Viết script
Bắt buộc `def loop()`, board gọi mỗi 0,5 giây; biến khai bên ngoài giữ giá trị. Tối đa 6000 byte (giới hạn của một gói rpc).

| Hàm | Ý nghĩa |
|---|---|
| `di(n)`, `get_do(n)` | đọc DI / DO 1..8 |
| `set_do(n, on)` | đề nghị bật / tắt DO |
| `di_rose(n)`, `di_fell(n)` | có sườn lên / xuống từ lượt `loop()` trước (`script2`) |
| `di_rises(n)`, `di_falls(n)`, `di_ms(n)` | số sườn đã đếm; ms đã ở mức hiện tại (`script2`) |
| `do_pulse(n, ms)` | bật rồi firmware tự tắt, 50 ms .. 1 giờ; chỉ khi chân đang tắt (`script2`) |
| `do_why(n)` | mã lý do đề nghị bị chặn, `nil` = không (`script2`) |
| `do_wait_ms(n)`, `do_ms(n)`, `do_ok()` | còn phải chờ; đã ở trạng thái hiện tại; chip đầu ra còn trả lời (`script2`) |
| `quality("tb.field")`, `age("tb.field")` | `good` / `stale` / `range` / `never`; số giây từ lần đọc được gần nhất (`script2`) |
| `now_ms()` | mili giây từ lúc board khởi động (`script2`) |
| `val("tb.field")` | số đọc được; `nil` khi mất số liệu |
| `set("tb.field", v)` | ghi thiết bị RS485 / TCP; `false` nếu ngoài giới hạn. Chân DO trên board phải dùng `set_do` |
| `now()`, `hour()`, `minute()`, `weekday()` | giây từ lúc **board khởi động**; giờ địa phương (`nil` khi board chưa có giờ) |
| `online()` | còn nối cloud / PC |
| `log(…)`, `print(…)` | ghi nhật ký board |

Có `math`, `string`. Không có file, hệ điều hành, mạng.

**Thời gian** (không phải thời gian thực cứng):
- Chu kỳ `loop()` là 0,5 giây **cộng** thời gian chạy: đừng đếm số lượt để tính giờ, dùng `now()`.
- `now()` là số nguyên giây (khoảng đo lệch tới ±1 s), không nhảy khi board chỉnh giờ, không quay vòng, về 0 khi khởi động lại.
- `hour()` / `minute()` / `weekday()`: đang nối cloud thì chỉnh theo server mỗi 6 giờ. Mất mạng thì chạy theo thạch anh ESP32
  (chip RTC chỉ đọc lúc khởi động), lệch dần; xem `RtcDriftMs` ở `GET /api/time` để so hai đồng hồ.

Tài liệu tra cứu cho người soạn nằm ngay đầu tab 📜 Berry script (`webapp/admin-logic-docs.js`: hàm của board và Berry cơ bản);
ví dụ được kiểm bằng `node cloud/app/scripts/smoke-script-docs.js`.

## Testcase
```
test tên
  di1 = 1
  tb.field = 20        # hoặc lost (mất số liệu), bad (ngoài dải)
  online = 0
  time = 06:30 1       # giờ, thứ (1 = thứ Hai); hoặc lost
  wait 5
  expect do1 on
  expect tb.field 30
  expect_reject tb.field
```
Testcase mô phỏng sườn DI và xung DO theo bước 0,5 giây; các lớp chặn của board (thời gian tối thiểu, liên động…) không mô phỏng.

Phải có ít nhất một `expect`. Ngoài các testcase, server tự quét ngẫu nhiên 400 lượt (đầu vào bất kỳ, mất số liệu, mất mạng).

## Quy tắc kiến trúc: script chỉ làm logic tầng cao
**Mọi tương tác với phần cứng nằm trong firmware.** Thêm hàm cho script phải giữ đúng:
- Hàm đọc trả giá trị firmware **đã lấy sẵn** (DI đã lọc rung, giá trị thiết bị của vòng đọc); không đọc chân, I2C, UART, Modbus trong lời gọi.
- Hàm ghi chỉ **ghi lại đề nghị**; firmware áp sau, qua mọi lớp chặn.
- Việc cần định thời nhanh hoặc chính xác hơn chu kỳ script (đếm xung, bắt cạnh, phát xung, lọc rung, thử lại truyền thông) làm trong
  firmware, script chỉ nhận kết quả hoặc đặt thông số.
- Không đưa thanh ghi, địa chỉ Modbus, khung truyền hay chân GPIO vào API của script.

## Script không vượt được gì
Script chỉ **đề nghị**. Các lớp chặn nằm trong firmware:
- giới hạn đặt lúc thêm thiết bị: min / max, chỉ đọc, tạm dừng, thời gian tối thiểu giữa hai lần bật/tắt;
- điều kiện (`need`), liên động (`block`), thời gian chạy tối đa của chương trình logic;
- chế độ an toàn, khoá thiết bị, PC đang giữ quyền (lease).

Script **nhường** đầu ra đang chạy tự động của chủ trạm / logic mất mạng đang chạy, và đầu ra vừa thao tác tay (tới khi nạp lại script).
Hẹn giờ chỉ giữ đầu ra **trong giờ hẹn** (từ mcu-0.6.1): cặp bật–tắt giữ suốt khung giờ, mốc đơn (chỉ bật hoặc chỉ tắt) giữ đúng phút đó;
ngoài giờ hẹn script điều khiển bình thường.

## Khi script hỏng
- Sai cú pháp / lỗi lúc nạp: board từ chối, **giữ script cũ**.
- Chạy quá lâu (kể cả lặp trong `try/except`), quá 192 KB bộ nhớ (PSRAM), lỗi lúc chạy: script dừng, đầu ra nó đang bật được **tắt**, ghi cảnh báo.
- Board khởi động lại 3 lần liền khi đang chạy script: script bị tắt (`disabled`) cho tới khi nạp lại.

## Kỹ thuật
- `packages/script-engine/`: Berry (github.com/berry-lang/berry, commit `9f6fbc97`, MIT, `LICENSE.berry`), cấu hình thu gọn `src/berry_conf.h`.
  Dùng chung cho firmware, gw-sim và trình chạy testcase `plc-script-test` (build trong Dockerfile của app) nên kết quả kiểm giống board.
- Board: `gateway-mcu/src/script.cpp`, `GET/PUT /api/script` (PUT từ xa cần `appr`). Thông số: `consts.h` (`kScript*`).
- Server: `cloud/app/src/logicScripts.js`; admin `/api/v1/radmin/scripts*`, chủ trạm `/api/v1/gateway-script{,/approve,/reject}`; bảng `logic_scripts`, `logic_script_versions`, `gateway_script_applies`, `gateway_script_proposals` (schema 29).
- Webapp chủ trạm: `webapp/gateway-logic.js`.
- Nhật ký USB: dòng bắt đầu bằng `Script: `.

## Test
- `node cloud/app/scripts/smoke-logic-scripts.js` (cần `plc-script-test`).
- `py tools/script_logic_test.py`: firmware thật trong gw-sim + thiết bị Modbus giả (cần `.\gateway-mcu\build.ps1 -Sim`).
- Đã thử 2026-12-07 trên board thật (u15/gw03, `mcu-0.6.0-dev`): đẩy qua internet, DO3/DO4 đổi đúng chu kỳ 5 s theo log USB, đổi phiên bản, quay về bản cũ, gỡ.
  (Lần thử này đẩy trước khi có bước duyệt.) Trên board thật chưa thử: ghi thiết bị RS485 và giới hạn của nó, các tình huống lỗi script (mới thử trong gw-sim).
