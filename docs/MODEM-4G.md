# Modem 4G USR-DR502 (SIM Viettel) trên board Waveshare

Cấu hình, đọc thông tin SIM và hỏi số dư đều làm **từ board Waveshare** (trang cài đặt điện thoại → tab **4G**).
Mã: `gateway-mcu/src/modem.cpp`, thông số cố định ở `gateway-mcu/src/consts.h` (mục MODEM).

> **Trạng thái (09/12/2026): board chạy được HOÀN TOÀN qua 4G (MQTT + HTTPS)**, đã thử với modem thật (firmware modem V2.3.06, SIM Viettel
> trong khe nhận được) và firmware board `mcu-0.6.4-dev` — xem mục *Đường dữ liệu 4G*. Hỏi số dư bằng SMS vẫn **chưa thử với modem thật**.
> Lỗi "khe SIM không nhận thẻ" ghi ngày 06/12 (mục dưới) không còn.

## Modem có sẵn cài đặt bất kỳ → board đưa về cấu hình chuẩn (09/12/2026, chưa thử trên modem thật)

Modem lắp vào board có thể đang ở bất kỳ cài đặt nào: modem mới xuất xưởng, modem lấy từ hệ thống khác, modem từng được cài bằng phần mềm
của hãng. Trước khi dùng, board luôn đưa modem về **cấu hình chuẩn** (`doApply` trong `modem.cpp`). Lệnh và giá trị lấy theo tập lệnh AT
CAT1 V1.0.0 và sổ tay DR502-E (xem mục *Tài liệu hãng nói gì*).

1. **Tốc độ cổng nối tiếp được lưu lại.** Cài đặt xong, board ghi tốc độ modem đang trả lời vào `/modemstd.json` (còn sau khi mất điện)
   và từ đó chỉ dùng giá trị này; thêm duy nhất mặc định hãng 115200 (modem mới lắp / vừa khôi phục gốc). **Dò lại** chỉ khi: board chưa cài
   đặt modem lần nào, hoặc người dùng bấm Lưu / Khôi phục gốc (thay modem đã đặt tốc độ khác thì bấm Lưu).
   Khi dò: tốc độ đã lưu và đã đặt ở 8-N-1, rồi 115200/9600/19200/38400/57600, rồi mọi tốc độ `AT+UART` cho phép (1200–921600) ×
   parity NONE / EVEN / ODD, mất 1–3 phút. Mỗi lần thử: `+++` → `a` → `a` → `+ok`, không được thì thử `AT` (modem đang sẵn ở chế độ lệnh).
   Hãng chỉ cho 8 bit dữ liệu. Modem đặt 2 bit stop vẫn đọc được bằng 1 bit stop.
   **Cấp điện cùng lúc với modem:** 60 giây đầu board chỉ hỏi ở tốc độ đã lưu, 2 giây một lần; sau đó modem vẫn im thì 30 giây thử lại.
2. **Đăng nhập nếu modem khoá cấu hình.** Modem bật `AT+SAFEATEN` thì trả `+CME ERROR: 73` → board gửi `AT+SIGNINAT=usr_cn` (mật khẩu mặc
   định) rồi gửi lại lệnh. Mật khẩu đã bị đổi thì board báo: giữ nút **Reload** trên modem 3–15 giây khi đang cấp điện, rồi bấm Lưu.
3. **Khôi phục gốc modem lạ.** Board nhớ IMEI của modem đã đưa về chuẩn trong `/modemstd.json`. Modem có IMEI khác (modem mới, modem thay)
   hoặc người bấm **Khôi phục gốc modem rồi cấu hình lại** → `AT+CLEAR`. Lệnh này xoá cả những cài đặt chỉ phần mềm của hãng đặt được, không
   có lệnh AT trong tài liệu (chế độ MQTT, SSL trên socket, IPv6, DNS…). Tài liệu không nói modem có tự khởi động lại sau `AT+CLEAR` không:
   modem còn trả lời `AT` thì đi tiếp, không thì board chờ modem khởi động lại (mặc định hãng 115200 8-N-1).
4. **Ghi cấu hình chuẩn** (chỉ ghi mục đang khác, rồi `AT+S`):

