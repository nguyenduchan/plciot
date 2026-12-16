// Gateway MCU (Waveshare ESP32-S3-POE-ETH-8DI-8DO) — chạy ĐỘC LẬP như gateway C#:
//   đọc PLC qua Modbus RTU (RS485) / Modbus TCP + I/O trên board, đẩy lên cloud MQTTS, nhận lệnh ký từ webapp,
//   cảnh báo ngưỡng, gửi bù dữ liệu offline. GatewayApp (C#) chỉ dùng để CÀI ĐẶT qua LAN (cùng giao diện với gateway PC).
// MÔ HÌNH: VÒNG LẶP SỰ KIỆN trên MAIN THREAD (loop()) + thread phụ CHỈ để chờ I/O.
//   loop()  (core 1) : chạy HÀNG ĐỢI TÁC VỤ (actions.cpp) — MỌI logic / hành động đổi trạng thái, lần lượt theo thứ tự đến — rồi việc định
//                      kỳ: nút BOOT, kiểm TCA9554 + chương trình logic + an toàn (kIoTickMs), LED, RTC, điều phối khởi động lại, nhật ký sức khoẻ.
//   thread chờ I/O, xong thì đẩy phần xử lý vào hàng đợi main:
//   "lan"   (core 0) : socket API LAN (HTTPS/HTTP + UDP), Modbus TCP slave, Wi-Fi/hotspot, cài Wi-Fi qua USB
//   "cloud" (core 1) : socket MQTTS, HTTPS tới server, tải firmware
//   "modem" (core 0) : modem 4G USR-DR502 trên RS485 (modem.cpp)
//   "sync"  (core 1) : hỏi lại cấu hình server (HTTPS) — tách khỏi "cloud" để lệnh điều khiển không chờ (cloud.cpp)
//   "poll"  (core 1) : giao dịch RS485 / Modbus TCP · "dns" (core 0): phân giải tên · "di" (core 0): lấy mẫu DI 2 ms · "wdt": giám sát
// Watchdog: MỀM theo từng thread (wdt.cpp, ≤ 15 s, ghi tên thread rồi khởi động lại) + CỨNG (Task WDT của ESP-IDF, panic → khởi động lại):
//   main + task giám sát đăng ký Task WDT cứng (kHwWdtSec), Interrupt WDT (300 ms) canh ngắt treo. Quá hạn → board TỰ KHỞI ĐỘNG LẠI.
// Trước đây mạng chạy chung loop(): cloud nối lại (TCP 5 s + TLS 10 s), HTTPS (10 s), DNS (tới 21 s), tải OTA (60 s/lần đọc) làm đứng
// cả API LAN, nút BOOT, LED, lệnh điều khiển; watchdog loop phải nới tới 90 s nên treo thật cũng 90 s mới phát hiện.
#include "gw.h"
#include "consts.h"
#include <ETH.h>
#include <SPI.h>
#include <stdarg.h>
#include <mutex>
#ifndef GW_SIM
#include <esp_heap_caps.h>
#endif

namespace {
// Console trong RAM: mọi dòng logf, để đọc từ xa (debug Op "console") thay cho cổng USB. Vòng đệm cố định, cấp một lần
// lúc ghi dòng đầu (PSRAM), mất khi khởi động lại (lỗi crash đã có errors.log).
std::mutex s_conLock;
char* s_con = nullptr;
size_t s_conHead = 0, s_conLen = 0;

void conPut(uint32_t ms, const char* text) {
  char line[400];   // flawfinder: ignore — chỉ ghi qua snprintf(…, sizeof)
  const int n = snprintf(line, sizeof line, "[%8u] %s\n", static_cast<unsigned>(ms), text);
  if (n <= 0) { return; }
  const size_t len = min(static_cast<size_t>(n), sizeof line - 1U);
  const std::lock_guard<std::mutex> l(s_conLock);
  if (s_con == nullptr) {
#ifdef GW_SIM
    static char sim[kConsoleBytes];
    s_con = sim;
#else
    s_con = static_cast<char*>(heap_caps_malloc(kConsoleBytes, MALLOC_CAP_SPIRAM));
#endif
    if (s_con == nullptr) { return; }
  }
  for (size_t i = 0; i < len; i++) {
    s_con[s_conHead] = line[i];
    s_conHead = (s_conHead + 1U) % kConsoleBytes;
  }
  s_conLen = min(s_conLen + len, kConsoleBytes);
}
}  // namespace

