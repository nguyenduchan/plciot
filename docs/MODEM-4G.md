# Modem 4G USR-DR502 (SIM Viettel) trên board Waveshare

Cấu hình, đọc thông tin SIM và hỏi số dư đều làm **từ board Waveshare** (trang cài đặt điện thoại → tab **4G**).
Mã: `gateway-mcu/src/modem.cpp`, thông số cố định ở `gateway-mcu/src/consts.h` (mục MODEM).

> **Trạng thái (06/12/2026): đã thử một phần với modem thật** (firmware modem V2.3.06): vào lệnh AT, đưa cấu hình, `AT+S`, `AT+Z`, đọc
> IMEI / ICCID / CSQ chạy được. `AT+SYSINFO` trả `0,LTE` (không có dịch vụ), không có IP. **Modem đang đọc một thẻ khác với SIM Viettel trong khe**
> (ICCID đầu `898611` thay vì `898404`); `AT+SIMSWITCH?` trả `1` (lệnh này chỉ thấy trong tài liệu DR154, ở đó có thẻ gắn sẵn và `1` = ưu tiên thẻ ngoài).
> Hỏi số dư, đăng ký mạng 4G, tin SMS **chưa thử với modem thật**; phần đó mới thử bằng modem giả `tools/dr502_sim.py`.

> **Dữ liệu của board lên cloud CHƯA đi qua modem 4G.** Board vẫn lên mạng bằng Wi-Fi / Ethernet. Phần này chỉ cấu hình modem, giữ nó
> sẵn sàng trên 4G và đọc thông tin / số dư SIM.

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
| Tốc độ cổng nối tiếp | 115200 8N1 | modem đang ở tốc độ khác → board tự dò 115200/9600/19200/38400/57600 rồi đặt theo ô này |
| Tự kiểm tra số dư | tắt | |

Khi bấm **Lưu và cấu hình modem**, board chỉ ghi những mục đang khác rồi `AT+S`: `WKMOD=NET`, `APN`, `UART`,
`SOCKAEN/BEN/CEN/DEN=OFF` (mặc định hãng nối tới máy chủ thử `test.usr.cn`), `NATEN=OFF` (không nhận lệnh cấu hình từ phía mạng),
`RSTIM=0` (không tự khởi động lại vì không có dữ liệu).

- **Modem chiếm riêng cổng RS485.** Còn thiết bị Modbus RTU thì không bật được modem; đang bật modem thì không thêm được thiết bị RS485
  (đọc thử trả "cổng RS485 đang dành cho modem 4G"). DI/DO và Modbus TCP không bị ảnh hưởng.
- Chỉ đổi / hỏi **tại chỗ** (trang trên board). GatewayAdmin từ xa chỉ xem được trạng thái.
- Cài đặt lưu ở `/modem.json` trên board; reset chủ board (giữ BOOT 10 giây) xoá luôn. Không đồng bộ qua GatewayApp.
- Sau khi bấm nút **Reload** (khôi phục gốc) trên modem → bấm **Lưu và cấu hình modem** lại.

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
  hỏi `TK`/`KTTK`/không trả lời, luôn về `NET`, khởi động lại khi không ở LTE, modem mất nguồn, board khởi động lại, RS485 dùng riêng, chặn từ xa.
- Chạy tay modem giả: `python tools\dr502_sim.py --port 5487` + gw-sim với `SIM_RS485_TCP=127.0.0.1:5487`.
- **Không kiểm được**: dạng trả lời thật của modem, thời gian khởi động lại, độ nhạy thời gian của `+++`, UART/RS485 thật, đăng ký mạng,
  SMS tới 191 trên 4G, nội dung tin của Viettel, APN trên SIM thật.