| Lệnh | Giá trị | Vì sao |
|---|---|---|
| `SIMSWITCH` | `0,0` | dùng SIM trong khe (modem không có lệnh thì bỏ qua) |
| `WKMOD`, `APN` | `NET`, `v-internet,,,0` | |
| `SOCKCEN`, `SOCKDEN` | `OFF` | |
| `SOCKA`, `SOCKB` | `TCP,<broker>,443`, `TCP,<máy chủ API>,443`; `SOCKAEN`/`SOCKBEN` `ON` | chỉ khi 4G là đường dữ liệu; board chưa đăng ký: A tạm trỏ về máy chủ API. Không dùng 4G làm đường dữ liệu: `SOCKAEN`, `SOCKBEN`, `SDPEN` `OFF` (mặc định hãng nối tới máy chủ thử `test.usr.cn`) |
| `SOCKASL`, `SOCKRSTIM` | `LONG`, `10` | modem không cho chu kỳ nối lại ngắn hơn 10 s |
| `SDPEN` | `ON` | hai socket chung cổng |
| `SOCKABKEN`, `SOCKBBKEN` | `OFF` | không tự chuyển socket sang máy chủ dự phòng |
| `REGEN`, `HEARTEN`, `CACHEN` | `OFF` | byte modem tự chèn / gửi lại làm hỏng TLS, nhịp tim có thể đẩy ra cổng nối tiếp (`HEARTEN` xuất xưởng đang bật) |
| `UARTFT`, `UARTFL` | `10`, `1024` | khung gửi xuống ≤ 520 byte, cách nhau 80 ms |
| `NATEN` | `OFF` | không nhận lệnh cấu hình từ phía mạng |
| `SAFEATEN` | `OFF` | chỉ board nói chuyện với modem, không cần khoá |
| `CMDPW` | 10 ký tự ngẫu nhiên riêng từng board | mật khẩu mặc định `usr.cn#` là công khai: ai biết số SIM nhắn tin đổi được cấu hình modem (sổ tay mục 7.4, không có lệnh tắt). Mật khẩu chỉ nằm trong `/modemstd.json`, không gửi đi đâu, không hiện ra trang |
| `RSTIM` | `0` | không tự khởi động lại vì "không có dữ liệu" (mặc định 30 phút) |
| `UART` | `<tốc độ đã đặt>,8,1,NONE,<giữ trường cuối>` | trường cuối của DR502 là `RS485` |

`SAFEATEN`, `CMDPW`, `SOCKABKEN`, `SOCKBBKEN` không phải bản firmware modem nào cũng có: modem không biết lệnh thì board bỏ qua. Các lệnh còn
lại mà modem từ chối thì board báo "Modem từ chối: AT+…".

**Board tự nhận ra modem bị đổi** mỗi lần đọc đủ thông tin (định kỳ 5 phút khi không mở đường dữ liệu, sau khi khởi động lại modem, bấm
*Đọc thông tin*, lệnh AT từ xa) rồi cấu hình lại
ngay, ghi sự kiện `modem_std`: IMEI khác → khôi phục gốc như modem mới; mật khẩu `CMDPW` không còn là mật khẩu board đặt (bấm Reload, hoặc
đặt lại bằng phần mềm của hãng); chế độ khác `NET`; modem trả lời ở khung UART khác cài đặt. Modem cùng IMEI bị đổi bằng phần mềm của hãng
mà vẫn giữ `CMDPW` thì board chỉ sửa được các mục trong bảng → bấm **Khôi phục gốc modem rồi cấu hình lại**.

Tăng `kModemStdVersion` (`consts.h`) khi cấu hình chuẩn thêm mục mà chỉ khôi phục gốc mới xoá được: mọi modem đã nhận sẽ khôi phục gốc lại một lần.

**Chưa thử trên modem thật**: `AT+CLEAR` (modem có tự khởi động lại, trường cuối `AT+UART` sau khôi phục gốc), `AT+SAFEATEN` /
`AT+SIGNINAT`, `AT+CMDPW`, `AT+SOCKABKEN` trên firmware modem V2.3.06, dò parity trên UART thật. Board đang chạy firmware cũ lên bản này sẽ
khôi phục gốc modem **một lần** (chưa có `/modemstd.json`), đường 4G đứt khoảng 1 phút.

## Đường dữ liệu 4G

```
board: MQTT → WebSocket → TLS ─ cầu 127.0.0.1:18883 ─┐                       ┌─ socket A → plc-mqtt.dieukhientudong.net:443
                                                     ├─ RS485 115200 ─ modem ┤
board: HTTPS (esp_http_client) ─ cầu 127.0.0.1:18884 ┘                       └─ socket B → plc.dieukhientudong.net:443
```

Modem chỉ chuyển byte: TLS (kiểm CA + tên miền), khoá, chữ ký lệnh vẫn nằm trên board như khi đi Wi-Fi/dây. Không đổi gì ở server.
Hai socket dùng chung cổng nối tiếp bằng **giao thức phân phối socket** (`AT+SDPEN`):

| Chiều | Khung |
|---|---|
| board → modem | `55 FD AA` · độ dài (2 byte, = n + 2) · socket (`61` A, `62` B) · `00` · n byte · tổng (từ byte socket) |
| modem → board | `AA FD 55` · độ dài · socket · cờ (bit 7 = modem báo lỗi) · dữ liệu · tổng |

Mã lỗi modem: `00` đầu gói · `01` độ dài · `02` tham số · `04` tổng kiểm (khung hỏng trên dây, **chưa gửi lên mạng** → board phát lại) ·
`10` socket chưa nối (đóng phiên đó). Khung lỗi ghi socket `00` = của khung vừa phát. Đã kiểm trên DR502 thật: một khung nhận có thể dài vài kB.

**Chọn đường** (tab 4G → *Đưa dữ liệu lên máy chủ qua 4G*, `Data` trong `/api/m/modem`):