String conRecent(size_t maxBytes) {
  String out;
  const std::lock_guard<std::mutex> l(s_conLock);
  if (s_con == nullptr) { return out; }
  size_t n = min(maxBytes, s_conLen);
  size_t at = (s_conHead + kConsoleBytes - n) % kConsoleBytes;
  // bắt đầu từ đầu dòng: không cắt giữa dòng hay giữa một ký tự UTF-8
  while (n > 0U && n < s_conLen && s_con[(at + kConsoleBytes - 1U) % kConsoleBytes] != '\n') { at = (at + 1U) % kConsoleBytes; n--; }
  out.reserve(static_cast<unsigned>(n));
  for (size_t i = 0; i < n; i++) { out += s_con[(at + i) % kConsoleBytes]; }
  return out;
}

void logf(const char* fmt, ...) {   // NOLINT(cert-dcl50-cpp): xem khai báo trong gw.h
  // flawfinder: ignore — bộ đệm cố định, chỉ ghi qua snprintf(…, sizeof) hoặc read(…, sizeof − 1)
  char buf[384];
  va_list ap;   // NOLINT(cppcoreguidelines-init-variables): va_list là struct trên Xtensa — khởi tạo bằng va_start
  va_start(ap, fmt);
  // flawfinder: ignore — định dạng là chuỗi hằng ở mọi lời gọi logf — trình biên dịch kiểm bằng format(printf)
  if (vsnprintf(buf, sizeof buf, fmt, ap) < 0) { buf[0] = 0; }
  va_end(ap);
  const uint32_t ms = millis();
  Serial.printf("[%8u] %s\n", static_cast<unsigned>(ms), buf);
  conPut(ms, buf);
}

namespace {
volatile bool s_ethUp = false;
}  // namespace
// loopTask giữ stack mặc định 8 KB: setup() (tạo khoá ECDSA, đọc cấu hình) chạy trên nó. Sau setup() loop() chỉ dùng ~1–2 KB.

namespace {
void onNet(arduino_event_id_t ev, arduino_event_info_t) {
  switch (ev) {
    case ARDUINO_EVENT_ETH_START: ETH.setHostname("plciot-gw"); break;
    case ARDUINO_EVENT_ETH_CONNECTED: logf("Ethernet: đã cắm cáp"); break;
    case ARDUINO_EVENT_ETH_GOT_IP: s_ethUp = true; logf("Ethernet: IP %s (MAC %s)", ETH.localIP().toString().c_str(), ETH.macAddress().c_str()); break;
    case ARDUINO_EVENT_ETH_LOST_IP:
    case ARDUINO_EVENT_ETH_DISCONNECTED: s_ethUp = false; logf("Ethernet: mất kết nối"); break;
    default: break;
  }
}

/// LED: xanh lá = PLC online + cloud nối (hoặc cloud tắt); vàng = PLC lỗi / chưa có thiết bị; xanh dương = đang nối cloud; đỏ = mất mạng.
// chỉ main thread
uint32_t s_healthAt = 0;
uint32_t s_ledAt = 0; bool s_blink = false; uint32_t s_ioAt = 0;
void ledTick() {
  uint32_t& last = s_ledAt;
  if (millis() - last < kLedTickMs) { return; }
  last = millis();
  const String cs = cloudStateName(); const String est = engineStatus();
  bool& blink = s_blink; blink = !blink;
  if (g_locked) { ioLed(blink ? 32 : 0, 0, 0);   // bị khoá (báo mất): đỏ nhấp nháy
  } else if (safeMode()) { ioLed(blink ? 32 : 0, blink ? 12 : 0, 0);   // chế độ an toàn: cam nhấp nháy
  } else if (!ioDoOk()) { ioLed(blink ? 24 : 0, 0, blink ? 24 : 0);   // TCA9554 không trả lời: tím nhấp nháy — DO không tin được
  } else if (!netUp() && !cloudLinkOk()) { ioLed(24, 0, 0);   // mất cả Ethernet lẫn Wi-Fi (và không nối được qua 4G)
  } else if (est == "plc_fault" || est == "no_devices") { ioLed(20, 14, 0);
  } else if (cs == "Connecting" || cs == "Disconnected") { ioLed(0, 0, 24);
  } else { ioLed(0, 20, 0); }
}

/// Task "lan": mọi thứ hướng LAN. Mỗi yêu cầu HTTPS có hạn 10 s đọc + 8 s trả lời; route dài (OTA, quét/nối Wi-Fi) báo sống khi có tiến triển.
void lanTask(void*) {
  wdtArm(WD_LAN, kMaxBlockMs);
  for (;;) {
    wdtFeed(WD_LAN);
    simHangPoint("lan");
    wifiLoop();
    netLoop();
    serialCfgLoop();
    bool busy = apiLoop();
    busy = slaveLoop() || busy;
    delay(busy ? 1 : wifiApOn() ? kLanApIdleMs : kLanIdleMs);   // rảnh: ngủ (kết nối mới chờ trong hàng backlog của lwIP)
  }
}

/// Task "cloud": MQTTS + HTTPS + OTA. Mỗi bước mạng ≤ 8 s, báo sống giữa các bước (cloud.cpp, ota.cpp).
void cloudTask(void*) {
  wdtArm(WD_CLOUD, kCloudWdMs);
  for (;;) {
    wdtFeed(WD_CLOUD);
    simHangPoint("cloud");
    cloudLoop();
    otaLoop();
    cloudWait();   // ngủ chờ gói MQTT đến (select) / tác vụ gửi từ main — CPU nghỉ
  }
}
}  // namespace

