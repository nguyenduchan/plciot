#pragma once
// ============================================================================================================================
// TẤT CẢ THÔNG SỐ CỐ ĐỊNH CỦA FIRMWARE BOARD WAVESHARE — một chỗ duy nhất. Đổi giá trị ở ĐÂY, không rải số trong mã.
//   1. Phần cứng (chân, địa chỉ I2C)   2. Cổng + mạng mặc định   3. Server / cloud   4. Task + watchdog + RAM
//   5. Thời gian chờ (timeout)        6. Chu kỳ / giới hạn của từng phần
// Giá trị phải khớp server / GatewayApp có ghi "khớp …". Số thuộc giao thức (mã HTTP, Unit Modbus 1–247, 125 thanh ghi…) không ở đây.
// ============================================================================================================================
#include <stdint.h>
#include <stddef.h>
#include <array>

// ---------------------------------------------------------------- 1. PHẦN CỨNG
// Chân của Waveshare ESP32-S3-POE-ETH-8DI-8DO, theo bảng "Interfaces" trên wiki
// https://www.waveshare.com/wiki/ESP32-S3-POE-ETH-8DI-8DO (đọc 2026-11).
// HAI ĐIỂM WIKI CHƯA NÓI RÕ — kiểm lại trên board thật / sơ đồ nguyên lý trước khi đấu tải:
//   1. TCA9554 (DO1..DO8) nằm trên bus I2C nào: giả định chung bus với RTC (SDA 42, SCL 41).
//   2. Mức tích cực của DI và DO (DI_ACTIVE_LOW, DO_ACTIVE_HIGH bên dưới).

// W5500 (SPI)
#define ETH_SCLK 15
#define ETH_MOSI 13
#define ETH_MISO 14
#define ETH_CS   16
#define ETH_INT  12
#define ETH_RST  39

// RS485 (UART1). RTS = chân hướng truyền, UART tự đảo ở chế độ RS485 half-duplex.
#define RS485_TX  17
#define RS485_RX  18
#define RS485_RTS 21

// DI1..DI8 (cách ly quang)
constexpr std::array<uint8_t, 8> DI_PINS = {4, 5, 6, 7, 8, 9, 10, 11};
#define DI_ACTIVE_LOW 1      // 1: có tín hiệu → GPIO mức thấp (thường gặp với opto kéo xuống). Sai thì đổi 0.

// DO1..DO8 qua TCA9554 (EXIO1..EXIO8)
#define I2C_SDA 42
#define I2C_SCL 41
#define TCA9554_ADDR 0x20
// RTC trên board (wiki: RTC_SDA 42, RTC_SCL 41, RTC_INT 40 — KHÔNG ghi tên chip). Giả định PCF85063 (chip Waveshare dùng trên các board
// ESP32-S3 cùng dòng) — kiểm lại trên sơ đồ nguyên lý; log khởi động báo "Không thấy RTC" nếu sai địa chỉ. Pin nuôi RTC: chưa rõ.
#define PCF85063_ADDR 0x51
#define DO_ACTIVE_HIGH 0     // 0: bản output transistor (8DO) — EXIO thấp = đầu ra BẬT (LED sáng); ghi 1 = tắt. Quan sát trên board thật 2026-11: với 1 thì cả 8 LED sáng khi tắt. Bản relay (8RO) thì đặt 1.

#define PIN_RGB    38        // LED RGB (WS2812)
#define PIN_BUZZER 46
#define PIN_BOOT   0         // nút BOOT: nhấn ngắn = mở cho admin 10 phút; giữ 10 giây = xoá cấu hình

// ---------------------------------------------------------------- 2. CỔNG + MẠNG MẶC ĐỊNH
#ifdef GW_SIM
#define MBS_PORT simMbsPort()        // Modbus TCP slave (chế độ gateway): SIM_MBS_PORT (mặc định 502)
#define API_PORT simApiPort()        // bản giả lập trên PC: SIM_API_PORT (mặc định 443 như board)
#define STATUS_PORT simStatusPort()  // SIM_HTTP_PORT (mặc định 80)
#else
#define MBS_PORT 502         // Modbus TCP slave — chỉ nhận kết nối từ PC đang giữ lease (xem slave.cpp)
#define API_PORT 443         // API cài đặt qua HTTPS (chứng chỉ từ khoá danh tính, GatewayApp ghim khoá)
#define STATUS_PORT 80       // trang trạng thái HTTP thường như thiết bị Ethernet sẵn firmware Waveshare — KHÔNG nhận lệnh cấu hình
#endif
#define DISCOVER_PORT 8751   // RemoteClient.DiscoverPort
#ifdef GW_SIM
#define SETUP_WINDOW_MS simSetupWindowMs()   // bản giả lập: rút ngắn bằng SIM_WINDOW_SEC để thử "hết cửa sổ ghép"
#define PAIR_WAIT_MS simPairWaitMs()         // SIM_PAIR_WAIT_SEC: rút ngắn 24 giờ chờ để thử tự kích hoạt
#else
#define SETUP_WINDOW_MS (10 * 60 * 1000UL)   // cửa sổ ghép PC admin mới: 10 phút sau khi nhấn BOOT (hoặc cấp điện khi chưa có PC nào)
#define PAIR_WAIT_MS (24UL * 3600 * 1000)    // PC mới ghép khi đã có PC quản trị: chờ 24 giờ (thời gian board có điện) nếu không ai từ chối
#endif

// Mạng mặc định — theo quy ước thiết bị Ethernet công nghiệp có sẵn firmware của Waveshare: IP TĨNH 192.168.1.200/24.
// Đổi bằng GatewayApp (cửa sổ Waveshare → "Mạng (IP)…") hoặc API PUT /api/network; giữ BOOT 10 giây = về mặc định.
#define NET_DEFAULT_IP   "192.168.1.200"
#define NET_DEFAULT_MASK "255.255.255.0"
#define NET_DEFAULT_GW   "192.168.1.1"
// Chế độ mạng TỰ ĐỘNG (mặc định): xin DHCP; không ai cấp (dây cắm thẳng module Ethernet) → dùng địa chỉ riêng dưới đây.
// Cố ý KHÁC 192.168.1.x: module Waveshare xuất xưởng ở 192.168.1.200 và Wi-Fi văn phòng / nhà thường là 192.168.1.x (trùng dải → đi nhầm cổng).
#define NET_AUTO_IP      "192.168.10.1"
const uint32_t kNetDhcpWaitMs = 20000;       // cắm cáp bao lâu không có DHCP thì dùng NET_AUTO_IP
const uint32_t kNetDhcpRetryMs = 300000;     // đang dùng NET_AUTO_IP mà ngần này không thiết bị Modbus TCP nào trả lời → xin DHCP lại (router khởi động chậm)
#define NET_DEFAULT_DNS  ""          // rỗng = DNS TỰ ĐỘNG theo mạng (DNS DHCP của Wi-Fi, không có thì router) — KHÔNG ép DNS công cộng (mạng công ty chặn 8.8.8.8)

// Giao thức/giao tiếp phần cứng board HỖ TRỢ THẬT (firmware báo cho gateway qua gói tìm thiết bị UDP → ApiHello.Protocols; GatewayApp dựng danh sách giao thức theo đây).
// Id: "dio" = Digital I/O (DI/DO), "rs485" = Modbus RTU master RS485. Thêm "i2c", "can" CHỈ khi firmware đã làm xong — gateway tự hiện, không phải sửa hộp thoại.
#define BOARD_PROTOCOLS { "dio", "rs485" }


// ---------------------------------------------------------------- 3. SERVER / CLOUD (khớp cloud/app — đổi server thì đổi cả hai)
#define SERVER_API_URL     "https://plc.dieukhientudong.net"   // HTTPS tới server khi cấu hình chưa có CloudApiUrl (firmware chỉ nối tên này — không IP, không DNS công cộng)
#define CLOUD_DEFAULT_PORT 48263                               // MQTTS của broker khi kit chưa ghi CloudPort (khớp cổng MQTTS của VPS)
#define CLOUD_DEFAULT_USER "gw"