| Giá trị | |
|---|---|
| 0 Không (mặc định) | chỉ cấu hình modem như trước |
| 1 Dự phòng | đi Wi-Fi/dây; sang 4G khi không có Wi-Fi/dây hoặc nối cloud hỏng 3 lần liền; mất hẳn rồi có lại thì quay về ngay, còn chuyển do nối hỏng thì 10 phút sau thử lại một lần |
| 2 Luôn qua 4G | MQTT **và HTTPS** chỉ đi modem (Wi-Fi/dây vẫn dùng cho LAN) |

**Qua 4G làm được như Wi-Fi**: giám sát, điều khiển, hỏi lại cấu hình, thư viện thiết bị mẫu, đăng ký / gắn tài khoản (kể cả board chưa đăng ký),
cập nhật firmware (tải **qua MQTT từng đoạn 3840 byte**: RS485 không có điều khiển luồng; mất kết nối giữa chừng thì tải tiếp đúng chỗ).

**Cấu hình chuẩn**: xem mục *Modem có sẵn cài đặt bất kỳ* bên dưới.

**RS485 bán song công** — những chỗ phải giữ đúng (đã gặp lỗi thật):

- UART phải giao byte sớm (`setRxFIFOFull(16)`): mặc định giao từng cụm ~120 byte nên board tưởng dây đã im và phát chen vào.
- Không phát khi đang nhận dở khung; chờ dây im 20 ms.
- Cầu không lấy khoá cấu hình chung ở mỗi vòng (luồng khác giữ khoá lâu thì cầu bỏ lỡ dữ liệu).
- MQTT đứng giữa một gói 11 s → đóng kết nối (`ws.cpp`). Để PubSubClient bỏ dở rồi đọc tiếp, nó ghi tràn bộ đệm và board **crash**
  (đã xảy ra 09/12 khi tải firmware; chốt này có tác dụng cả trên Wi-Fi/dây).

**Hành vi**: đang mở đường dữ liệu thì board không hỏi thông tin định kỳ. Lúc mở đường chỉ đọc sóng + loại mạng (`CSQ`, `SYSINFO`);
IMEI, ICCID, số thuê bao, APN, IP, giờ mạng giữ lần đọc đầy đủ gần nhất (IP 4G trên trang có thể là của phiên trước).
Ngoài lúc mở đường, board chỉ vào chế độ lệnh AT khi có việc: người bấm trên trang, lệnh từ xa (`modem_at`, `modem_sms`),
tự kiểm tra số dư theo lịch, khởi động lại modem vì nối cloud hỏng liên tiếp, server cấp địa chỉ khác. Bấm *Đọc thông tin* / hỏi số dư
đóng đường tạm thời rồi mở lại. Nối cloud qua 4G hỏng 6 lần liền → khởi động lại modem (cách nhau ≥ 10 phút). Sau khi board hoặc modem
khởi động, lần nối TLS đầu thường hỏng (phiên TCP cũ trên modem) rồi lần sau được: lên cloud sau khoảng 11–15 s.

**Giới hạn còn lại**: modem chiếm cổng RS485 duy nhất của board → không dùng chung với thiết bị Modbus RTU (phần cứng).

**Đã thử trên phần cứng (09/12/2026)**, Wi-Fi board tắt hẳn:

- Điều khiển (lệnh phát bằng `publishCmd` của server trong container, không qua đăng nhập web): 40/40 rồi 100/100 lệnh `ok`,
  trung vị 0,77 s, tối đa 0,98 s; 12 phút không khung hỏng, không mất byte.
- Khởi động nguội không Wi-Fi/dây; lệnh khởi động lại từ server → nối lại sau ~12 s.
- HTTPS qua modem trả `200`.
- Tải trọn firmware 1,8 MB qua MQTT **không cài**: 620 s, SHA-256 khớp, đứt 2 lần và tải tiếp được (cửa sổ chủ trạm duyệt là 15 phút).
- *Dự phòng* với Wi-Fi thật: có Wi-Fi → đi Wi-Fi (~4 s); mất → 4G (~6 s); có lại → Wi-Fi (~3,5 s).
- Dung lượng: ~135 byte/s ≈ 350 MB/tháng **chưa kể TCP/IP**, trên board thử có script đảo DO mỗi 5 s; mỗi lần cập nhật firmware ~2,6 MB.

**Chưa thử**: cập nhật firmware thật do chủ trạm duyệt; đăng ký board mới / gắn tài khoản trên phần cứng; chạy nhiều giờ; sóng yếu;
webapp đăng nhập thật; `analyze.ps1` chưa chạy cho thay đổi này (bắt buộc trước khi phát hành firmware).

Bản dev có lệnh qua cáp USB: `modem.set` (`…,"Data":2`), `modem.status` (có `TxBytes`, `RxBytes`, `BadFrames`, `Skipped`, `Resent`, `UartErr`),
`modem.run`, `modem.at`; `dev.wifi {"Off":true}` tắt Wi-Fi mà giữ mật khẩu, `dev.https {"Path":…}`, `dev.otadry` (tải firmware, không ghi flash).

## Quản lý data 4G trên webapp (09/12/2026, chưa thử trên phần cứng)