void setup() {
  actBindMain();         // setup() + loop() cùng chạy trên loopTask = MAIN THREAD của hàng đợi tác vụ
  setCpuFrequencyMhz(kCpuMhz);   // ít điện hơn 240 MHz (APB giữ 80 MHz: UART/SPI/I2C không đổi)
#ifndef GW_SIM
  heap_caps_malloc_extmem_enable(kExtMemMinBytes);   // trước mọi cấp phát lớn: cấu hình nhiều thiết bị không làm cạn RAM trong
#endif
  Serial.begin(kSerialBaud);
  serialCfgUnstick();   // ngay sau begin: gói máy tính gửi trong lúc khởi động không được làm kẹt cổng
  delay(300);
  logf("Gateway Waveshare %s khởi động", FW_VERSION);
  wdtBegin();            // trước mọi task: ghi nhận lý do khởi động, chạy task giám sát
  safetyBegin();         // đếm khởi động lại bất thường → chế độ an toàn (trước khi có đường ghi DO nào)
  ioBegin();             // DO về TẮT ngay, càng sớm càng tốt
  secretsBoot();         // khoá eFuse + mã hoá bí mật còn chữ thường — trước mọi chỗ đọc bí mật (store, mạng, crypto)
  rtcBegin();            // có giờ từ RTC trước khi mạng lên (trạm mất mạng vẫn có lịch đúng)
  Network.onEvent(onNet);
  if (!ETH.begin(ETH_PHY_W5500, 1, ETH_CS, ETH_INT, ETH_RST, SPI2_HOST, ETH_SCLK, ETH_MISO, ETH_MOSI)) {
    logErr("Không khởi động được W5500 — kiểm tra chân SPI trong board.h");
  }
  storeBegin();          // sau ETH.begin: tên thiết bị mặc định lấy từ MAC
  wifiBegin();           // Wi-Fi station song song Ethernet (mạng đã lưu tự nối)
  netMeterBegin();       // đếm dữ liệu Ethernet / Wi-Fi / 4G (cần LittleFS + netif)
  offlineBegin();        // logic khi mất mạng (/offline.json) — sau storeBegin (kiểm field theo cấu hình)
  scriptBegin();         // script logic (/script.json) — sau offlineBegin (các lớp chặn đã nạp)
  otaBegin();            // vừa cập nhật / vừa quay về bản cũ? + sự kiện khởi động (cần LittleFS từ storeBegin)
  errBootCheck();        // khởi động lại bất thường + tóm tắt core dump sau crash → nhật ký lỗi nghiêm trọng (/api/errors)
  netApply();            // mặc định tự động: DHCP, không có thì 192.168.10.1 (hoặc IP đã đặt) — cần NVS nên sau storeBegin
  cryptoBegin();
  modbusBegin();
  apiBegin();
  cloudBegin();
  engineBegin();
  modemStart();          // modem 4G trên RS485 (nếu đã bật trong cài đặt)
  netDnsBegin();
  logf("Thiết bị %s/%s · mã phần cứng %s · %u field", g_cfg.site.c_str(), g_cfg.device.c_str(), idHw().c_str(), static_cast<unsigned>(g_cfg.pack.size()));
  xTaskCreatePinnedToCore(lanTask, "lan", kStackLan, nullptr, 1, nullptr, 0);
  TaskHandle_t ct = nullptr;
  xTaskCreatePinnedToCore(cloudTask, "cloud", kStackCloud, nullptr, kPrioCloud, &ct, 1);
  cloudSetTask(ct);
  wdtArm(WD_LOOP, kWdLoopMs);   // main không chặn: mỗi tác vụ ngắn, lượt bình thường vài ms
  wdtHwAttachSelf();            // main vào Task WDT CỨNG: main treo (kể cả khi watchdog mềm hỏng) → chip tự khởi động lại
}