// ---------------------------------------------------------------- 4. TASK + WATCHDOG + RAM
// KHOÁ CHỜ CÓ HẠN (docs/CODING-STANDARD-MCU.md §8): KHÔNG chờ mutex vô hạn (portMAX_DELAY). Quá hạn = khoá chết / task đang giữ khoá bị treo
// → lockStuck ghi errlog TÊN KHOÁ + task đang giữ rồi panic có core dump. Hạn của từng khoá > lần giữ hợp lệ lâu nhất của nó.
const uint32_t kLockMaxMs = 12000;           // khoá giữ ngắn (cấu hình, I/O, hàng đợi main, UART, modem, logic, script, DNS): µs–1 s; < watchdog mềm 15 s
const uint32_t kBusLockMaxMs = 30000;        // bus RS485/TCP: giao dịch tới ~6 s; Modbus TCP theo TÊN MIỀN có thể phân giải tên tới 21 s
const uint32_t kBusYieldMaxMs = 7000;        // vòng đọc nhường lệnh ghi đang chờ bus tối đa ngần này (một giao dịch ghi ~6 s)
const uint32_t kMqLockMaxMs = 30000;         // MQTT/TLS (thread cloud): nối qua 4G giữ khoá tới ~17 s (nối TCP 5 s + bắt tay 12 s)
const uint32_t kOtaLockMaxMs = 90000;        // OTA: Update.begin xoá phân vùng firmware (vài giây – vài chục giây)
const uint32_t kErrLockMs = 2000;            // nhật ký lỗi: không lấy được khoá thì BỎ dòng (best-effort — ghi lỗi không bao giờ làm treo người gọi)
const uint32_t kModemDrainMaxMs = 1000;      // xả byte cũ của modem: modem phát liên tục quá ngần này = bất thường, thôi xả (không quay mãi)
const size_t kWsPumpMaxSteps = 4096;         // WebSocket: số bước bóc khung tối đa mỗi lần gọi (phần còn lại để lần sau)
const size_t kSerialCfgLineMax = 512;        // cổng USB: dòng lệnh thường tối đa ngần này byte
const size_t kSerialApiLineMax = 393216;     // riêng lệnh {"cmd":"api"} (PUT /api/config…): dòng dài tới ngần này byte (384 KB: cấu hình kFieldsMax = 1024 field ≈ 260 KB; String tăng dần trong PSRAM)
const size_t kSerialCfgMaxBytes = 512;      // cổng USB cấu hình: tối đa ngần này byte mỗi lượt loop() (máy gửi dồn dập không giữ main)
const uint32_t kMaxBlockMs = 15000;          // KHÔNG task nào được im lặng quá ngần này (hạn watchdog tối đa) — xem gw.h, mục wdt.cpp
const uint32_t kWdLoopMs = 8000;             // loop(): máy trạng thái không chặn
const uint32_t kWdDiMs = 2000;
const uint32_t kCloudWdMs = 30000;           // task cloud: MỘT lời gọi connect() = nối TCP 5 s + bắt tay TLS 8–10 s, không chen báo sống được, tải cao còn chậm hơn → 15 s là quá sát (wdt:cloud khi DNS hỏng)
const uint32_t kDnsWdMs = 25000;             // task dns: lwIP chặn ≤ 7 s × tối đa 3 máy chủ DNS = 21 s (ngoại lệ duy nhất > kMaxBlockMs)
const uint32_t kWdCheckMs = 250;             // chu kỳ task giám sát
const uint32_t kMemLowBytes = 12 * 1024;     // RAM trong trống dưới ngần này…
const uint32_t kMemBlockBytes = 6 * 1024;    // …hoặc khối liền lớn nhất dưới ngần này (bắt tay TLS cần ~17 KB liền)
// SỨC KHOẺ (health.cpp): đo mỗi kHealthSampleMs; chỉ gửi lên server khi ĐỔI MỨC (warn / crit / hết) — có trễ (hysteresis) để không nhấp nháy
// Số đo hệ thống kèm gói giám sát ("hw"): thưa hơn nhịp giám sát vì đo mỗi 30 s; giám sát thưa hơn mức này thì gói nào cũng kèm
const uint32_t kHealthAttachMs = 10000, kHealthAttach4gMs = 30000;
const uint32_t kHealthSampleMs = 30000, kHealthDayMs = 24UL * 3600 * 1000, kHealthRepeatMs = 3600UL * 1000, kHealthStableMs = 10UL * 60 * 1000;
// Khi admin đang debug từ xa: gửi mẫu sức khoẻ dày hơn ({k:"live"}) — mặc định mỗi kHealthLiveMs, tới kHealthLiveHoldMs sau lần debug cuối (hoặc op health.live)
const uint32_t kHealthLiveMs = 15000, kHealthLiveMinSec = 5, kHealthLiveMaxSec = 120, kHealthLiveHoldMs = 10UL * 60 * 1000, kHealthLiveHoldMaxSec = 3600;
const size_t kExtMemMinBytes = 160;          // malloc từ ngần này byte trở lên vào PSRAM (mặc định ESP-IDF 4096): tài liệu JSON cấu hình, chuỗi dài, bản sao field không ăn RAM trong → nhiều thiết bị hơn, health RAM không cảnh báo. Nhỏ hơn (cấu trúc nhỏ, socket, TLS nhỏ) vẫn ở RAM trong cho nhanh
const uint32_t kPackMinFreeBytes = 20 * 1024;   // storeApply: RAM trong trống dưới ngần này thì NGỪNG nhận thêm field (ghi lỗi). 20 KB (trên ngưỡng crit 16 KB của health): field nằm trong PSRAM (kExtMemMinBytes) nên mỗi field gần như không tốn RAM trong — ngưỡng cũ 40 KB cắt cấu hình khi RAM nghỉ chỉ 44 KB — tránh cấu hình lớn làm cạn RAM / khởi động lại
// LOG CHI TIẾT khi vượt ngưỡng (board không bật debug → server phải có đủ dữ liệu để phân tích): gói {k:"dump"} chia mảnh, tối đa kHealthDumpMax byte JSON
const size_t kHealthDumpMax = 14000, kHealthDumpChunk = 2200, kHealthDumpConsole = 2400;   // mảnh ~2,7 KB sau khi thoát ký tự: lọt giới hạn gói 4 KB của server
const uint32_t kHealthDumpGapMs = 10UL * 60 * 1000;   // cùng một loại: hai lần gửi log chi tiết cách nhau ít nhất
const uint32_t kHealthDumpPerHour = 6;                // tối đa / giờ (tiết kiệm data 4G)
const uint32_t kHealthHeapWarn = 24 * 1024, kHealthHeapCrit = 16 * 1024;     // RAM trong trống (B); thấp hơn kMemLowBytes (12 KB = tự khởi động lại)
const uint32_t kHealthBlockWarn = 14 * 1024, kHealthBlockCrit = 9 * 1024;    // khối liền lớn nhất (B); bắt tay TLS cần ~17 KB
const uint32_t kHealthPsramWarnPct = 25, kHealthPsramCritPct = 10;           // PSRAM TRỐNG dưới ngần này (%)
const uint32_t kHealthFsWarnPct = 80, kHealthFsCritPct = 92;                 // flash LittleFS ĐÃ DÙNG trên ngần này (%)
const uint32_t kHealthStackWarn = 1024, kHealthStackCrit = 512;              // stack còn dư ít nhất (B)
const uint32_t kHealthGapWarnPct = 50, kHealthGapCritPct = 80;               // task im lâu / hạn watchdog (%)
const int kHealthTempWarn = 75, kHealthTempCrit = 85;                        // nhiệt độ chip (°C)
const uint32_t kDevDownN = 10;                                              // thiết bị Modbus coi là không phản hồi sau ngần này lần đọc lỗi liền
const int kHealthDevWarn = 1, kHealthDevCrit = 3;                           // số thiết bị không phản hồi: warn từ 1, crit từ 3
// Số đo THÊM (cảnh báo sớm): tải CPU TỪNG NHÂN (% bận trung bình 30 s) · NVS đầy (%) · sóng đường đang dùng (dBm; Wi-Fi / 4G ngưỡng khác nhau) · số lần rớt
// cloud trong 1 giờ · tỉ lệ lỗi đọc Modbus GIÁN ĐOẠN của thiết bị tệ nhất (%, EMA ~16 lần đọc) · thời gian đọc của thiết bị chậm nhất (ms) · chu kỳ đọc / chu kỳ
// đặt (%) · hàng đợi gửi đầy (%) · đồng hồ chưa đồng bộ khi đã có mạng (phút).
const uint32_t kHealthCpuWarn = 70, kHealthCpuCrit = 90;
const uint32_t kHealthNvsWarn = 80, kHealthNvsCrit = 95;
const int kHealthWifiDbmWarn = -75, kHealthWifiDbmCrit = -85, kHealthLteDbmWarn = -95, kHealthLteDbmCrit = -105;
const uint32_t kHealthDropsWarn = 4, kHealthDropsCrit = 10;   // lần rớt cloud trong 1 giờ
const uint32_t kHealthMbErrWarn = 20, kHealthMbErrCrit = 50;  // % lần đọc lỗi (thiết bị chưa tới ngưỡng "không phản hồi")
const uint32_t kHealthMbLatWarn = 600, kHealthMbLatCrit = 1500;
const uint32_t kHealthLoadWarn = 80, kHealthLoadCrit = 100;   // chu kỳ đọc dài nhất / chu kỳ đặt
const uint32_t kHealthQueueWarn = 50, kHealthQueueCrit = 90;
const uint32_t kHealthTimeWarnMin = 10, kHealthTimeCritMin = 60;
const uint32_t kBlkMinMs = 20;   // thao tác chặn ngắn hơn không ghi (lọc nhiễu; BlockScope / chờ khoá)
const size_t kHealthCpuTasks = 32;   // số task đọc một lần (bảng trong PSRAM)
const uint32_t kHealthCrashWarn = 1, kHealthCrashCrit = 3;                   // số lần khởi động lại bất thường LIÊN TIẾP
const uint32_t kMemLowMs = 60000;            // …liên tục ngần này → khởi động lại "wdt:mem"
const uint32_t kHealthLogMs = 10UL * 60 * 1000;   // nhật ký sức khoẻ (USB)
// hàng đợi tác vụ của main thread (actions.cpp)
const uint32_t kConfigStepWaitMs = 30000;    // lưu / áp cấu hình: mỗi bước chờ tới lượt trên main tối đa (không bỏ dở giữa chừng)
const uint32_t kActWaitMs = 5000;            // thread khác chờ tới lượt trên main tối đa → quá hạn: huỷ, "busy"
const size_t kActQueueMax = 32;              // tác vụ chờ tối đa — đầy thì từ chối ngay
const uint32_t kActBudgetMs = 50;            // main chạy tác vụ tối đa ngần này mỗi lượt rồi làm việc định kỳ (BOOT, LED…)
const uint32_t kActSlowMs = 500;             // tác vụ trên main chạy lâu hơn ngần này → ghi log (phải ngắn)
// TIẾT KIỆM CPU / ĐIỆN: thread rảnh thì NGỦ CHỜ SỰ KIỆN (ngắt GPIO, thông báo task, select() socket) thay vì quét — khi mọi thread cùng
// ngủ, idle task của FreeRTOS cho CPU nghỉ (lệnh WAITI) tới ngắt kế tiếp.
const uint32_t kMainMaxSleepMs = 500;        // main ngủ tối đa (thức ngay khi có tác vụ / ngắt nút BOOT)
const uint32_t kMainBusyPollMs = 20;         // main đang theo dõi nút BOOT đang giữ / sắp khởi động lại
const uint32_t kDiIdleMs = 500;              // di: không có cạnh (ngắt GPIO) → ngủ tối đa ngần này (vẫn lấy mẫu kiểm tra)
const uint32_t kDiSampleMs = 2;              // di: đang lọc rung → lấy mẫu mỗi ngần này
const uint32_t kLanIdleMs = 50;              // lan: không có kết nối / gói nào → ngủ giữa hai lượt (API cài đặt chậm thêm ≤ 50 ms)
const uint32_t kLanApIdleMs = 10;            // lan: đang phát Wi-Fi cài đặt (trả lời DNS captive portal)
const uint32_t kCloudWaitMs = 50;            // cloud (đã nối): chờ select() socket MQTT tối đa ngần này (gói đến → thức ngay)
const uint32_t kCloudIdleMs = 100;           // cloud (chưa nối / tắt): ngủ giữa hai lượt
const uint32_t kCpuMhz = 160;                // tần số CPU (240 mặc định): 160 MHz đủ cho TLS + Modbus, ít điện hơn; Wi-Fi cần ≥ 80
const uint32_t kIoTickMs = 500;              // main: kiểm TCA9554 + chương trình logic + bộ đếm an toàn mỗi ngần này
const uint32_t kHwWdtSec = 10;               // Task WDT CỨNG (ESP-IDF, panic → khởi động lại): main + task giám sát phải báo trong ngần này
                                             // (> hạn mềm của main kWdLoopMs: watchdog mềm bắn trước, ghi được tên task; cứng là lưới cuối)