Cài đặt → **Data 4G & gói cước** (`webapp/sim-4g.js`): data đã dùng / còn lại, chu kỳ, trung bình ngày, dự báo, cảnh báo ≥ 80 % / 100 % hạn mức và sắp hết hạn gói, tín hiệu + SIM, hỏi nhà mạng (SMS 191), gói cước chủ trạm tự nhập, hiệu chỉnh theo số nhà mạng báo. Chỉ board Waveshare có modem; Wi-Fi / dây không quản lý.

**Phân vai: board là công cụ chung, server chỉ chuyển tiếp, webapp xử lý.**

| | Làm gì |
|---|---|
| Board (`modem.cpp`) | (1) đếm byte qua modem theo NGÀY (40 ngày, `/simdays.json`, ghi flash ≤ 30 phút/lần), (2) `sys modem_at {id,cmds[]}`: lệnh AT **chỉ đọc** (`kModemReadTags`, không có `=`), (3) `sys modem_sms {id,to,text}`: SMS tới đầu số **3 chữ số**, nội dung ≤ 24 ký tự chữ/số. Kết quả `fwq {q:"sim", id, tx, rx, days, info, r | sms}`; báo hằng ngày `auto:1` (`kSimReportMs`). Đọc modem / SMS làm **đứt đường 4G** vài chục giây – vài phút, kết quả đi sau khi nối lại |
| Server (`simRelay.js`) | `POST /api/v1/sim/send`, `GET /api/v1/sim/results`, `GET/PUT /api/v1/sim/store` (JSON thô ≤ 8 KB: gói cước, hiệu chỉnh). Chỉ chủ gateway, ≥ 20 s giữa hai lệnh, ghi `audit` `sim_send`; lưu 20 kết quả gần nhất nguyên văn. Không hiểu nội dung |
| Webapp | danh sách nhiệm vụ (`TASKS`: AT tín hiệu, TK / KTTK / KMKM tới 191), đọc `+CSQ/+SYSINFO/…`, tính data = Σ byte ngày trong chu kỳ × 1,1 (hoặc số nhà mạng báo + phần đếm thêm), dự báo, cảnh báo |

- Modem USR **không có lệnh đọc data còn lại của SIM**: số "đã dùng" là ước tính của board (chưa kể mọi lưu lượng khác của SIM). Muốn đúng thì hiệu chỉnh theo số nhà mạng.
- Cảnh báo hiện ở webapp khi mở (không đẩy push). Khởi động lại đột ngột mất tối đa 30 phút bộ đếm.
- Thêm nhà mạng khác / lệnh khác = sửa `TASKS` trong webapp (đầu số vẫn phải 3 chữ số, lệnh phải nằm trong `kModemReadTags`).
- DB schema 36: `sim_result`, `sim_store`. Chưa build firmware / chưa chạy `analyze.ps1`.

## Mất gói trên 4G (09/12/2026)

Cơ chế: [PROTOCOL.md](PROTOCOL.md) mục *Hàng đợi ưu tiên và chống mất gói*. Mất byte giữa luồng TLS thì phiên buộc phải đóng; thứ bảo vệ dữ liệu là phát lại sau khi nối lại.

- Thử bằng `dev.loss {"Tx":5}` (bỏ hoặc làm hỏng 5% khung chiều lên): 6–7 lần đứt trong 3 phút. `ack` đang chờ được phát lại sau khi nối, không watchdog.
- Lệnh gửi lúc board mất kết nối lâu hơn 10 s thì không chạy (đúng thiết kế). Trong phép thử trên, khoảng 1/4–1/3 số lệnh rơi vào trường hợp này.
- Lỗi board tự thấy trên RS485 → nối lại sau ~1,5 s. Server huỷ phiên TLS vì thiếu byte → board vẫn chờ ngẫu nhiên 0–30 s như mọi lần mất kết nối (thư viện TLS không cho biết lý do).
- **Crash đã sửa (09/12/2026):** hàm báo lỗi UART gọi `logf` trên `uart_event_task` (stack 2 KB) → tràn stack, hỏng heap, board khởi động lại ở task bất kỳ (watchdog `wifi`, assert heap ở `modem`, panic `lan`). Nay hàm đó chỉ đếm, task modem ghi nhật ký. Lỗi UART thường xảy ra lúc board ghi flash.
- **Giới hạn còn lại:** đang truyền hai chiều nhiều (nạp script 5,5 KB liên tục + lệnh mỗi 1,5 s) thì RS485 bán song công va chạm, phiên TLS đứt nhiều lần liền; cài đặt từ xa có thể hết giờ (504) và lệnh quá 10 s bị bỏ. Nâng `kModemBridgeQuietMs` 20 → 80 ms không cải thiện rõ.