namespace {
/// Nhật ký sức khoẻ mỗi 10 phút (cổng USB): RAM trong (trống / thấp nhất / khối liền) + stack còn lại + lượt dài nhất của từng task —
/// RAM giảm dần qua nhiều lần = rò bộ nhớ; lượt dài gần 15 s = suýt treo.
void healthLogTick() {
  uint32_t& last = s_healthAt;
  if (last && millis() - last < kHealthLogMs) { return; }
  last = millis(); if (!last) { last = 1; }
  JsonDocument d; wdtDiag(d.to<JsonObject>());
  String t;
  for (JsonPair kv : d["Tasks"].as<JsonObject>()) {
    t += " "; t += kv.key().c_str(); t += "="; t += String(static_cast<uint32_t>(kv.value()["MaxGapMs"] | 0u)); t += "ms";
    if (!kv.value()["StackFree"].isNull()) { t += "/"; t += String(static_cast<uint32_t>(kv.value()["StackFree"])); t += "B"; }
  }
  logf("Sức khoẻ: lên %u s · RAM trong %u B (thấp nhất %u, khối liền %u) · lượt dài nhất/stack còn:%s",
       static_cast<unsigned>(d["UptimeSec"] | 0u), static_cast<unsigned>(d["HeapFree"] | 0u), static_cast<unsigned>(d["HeapMin"] | 0u), static_cast<unsigned>(d["HeapBlock"] | 0u), t.c_str());
}
}  // namespace

void loop() {
  wdtFeed(WD_LOOP);
  wdtHwFeed();
  simHangPoint("loop");
  const bool more = actLoop();   // 1. tác vụ các thread khác đẩy vào (lệnh, cấu hình, kết quả đọc PLC, gói cloud…) — lần lượt
  wdtWhere("vòng lặp main");
  ioLoop();                // 2. nút BOOT
  ioPulseTick();           //    xung DO đến hạn thì tắt
  if (millis() - s_ioAt >= kIoTickMs) { s_ioAt = millis(); ioTick(); }   // 3. TCA9554 + chương trình logic + bộ đếm an toàn
  bool cloudExpected = false;
  { const Lock l; cloudExpected = g_cfg.cloudOn() && g_cfg.cloudHost.length() > 0 && g_cfg.mqttId.length() > 0; }   // đọc String cấu hình dưới khoá
  safetyLink(cloudExpected, leaseActive(), cloudLinkOk());   // cloud đã cài (đã enroll) mới tính là "cần người điều khiển"
  rtcLoop();
  ledTick();
  healthLogTick();
  if (errLogPending()) { errLogFlush(); }   // lỗi nghiêm trọng các thread ghi nhận → flash (hiếm)
  sysRebootTick();   // khởi động lại do task khác yêu cầu (đổi mạng, OTA xong, lệnh từ xa, xoá cấu hình) — máy trạng thái, không chặn
  if (more) { return; }
  // NGỦ tới hạn việc định kỳ kế tiếp (CPU nghỉ); tác vụ mới / ngắt nút BOOT đánh thức ngay
  const uint32_t since = millis() - s_ioAt; uint32_t sleepMs = since >= kIoTickMs ? 0 : kIoTickMs - since;
  if (sleepMs > kMainMaxSleepMs) { sleepMs = kMainMaxSleepMs; }
  if ((ioButtonBusy() || sysRebootPending()) && sleepMs > kMainBusyPollMs) { sleepMs = kMainBusyPollMs; }
  const uint32_t pulse = ioPulseNextMs();
  if (pulse < sleepMs) { sleepMs = pulse; }
  actIdle(sleepMs);
}