// stack (byte) — xem Diag.Tasks.*.StackFree trong GET /api/state trước khi giảm (đo 2026-11-29: lan/cloud còn ~7,7 KB)
// đo 2026-12-13 (mcu-0.7.7/0.7.9, có TLS): lan dùng ~4,4 KB · cloud ~5,6 KB · sync ~4,1 KB → cấp lại còn 9 / 10 / 8 KB (trả ~9 KB RAM trong); health.cpp báo khi stack dư < 1 KB
const uint32_t kStackLan = 9 * 1024, kStackCloud = 10 * 1024, kStackSync = 8 * 1024, kStackPoll = 8192, kStackIo = 8192, kStackDi = 3072, kStackWdt = 4096, kStackDns = 5120;

// ---------------------------------------------------------------- 5. THỜI GIAN CHỜ (mọi thao tác chặn < kMaxBlockMs)
// MQTT
const uint32_t kMqttConnectMs = 5000;        // nối TCP tới broker = SO_SNDTIMEO/RCVTIMEO của socket
const uint32_t kMqttHandshakeSec = 8;        // bắt tay TLS
const uint32_t kMqttHandshake4gSec = 10;     // bắt tay TLS qua 4G; + nối TCP + đăng nhập phải dưới hạn watchdog mềm 15 s của task cloud (đo 4G: khoảng im lớn nhất 13,5–14 s ở mức 12 s)
const uint16_t kMqttSocketSec = 12;          // PubSubClient: chờ phần còn lại của một gói (đường 4G có lúc ngưng vài giây)
const uint32_t kMqttStallMs = 11000;         // đứng giữa gói ngần này → đóng kết nối TRƯỚC khi PubSubClient bỏ dở
// Keep-alive TÁCH ĐÔI (docs/KEEPALIVE.md): board BÁO broker 75 s (broker ngắt sau 1,5× = 112 s im lặng, ≤ HAProxy "timeout tunnel" 120 s)
// nhưng tự PING sau 50 s không nhận gì (đặt lại setKeepAlive sau CONNECT). Đường đi: Cloudflare đóng WebSocket im ~100 s → ping 50 s +
// 4G đọng tối đa S phải < 100 s; broker: 50 + S < 112; board: PINGRESP trễ S < 50 s → chịu được 4G đọng tới ~50 s (trước: 60/60 chỉ ~30 s).
// Tốn thêm ~2 MB/tháng (mỗi lượt ping ~270 byte kể cả TCP/IP). Board tự phát hiện đường chết sau ≤ 2 × 50 s.
const uint16_t kMqttKeepAliveSec = 75;       // giá trị gửi trong CONNECT (broker max_keepalive 120: lớn hơn bị từ chối)
const uint16_t kMqttPingSec = 50;            // board gửi PINGREQ sau ngần này không nhận gói nào; không có PINGRESP thêm ngần này = đứt
// hộp thư chẩn đoán (diag.cpp): lần rớt + lỗi lưu trên board tới khi gửi được (/diag.log)
const size_t kDiagMax = 24;                  // số bản giữ tối đa
const size_t kDiagTextMax = 120;             // độ dài tối đa phần chữ (byte)
const uint32_t kDiagLockMs = 200;
const uint32_t kDiagPersistAfterMs = 60000;            // kẹt quá ngần này mới ghi flash
const uint32_t kDiagWriteGapMs = 10UL * 60 * 1000;     // hai lần ghi flash cách nhau ít nhất
const uint32_t kDiagSendDelayMs = 3000, kDiagSendGapMs = 5000;   // nối xong chờ rồi mới gửi; mỗi bản cách nhau
const uint32_t kDiagConfirmMs = 150000;                // đường còn sống thêm ngần này (> hạn tự phát hiện đứt) mới xoá bản đã gửi
const uint32_t kDiagRepeatMs = 60UL * 60 * 1000;       // lỗi cùng nội dung: tối đa một lần mỗi giờ
const uint32_t kTxPassMaxMs = 2000;          // một lượt txService gửi tối đa ngần này rồi nhường — để s_mqtt.loop() kịp gửi PINGREQ qua đường 4G chậm
const uint32_t kMqttLockMs = 3000;           // task khác chờ khoá MQTT để gửi tối đa ngần này rồi bỏ qua
const uint32_t kMqttGoingDownLockMs = 2000;  // báo "rebooting" trước khi khởi động lại
const uint32_t kMqttBackoffMinMs = 2000, kMqttBackoffMaxMs = 30000;   // nối lại: 2 s, gấp đôi mỗi lần, tối đa 30 s (mỗi lần ngẫu nhiên ±50%)
const uint32_t kMqttBackoffSlowMs = 120000;  // đã hỏng liền kMqttSlowAfter lần (server quá tải / ngừng lâu): trần chờ nâng lên 2 phút
const int kMqttSlowAfter = 8;
const uint32_t kMqttStableMs = 60000;        // phiên sống đủ lâu mới coi là ổn: đứt sớm hơn thì vẫn chờ lùi dần, không quay về 2 s
const uint32_t kBusyMinMs = 30000, kBusyMaxMs = 300000;   // server TRẢ LỜI là bận (429/502/503/504…): chờ 30 s, gấp đôi mỗi lần, tối đa 5 phút (+ ngẫu nhiên tới 50%)
const uint32_t kBackfillJoinJitterMs = 30000; // vừa nối lại: chờ ngẫu nhiên rồi mới gửi bù dữ liệu — không dồn lên server cùng lúc
const int kRejectHeaderLines = 40;           // đọc tối đa ngần này dòng header của phản hồi từ chối để tìm Retry-After
const uint32_t kMqttRejoinMaxMs = 30000;     // mất kết nối giữa chừng: chờ ngẫu nhiên 0–30 s rồi mới nối lại (chống bão nối lại)
const uint32_t kMqttLocalRejoinMs = 1500;    // đứt do mất byte trên RS485 của chính board: nối lại sớm
const uint32_t kMqttBootJitterMaxMs = 15000; // khởi động: lần nối đầu chờ ngẫu nhiên 0–15 s (cả khu vực có điện lại cùng lúc)
const uint32_t kMqttResolveMs = 4000;        // DNS tên broker (thường 0: broker theo IP / đã đệm)
const unsigned kConfigPlainMax = 16000;      // bản tin config tới ngần này byte gửi nguyên (broker max_packet_size 16384, trừ topic + đầu gói)
const unsigned kConfigPartBytes = 9000;      // lớn hơn: mỗi phần ngần này byte (base64 ≈ 12 KB)
const uint16_t kMqttBufferBytes = 16384 + 512;   // bản tin config tối đa 16 KB (max_packet_size của broker)
// HTTPS tới server
const int kOnCloudTries = 3;                 // HTTPS nhờ task cloud: số lượt chờ (mỗi lượt kHttpWaitMs) trước khi báo busy
const uint32_t kHttpWaitMs = 9000;           // chờ lượt (một yêu cầu HTTPS mỗi lúc)
const uint32_t kSyncIdleMs = 1000;           // task đồng bộ cấu hình: chờ việc, báo sống mỗi lượt
const uint32_t kHttpDnsMs = 4000;            // chờ DNS
const int kHttpTimeoutMs = 6000;             // esp_http_client: nối TCP / bắt tay / mỗi lần đọc
const size_t kHttpBodyMax = 65536;           // thân trả lời tối đa giữ trong RAM
// OTA tải từ server
// API LAN (HTTPS/HTTP server trên board)
const uint32_t kHttpConnMs = 8000;           // một kết nối: bắt tay TLS + đầu + thân yêu cầu (client chậm / slowloris bị cắt)
const uint32_t kHttpReplyMs = 5000;          // gửi trả lời
const size_t kHttpHeadMax = 8192;            // đầu yêu cầu tối đa
const size_t kHttpReqBodyMax = 65536;        // thân yêu cầu tối đa (trừ POST /api/ota)
const size_t kHttpOtaMax = size_t{8} * 1024 * 1024; // firmware tối đa qua POST /api/ota
const uint32_t kHttpsHoldMaxMs = 120000;      // nối MQTT chờ một phiên HTTPS khác xong (vừa chờ vừa báo sống) tối đa ngần này
const uint32_t kApiWaitMs = 10000;           // chờ lượt xử lý yêu cầu (LAN <-> cài đặt từ xa) → 503 busy
const uint32_t kOtaUploadStallMs = 10000;    // PC đẩy firmware qua LAN: đứng im ngần này = đứt
const uint32_t kOtaDrainMaxMs = 60000;       // đọc bỏ phần firmware còn lại khi từ chối
// DNS
const uint32_t kDnsOkTtlMs = 10UL * 60 * 1000, kDnsFailTtlMs = 5000;
const size_t kDnsMaxEntries = 16, kDnsMaxQueue = 8;
// Wi-Fi / mạng
const uint32_t kWifiConnectMs = 12000;       // nối thử mạng Wi-Fi mới
const uint32_t kWifiScanChanMs = 300;        // quét: ms mỗi kênh
const uint32_t kWifiScanMaxMs = 12000;       // quét nền (trang cài đặt điện thoại): quá hạn này coi như xong
const uint32_t kReachResolveMs = 3000;       // thử Ethernet ra được broker không: DNS
// tự nối lại Wi-Fi (wifi_rejoin.h) — auto-reconnect của thư viện chỉ thử lại với vài mã lý do, gặp mã khác thì bỏ hẳn
const uint32_t kWifiRejoinAfterMs = 45000;   // mất Wi-Fi liên tục ngần này → tự ngắt + nối lại
const uint32_t kWifiRejoinGapMs = 60000, kWifiRejoinGapMaxMs = 120000;   // các lần sau: giãn dần
const uint32_t kWifiRejoinTechMs = 180000;   // đang lắp đặt / có máy nối hotspot: thử thưa (mỗi lần thử làm hotspot đổi kênh)
const uint32_t kWifiRadioEvery = 3;          // cứ lần thử thứ ngần này thì khởi động lại cả khối radio Wi-Fi
const uint32_t kWifiStaleMs = 5UL * 60 * 1000, kWifiStaleMaxMs = 30UL * 60 * 1000;   // Wi-Fi báo đã nối mà mất cloud ngần này → nối lại
const uint32_t kWifiRebootMs = 2UL * 3600 * 1000;   // phương án cuối: mất Wi-Fi ngần này (mọi DO tắt, không dây, không PC giữ lease) → khởi động lại MỘT lần
const uint32_t kWifiRebootDelayMs = 1000;
// Modbus
const uint32_t kTcpProbeConnectMs = 300;   // nối thử lại máy đã mất: chờ ngắn (mạng LAN nối được trong vài ms) — không để máy chết kéo chu kỳ của luồng
const uint32_t kUsbStuckMs = 200;          // FIFO nhận USB còn dữ liệu mà không ai đọc quá ngần này = ngắt nhận đã lỡ (serialcfg.cpp)
const unsigned kPrioCloud = 2;           // task cloud cao hơn luồng đọc (1): chủ yếu ngủ chờ mạng, chỉ bùng CPU lúc bắt tay TLS — ở tải ~80% (190 field) với ưu tiên 1 nó chỉ nhận ~1/6 lõi 1, khoảng im 10–14 s → wdt:cloud lặp (2026-12-16)
const unsigned kPrioLane = 1;            // ưu tiên task đọc Modbus TCP = ưu tiên loop/cloud/poll trên lõi 1. ĐỪNG nâng lên 2: thử 2026-12-16 ở tải 80% làm cloud/loop/sync bị đói CPU → wdt:cloud / wdt:loop / wdt:sync lặp (16 lần khởi động lại trong 12 phút); lợi chỉ ~2 ms mỗi giao dịch
const size_t kTcpLanes = 4;                 // số luồng đọc Modbus TCP song song (mỗi luồng giữ kTcpSlots / kTcpLanes khe kết nối riêng)
const uint32_t kSockSampleMs = 1000, kSockLogGapMs = 60000;   // sockmon.cpp: lấy mẫu số socket mở / ghi log liệt kê khi gần cạn
const uint32_t kSockLimit = 16, kSockWarn = 13, kSockReserve = 2;                // CONFIG_LWIP_MAX_SOCKETS của Arduino-ESP32 3.3
const int kSockFdScan = 64;                                    // fd lwIP nằm trong 0..63 (FD_SETSIZE)
const uint32_t kTcpIdleCloseMs = 60000;                        // khe Modbus TCP không dùng quá ngần này thì đóng socket (modbus.cpp tcpReapIdle)
const uint32_t kStackReach = 4096;          // task thử Ethernet có ra Internet không (wifi.cpp), chạy ngắn rồi tự xoá
const uint32_t kStackPollT = 6144;          // luồng đọc Modbus TCP (chạy song song với luồng đọc RS485)
const uint32_t kModemAtRepeatMs = 500;   // đọc lại AT trước khi kết luận modem bị khôi phục gốc / đổi chế độ
const uint32_t kWriteRetryMs = 60;   // chờ trước khi gửi lại lệnh ghi Modbus TCP vừa lỗi gửi / nối (một lần)
const uint32_t kPollBackoffAfter = 3, kPollBackoffMaxMs = 10000;   // nhóm đọc lỗi liền ≥ ngần này lần → thưa dần (chu kỳ đặt × 2^n, tối đa kPollBackoffMaxMs): thiết bị chết không kéo chu kỳ của cả hệ
const size_t kTcpSlots = 8;                  // số kết nối Modbus TCP giữ mở cùng lúc (mỗi module Ethernet một kết nối)
const size_t kHostMax = 40;                  // độ dài địa chỉ module Modbus TCP riêng của thiết bị (kể cả ký tự kết thúc)
const uint32_t kModbusTcpMs = 2000;          // Modbus TCP: nối + mỗi lần chờ trả lời
const uint32_t kModbusRtuBaseMs = 150;       // RTU: chờ = 150 ms + thời gian truyền khung theo baud
const size_t kMbFrameMax = 260;              // bộ đệm một khung Modbus (ADU RTU tối đa 256 byte + dư) — cấp phát trên stack, không heap
const uint32_t kMbErrLogMs = 600000;         // vòng đọc: lỗi lặp lại của cùng một nhóm thanh ghi chỉ ghi nhật ký lại sau ngần này (đổi mã lỗi / có lại: ghi ngay)