## Chẩn đoán cầu 4G (11/12/2026)
- Mọi tin QoS 1 (ack, cảnh báo, rpcr, gửi bù) được đo thời gian từ lần phát đầu tới khi có PUBACK.
- PUBACK về sau hơn 2 s, phải gửi lại sau 10 s, hoặc nối cloud qua 4G hỏng: board in **nhật ký cầu** (48 sự kiện khung gần nhất, cách nhau ít nhất 10 s) ra cổng USB: `T` phát khung, `r` phát lại, `R` nhận khung, `E` modem báo lỗi (kèm mã), `S` byte lạc ngoài khung, `B` khung hỏng; `a` = socket MQTT, `b` = socket HTTPS.
- Bản dev, qua USB: `{"cmd":"modem.status"}` → `TxFrames`, `RxFrames`, `ErrFrames`, `Ack {N, Le1s, Le3s, Le10s, Gt10s, MaxMs, Resent}`; `{"cmd":"dev.probe","N":60,"Ms":2000}` gửi gói thử QoS 1 (ack mang id lạ, server bỏ qua) để đo đường truyền mà không đóng cắt đầu ra.

## Tài liệu hãng nói gì

| Chức năng | Modem có? | Cách làm trong firmware |
|---|---|---|
| Giao tiếp | RS485 3 chân, mặc định 115200 8N1 (cổng MicroUSB chỉ để nâng cấp) | cổng RS485 của board |
| Nguồn | **9–36 V DC**, trung bình 21–54 mA ở 12 V, ~3 W | nguồn riêng, không lấy từ USB-C của board |
| Vào lệnh AT trên đường nối tiếp | Có: `+++` → `a` → gửi `a` → `+ok`; `AT+ENTM`, `AT+S`, `AT+Z` | như tài liệu |
| APN | Có: `AT+APN=<apn>,<user>,<pass>,<auth 0–2>` (mặc định `CMNET`) | mặc định `v-internet` |
| Sóng, loại mạng | Có: `AT+CSQ`, `AT+SYSINFO` (0 không mạng · 2 GSM · 4 LTE) | đọc 5 phút một lần |
| IMEI, ICCID, IP, giờ mạng, phiên bản | Có: `AT+IMEI`, `ICCID`, `CIP`, `CCLK`, `VER` | tab 4G |
| Số thuê bao | `AT+CNUM`, **không phải SIM nào cũng trả** | để trống nếu SIM không trả |
| **USSD** (`*101#`) | **Không có lệnh** trong tài liệu | không dùng |
| Lệnh gửi SMS riêng | **Không có**; chỉ có "chế độ SMS" (`AT+WKMOD=SMS` + `AT+DSTNUM`) | dùng để hỏi số dư |
| **Khoá chế độ mạng (chỉ LTE)** | **Không có lệnh** trong tài liệu | xem mục dưới |

