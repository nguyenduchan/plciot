# gateway-mcu — gateway Waveshare ESP32-S3 (C++)

Board: **Waveshare ESP32-S3-POE-ETH-8DI-8DO** (ESP32-S3-WROOM-1U-N16R8, Ethernet W5500 + PoE, RS485, CAN, 8 DI, 8 DO qua TCA9554).

Board **chạy độc lập** như gateway C#: tự đọc PLC, tự nối cloud, tự nhận lệnh từ webapp — không cần PC.
GatewayApp (C#) chỉ dùng để **cài đặt qua LAN**: nút **🔌 Kết nối Waveshare (LAN)** → cùng các trang Thiết bị / Cloud / Tổng quan như gateway PC.
Hệ thống thật có thể dùng cả gateway PC lẫn nhiều board Waveshare; mỗi cái là một gateway riêng (id MQTT riêng).

```powershell
cd gateway-mcu
pio run                      # biên dịch
pio run -t upload            # nạp qua USB-C
pio device monitor           # log + mã kết nối admin (115200)
```

Windows: gói Arduino-ESP32 có đường dẫn rất sâu, giải nén vào `%USERPROFILE%\.platformio` vượt giới hạn 260 ký tự → đặt thư mục PlatformIO ngắn
(`$env:PLATFORMIO_CORE_DIR='D:\pio'`) hoặc bật Long Paths. Chạy `pio` từ PowerShell/cmd — bộ cài pioarduino từ chối Git Bash (MSYS).

## Thử trên PC, không cần board (bản giả lập)

```powershell
.\build.ps1                             # image thật cho board (mặc định) — lần đầu cũng tải thư viện ArduinoJson/PubSubClient
.\build.ps1 -Sim                        # bản giả lập → build-sim\gw-sim.exe (MinGW g++)
$env:SIM_API_PORT=8443; $env:SIM_HTTP_PORT=8081; .\build-sim\gw-sim.exe
```

- Biên dịch **chính mã `src/`** — kể cả `cloud.cpp`, `crypto.cpp`, `https.cpp`, PubSubClient và **mbedtls 3.6** (giải nén vào `sim/third_party/mbedtls`, không commit) —
  với lớp giả trong `sim/`: Ethernet/TCP/UDP = Winsock, TLS = mbedtls trên socket Windows, CA gốc = kho chứng chỉ Windows, LittleFS/NVS = file trong `simdata\`,
  DI = file `simdata\di.txt` (vd. `0x05`), DO trong bộ nhớ, RS485 = cổng COM thật nếu đặt `SIM_COM=COM5`. `ESP.restart()` = tự chạy lại chương trình.
- Biến môi trường: `SIM_API_PORT` (HTTPS, mặc định 443), `SIM_HTTP_PORT` (trang trạng thái, mặc định 80), `SIM_DATA`, `SIM_MAC`,
  `SIM_WINDOW_SEC` (cửa sổ ghép, mặc định 600), `SIM_PAIR_WAIT_SEC` (thời gian chờ PC mới, mặc định 86400).
- **Cách ly bằng cờ `GW_SIM`**: mọi file trong `sim/` bọc `#ifdef GW_SIM` và header giả báo `#error` nếu thiếu cờ; `gw.h` báo `#error` nếu cờ lọt vào bản ESP32. Image board không biên dịch `sim/`.
- Thử tự động với GatewayApp (PLC giả: `python tools/modbus_tcp_sim.py --port 5020`; chạy gw-sim với `SIM_WINDOW_SEC=120 SIM_PAIR_WAIT_SEC=6`):
  `GatewayApp.exe --lantest THƯ_MỤC --lan-target 127.0.0.1:8443 --lan-http 8081 --lan-mb 5020` — kênh HTTPS + ghim khoá, ghép/chờ/đồng ý/từ chối/tự kích hoạt,
  thêm/sửa/xoá thiết bị, ghi lệnh, đổi IP + tự đăng nhập lại, PC lạ bị từ chối sau khởi động lại.

### Hai chế độ: độc lập ↔ gateway (lease)
- **Độc lập (mặc định)**: board tự đọc thiết bị (RS485/Modbus TCP + DI/DO) và đẩy MQTTS lên server.
- **Gateway**: một PC admin (GatewayApp) xin **lease** qua HTTPS đã xác thực — `POST /api/lease {Action:"acquire"|"release", TtlSec}` (5–120 s, mặc định 15), gia hạn bằng nhịp tim mỗi 5 s. Có lease: board **tạm dừng MQTTS** (PC là đường báo duy nhất, `/api/state` → `Mode:"gateway"`, `Cloud:"Disabled"`), **không poll thiết bị ngoài**, và mở **Modbus TCP slave** (cổng 502; giả lập `SIM_MBS_PORT`) chỉ cho IP của PC giữ lease. PC khác xin lease → `409 lease_held`. Mất nhịp tim quá hạn hoặc trả lease → tự về độc lập (MQTTS nối lại, dữ liệu lúc gateway vẫn được ghi để gửi bù).
- Bản đồ Modbus TCP slave: **Unit 0** = I/O board — FC03/04 đọc, FC06/16 ghi (bảng D0/D1/D10–D17/D20–D27/D30–D55 như trên), FC02 discrete input = DI1..DI8 (địa chỉ 0..7), FC01/FC05 coil = DO1..DO8 (địa chỉ 0..7). **Unit n ≠ 0** = **cầu RS485**: board VẪN là master RS485 và chuyển FC03/04/06/16 tới slave Unit n (hoặc PLC như Xinje XD3 qua RS485).
- GatewayApp (PC): kết nối Modbus TCP có IP trùng một board đã tin cậy ("Kết nối Waveshare" đã ghép) → `BoardLease` tự giữ lease khi gateway chạy và trả lease khi dừng/đóng app. Thêm thiết bị: mẫu **"Nối chân DI / DO của board"** trên gateway PC dùng Modbus TCP tới IP board, Unit 0.
- Thử tự động: `--iotest` thêm 18 kiểm tra lease/slave; thêm `--lan-mbs 5502` và chạy gw-sim với `SIM_MBS_PORT=5502`.

### Giả lập đủ DI/DO + RS485 + Modbus TCP (không cần phần cứng)

`tools/esp32_field_sim.py` là "thế giới bên ngoài" của board giả lập: RS485 giả (khung Modbus RTU thô có CRC qua TCP :5485, slave 1 và 2, FC1/2/3/4/5/6/15/16),
Modbus TCP :5020 (cùng ngân hàng thanh ghi; D0 nhiệt độ x10, D1 bộ đếm +1/giây, D2 mức %, coil n → discrete n sau 1 giây), và **bảng web http://127.0.0.1:8090**
để bấm DI1..DI8 (ghi `di.txt`) và xem DO1..DO8 (board ghi `do.txt`).

```powershell
$d = "$PWD\gateway-mcu\simdata"
python tools\esp32_field_sim.py --data $d
$env:SIM_DATA=$d; $env:SIM_RS485_TCP='127.0.0.1:5485'; .\gateway-mcuuild-sim\gw-sim.exe    # SIM_RS485_TCP thay cho SIM_COM
```

Cài đặt từ GatewayApp như board thật: **Kết nối Waveshare (LAN)** → Thêm thiết bị: Modbus RTU (Địa chỉ `RS485`, Unit 0 = DI/DO board, Unit 1 = slave RS485 giả),
hoặc Modbus TCP `127.0.0.1:5020`. Thử tự động: `GatewayApp.exe --iotest KQ --lan-target 127.0.0.1:8443 --io-data <SIM_DATA>` (kết quả `iotest-result.txt`).

## Giống gateway C# ở đâu

| Việc | Gateway C# | Board |
|---|---|---|
| Cấu hình | `ScadaConfig` + metadata hiển thị | cùng JSON `ApiConfig` (`/config.json` trên LittleFS), trả lại nguyên vẹn mọi trường |
| Đọc PLC | `PackDriverPool` + `PackCodec` | `engine.cpp` — gom field cùng PLC (≤ 8 word cách, ≤ 100 word/lần), cùng kiểu UINT/INT/BOOL/UDINT/DINT/REAL/LREAL, đảo word, hệ số |
| Ghi lệnh | `ScadaCore.ExecuteKeyAsync` | `engineWrite` — Min/Max, `read_only`, `bad_value`, `plc_error` |
| Telemetry | `{"schema":2,"d":{child:{khoá:số}}}`, `TelemetryGate` | giống hệt (board không gửi dày hơn 1 s; vừa có lệnh / có người xem `sys:live` → `CloudTelemetryMinMs`; không ai xem → `CloudIdleTelemetryMs`) |
| Status / LWT | `online` / `plc_fault` / `offline` retain | giống |
| Config | `ConfigBuilder` → `<base>/config` retain | `configMessage()` — cùng nhãn/đơn vị/widget/ngưỡng |
| Lệnh cloud | chữ ký server (`CmdSignature`), chống phát lại, `sys:*`, `RemoteCmdPerSec` | `cloud.cpp` — giống; không có `CloudCmdKey` thì từ chối điều khiển (`otp_required`, board không có mở khoá tại máy) |
| Cảnh báo | `AlertEngine` | `alert.cpp` — cùng low/high, 5 phút giữa hai lần |
| Bù dữ liệu offline | `history.db` + `BackfillAsync` | `backfill.cpp` — hàng đợi trên flash (tối đa ~2 MB), `{"schema":2,"bf":1,"ts":…}` ~10 tin/giây, bỏ mốc quá `CloudRetentionDays` |
| Đăng ký cloud | đăng nhập webapp trên máy | admin đăng nhập webapp trong GatewayApp, board nhận phiên rồi tự ký `register|uid|ts` bằng khoá riêng (P-256, NVS) |
| Hỏi lại server | `PollClaimed` (60 s / 5 phút) | giống: user/khoá ký lệnh/gói cloud |

## Giao thức trên board

- **Modbus RTU (RS485)**: kết nối "Modbus RTU" trong GatewayApp — ô *Địa chỉ* ghi gì cũng được (vd. `RS485`), ô *Cổng* = baud, *Parity* Even/None/Odd (8 bit, 1 stop). Unit ID theo từng thiết bị.
- **Modbus TCP**: qua cổng Ethernet của board.
- **I/O trên board** = Modbus RTU **Unit ID 0** (địa chỉ broadcast, không slave thật nào trả lời): `D0` = DI1..DI8 (bit 0 = DI1), `D1` = DO1..DO8 (ghi được), `D10..D17` = từng DI (0/1), `D20..D27` = từng DO (0/1, ghi được). Vẫn cần khai báo kết nối Modbus RTU.
- **DI lọc rung + bộ đếm cạnh**: task nền lấy mẫu DI mỗi 2 ms; mức `D0`/`D10..D17` chỉ đổi khi tín hiệu ổn định ≥ **lọc rung** (tuỳ chọn *Lọc rung DI board* của kết nối Modbus RTU, mặc định 20 ms, 0 = tắt, tối đa 500). Bộ đếm cạnh lên (đếm SAU lọc, nên nhiễu ngắn không bị đếm): `D30..D37` = DI1..DI8 (16 bit, vòng 65535→0), `D40..D55` = 32 bit (DIn = D40+2(n-1), word cao trước); ghi vào ô đếm = đặt lại (thường 0). Trong GatewayApp → Thêm thiết bị chọn mẫu **"Nối chân DI / DO của board"** (cảm biến DI · điều khiển DO + DI phản hồi · điều khiển DO; GatewayApp tự nhận board Waveshare nên không phải chọn loại gateway) hoặc **"Đầu vào số (DI) trên board — bộ đếm cạnh lên"** (tự đặt Modbus RTU, Unit 0, địa chỉ đúng).
- **Bảo vệ tiếp điểm DO (bật/tắt quá nhanh)**: field ghi được của I/O board (Unit 0, `D20..D27` từng DO, `D1` = cả 8) có `MinToggleMs` trong Pack (0 = tắt, tối đa 3 600 000) → firmware chặn đổi trạng thái DO sớm hơn khoảng này theo **từng kênh**, ở MỌI đường ghi DO (`io.cpp` `ioDoWaitMs`/`ioSetDo`): lệnh cloud/`/api/write` trả `toggle_too_fast`, Modbus TCP slave trả **ngoại lệ 6** (Slave Device Busy); ghi `D1` nhiều kênh bị từ chối nguyên khối. Chỉ lần ĐỔI mới tính, gửi lại cùng giá trị luôn được; lần đổi đầu sau khởi động luôn được (DO tắt hết lúc khởi động).
  Chế độ gateway (lease): PC gửi `DoMinMs` (8 số ms, `BoardLease.DoMinMs` suy từ field Modbus TCP Unit 0 của nó) kèm mỗi `POST /api/lease`; board lấy giá trị LỚN hơn giữa cấu hình của nó và của PC giữ lease (hết lease thì bỏ phần của PC). Bản tin config gửi cloud có `toggleMs`. Đã thử với gw-sim (`--iotest`), **chưa kiểm chứng trên board thật**.
- Giao thức khác (S7, FINS, MC, EtherNet/IP, ADS, OPC UA) bị từ chối khi lưu, kèm câu báo rõ.

## Mạng

- Mặc định **tự động**: xin DHCP; 20 giây không ai cấp (cắm thẳng module Ethernet) thì dùng **`192.168.10.1/24`** — đặt module trong dải `192.168.10.x`. Đang dùng địa chỉ này mà 5 phút không thiết bị Modbus TCP nào trả lời thì xin DHCP lại (router khởi động chậm). Vẫn đặt được IP tĩnh hoặc DHCP thuần.
- Board vào LAN có router: module Ethernet đặt IP cùng dải với LAN đó (nên đặt cố định ngoài vùng DHCP của router).
- Đổi bằng GatewayApp → cửa sổ Waveshare → **"Mạng (IP)…"** (API `GET/PUT /api/network`); lưu xong board tự khởi động lại, GatewayApp tự nối lại bằng IP mới.
- Tìm thiết bị UDP **8751**: board trả lời cả **broadcast** kèm IP/subnet/MAC → PC khác mạng con vẫn thấy board (GatewayApp báo "⚠ khác mạng con").

## Cài đặt qua LAN — bảo mật, không mã/mật khẩu cho board

Nguyên tắc: **ai cầm thiết bị được setup** (người cầm thiết bị ưu tiên hơn tài khoản), nhưng **PC quản trị cũ giữ quyền từ chối** trong 24 giờ.

- **Kênh mã hoá**: HTTPS cổng **443**, chứng chỉ tự ký từ **chính khoá danh tính ECDSA P-256** của board. GatewayApp **ghim khoá** — dấu nhận dạng là
  **mã phần cứng** 20 ký tự (in ra cổng USB lúc khởi động, trang `http://<IP>/`; nên dán tem). Lần đầu: người dùng đối chiếu mã với tem **một lần**; sau đó board giả bị từ chối.
- **Cổng 80**: trang trạng thái chỉ đọc (không lộ bí mật); mọi `/api/*` trả `use_https`.
- **Đăng nhập bằng khoá của PC** (GatewayIdentity của GatewayApp): `GET /api/challenge` → ký `admin-login|<mã phần cứng>|<nonce>` → `POST /api/login`.
  Thử thách dùng một lần, không cần đồng hồ (chạy được hoàn toàn offline). Khoá PC chỉ dùng sau **mật khẩu GatewayApp** (hoặc đăng nhập webapp) — người dùng chỉ nhớ một mật khẩu của chính PC họ.
- **Ghép PC** (một lần cho mỗi PC):
  - board **chưa có PC quản trị** (mới / vừa reset): cửa sổ ghép mở 10 phút sau khi cấp điện hoặc nhấn BOOT → ghép là **dùng ngay**;
  - board **đã có PC quản trị**: cấp điện **không** mở cửa sổ ghép (người lạ rút điện cắm lại không ghép được); **nhấn BOOT** → PC mới ở trạng thái **chờ**:
    PC quản trị cũ **Đồng ý** (ngay) hoặc **Từ chối** trong GatewayApp → "PC quản trị…"; không ai từ chối → **tự kích hoạt sau 24 giờ** board có điện
    (đổi PC, mất máy/tài khoản cũ). Không gỡ được PC quản trị cuối cùng;
  - **chủ board xác nhận bằng webapp** (OTP, cần server — VPS hoặc server cài trên PC trong LAN): PC mới **dùng ngay**.
- **Giữ BOOT 10 giây** (còi kêu dài) rồi thả = reset: xoá cấu hình, tài khoản cloud, mạng về chế độ tự động, **xoá danh sách PC quản trị** (cài lại từ đầu; người lạ reset không lấy được dữ liệu cũ).
- Lưu ý: không giữ BOOT lúc cấp điện / bấm RESET (GPIO0 là chân chọn chế độ khởi động → vào chế độ nạp firmware).
- **BOOT ảo qua USB-C (test tự động, CHỈ bản dev):** gửi một dòng JSON ở cổng COM (DTR bật): `{"cmd":"dev.boot","Ms":200}` = nhấn ngắn;
  `{"cmd":"dev.boot","Ms":11000}` = giữ 10 giây (**xoá cấu hình thật**, board khởi động lại). `Ms` 31–15000 (bỏ trống = 200); trả `@@{"Ok":true}`
  khi đã nhận. Đi cùng đường xử lý với nút thật (`ioLoop`): 3–10 giây không làm gì. Bản phát hành trả `unknown_cmd`.
- Mật khẩu MQTT và danh sách PC lưu NVS, không bao giờ trả về qua API. Tối đa 8 PC quản trị, 4 phiên; phiên rảnh 30 phút thì hết; thử sai 5 lần/60 giây → khoá 60 giây.

## Cài đặt bằng điện thoại (kỹ thuật viên)

`https://<IP>/m` (cổng 80 có nút dẫn sang) — nhấn BOOT, nhập tên → cổng RS485, thêm thiết bị RS485 từ thư viện mẫu trên server (GatewayAdmin soạn),
đặt tên DI/DO, đọc/ghi thử. Phiên kỹ thuật viên chỉ chạm thiết bị (không cloud/logic/PC quản trị/mạng). "Hoàn tất lắp đặt" tắt hẳn trang này;
PC quản trị / GatewayAdmin bật lại (`PUT /api/mobile`). Field Modbus có thêm `Params.fc` (3/4), `Params.wfc` (16), `Params.bswap` (1); địa chỉ 0–65535.
Chi tiết + thử tự động (`python tools/mobile_setup_test.py`): [../docs/MOBILE-SETUP.md](../docs/MOBILE-SETUP.md).

## Modem 4G USR-DR502

Tab **4G** trên trang `/m`: cấu hình modem (SIM Viettel) qua cổng RS485, đọc thông tin SIM, hỏi số dư. Modem dùng riêng cổng RS485;
MQTT và HTTPS đi được qua 4G, không cần Wi-Fi/dây (tuỳ chọn *Dự phòng* / *Luôn 4G*), đã thử với modem thật 09/12/2026. Thử PC: `python tools/modem_test.py`. [../docs/MODEM-4G.md](../docs/MODEM-4G.md).

## LED

xanh lá = PLC online + cloud ổn · vàng = PLC lỗi / chưa có thiết bị · xanh dương = đang nối cloud · đỏ = mất mạng · **tím nhấp nháy = TCA9554 (DO) không trả lời** · **cam nhấp nháy = chế độ an toàn**.

## Độ tin cậy khi chạy độc lập (trạm không người trông)

- **Vòng lặp sự kiện + watchdog** (`main.cpp`, `actions.cpp`, `wdt.cpp`):
  - **Main thread (`loop()`) là nơi DUY NHẤT chạy logic / đổi trạng thái**, theo một **hàng đợi tác vụ**, lần lượt theo thứ tự đến: lệnh cloud (kiểm chữ ký, chống phát lại, tín hiệu hệ thống), yêu cầu API (LAN + cài đặt từ xa), áp kit / cấu hình từ server, kết quả mỗi vòng đọc PLC (giá trị, cảnh báo, gửi bù), ghi DO, chương trình logic + kiểm TCA9554 + an toàn (mỗi 500 ms), nút BOOT, khởi động lại. Hai sự kiện tới cùng lúc không bao giờ chạy chồng nhau.
  - **Thread khác chỉ để chờ I/O**, xong thì đẩy phần xử lý vào hàng đợi main (`actRun` chờ có hạn 5 s rồi trả `busy` / `actPost`): `lan` (socket API LAN, Modbus TCP slave, Wi-Fi), `cloud` (socket MQTT, HTTPS, tải firmware; main gửi MQTT qua hàng chờ gửi), `poll` (giao dịch RS485/TCP — lệnh ghi: kiểm tra + DO trên board ở main, chờ thiết bị ở thread gọi), `dns`, `di` (lấy mẫu DI 2 ms). Route API chờ lâu (nhận firmware, Wi-Fi, đăng ký qua server, ghi/đọc thử RS485) chạy ở thread gọi, phần đổi trạng thái bên trong vẫn về main.
  - **Watchdog mềm** theo từng thread (≤ 15 s; main 8 s): quá hạn → ghi `wdt:<thread>` vào NVS → khởi động lại (DO về TẮT). **Watchdog cứng**: Task WDT của ESP-IDF (10 s, panic → khởi động lại) canh main + task giám sát; Interrupt WDT 300 ms canh ngắt treo; panic → khởi động lại ngay. RAM trong thấp liên tục 60 s → khởi động lại `wdt:mem`.
  - Timeout: MQTT nối TCP 5 s · bắt tay TLS 8 s · gửi/nhận 5 s; HTTPS tới server 6 s/bước (một yêu cầu mỗi lúc); tải OTA 8 s/lần đọc; một kết nối API LAN tối đa 8 s đọc + 5 s trả lời; nối thử Wi-Fi 12 s; DNS người gọi chờ ≤ 4 s (task `dns` gánh phần chặn của lwIP, tới ~21 s).
  - **Tiết kiệm CPU / điện**: thread rảnh NGỦ CHỜ SỰ KIỆN (ngắt GPIO cho nút BOOT + 8 DI, thông báo task, `select()` trên socket MQTT) thay vì quét; CPU 160 MHz. Bản giả lập rảnh: ~0,3 % một lõi (trước 2,1 %).
  - **Quy tắc mã nguồn** (CERT C++ + MISRA C++ + AUTOSAR C++14 chọn lọc + Embedded C++): `docs/CODING-STANDARD-MCU.md`. Cổng chính thức: `.\analyze.ps1` — g++ `-Werror`, GCC `-fanalyzer`, Cppcheck (+threadsafety), clang-tidy (CERT + Clang Static Analyzer + nhóm AUTOSAR/MISRA), Flawfinder, cpplint — phải ĐẠT trước khi phát hành firmware lên VPS, không bắt buộc cho từng commit.
  - **Mọi thông số cố định** (chân, cổng, URL server, timeout, chu kỳ, giới hạn, stack): `src/consts.h`.
  - Chẩn đoán: `Diag` trong `GET /api/state` (RAM, stack, lượt dài nhất từng thread, `Act`: số tác vụ / bị huỷ / chạy và chờ lâu nhất) + nhật ký sức khoẻ mỗi 10 phút (USB).
  - Test trên bản giả lập: `python sim/stability_test.py` (chặn mạng/DNS, slowloris + rác, 8 luồng đổi trạng thái cùng lúc, rò bộ nhớ, treo từng thread → watchdog → khởi động lại; `SIM_HANG=<thread>:<giây>` để thử tay).
- **DO** (`io.cpp`): mỗi lần ghi TCA9554 đều đọc lại thanh ghi; lỗi → gỡ kẹt I2C (9 xung SCL + STOP), thử lại một lần. Task `io` kiểm lại mỗi 500 ms (chip bị reset do sụt áp → ghi lại). `DoOk` trong `/api/state`.
- **Khoá**: I/O trên board dùng `IoLock` riêng (I2C + trạng thái DO), không chờ `BusLock` của RS485/TCP. Vòng đọc PLC khoá bus theo từng giao dịch, không giữ cả vòng.
- **Giờ** (`rtc.cpp`): khởi động đọc RTC PCF85063 (0x51) → có giờ cả khi mất mạng; NTP / header `Date` → ghi lại RTC (tối đa 1 lần/giờ). Cờ OS bật (mất nguồn nuôi) = giờ không tin. `timeTrusted()`, `TimeSource` (`ntp`/`rtc`/`none`).
- **Chế độ an toàn** (`safety.cpp`): khởi động lại bất thường (panic / watchdog / sụt áp) 3 lần liền, mỗi lần chưa chạy đủ 2 phút → DO giữ TẮT, lệnh BẬT bị từ chối (`safe_mode`, Modbus ngoại lệ 4) tới khi chạy ổn định 30 phút; tắt nguồn bật lại (`power_on`) xoá bộ đếm. `SafeMode`, `BootFails` trong `/api/state`. Thử trên bản giả lập: `SIM_RESET=panic` (chạy 3 lần), `SIM_DO_INIT=0x01`.
- **Logic khi mất mạng** (`offline.cpp`, file `/offline.json`, API `GET/PUT /api/offline`, `POST /api/offline/test {Sec}`; GatewayApp: trang **"Khi mất mạng"** trong cửa sổ thiết lập board — chỉ qua LAN): mỗi DO một kiểu — giữ nguyên (mặc định) / tắt / bật / lịch giờ (UTC + `TzMin`, không có giờ tin được → tắt) / theo DI (có đảo) / ngưỡng có trễ (`On < Off` → bật ≤ On, tắt ≥ Off; ngược lại cho quạt; mất số liệu quá `MaxAgeSec` → tắt) / chạy-nghỉ chu kỳ. "Mất mạng" = cloud đã cài mà MQTT không nối, hoặc PC từng giữ lease mà mất lease, liên tục quá `DelaySec` của chân. Có mạng lại: logic dừng, DO **giữ** trạng thái đang có. Đổi DO tay (API LAN) lúc đang chạy → chân đó nhường tới khi có mạng lại. Thời gian tối thiểu bật/tắt và chế độ an toàn vẫn chặn sau cùng. `PUT` gửi `Rev` đã đọc — khác → 409 `rev_conflict`. **Thử mất mạng** chạy logic ngay (bỏ qua thời gian chờ) để kỹ thuật viên kiểm tra tại chỗ. `PackMap.LossOffSec` (cách cũ) vẫn chạy như "tắt sau N giây" cho chân chưa có trong file; trang mới hiện nó thành "Tắt" và lưu là chuyển hẳn. Thử tự động: `GatewayApp.exe --offlinetest KQ --noauth --lan-target 127.0.0.1:<SIM_API_PORT> --io-data <SIM_DATA>` (bản Debug, 15 kiểm tra, kết quả `offlinetest-result.txt`).
- **Tuổi giá trị**: `AgeMs` trong `/api/state` = ms từ lần đọc được gần nhất của từng field (`engineAgeMs()` cho logic sau này: tuổi lớn = mất cảm biến).
- **Cấu hình**: ghi `config.tmp` rồi `rename` đè (nguyên tử) — không xoá `config.json` trước. Khởi động thấy `config.tmp` đọc được → dùng (bản mới hơn); ghi dở → bỏ.

## Chưa kiểm chứng trên phần cứng (cần board thật)

- Chân TCA9554 (giả định chung I2C với RTC: SDA 42 / SCL 41) và mức tích cực của DI/DO (`board.h`).
- Hướng RS485 bằng RTS (GPIO21) ở chế độ `UART_MODE_RS485_HALF_DUPLEX`.
- HTTPS tới server dùng bộ CA có sẵn của ESP-IDF (`esp_crt_bundle_attach`); MQTTS chỉ chạy khi server trao `pinSha256` (broker tự ký).
- Đồng hồ: NTP; chưa có NTP thì lấy giờ từ header `Date` của server. Lệnh cloud có `ts` bị từ chối (`clock_not_synced`) cho tới khi có giờ.
- RTC: chip **giả định PCF85063 @ 0x51** (wiki không ghi tên chip), có pin nuôi hay không. Thử: rút mạng + khởi động lại → log "Giờ lấy từ RTC".
- Watchdog bắn thật, gỡ kẹt I2C, đọc lại thanh ghi TCA9554 (bản giả lập chỉ thử được "không thấy TCA9554" bằng `SIM_TCA_FAIL=1`).
- Stack thật của task `lan`/`cloud` (12 KB, xem `Diag.Tasks.*.StackFree`) và RAM trong sau khi tách task (thêm ~16 KB stack) — theo dõi nhật ký sức khoẻ lần chạy đầu.

## Báo mất / khoá

Xem [../docs/GATEWAY-LOST.md](../docs/GATEWAY-LOST.md): chủ báo mất → khoá tạm → admin duyệt; board khoá giữ qua reset.

## Chưa làm

Cập nhật firmware qua mạng (OTA), CAN, xem/xuất lịch sử của board từ GatewayApp, gửi bù QoS 1 (PubSubClient chỉ QoS 0 — xoá khỏi hàng đợi khi gửi TCP xong).

## Thử tải đọc Modbus (RS485 qua module Ethernet + Modbus TCP)

`python gateway-mcu/sim/load_test.py [--seconds 40] [--spec 502:rtu:9600:12 …] [--dead 510]` chạy `build-sim\gw-sim.exe` với bộ giả lập thiết bị
`tools/modbus_tcp_load_sim.py` (module RS485 có bus nối tiếp dùng chung + thời gian khung theo baud, thiết bị TCP gốc, giới hạn 2 kết nối / máy) và in
`Diag.Poll.CycMs` (chu kỳ đọc) — health báo **load** khi chu kỳ dài nhất ≥ 80 % chu kỳ đặt.

Kiến trúc đọc (từ mcu-0.7.26): luồng `poll` đọc I/O board + RS485 (khoá `g_bus`); `kTcpLanes` (2) luồng `pollt*` đọc Modbus TCP song song, mỗi luồng
một khoá `g_tcpBus[n]` và `kTcpSlots / kTcpLanes` khe kết nối riêng; máy TCP được chia cho luồng theo số nhóm đọc (ưu tiên luồng còn khe). Chu kỳ = max(RS485,
luồng TCP) thay vì tổng. Nhóm lỗi liền ≥ `kPollBackoffAfter` lần thì thưa dần (≤ `kPollBackoffMaxMs`), nối thử máy mất chỉ chờ `kTcpProbeConnectMs`; máy không
nối được thì bỏ qua cả máy trong chu kỳ. Kết quả trên bản giả lập (4 máy: 2 module RS485 12+10 unit, 2 thiết bị TCP): chu kỳ 1,4 s → 0,8 s; thiết bị TCP chết
không còn làm chu kỳ của thiết bị khác dài thêm. Giới hạn vật lý còn lại: MỘT bus RS485 chỉ đọc tuần tự (12 unit × ~65 ms ≈ 0,8 s ở 9600 baud) —
muốn nhanh hơn phải tăng baud / chia bus / tăng chu kỳ đặt. Ngoài 4 máy TCP khác nhau board phải nối lại mỗi chu kỳ (log cảnh báo).

### Thử tải trên board thật (bộ giả lập chạy thường trực trên PC)

- `.\tools\modbus-sim-service.ps1 -Install` — đăng ký tác vụ Windows `PlciotModbusSim` (tự chạy khi đăng nhập, tự chạy lại khi chết): 8 cổng 502/503/504 (RS485 qua module Ethernet 9600 / 19200 / 9600 baud, 16 / 12 / 8 unit), 510–513 (thiết bị Modbus TCP), 520 (Modbus TCP 32 unit, 8 kết nối); **mỗi unit 10000 thanh ghi** (đọc 0..9999, ghi từ 90). `-Status` xem cổng đang mở và IP của PC; PC khác trong mạng cũng nối được (rule tường lửa của python.exe).
- `.\tools\board-load-ramp.ps1 -SimHost <IP PC>` — nạp lần lượt các bậc tải vào board qua USB (`api PUT /api/config`), mỗi bậc đo chu kỳ đọc, RAM, độ trễ lệnh điều khiển (`POST /api/write`) và bắt dòng `Sức khoẻ: … warn|crit` trên cổng COM; dừng ở bậc đầu tiên có cảnh báo. Cấu hình gốc được sao lưu ở `%USERPROFILE%\.plciot\board-config-backup.json` (chứa khoá máy — không đưa vào repo), `-Restore` nạp lại.
- Từ mcu-0.7.26: `heap_caps_malloc_extmem_enable(kExtMemMinBytes)` — mọi cấp phát ≥ 160 B vào PSRAM (mặc định ESP-IDF 4096). Trước đó nạp cấu hình ~80 field làm RAM trong tụt dưới 40 KB nên board bỏ phần field còn lại (chỉ 31 field đầu được nhận); RAM trong rảnh lúc nghỉ 60 → 114 KB.


### Báo cáo tải tối đa đo trên board (2026-12-14, Wi-Fi, fw dev)

Bộ giả lập: `tools/modbus-sim-service.ps1` (3 module RS485-Ethernet 9600/19200/9600 baud + 5 máy Modbus TCP, 10000 thanh ghi/unit). Chu kỳ đọc đặt 1 s, 8 DI + 8 DO cố định, gói giám sát đặt 1 s.

| Bậc | Nhóm đọc | Chu kỳ | Tải | Điều khiển (TB / lớn nhất) | Giám sát |
|---|---|---|---|---|---|
| 3 | 22 | 544 ms | 54% | 130 / 1385 ms | 1,02/s, 0 trễ |
| 6 | 44 (88 field) | 646–778 ms | 65–78% | 11–25 / 33–64 ms | 1,00/s, 0 trễ |
| 7 | 56 (112 field) | 929 ms | 93% | 20 / 48 ms | 1,02/s, 0 trễ |

- Tải tối đa không cảnh báo health (dưới 80% chu kỳ): **bậc 6 = 44 nhóm / 88 field**: RS485 502:12 unit@9600, 503:12@19200, 504:8@9600, TCP 510–513 mỗi máy 1 unit, 520:8 unit. Giới hạn là thời gian khung RS485 nối tiếp (khoảng 50–65 ms mỗi unit ở 9600), không phải RAM hay CPU.
- Bậc 7 đọc đủ 58/58 nhóm, không cảnh báo health, nhưng tải 93% vượt mốc 80%. Bậc 8 (72 nhóm) tải 149%.
- Script offline Berry 8 DO (hysteresis, liên động, trễ bật, xung, đếm, tuần tự, đa số 2/3): 19/19 kiểm tra đạt ở tải bậc 6 (`tools/board-script-test.ps1`). Độ trễ ghi thanh ghi → DO đo qua USB trung bình 2–6 s, có lần ngoại lệ tới 23 s (chưa tìm ra nguyên nhân).
- Chưa đo: cập nhật firmware khi đang tải, đường 4G (cloud qua 4G không nối được lúc thử), cáp Ethernet (cổng Ethernet board chưa lên).
- RAM trong khi đã nối cloud chỉ còn khoảng 38 KB (so với khoảng 98 KB khi chưa nối cloud); đáy 16,6 KB khi áp cấu hình lớn, sát ngưỡng crit 16 KB.


### Tải tối đa theo đường nối: 4G và Wi-Fi (2026-12-14, board có nguồn ngoài)

Cùng cấu hình thử như trên (chu kỳ đọc 1 s, gói giám sát 1 s, 8 DI + 8 DO). Cột Giám sát = số gói/giây, số lần trễ. Đạt = health sạch, đọc đủ nhóm, tải dưới 80%, giám sát ≥ 0,95/s và 0 lần trễ.

| Bậc | Nhóm / field | Wi-Fi: chu kỳ · giám sát | 4G: chu kỳ · giám sát |
|---|---|---|---|
| 2 | 12 / 24 | 476 ms · 1,00 (0) · đạt | 435 ms · 1,01 (0) · đạt |
| 3 | 22 / 44 | 629 ms · 1,02 (0) · đạt | 583 ms · 1,00 (0) · đạt |
| 4 | 30 / 60 | 713 ms · 1,00 (0) · đạt | 812 ms · 1,01 (0) · tải 81% |
| 5 | 36 / 72 | 709 ms · 1,02 (0) · đạt | 673 ms · 1,01 (0) · thiếu 1 nhóm khi lấy mẫu |
| 6 | 44 / 88 | 742 ms · 0,97 (0) · **đạt** | 705 ms · 0,87 (1 trễ) |
| 7 | 56 / 112 | 1351 ms (có lần đo 929 ms) | 860 ms · 0,24 (6 trễ), cloud rớt, CPU crit do task cloud |
| 8 | 72 / 72 | 1560 ms | 1579 ms · 0,00 |

- **Wi-Fi: tối đa bậc 6 (44 nhóm, 88 field)**, giám sát 1 s đều, lệnh điều khiển ≤ 107 ms. Giới hạn là bus RS485 nối tiếp.
- **4G: giám sát 1 s đều tới khoảng 72 field (bậc 5)**; 88 field gần ngưỡng (0,87/s); từ 112 field phiên cloud không giữ được (cầu modem mất byte ngoài khung, đường thẳng hỏng 3 lần rồi sang Cloudflare, CPU task cloud vượt ngưỡng). Đọc Modbus và điều khiển (≤ 114 ms) không bị ảnh hưởng.
- Điều kiện đo: modem 4G cần nguồn ngoài. Chạy bằng nguồn USB, modem sụt áp làm TLS rớt, cổng COM treo và Ethernet không lên.
- Sửa trong đợt này: watchdog `wifi_stale` không ngắt Wi-Fi khi đường nối cloud chỉ là 4G; modem chỉ bị cấu hình lại khi hai lần đọc AT cùng cho kết quả bị đổi; lệnh ghi Modbus TCP nối lại và gửi lại một lần khi socket cũ đã đóng; bỏ log NVS lặp mỗi giây.
- Chưa giải quyết: phiên cloud 4G đôi khi không tự hồi phục trong nhiều phút sau khi modem khởi động lại; mức tải 112 field trở lên qua 4G.