// ---------------------------------------------------------------- 6. CHU KỲ / GIỚI HẠN
// cloud
const size_t kInboxMax = 16, kInboxBytesMax = size_t{64} * 1024;   // hàng gói MQTT đến chờ xử lý (điều khiển / cập nhật)
const size_t kInMonitorMax = 4, kInControlBytes = size_t{16} * 1024;
const uint32_t kExpediteMs = 3000;           // sau lệnh / logic đổi đầu ra: gửi telemetry ngay trong ngần này
const uint32_t kSeenIdTtlMs = 300000;        // nhớ id lệnh đã thấy (chống phát lại)
const size_t kSeenIdMax = 512;
const unsigned kRpcPartChars = 1400;         // trả lời cài đặt từ xa chia phần (server chặn gói > 4 KB; board 0.5.1 rớt khi trả lời nhiều phần 3000)
const size_t kFlashChunkBytes = 4096;       // storeSave: ghi cấu hình xuống flash theo khối ngần này, báo sống giữa các khối
const size_t kFieldsMax = 1024;              // tổng số field (Pack) tối đa của board: quá thì bỏ phần dư + ghi lỗi (mỗi field tốn ~1 KB RAM trong ở các bản sao)
const size_t kCustomFieldsMax = 40;          // thiết bị RS485 chủ gateway tự khai: số thanh ghi tối đa
const uint32_t kRpcMaxAgeMs = 60000;         // rpc lệch giờ quá ngần này → stale_rpc
const unsigned kRpcMaxBytes = 16000, kCmdMaxBytes = 1024;
// chống mất gói (cloud.cpp): tin gửi QoS 1 chờ broker xác nhận
// ba hàng đợi gửi độc lập: số gói / số byte tối đa mỗi hàng
const size_t kTxControlMax = 32, kTxControlBytes = size_t{16} * 1024;
const size_t kTxMonitorMax = 24, kTxMonitorBytes = size_t{64} * 1024;   // config ≤ 16 KB + các phần telemetry
const size_t kTxBulkMax = 280, kTxBulkBytes = size_t{512} * 1024;       // ≥ 256 phần của một trả lời rpc dài nhất (MAX_PARTS ở server, ~1,5 KB / phần)
const size_t kRelInflight = 8;               // số tin đang chờ PUBACK cùng lúc
const size_t kRelBulkInflight = 2;           // … trong đó trả lời cài đặt từ xa / gửi bù (việc phụ)
const uint32_t kRelAckMs = 10000;            // quá hạn chưa có PUBACK → gửi lại
const uint16_t kRelIdFirst = 0x8000;         // mã gói riêng, không trùng mã subscribe của PubSubClient
const uint32_t kLatReportMs = 30000;         // chờ phản hồi lệnh lên modem tối đa ngần này rồi thôi báo thời gian
const uint32_t kLateAckMs = 2000;            // PUBACK về chậm hơn ngần này: ghi nhật ký cầu 4G (docs/MODEM-4G.md "Chẩn đoán")
const size_t kModemTraceN = 48;              // số sự kiện khung gần nhất giữ lại trên cầu 4G
const uint32_t kModemTraceGapMs = 10000;     // giữa hai lần in nhật ký cầu
const size_t kDoneCmdMax = 16;               // ack của các lệnh gần nhất (server phát lại lệnh → trả lại ack)
// script logic (script.cpp)
const uint32_t kStackScript = 12 * 1024;
const uint32_t kScriptTickMs = 500;                  // chu kỳ gọi loop()
const uint32_t kScriptLoadMs = 8000;                 // chờ task biên dịch script
const uint32_t kScriptHealthyMs = 60000;             // chạy đủ ngần này → xoá bộ đếm khởi động hỏng
const uint8_t kScriptMaxBootTries = 3;
const size_t kScriptMemCap = static_cast<size_t>(192) * 1024;   // bộ nhớ máy ảo (PSRAM)
const uint32_t kScriptMaxBeats = 200;                // mỗi lượt: số nhịp 1024 lệnh máy ảo
const size_t kScriptMaxOuts = 24;
const size_t kScriptLogLines = 30;
const unsigned kScriptLogPerSec = 6;
const uint32_t kScriptWriteGapMs = 1000, kScriptRetryMs = 5000;
const uint32_t kStateAgeCapMs = 20UL * 24 * 3600 * 1000;   // di_ms / do_ms dừng ở 20 ngày (millis() quay vòng sau 49,7 ngày)
const uint32_t kPulseMinMs = 50, kPulseMaxMs = 3600UL * 1000;   // độ dài một xung DO
const uint32_t kPulseRetryMs = 100;                  // chưa được tắt (thời gian tối thiểu, lỗi I2C): thử lại sau ngần này
const uint32_t kTimeResyncMs = 6UL * 3600 * 1000;   // chỉnh giờ theo server mỗi 6 giờ
const uint32_t kTimeAskMs = 15000;           // chưa có giờ: hỏi mỗi 15 s
const uint32_t kTimeAskMinMs = 60000;        // đã có giờ: không hỏi dày hơn
const uint32_t kTimeReplyMs = 10000;         // trả lời giờ phải tới trong ngần này (nonce)
const uint32_t kLanCheckMs = 10000;          // kiểm địa chỉ LAN đổi → gửi lại config
const uint32_t kBackfillGapMs = 100, kBackfillIdleMs = 6000;   // gửi bù ~10 gói/giây; hết thì nghỉ
const uint32_t kRefreshBusyMs = 120000;      // vừa có lệnh: coi như "đang điều khiển"
const uint32_t kRefreshDeferMs = 60000, kRefreshDeferMaxMs = 1800000;   // hoãn hỏi cấu hình server khi có người điều khiển (tối đa 30 phút)
const uint32_t kRefreshClaimedMs = 300000, kRefreshUnclaimedMs = 60000; // chu kỳ hỏi lại cấu hình server
const unsigned kRefreshQuietMax = 2;         // không có gì đổi: giãn 5 → 10 → 20 phút (mỗi lần hỏi = một phiên TLS tạm ngốn ~58 KB RAM trong)
const uint32_t kFirstRefreshMs = 5000;       // sau khi nối MQTT
const int kLiveTtlMinSec = 5, kLiveTtlMaxSec = 600, kLiveTtlDefSec = 60;   // "có người xem webapp"
const uint32_t kEveryMaxMs = 60000;          // chu kỳ đọc riêng của một thiết bị: tối đa
const uint32_t kDiPushMinMs = 50;            // DI đổi dồn dập: cập nhật ngoài vòng đọc cách nhau ít nhất ngần này
const uint32_t kDiExpediteMs = 10000;        // DI đổi thì gửi cloud ngay cả khi không ai xem, nhưng tối đa một lần mỗi ngần này (ngõ đếm xung không làm tốn data)
const int kTeleFloorMs = 1000;              // nhịp gửi giám sát nhanh nhất: cấu hình / server đặt thấp hơn cũng dùng 1 s
const uint32_t kTeleLateMs = 1500;           // gói giám sát cách nhau quá ngần này (khi nhịp 1 s) = trễ: đếm ở Diag.Tele.Late
// debug từ xa (debug.cpp)
const size_t kModemProfileCmds = 8;                  // số lệnh tối đa trong một chuỗi lệnh của hồ sơ modem
const size_t kModemProfileMax = 32;                  // số mục tối đa trong hồ sơ modem
const uint32_t kModemProfileTrialMs = 10UL * 60 * 1000;   // hồ sơ mới không nối được cloud trong ngần này → bỏ
const size_t kDbgFindMax = 16384, kDbgFindKeep = 256;     // tìm chuỗi trong trả lời dài (trang web của module)
const uint32_t kDbgTempIpMaxSec = 120;
const size_t kDbgRxMax = 2048;               // byte nhận tối đa một lệnh gửi thô
const uint32_t kDbgWaitDefMs = 1000, kDbgWaitMaxMs = 4000, kDbgTcpIdleMs = 200, kDbgRtuIdleMs = 60;
const uint32_t kDbgScanWaitMs = 250, kDbgTcpConnectMs = 200, kDbgSessionGapMs = 600000;
const size_t kConsoleBytes = 32768, kDbgConsoleDef = 4000, kDbgConsoleMax = 12000;   // console logf giữ trong PSRAM / byte trả về một lệnh
const int kDbgScanUnits = 16, kDbgScanHosts = 32, kDbgLogLines = 30;                 // dung sai nhịp gửi telemetry so với vòng đọc
const uint32_t kLoopStatWinMs = 10000;       // cửa sổ đo lượt dài nhất (gửi kèm ack)
// API LAN
const uint32_t kSessionIdleMs = 30 * 60 * 1000UL;   // phiên PC quản trị
const size_t kMaxAdmins = 8;
const uint32_t kNonceTtlMs = 60000;          // thử thách đăng nhập
const int kLoginMaxFails = 5;
const uint32_t kLoginFailWinMs = 60000;      // sai kLoginMaxFails lần trong ngần này → khoá
const int kLeaseTtlMinSec = 5, kLeaseTtlMaxSec = 120, kLeaseTtlDefSec = 15;
const uint32_t kRestartReplyMs = 1500;       // trả lời xong mới khởi động lại (đổi mạng, OTA xong)
const uint32_t kRebootCloudMs = 2500;        // khởi động lại: chờ thread cloud báo "rebooting" tối đa ngần này
const uint32_t kRemoteRebootMs = 3000;       // lệnh khởi động lại từ xa: kịp gửi ack + cảnh báo
const int kEventsReturned = 100;             // GET /api/events
// OTA
const uint32_t kOtaWindowSec = 15 * 60;      // cửa sổ cho phép cập nhật sau khi chủ trạm duyệt (khớp server)
const uint32_t kOtaHealthyMs = 60000, kOtaGiveUpMs = 300000;   // bản mới: khoẻ sau ≥ 1 phút thì xác nhận; 5 phút chưa đạt → quay về
const uint32_t kSecretSealRebootMs = 10000;   // xác nhận bản mới xong → khởi động lại một lần để mã hoá bí mật
const int kOtaMaxBoots = 3;                  // khởi động lại ngần này lần mà chưa xác nhận → quay về
const uint32_t kOtaNonceMs = 120000;
const uint32_t kOtaBusyMs = 30000;           // bản đang cài còn dữ liệu trong ngần này → từ chối bản thứ hai
const uint32_t kOtaPullRetryMs = 60000;      // tải từ server lỗi → thử lại sau
const uint32_t kOtaSrvCheckMs = 30000;       // kiểm tra sức khoẻ: hỏi server mỗi
const size_t kOtaMqChunk = 8192;             // tải qua MQTT: base64 ~11 KB < gói 16 KB của broker
const size_t kOtaMqChunk4g = 3840;           // 4G: trả lời (base64) lọt trong cửa sổ TCP 5,7 kB của cầu nội bộ
const uint32_t kOtaMqWaitMs = 15000, kOtaMqWait4gMs = 6000, kOtaMqJobWaitMs = 3000;   // chờ trả lời: hỏi thông tin 15 s · tải dở Wi-Fi/dây 3 s · 4G 6 s (giãn dần khi liền không có trả lời)
const uint32_t kOtaGapRetryMs = 400;         // thấy đoạn đi trước vị trí cần (mất đoạn giữa) / sai CRC: hỏi lại sau ngần này
const int kOtaMqTries = 12;
const uint32_t kOtaMqBackoffMaxMs = 60000;   // đang tải dở: hỏi lại giãn dần (gấp đôi mỗi lần) tới mức này, không bỏ đoạn đã tải — hạn chót là cửa sổ cho phép
// tải firmware là việc phụ: đang có người điều khiển thì hoãn hỏi đoạn kế (có trần, để vẫn kịp cửa sổ cho phép)
const uint32_t kOtaYieldAfterCmdMs = 3000, kOtaYieldMaxMs = 5000;
const uint32_t kOtaReqGapMs = 120;           // 4G: giãn giữa hai yêu cầu đoạn (server chặn > 300 yêu cầu / 10 s / board)
const uint32_t kOtaReqGapFastMs = 20;        // Wi-Fi / dây: nhịp tối thiểu giữa hai lần bổ sung cửa sổ tải
const size_t kOtaMqWindow4g = 2;             // 4G: số đoạn (3840 B) hỏi trước cùng lúc — đường hẹp qua RS485, đo lại khi đổi
const size_t kOtaMqWindow = 4;               // Wi-Fi / dây: số đoạn hỏi trước cùng lúc (tải song song). Trả lời về đúng thứ tự, ghi flash theo thứ tự
const size_t kEventLogMax = size_t{24} * 1024;       // /events.log đầy → xoay vòng
// nhật ký lỗi nghiêm trọng (errlog.cpp)
const size_t kErrLogMax = size_t{16} * 1024;         // /errors.log đầy → xoay vòng (giữ 2 file)
const size_t kErrRamSlots = 12;                      // lỗi chờ main ghi xuống flash (vòng RAM tĩnh)
const size_t kErrLineMax = 200;                      // độ dài tối đa một dòng lỗi
const uint32_t kErrRepeatMs = 10UL * 60 * 1000;      // cùng nội dung trong ngần này: chỉ đếm số lần, không ghi thêm dòng
const int kErrorsReturned = 100;                     // GET /api/errors
// an toàn
const uint32_t kSafeAfter = 3;               // khởi động lại bất thường liên tiếp → chế độ an toàn
const uint32_t kStableMs = 120000;           // chạy đủ ngần này = ổn định, xoá bộ đếm
const uint32_t kSafeHoldMs = 30UL * 60 * 1000;
// khác
const uint32_t kAlertCooldownMs = 300000;    // cảnh báo ngưỡng: không lặp lại trong ngần này
const size_t kBackfillFileCap = size_t{1024} * 1024; // mỗi file hàng đợi gửi bù
const uint32_t kMobileIdleMs = 30 * 60 * 1000UL;   // phiên kỹ thuật viên
const uint32_t kSlaveIdleMs = 30000;         // Modbus TCP slave: khách im lặng → đóng
const int kMaxFieldOuts = 8;                 // đầu ra field (RS485/TCP) của chương trình logic
const size_t kUserMaxLevels = 4;             // số giá trị chủ trạm được chọn cho "theo ngưỡng" (Allow.Level)
const int32_t kUserMinCycleSec = 60;         // chu kỳ chủ trạm đặt: pha ngắn nhất
const uint32_t kUserMaxAgeMs = 60000;        // "theo ngưỡng" của chủ trạm: số liệu cũ hơn = mất → tắt
const uint32_t kClaimPollMs = 5000;          // board chưa có chủ đang chờ được nhận: hỏi server mỗi ngần này…
const uint32_t kClaimIdlePollMs = 60000;     // …rồi giãn ra sau kClaimFastMs
const uint32_t kClaimFastMs = 30UL * 60UL * 1000UL;
const uint32_t kBootResetHoldMs = 10000;     // giữ BOOT ngần này = xoá cấu hình
const uint32_t kBootShortMaxMs = 3000;       // nhấn ngắn (< ngần này) = mở cửa sổ cài đặt
const uint32_t kLedTickMs = 500;
const uint32_t kSerialBaud = 115200;         // cổng USB (log + cài Wi-Fi qua cáp)
const uint32_t kI2cHz = 100000;
const int kRtuDefaultBaud = 19200;           // RS485 khi cấu hình chưa ghi tốc độ