Nguồn: [sổ tay USR-DR502-E](https://www.pusr.com/uploads/20251009/35cf00b8b10a3817294d1c7ff6fca55e.pdf) ·
[tập lệnh AT 4G CAT1](https://www.pusr.com/ndirectory/[AT-Command-Set]4G-CAT1-AT-Command-Manual_1687230153.pdf) ·
[datasheet](https://www.pusr.com/ndirectory/[Datasheet]USR-DR502-E-Datasheet-V1.0.0_1687230153.pdf).
Tài liệu là của bản **DR502-E** (băng tần châu Âu: sổ tay ghi LTE B1/B3/B7/B8/B20, datasheet ghi thêm B28) — đối chiếu mã trên tem modem.

## Nhận SIM: kết quả dò trên modem thật (06/12/2026)

Dò bằng bản dev qua cáp USB (`{"cmd":"modem.at","List":"AT+…"}`, chỉ có ở bản dev). Các lệnh dưới đây chạy được dù tài liệu DR502 không ghi:

| Lệnh | SIM trong khe (`SIMSWITCH=0,0`) | Thẻ gắn sẵn (`0,1`) |
|---|---|---|
| `AT+CPIN?` | `NO SIM` | `READY` |
| `AT+ICCID` | trống | `898611…` |
| `AT+IMSI?` | `+CME ERROR: 13` | — |

`AT+SIMSWITCH=?` → `<0,2>,[0,1]` (chế độ, SIM: 0 = trong khe, 1 = gắn sẵn). `AT+CEREG?`, `AT+CREG?`, `AT+CGATT?` cũng trả lời.
Kết luận: mạch SIM của modem hoạt động, nhưng **khe SIM ngoài không nhận thẻ** → kiểm tra phần cứng (cỡ Micro SIM, chiều lắp, tiếp xúc, SIM còn dùng được), tắt nguồn modem khi lắp.
Firmware hiện khoá modem vào SIM trong khe (`AT+SIMSWITCH=0,0`); trước đó modem đặt `1` (ưu tiên thẻ ngoài, không có thì dùng thẻ gắn sẵn).

Dò lại cùng ngày, nối modem thẳng vào PC qua USB-RS485:

- Lắp lại SIM, rồi thay bằng một SIM Viettel khác: vẫn `NO SIM` (`SIMSWITCH=0,0`, đã khởi động lại modem).
- Chế độ ưu tiên thẻ ngoài (`1,0`) khi SIM đang cắm: modem dùng thẻ gắn sẵn (`898611…`), tức không thấy thẻ trong khe.
- `AT+SIMSWITCH` chỉ giữ được sau khởi động lại khi lưu bằng `AT+S`; `AT+Z` bỏ thay đổi chưa lưu. Chế độ `1` đọc lại là `+SIMSWITCH:1`.
- Chưa loại trừ được cỡ SIM / khay chuyển và chiều lắp. Đúng Micro SIM 3FF, đúng chiều mà vẫn vậy → coi là lỗi khe, đổi hàng.

## "Chỉ 4G" nghĩa là gì ở đây

Modem **không bị khoá bằng lệnh** vì tài liệu không có lệnh đó. Thay vào đó:

- Firmware không có tuỳ chọn nào đổi chế độ mạng.
- Sau mỗi lần kiểm tra định kỳ, nếu `AT+SYSINFO` không phải LTE **3 lần liền** (cách nhau 1 phút) → ghi sự kiện `modem_not_lte`,
  khởi động lại modem (`AT+Z`). Vẫn không được → giãn dần 10 → 20 → 40 → 60 phút.
- Viettel [đã tắt sóng 2G](https://nhandan.vn/viettel-chinh-thuc-tat-song-2g-post988583.html) nên SIM Viettel trong modem này
  (chỉ LTE + GSM) không còn mạng nào khác ngoài 4G.

Cần khoá thật ở mức modem → hỏi USR xin lệnh (hỗ trợ: h.usriot.com) hoặc chọn modem có lệnh đó.

## Hỏi số dư và thông tin SIM

| Nút | Tin gửi tới **191** | |
|---|---|---|
| Số dư tài khoản | `TK` | |
| Dung lượng data | `KTTK` | |
| Tài khoản khuyến mãi | `KMKM` | |

- Cú pháp lấy từ [bài hướng dẫn của bên bán](https://www.vietteldata.vn/tu-van/kiem-tra-tai-khoan-viettel), chưa đối chiếu được với trang chính thức của Viettel. Nhiều nguồn cũng nói USSD `*101#` đã ngừng từ 13/05/2026.
- Số nhận và nội dung tin **cố định** (không có ô nhập tự do, để không đăng ký nhầm gói hay gửi tới đầu số tính phí).
- Mỗi lần hỏi: `AT+WKMOD=SMS`, `DSTNUM=191`, `SMSFLT=OFF`, `VOLTEEN=ON` → `AT+S` → chờ LTE → ghi nội dung ra RS485 → chờ tin trả lời
  → **luôn đặt lại `AT+WKMOD=NET`** + `AT+S`. Mất khoảng 1–3 phút. Board mất điện giữa chừng → khởi động lại sẽ đưa modem về `NET`.
- Hiện **nguyên văn** tin trả lời (không tự bóc số tiền) và ghi vào nhật ký sự kiện. Vì tắt lọc số, tin nhắn khác đến đúng lúc đó có thể lẫn vào.
- *Tự kiểm tra* (tắt / 12 giờ / ngày / tuần): hỏi `TK` + `KTTK`, lần đầu sau khi khởi động 10 phút. Mặc định tắt. Cước tin (nếu có) theo Viettel.
- "Kiểm tra tài khoản" ở đây là **xem** số dư; board không nạp tiền (không nhập mã thẻ).

## Cài đặt (tab 4G)

| Ô | Mặc định | |
|---|---|---|
| Dùng modem 4G | tắt | |
| APN | `v-internet` | chữ, số, `. - _` |
| Tài khoản / mật khẩu APN, xác thực | trống, Không | Viettel thường để trống; mật khẩu không trả về trình duyệt |
| Đưa dữ liệu lên máy chủ qua 4G | Không | xem mục *Đường dữ liệu 4G* |
| Tốc độ cổng nối tiếp | 115200 8N1 | modem đang ở tốc độ / parity khác → board tự dò (mục *Modem có sẵn cài đặt bất kỳ*) rồi đặt theo ô này |
| Tự kiểm tra số dư | tắt | |

Khi bấm **Lưu và cấu hình modem**, board đưa modem về cấu hình chuẩn (mục *Modem có sẵn cài đặt bất kỳ*): chỉ ghi những mục đang khác rồi `AT+S`.
Nút **Khôi phục gốc modem rồi cấu hình lại** (khung Trạng thái) xoá mọi cài đặt của modem bằng `AT+CLEAR` trước, đường 4G đứt 1–3 phút.

- **Modem chiếm riêng cổng RS485.** Còn thiết bị Modbus RTU thì không bật được modem; đang bật modem thì không thêm được thiết bị RS485
  (đọc thử trả "cổng RS485 đang dành cho modem 4G"). DI/DO và Modbus TCP không bị ảnh hưởng.
- Chỉ đổi / hỏi **tại chỗ** (trang trên board). GatewayAdmin từ xa chỉ xem được trạng thái.
- Cài đặt lưu ở `/modem.json` trên board; reset chủ board (giữ BOOT 10 giây) xoá luôn. Không đồng bộ qua GatewayApp.
- Bấm nút **Reload** (khôi phục gốc) trên modem: board tự nhận ra ở lần đọc thông tin kế tiếp và cấu hình lại; muốn ngay thì bấm **Lưu và cấu hình modem**.
- Reset chủ board xoá cả `/modemstd.json` → lần bật modem sau, board khôi phục gốc modem một lần.

## Đấu dây

```
 Nguồn DC 9–36 V (24 V hoặc 12 V, nên ≥ 0,5 A)        USB-C ──▶ board Waveshare (giữ như hiện tại)
        │ (+) (−) vào cọc nguồn của DR502
        ▼
   ┌────────────┐   A ───────────── A+  ┌──────────────────┐
   │ USR-DR502  │   B ───────────── B−  │ Waveshare 8DI-8DO│  cọc RS485
   │            │   GND ┈┈┈┈┈┈┈┈┈┈ GND  │                  │  (nếu cả hai đầu có cọc GND)
   └────────────┘                       └──────────────────┘
     │ SMA: anten 4G      khe Micro SIM
```

- USB-C 5 V **không** cấp được cho modem (cần tối thiểu 9 V). Chưa có 24 V thì adapter 12 V DC cũng nằm trong dải.
- Đúng cực nguồn theo chữ in trên vỏ modem. Tuyệt đối không đưa nguồn vào cọc A/B.
- Lắp SIM và anten **trước** khi cấp điện. SIM phải **tắt mã PIN** (làm trên điện thoại), còn hạn, đã bật 4G; muốn nhận tin trả lời thì SIM phải gửi/nhận được SMS.
- Tháo mọi thiết bị Modbus khỏi cặp dây A/B này.
- Dây ngắn trên bàn không cần điện trở cuối.

## Thử khi có nguồn (chưa làm)

1. Nạp firmware qua USB-C: `.\gateway-mcu\build.ps1 -Upload`. Xoá thiết bị RS485 đang khai (nếu có).
2. Lắp SIM, anten, đấu A/B, cấp nguồn modem. Chờ: đèn **POWER** sáng, **WORK** nháy; sau đó **NET** nháy và đèn sóng (1–3 vạch) sáng.
3. Nhấn BOOT trên board → mở `https://<IP board>/m` → tab **4G** → tích *Dùng modem 4G*, APN `v-internet` → **Lưu và cấu hình modem**.
   - Đạt: hết "đang làm…", không có dòng lỗi.
   - "Modem không trả lời": đổi chéo A↔B; kiểm tra nguồn; xem đèn TX/RX trên modem khi bấm *Đọc thông tin* (RX/TX không nháy = dây hoặc hướng RS485
     của board — chân RTS GPIO21 chế độ half-duplex **chưa kiểm chứng trên phần cứng**).
   - "Modem từ chối: AT+…": firmware modem khác tài liệu → chép tên lệnh + phiên bản.
4. Đối chiếu trạng thái: **Đang ở mạng 4G (LTE)**, sóng, ICCID khớp số in trên SIM, IMEI khớp tem, APN, IP, chế độ `NET`. Kiểm tra định dạng `CSQ`, `SYSINFO`, `CNUM`, `CIP`, `CCLK` hiện đúng.
5. Bấm **Kiểm tra số dư tài khoản (TK)**; chờ tới 3 phút. Đạt: hiện tin của 191. Xem thêm: tiếng Việt có dấu đọc được không, tin dài có bị cắt không (tối đa 700 byte).
   - Không có trả lời: lắp SIM sang điện thoại nhắn `TK` gửi 191 để chắc SIM/cú pháp đúng; SMS trên 4G (VoLTE) của SIM + modem là điểm **rủi ro nhất**.
6. Thử `KTTK`, `KMKM`. Sau mỗi lần, bấm *Đọc thông tin*: chế độ phải là `NET`.
7. Rút nguồn board giữa lúc đang hỏi → cấp lại → sau ~1 phút chế độ về `NET`.
8. Rút anten / che sóng khoảng 8 phút trở lên → nhật ký có `modem_not_lte`, modem khởi động lại (đèn tắt rồi sáng); gắn lại → tự về LTE.
9. Tắt nguồn modem → *Đọc thông tin* báo rõ "Modem không trả lời"; cấp lại → đọc được.
10. Tắt *Dùng modem 4G* → thêm lại thiết bị RS485 và đọc thử được (nhớ đổi dây).

## Đã kiểm gì khi chưa có modem

- `.\gateway-mcu\build.ps1 -Sim` rồi `python tools\modem_test.py`: cấu hình xuống modem giả (chỉ ghi khi khác), thông tin SIM, chặn APN chèn lệnh,
  hỏi `TK`/`KTTK`/không trả lời, luôn về `NET`, khởi động lại khi không ở LTE, modem mất nguồn, board khởi động lại, RS485 dùng riêng, chặn từ xa;
  modem lạ (9600 8-E-1, khoá mật khẩu, chế độ HTTPD, máy chủ dự phòng, "MQTT") → dò, đăng nhập, khôi phục gốc, cấu hình chuẩn; thay modem
  khác IMEI; nút Khôi phục gốc; khoá mật khẩu riêng → báo nút Reload; bấm Reload trên modem → tự cấu hình lại. Modem giả bỏ byte khi khung
  UART lệch nhờ `SIM_RS485_FMT=1` (gw-sim báo tốc độ + parity ở đầu mỗi kết nối).
- Chạy tay modem giả: `python tools\dr502_sim.py --port 5487` + gw-sim với `SIM_RS485_TCP=127.0.0.1:5487`.
- **Không kiểm được**: dạng trả lời thật của modem, thời gian khởi động lại, độ nhạy thời gian của `+++`, UART/RS485 thật, đăng ký mạng,
  SMS tới 191 trên 4G, nội dung tin của Viettel, APN trên SIM thật.

## Hai đường lên cloud qua 4G (thẳng VPS + Cloudflare)

- Qua 4G board ưu tiên **MQTTS thẳng tới VPS** (socket C của modem → `MQTT_PUBLIC_HOST:48263`, ghim dấu vân tay chứng chỉ). Địa chỉ và dấu vân tay
  do server cấp (`mqtt.mqtts`, `pins`), board hỏi cấu hình qua HTTPS. Wi-Fi / dây vẫn đi WSS qua Cloudflare.
- Lý do: đo 2026-12-11 trên SIM Viettel, đường tới Cloudflare (colo SIN) thỉnh thoảng trễ 1–5 s và hỏng bắt tay TLS vài phút; đường thẳng tới VPS
  cùng lúc đó trung vị 88 ms, tối đa 182 ms.
- Dự phòng: đường thẳng hỏng thì nối Cloudflare ngay; hỏng 1–2 lần thì 2 phút sau thử lại, hỏng 3 lần liền thì 30 phút sau (`consts.h` `kDirect*`).
- Socket C còn mang phiên TLS cũ (board vừa khởi động lại) thì lượt bắt tay đầu hỏng → chờ `kDirectReopenMs` rồi bắt tay lại một lần.
- **Không đụng khung RS485:** phản hồi của VPS về sau ~0,1 s, trùng lúc board phát khung kế → mất byte, phiên đứt (5 phút rớt 4 lần). Socket C
  chờ phản hồi tối đa `kModemDirectReplyMs` rồi mới phát tiếp (sau sửa: 5 phút, 30 lệnh, 0 lần rớt, tổng trung vị 348 ms, tối đa 779 ms).
- **Socket A (Cloudflare) tắt khi đi đường thẳng** (tiết kiệm data nền): Cloudflare đóng kết nối TCP không có gói nào sau đúng 15 s, modem chờ
  `SOCKRSTIM` ≥ 10 s rồi nối lại → socket rảnh tốn data liên tục mà board không đếm được. Đường thẳng hỏng 3 lần → board bật socket A
  (`modemForceCloudflare`, modem lưu cấu hình + khởi động lại ≈ 12 s; đo: mất đường thẳng → lên Cloudflare ≈ 32 s). Đường thẳng ổn lại
  `kDirectStableMs` thì tắt A (một lần khởi động lại modem nữa). Kiểm tra modem nối chưa hỏi `SOCKCLK` khi A tắt. Socket B (HTTPS) vẫn bật.

### Cổng thẳng chỉ nhận IP Việt Nam

Chạy trên VPS: `bash cloud/scripts/update-vn-ips.sh` (tải bảng cấp phát APNIC, nạp danh sách VN vào volume `/persist`, khởi động lại HAProxy);
`--off` để tắt. Chưa nạp danh sách thì cổng nhận mọi nguồn. Lọc áp cho mọi cổng mqtts 48263–48278 (cả board đời cũ và gateway PC). Đường
Cloudflare không lọc. Lọc theo nước chỉ giảm dò quét từ nước ngoài, không chống được tấn công từ trong nước.

## Chờ và thử lại khi server bận

- Nối MQTT hỏng thường: chờ 2 s, gấp đôi mỗi lần, ±50% ngẫu nhiên, trần 30 s; hỏng liền 8 lần thì trần nâng lên 2 phút (`kMqttBackoff*`, `kMqttSlowAfter`).
- Server **trả lời là bận** (WebSocket bị từ chối 429/502/503/504/520–524, CONNACK 3, hoặc HTTPS trả các mã đó): chờ 30 s, gấp đôi mỗi lần,
  tối đa 5 phút, cộng ngẫu nhiên tới 50%, và theo `Retry-After` nếu server gửi (`kBusy*`). Lúc này board không đổi đường mạng, không khởi động
  lại modem, không tính là đường thẳng hỏng, và không thử cả hai đường tới cùng một broker.
- HTTPS nền (hỏi lại cấu hình) dừng tới hết hạn chờ; chu kỳ hỏi lại có thêm ±10% ngẫu nhiên. Gửi bù dữ liệu sau khi nối lại chờ ngẫu nhiên 0–30 s.
- Phiên đứt trước `kMqttStableMs` (60 s) không đặt lại bộ đếm lùi dần.
- Thử trên board (bản dev): `{"cmd":"dev.busy","N":3,"RetryAfter":0}` — 3 lần nối kế tiếp bị giả lập "server bận"; chờ đo được 39 s, 66 s, 168 s rồi nối lại.
- Chưa làm: tải firmware qua HTTPS (`ota.cpp`) vẫn tự thử lại sau 1 phút, chưa theo Retry-After.