// ---------------------------------------------------------------- 7. MODEM 4G USR-DR502 trên RS485 (modem.cpp, docs/MODEM-4G.md)
const int kModemDefaultBaud = 115200;        // mặc định hãng: 115200 8-N-1 (AT+UART)
constexpr std::array<int, 5> kModemBauds = {115200, 9600, 19200, 38400, 57600};   // chọn được + dò khi modem không trả lời
const char* const kModemDefaultApn = "v-internet";   // APN Viettel
const size_t kModemApnMax = 50;              // giới hạn của AT+APN
// Hỏi tổng đài bằng SMS. Số và nội dung CỐ ĐỊNH (không cho gõ tự do): tin nhắn tuỳ ý có thể đăng ký gói cước / gọi dịch vụ tính tiền.
// Lệnh AT CHỈ ĐỌC gửi từ xa (webapp → server → sys modem_at, có chữ ký server). Không có "=": đổi cấu hình modem chỉ làm tại chỗ (đổi APN từ xa = mất đường 4G duy nhất).
constexpr std::array<const char*, 13> kModemReadTags = {"CSQ", "SYSINFO", "ICCID", "IMEI", "CNUM", "CIP", "CCLK", "VER", "APN", "WKMOD", "SIMSWITCH", "CEREG", "CGATT"};
const size_t kModemSmsToLen = 3, kModemSmsTextMax = 24;   // SMS từ xa: đầu số nhà mạng 3 chữ số, nội dung ngắn (không tới số thường / đầu số tính phí)
// ĐO DỮ LIỆU theo đường mạng (netmeter.cpp, docs/NET-USAGE.md)
const uint32_t kNetReportMs = 900000;        // báo server bộ đếm Ethernet / Wi-Fi / 4G mỗi 15 phút (~200 B)
const uint32_t kNetSaveMs = 900000;          // ghi flash bộ đếm tối đa 15 phút một lần (khi mất mạng; lúc báo server luôn ghi trước)
const uint32_t kNetHookMs = 1000;            // kiểm lại việc chen bộ đếm vào netif (netif tạo lại khi tắt/bật Wi-Fi)
const uint32_t kNetRtcMagic = 0x4E4D5431U;   // dấu "NMT1" của bản sao bộ đếm trong RTC RAM (đổi khi đổi bố cục)
const size_t kNetDays = 40;                  // giữ bộ đếm 40 ngày gần nhất (webapp tính data theo chu kỳ cước)
const int64_t kVnOffsetSec = 25200;          // ngày tính theo giờ Việt Nam (UTC+7)
const uint16_t kEthHeaderBytes = 14;         // trừ tiêu đề khung: chỉ đếm gói IP (như nhà mạng tính)
// 4G: TCP/IP nằm trong modem — ước lượng phần board không thấy
const uint32_t kNet4gHeaderBytes = 40;       // tiêu đề IPv4 + TCP của mỗi gói dữ liệu
const uint32_t kNet4gAckBytes = 40;          // gói ACK chiều ngược lại
const uint32_t kNet4gOpenTx = 200, kNet4gOpenRx = 160;   // bắt tay + đóng một phiên TCP
const uint32_t kSimReportMs = 86400000;      // tự báo bộ đếm + thông tin SIM lên server mỗi NGÀY một lần (~600 B)
const size_t kModemRemoteAtMax = 20;         // độ dài một lệnh
const size_t kModemRemoteAtN = 8;            // số lệnh một lần
const size_t kModemRemoteReplyMax = 160;     // trả lời mỗi lệnh gửi lên server tối đa ngần này byte
struct ModemQuery { const char* id; const char* title; const char* sms; };
constexpr std::array<ModemQuery, 3> kModemQueries = {{{"balance", "số dư tài khoản", "TK"}, {"data", "dung lượng data", "KTTK"}, {"promo", "tài khoản khuyến mãi", "KMKM"}}};
const int kModemAutoQueries = 2;             // tự kiểm tra theo lịch: số dư + data (hai mục đầu)
const int kModemCheckHoursMin = 6, kModemCheckHoursMax = 720;
#ifdef GW_SIM
const uint32_t kModemCheckMs = 8000, kModemRecheckMs = 2000, kModemRestartGapMs = 20000, kModemRestartGapMaxMs = 60000;   // bản giả lập: rút ngắn để thử
const uint32_t kModemBootGraceMs = 4000, kModemBootRetryMs = 500, kModemNoReplyRetryMs = 2000;
const uint32_t kModemRebootMinMs = 1500, kModemRebootMaxMs = 20000, kModemRegisterMs = 12000, kModemSmsReplyMs = 8000, kModemSmsQuietMs = 1500;
#else
const uint32_t kModemCheckMs = 5UL * 60 * 1000;        // đọc sóng + chế độ mạng định kỳ
const uint32_t kModemRecheckMs = 60000;                // đang không ở 4G: kiểm lại sau
// Cấp điện cùng lúc: modem 4G khởi động lâu hơn board. Trong khoảng đầu chỉ hỏi ở tốc độ đã lưu (dò tốc độ lúc này dễ lỡ đúng lúc modem sẵn sàng).
const uint32_t kModemBootGraceMs = 60000;              // tính từ lúc board khởi động
const uint32_t kModemBootRetryMs = 2000;               // trong khoảng đầu: hỏi lại sau
const uint32_t kModemNoReplyRetryMs = 30000;           // sau đó modem vẫn không trả lời: thử lại sau (không đợi kModemCheckMs)
const uint32_t kModemRestartGapMs = 10UL * 60 * 1000, kModemRestartGapMaxMs = 60UL * 60 * 1000;   // giữa hai lần tự khởi động lại modem (giãn dần)
const uint32_t kModemRebootMinMs = 10000;              // sau AT+S / AT+Z: chờ trước khi thử vào lại
const uint32_t kModemRebootMaxMs = 90000;              // …và chờ tối đa
const uint32_t kModemRegisterMs = 60000;               // chờ modem đăng ký 4G trước khi gửi tin
const uint32_t kModemSmsReplyMs = 90000;               // chờ tổng đài trả lời
const uint32_t kModemSmsQuietMs = 8000;                // đã có tin: im lặng ngần này = hết
#endif
const int kModemFactoryBaud = 115200;                  // tốc độ mặc định của hãng (modem mới / vừa khôi phục gốc)
const int kModemNonLteMax = 3;               // không ở 4G ngần này lần liền → khởi động lại modem
const uint32_t kModemStartMs = 3000;         // sau khi board khởi động: đưa cấu hình xuống modem
const uint32_t kModemFirstAutoMs = 10UL * 60 * 1000;   // lần tự hỏi số dư đầu tiên sau khi khởi động
const uint32_t kModemGuardMs = 600;          // im lặng trước "+++" (lớn hơn thời gian đóng gói 10–500 ms của modem)
const uint32_t kModemEnterAckMs = 1500;      // chờ "a" sau "+++"
const uint32_t kModemEnterOkMs = 3000;       // chờ "+ok"
const uint32_t kModemAtReplyMs = 2000;
const uint32_t kModemRetryMs = 3000;
const uint32_t kModemSmsSettleMs = 1000;     // sau AT+ENTM, trước khi ghi nội dung tin
const uint32_t kModemPollMs = 20, kModemIdleMs = 500;
const size_t kModemRxMax = 700;              // trả lời dài nhất giữ lại
const uint32_t kStackModem = 8192;
const size_t kModemUartRx = 8192;            // bộ đệm nhận UART khi modem dùng RS485 (chuỗi chứng chỉ TLS, tin nhắn dài)
// đường dữ liệu 4G (socket A trong suốt tới broker)
const uint16_t kModemBridgePort = 18883;     // cầu nội bộ trên 127.0.0.1
constexpr size_t kModemBridgeChunk = 512;
const uint32_t kModemTurnMs = 20;            // dây phải im ngần này trước khi gửi lệnh AT
const uint32_t kModemBridgeQuietMs = 20;      // đang nhận từ modem thì chưa phát (RS485 hai chiều chung dây)
const uint32_t kModemBridgeIdleMs = 2;
const uint32_t kModemPackMs = 10;            // AT+UARTFT: gói dữ liệu nối tiếp sau ngần này im lặng
const uint32_t kModemSockRetrySec = 10;      // AT+SOCKRSTIM (tối thiểu của modem)
const uint32_t kModemLinkWaitMs = 30000;     // chờ socket A nối tới server
const uint32_t kModemLinkLeadMs = 6000;      // mở đường 4G chỉ khi còn ≤ ngần này tới lượt nối cloud (modem nối socket mất ~4 s; để rảnh lâu bị đóng)
const uint16_t kModemApiPort = 18884;        // cầu nội bộ cho HTTPS (socket B)
const uint8_t kModemSockA = 0x61, kModemSockB = 0x62, kModemSockC = 0x63;   // mã socket của giao thức phân phối
const uint16_t kModemDirectPort = 18885;     // cầu nội bộ cho MQTTS thẳng tới VPS (socket C)
const size_t kApiCaMaxBytes = 2048;          // CA nội bộ (PEM) của máy chủ LAN dùng cho HTTPS (CloudApiCa, docs/LAN-ONLY.md §5)
const bool kDirectOnLan = true;             // Wi-Fi / dây cũng ưu tiên MQTTS thẳng tới IP VPS (ghim chứng chỉ); WSS Cloudflare là dự phòng
const int kDirectFails = 3;                  // đường thẳng hỏng liên tiếp ngần này → chuyển sang Cloudflare
const uint32_t kDirectRetryMs = 1800000;     // sau kDirectFails lần hỏng: không thử đường thẳng trong ngần này (kể cả khi phải nối lại)
const uint32_t kModemDirectReplyMs = 250;       // socket C: sau một khung phát, chờ phản hồi tối đa ngần này rồi mới phát khung kế
const uint32_t kDirectReopenMs = 2000;          // chờ modem mở lại socket C trước khi bắt tay lần hai
const uint32_t kDirectQuickBackMs = 120000;      // mới hỏng 1–2 lần (modem chưa nối lại socket…): đang đi Cloudflare ngần này thì thử lại đường thẳng
const uint32_t kDirectSwitchBackMs = 1800000;    // hỏng đủ kDirectFails lần: đi Cloudflare ngần này rồi mới thử lại
const uint32_t kDirectStableMs = 60000;      // phiên thẳng đứt sớm hơn ngần này cũng tính là hỏng
const size_t kModemFrameOverhead = 8;        // đầu gói 3 + dài 2 + socket + cờ + tổng
const uint32_t kModemPackLen = 1024;         // AT+UARTFL: khung gửi xuống phải ngắn hơn
const uint32_t kModemFrameGapMs = 80;
const uint8_t kModemRxFifo = 16;             // UART giao byte sớm (mặc định ~120 byte ≈ 10 ms: tưởng dây đã im)
const uint8_t kModemErrSend = 0x10;          // mã lỗi của modem: socket chưa nối
const uint32_t kModemCfgCheckMs = 2000;      // cầu: xem lại cấu hình (lấy khoá chung) thưa thôi
const uint32_t kModemSlowMs = 1000;          // một lượt của cầu lâu hơn ngần này: ghi nhật ký
const int kModemResendMax = 3;               // phát lại khung bị modem từ chối
const uint32_t kModemFrameStallMs = 8000;     // khung đang nhận mà dây im ngần này = mất byte        // giữa hai khung gửi xuống (> AT+UARTFT) để modem không gộp
const int kModemHttpTries = 4;               // HTTPS qua 4G: thử lại khi socket B đang nối lại
const uint32_t kModemHttpRetryMs = 4000, kModemHttpWaitMs = 20000;
const int kModemLinkFailMax = 6;             // nối cloud qua 4G hỏng liên tiếp → khởi động lại modem
// Đưa modem có sẵn cài đặt BẤT KỲ về cấu hình chuẩn (docs/MODEM-4G.md mục "Cấu hình chuẩn")
constexpr std::array<int, 11> kModemScanBauds = {115200, 9600, 19200, 38400, 57600, 4800, 2400, 1200, 230400, 460800, 921600};   // AT+UART: 1200–921600, parity NONE/ODD/EVEN, 8 bit dữ liệu
const size_t kModemCmdPwLen = 10;            // AT+CMDPW tối đa 10 ký tự: thay mật khẩu công khai "usr.cn#" của lệnh AT gửi qua SMS / mạng / dòng dữ liệu
const int kModemStdVersion = 1;              // tăng khi cấu hình chuẩn có mục mới chỉ khôi phục gốc mới xoá được → modem đã nhận cũng khôi phục gốc lại một lần
const uint32_t kModemFullScanGapMs = 30UL * 60 * 1000;   // tự dò mọi tốc độ × parity tối đa 30 phút một lần (bấm Lưu / Khôi phục gốc thì dò ngay)
const uint32_t kModemClearWaitMs = 1500;     // sau AT+CLEAR: chờ rồi hỏi modem còn ở chế độ lệnh không (không rõ modem có tự khởi động lại)
const int kRouteFailMax = 3;                 // một đường nối cloud hỏng ngần này lần liên tiếp → tạm bỏ, sang đường kế trong thứ tự ưu tiên
const uint32_t kRouteRetryMs = 10UL * 60 * 1000;         // …và sau ngần này thử lại đường đó MỘT lần (hỏng nữa thì bỏ tiếp)
const uint32_t kRouteStableMs = 10000;       // dây / Wi-Fi vừa lên phải ổn định ngần này mới chuyển sang (tránh chập chờn)
