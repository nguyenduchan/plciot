// Debug từ xa (docs/REMOTE-ADMIN.md, mục "Chế độ debug"): quản trị đọc phần cứng nối với board qua internet — thay việc cắm cáp USB.
// Chỉ vào được bằng gói rpc server ĐÃ KÝ kèm mã "debug" (server chỉ gắn khi CHỦ TRẠM đang bật debug, có hạn giờ); không có đường LAN.
// Không đóng/ngắt DO, không đổi mạng / cloud / chủ, không nạp firmware. Chạy trên thread cloud, mỗi lệnh ngắn hơn hạn watchdog.
#include "gw.h"
#include "consts.h"
#include <ArduinoJson.h>
#include <NetworkClient.h>
#include <array>
#include <vector>
#ifndef GW_SIM
#include <esp_heap_caps.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <esp_timer.h>
#include <atomic>
#endif

namespace {
uint32_t s_lastUse = 0;   // để chỉ ghi nhật ký sự kiện một lần cho mỗi đợt debug (chỉ thread cloud)

String hexOf(Span<const uint8_t> b) {
  static const char* const kHex = "0123456789ABCDEF";
  String s; s.reserve(static_cast<unsigned>(b.size() * 2U));
  for (const uint8_t v : b) { s += kHex[v >> 4U]; s += kHex[v & 0x0FU]; }
  return s;
}
int nibble(char c) {
  if (c >= '0' && c <= '9') { return c - '0'; }
  if (c >= 'a' && c <= 'f') { return c - 'a' + 10; }
  if (c >= 'A' && c <= 'F') { return c - 'A' + 10; }
  return -1;
}
/// "01 03 00 00" → byte; false = ký tự lạ hoặc lẻ nửa byte.
bool unhex(const String& s, std::vector<uint8_t>& out) {
  int hi = -1;
  for (unsigned i = 0; i < s.length(); i++) {
    const char c = s[i];
    if (c == ' ' || c == ':' || c == '-' || c == '\n') { continue; }
    const int n = nibble(c);
    if (n < 0) { return false; }
    if (hi < 0) { hi = n; } else { out.push_back(static_cast<uint8_t>(hi * 16 + n)); hi = -1; }
  }
  return hi < 0;
}
/// Chỉ địa chỉ trong mạng nội bộ: debug không được biến board thành proxy ra internet.
bool lanHost(const String& host) {
  IPAddress ip;
  if (!ip.fromString(host.c_str())) { return false; }
  return ip[0] == 10 || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] == 169 && ip[1] == 254);
}

int fail(JsonDocument& o, const char* err, int code, String& resp) {
  o["Ok"] = false; o["Err"] = err; serializeJson(o, resp); return code;
}

void info(JsonDocument& o) {
  o["Version"] = FW_VERSION; o["Hw"] = idHw(); o["UptimeSec"] = millis() / 1000U; o["Boot"] = bootReason();
#ifndef GW_SIM
  o["HeapFree"] = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  o["HeapBlock"] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
#endif
  String wifi, eth; netLan(wifi, eth);
  o["Eth"] = eth; o["WifiIp"] = wifi;
  deserializeJson(o["Wifi"].to<JsonVariant>(), wifiStatusJson());
  o["Di"] = ioDi(); o["Do"] = ioDo();
  o["Engine"] = engineStatus();
  { const Lock l;
    o["PollMs"] = g_cfg.pollMs;
    if (g_cfg.rtu.has) { o["Rtu"]["Baud"] = g_cfg.rtu.port; o["Rtu"]["Parity"] = g_cfg.rtu.parity; }
  }
  o["ModemOwnsRs485"] = modemEnabled();
  if (modemEnabled()) { modemStatus(o["Modem"].to<JsonObject>()); }
}

/// Điều tra RAM: các vùng nhớ + stack còn dư (byte thấp nhất từng chạm) của từng task + số lần cấp phát lớn nhất.
void memInfo(JsonDocument& o) {
#ifndef GW_SIM
  const JsonObject h = o["Heap"].to<JsonObject>();
  const auto cap = [&h](const char* name, uint32_t caps) {
    const JsonObject c = h[name].to<JsonObject>();
    c["Free"] = heap_caps_get_free_size(caps); c["Min"] = heap_caps_get_minimum_free_size(caps);
    c["Block"] = heap_caps_get_largest_free_block(caps); c["Total"] = heap_caps_get_total_size(caps);
  };
  cap("Internal", MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  cap("Dma", MALLOC_CAP_DMA);
  cap("Psram", MALLOC_CAP_SPIRAM);
  static const char* const kTasks[] = {"cloud", "sync", "lan", "poll", "script", "modem", "wdt", "dns", "di", "loopTask", "tiT", "async_tcp", "eth_tcpip_task", "IDLE0", "IDLE1"};
  const JsonObject t = o["StackFree"].to<JsonObject>();
  for (const char* n : kTasks) {
    const TaskHandle_t th = xTaskGetHandle(n);
    if (th != nullptr) { t[n] = static_cast<uint32_t>(uxTaskGetStackHighWaterMark(th)); }
  }
  o["Tasks"] = static_cast<uint32_t>(uxTaskGetNumberOfTasks());
#else
  o["Sim"] = true;
#endif
}

#ifndef GW_SIM
/// Điều tra RAM theo nhóm kích thước: duyệt heap (heap_caps_walk) đếm khối đang dùng — callback chạy dưới khoá heap nên KHÔNG cấp phát / ghi log.
constexpr size_t kBuckets = 8;
constexpr std::array<size_t, kBuckets> kBucketMax = {64, 128, 256, 512, 1024, 2048, 4096, SIZE_MAX};
struct Hist { std::array<uint32_t, kBuckets> n{}; std::array<uint32_t, kBuckets> bytes{}; uint32_t freeBlocks = 0, freeBytes = 0, freeMax = 0; };
bool walkCb(walker_heap_into_t, walker_block_info_t b, void* user) {
  Hist* h = static_cast<Hist*>(user);
  if (!b.used) { h->freeBlocks++; h->freeBytes += static_cast<uint32_t>(b.size); if (b.size > h->freeMax) { h->freeMax = static_cast<uint32_t>(b.size); } return true; }
  size_t i = 0; while (i + 1 < kBuckets && b.size > kBucketMax[i]) { i++; }
  h->n[i]++; h->bytes[i] += static_cast<uint32_t>(b.size);
  return true;
}
void histOf(JsonObject out, uint32_t caps) {
  static Hist h; h = Hist{};   // static: không nằm trên stack của task cloud
  heap_caps_walk(caps, walkCb, &h);
  const JsonArray a = out["Buckets"].to<JsonArray>();
  for (size_t i = 0; i < kBuckets; i++) {
    const JsonObject o = a.add<JsonObject>();
    if (kBucketMax[i] == SIZE_MAX) { o["Max"] = ">4096"; } else { o["Max"] = kBucketMax[i]; }
    o["Count"] = h.n[i]; o["Bytes"] = h.bytes[i];
  }
  out["FreeBlocks"] = h.freeBlocks; out["FreeBytes"] = h.freeBytes; out["FreeMax"] = h.freeMax;
}
#endif

/// mem.detail: khối đang dùng theo nhóm kích thước (RAM trong / PSRAM) + kích thước cấu trúc cấu hình tăng theo số thiết bị.
void memDetail(JsonDocument& o) {
#ifndef GW_SIM
  histOf(o["Internal"].to<JsonObject>(), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  histOf(o["Psram"].to<JsonObject>(), MALLOC_CAP_SPIRAM);
#endif
  const JsonObject c = o["Config"].to<JsonObject>();
  c["SizeofField"] = sizeof(Field);
  uint32_t strBytes = 0, fields = 0;
  {
    const Lock l;
    fields = static_cast<uint32_t>(g_cfg.pack.size());
    for (const Field& f : g_cfg.pack) { strBytes += f.child.length() + f.field.length() + f.wire.length() + f.protocol.length(); }
    c["PackCapacity"] = static_cast<uint32_t>(g_cfg.pack.capacity());
    c["RawJsonBytes"] = static_cast<uint32_t>(g_raw.memoryUsage());
  }
  c["Fields"] = fields; c["FieldStringChars"] = strBytes;
  c["PackBytes"] = fields * static_cast<uint32_t>(sizeof(Field)) + strBytes;   // một bản sao (vector + chuỗi), chưa tính tiêu đề cấp phát
  engineMemStats(c);
}

/// Một lần gửi / nhận thô trên RS485 (mọi giao thức: Modbus, DL/T645…).
/// Khung Modbus GHI (FC05/06/15/16/22/23) đổi trạng thái thiết bị hiện trường → cùng quy tắc ghi DO: CHỈ tại chỗ (cửa sổ BOOT đang mở ở board),
/// không cho admin gửi từ xa qua debug. RTU: mã hàm ở byte[1]; Modbus TCP: sau MBAP 7 byte → byte[7]. Đọc (FC01-04) và quét vẫn từ xa được.
bool isModbusWrite(const std::vector<uint8_t>& f, bool tcp) {
  const size_t i = tcp ? 7U : 1U;
  if (f.size() <= i) { return false; }
  const uint8_t fc = f.at(i);
  return fc == 5U || fc == 6U || fc == 15U || fc == 16U || fc == 22U || fc == 23U;
}

int serialOp(JsonObjectConst q, JsonDocument& o, String& resp) {
  std::vector<uint8_t> tx;
  if (!unhex(String(q["Hex"] | ""), tx) || tx.empty() || tx.size() > kMbFrameMax) { return fail(o, "bad_hex", 400, resp); }
  if (isModbusWrite(tx, false) && !apiWindowAtBoard()) { return fail(o, "press_boot", 403, resp); }   // ghi thiết bị: đứng tại board nhấn BOOT
  const int baud = q["Baud"] | 9600;
  if (baud < 1200 || baud > 115200) { return fail(o, "bad_baud", 400, resp); }
  const uint32_t waitMs = min<uint32_t>(q["WaitMs"] | kDbgWaitDefMs, kDbgWaitMaxMs);
  std::vector<uint8_t> rx(kDbgRxMax);
  size_t got = 0; const uint32_t t0 = millis();
  const MbErr e = rs485Raw(baud, String(q["Parity"] | "None"), Span<const uint8_t>(tx.data(), tx.size()), Span<uint8_t>(rx.data(), rx.size()), got, waitMs);
  if (e != MbErr::Ok) { return fail(o, mbErrCode(e), 409, resp); }
  o["Ok"] = true; o["Hex"] = hexOf(Span<const uint8_t>(rx.data(), got)); o["Ms"] = millis() - t0;
  serializeJson(o, resp); return 200;
}

/// Hỏi lần lượt các địa chỉ Modbus RTU (FC03/04, 1 thanh ghi): địa chỉ nào có byte trả về (kể cả mã lỗi) thì liệt kê.
int rtuScan(JsonObjectConst q, JsonDocument& o, String& resp) {
  const int from = q["From"] | 1, to = q["To"] | from, baud = q["Baud"] | 9600, fc = (q["Fc"] | 3) == 4 ? 4 : 3, addr = q["Addr"] | 0;
  if (from < 1 || to > 247 || to < from || to - from >= kDbgScanUnits || baud < 1200 || baud > 115200 || addr < 0 || addr > 0xFFFF) { return fail(o, "bad_range", 400, resp); }
  const String parity = q["Parity"] | "None";
  const JsonArray found = o["Found"].to<JsonArray>();
  for (int unit = from; unit <= to; unit++) {
    wdtFeedSelf();
    std::array<uint8_t, 8> tx = {static_cast<uint8_t>(unit), static_cast<uint8_t>(fc), static_cast<uint8_t>(addr >> 8), static_cast<uint8_t>(addr & 0xFF), 0, 1, 0, 0};
    const uint16_t c = crc16(Span<const uint8_t>(tx.data(), 6)); tx[6] = static_cast<uint8_t>(c & 0xFFU); tx[7] = static_cast<uint8_t>(c >> 8U);
    std::array<uint8_t, 16> rx{}; size_t got = 0;
    const MbErr e = rs485Raw(baud, parity, tx, rx, got, kDbgScanWaitMs);
    if (e != MbErr::Ok) { return fail(o, mbErrCode(e), 409, resp); }
    if (got > 0) { const JsonObject f = found.add<JsonObject>(); f["Unit"] = unit; f["Hex"] = hexOf(Span<const uint8_t>(rx.data(), got)); }
  }
  o["Ok"] = true; serializeJson(o, resp); return 200;
}

/// Gửi / nhận thô qua TCP tới một thiết bị trong mạng nội bộ (module RS485-Ethernet, PLC, trang web cấu hình…). Không có dữ liệu = thử nối.
int tcpOp(JsonObjectConst q, JsonDocument& o, String& resp) {
  const String host = q["Host"] | ""; const int port = q["Port"] | 502;
  if (!lanHost(host)) { return fail(o, "lan_only", 400, resp); }
  if (port < 1 || port > 65535) { return fail(o, "bad_port", 400, resp); }
  std::vector<uint8_t> tx;
  const String text = q["Text"] | "";
  if (text.length()) { tx.assign(text.c_str(), text.c_str() + text.length()); }
  else if (!unhex(String(q["Hex"] | ""), tx)) { return fail(o, "bad_hex", 400, resp); }
  if (isModbusWrite(tx, true) && !apiWindowAtBoard()) { return fail(o, "press_boot", 403, resp); }
  const uint32_t waitMs = min<uint32_t>(q["WaitMs"] | kDbgWaitDefMs, kDbgWaitMaxMs);
  const TcpBusLock b;   // cùng bus TCP với luồng đọc: không chen lệnh vào giữa giao dịch
  NetworkClient c;
  if (!c.connect(host.c_str(), static_cast<uint16_t>(port), kModbusTcpMs)) { return fail(o, "connect_failed", 409, resp); }
  c.setNoDelay(true);
  std::vector<uint8_t> rx;
  if (!tx.empty()) {
    if (c.write(tx.data(), tx.size()) != tx.size()) { c.stop(); return fail(o, "tx_failed", 409, resp); }
    const String find = q["Find"] | "";
    if (find.length()) {   // trang web của module dài hơn bộ đệm: chỉ cần biết có chuỗi này không
      String tail; size_t total = 0; bool hit = false; const uint32_t s0 = millis(); uint32_t seen = s0;
      while (!hit && millis() - s0 < waitMs && total < kDbgFindMax) {
        if (c.available()) { tail += static_cast<char>(c.read()); total++; seen = millis(); if (tail.length() > kDbgFindKeep) { tail.remove(0, 1); } hit = tail.indexOf(find) >= 0; continue; }
        if (total && millis() - seen >= kDbgTcpIdleMs) { break; }
        if (!c.connected()) { break; }
        delay(2);
      }
      c.stop();
      o["Ok"] = true; o["Found"] = hit; o["Total"] = total; serializeJson(o, resp); return 200;
    }
    rx.reserve(kDbgRxMax);
    const uint32_t t0 = millis(); uint32_t last = t0;
    while (millis() - t0 < waitMs && rx.size() < kDbgRxMax) {
      if (c.available()) { rx.push_back(static_cast<uint8_t>(c.read())); last = millis(); continue; }
      if (!rx.empty() && millis() - last >= kDbgTcpIdleMs) { break; }
      if (!c.connected()) { break; }
      delay(2);
    }
  }
  c.stop();
  String txt; txt.reserve(static_cast<unsigned>(rx.size()));
  for (const uint8_t v : rx) { txt += ((v >= 0x20U && v < 0x7FU) || v == '\n') ? static_cast<char>(v) : '.'; }
  o["Ok"] = true; o["Hex"] = hexOf(Span<const uint8_t>(rx.data(), rx.size())); o["Text"] = txt;
  serializeJson(o, resp); return 200;
}

/// Tìm thiết bị nghe một cổng TCP trong dải Prefix.From … Prefix.To.
int tcpScan(JsonObjectConst q, JsonDocument& o, String& resp) {
  const String prefix = q["Prefix"] | ""; const int from = q["From"] | 1, to = q["To"] | from, port = q["Port"] | 502;
  if (from < 1 || to > 254 || to < from || to - from >= kDbgScanHosts || port < 1 || port > 65535 || !lanHost(prefix + ".1")) { return fail(o, "bad_range", 400, resp); }
  const JsonArray open = o["Open"].to<JsonArray>();
  for (int i = from; i <= to; i++) {
    wdtFeedSelf();
    const String host = prefix + "." + String(i);
    NetworkClient c;
    if (c.connect(host.c_str(), static_cast<uint16_t>(port), kDbgTcpConnectMs)) { open.add(host); }
    c.stop();
  }
  o["Ok"] = true; serializeJson(o, resp); return 200;
}

#ifdef FW_DEV_PUBKEY2
}  // namespace
void devSetWifiOff(bool off);   // wifi.cpp
namespace {
/// Đo lịch chạy khi bắt tay TLS (điều tra 2026-12-13: cả hai lõi đứng 2,5–4 s mỗi lần bắt tay). Ba task nhẹ ngủ 1 tick rồi ghi khoảng cách lớn nhất giữa hai lần
/// chạy: pr0 (lõi 0, ưu tiên 20), pr1 (lõi 1, ưu tiên 20), pr2 (lõi 0, ưu tiên 2 như task di). Ưu tiên cao vẫn đứng = lõi bị chặn thật (cache flash tắt /
/// ngắt tắt); chỉ pr2 đứng = có task ưu tiên cao hơn chiếm CPU.
#ifndef GW_SIM
std::atomic<bool> s_prStop{false};
std::atomic<int> s_prAlive{0};
volatile uint32_t s_prGap[3] = {0, 0, 0};
void probeTask(void* arg) {
  const size_t i = reinterpret_cast<size_t>(arg);
  int64_t last = esp_timer_get_time();
  while (!s_prStop.load()) {
    vTaskDelay(1);
    const int64_t now = esp_timer_get_time();
    const uint32_t gap = static_cast<uint32_t>((now - last) / 1000);
    if (gap > s_prGap[i]) { s_prGap[i] = gap; }
    last = now;
  }
  s_prAlive--;
  vTaskDelete(nullptr);
}
void tlsProbe(JsonObjectConst r, JsonDocument& o) {
  s_prStop = false; s_prAlive = 3; for (auto& g : s_prGap) { g = 0; }
  xTaskCreatePinnedToCore(probeTask, "pr0", 2048, reinterpret_cast<void*>(0), 20, nullptr, 0);
  xTaskCreatePinnedToCore(probeTask, "pr1", 2048, reinterpret_cast<void*>(1), 20, nullptr, 1);
  xTaskCreatePinnedToCore(probeTask, "pr2", 2048, reinterpret_cast<void*>(2), 2, nullptr, 0);
  delay(100);
  for (auto& g : s_prGap) { g = 0; }
  const uint32_t t0 = millis();
  int st = 0; String body;
  if (r["Burn"] | false) {   // đối chứng: vòng CPU thuần ~1,5 s ở task này (không TLS) — ưu tiên 20 không được đứng
    const uint32_t until = millis() + 1500U; volatile uint32_t x = 0; while (millis() < until) { x = x + 1U; }
    st = 0;
  } else {
    st = httpsGetOnCloud(String(SERVER_API_URL) + String(r["Path"] | "/api/v1/mcu-firmware"), body);
  }
  const uint32_t ms = millis() - t0;
  s_prStop = true;
  for (int k = 0; k < 50 && s_prAlive.load() > 0; k++) { delay(10); }
  o["Ok"] = true; o["Ms"] = ms; o["Status"] = st; o["Err"] = httpsLastError();
  o["GapCore0Prio20"] = s_prGap[0]; o["GapCore1Prio20"] = s_prGap[1]; o["GapCore0Prio2"] = s_prGap[2];
}
#endif

/// Các lệnh mà bản dev có qua cáp USB (serialcfg.cpp) — qua internet cho quản trị, cùng điều kiện: chủ trạm bật debug. Kết quả AT / thăm dò nằm ở console.
/// true = đã xử lý (o đã điền).
bool devOp(const String& op, JsonObjectConst r, JsonDocument& o, String& resp, int& code) {
  if (op == "modem.at") { o["Ok"] = modemRaw(r["List"] | ""); }
  else if (op == "modem.status") { o["Ok"] = true; modemStatus(o["Modem"].to<JsonObject>()); }
  else if (op == "modem.run") { const String e = modemRun(r["Op2"] | ""); o["Ok"] = !e.length(); o["Err"] = e; }
  else if (op == "dev.wifi") { devSetWifiOff(r["Off"] | false); o["Ok"] = true; }
  else if (op == "dev.https") {
    String body; const int st = httpsGetOnCloud(String(SERVER_API_URL) + String(r["Path"] | "/api/v1/mcu-firmware"), body);
    o["Ok"] = st > 0; o["Status"] = st; o["Bytes"] = body.length(); o["Err"] = httpsLastError();
  }
  else if (op == "tls.probe") {
#ifndef GW_SIM
    tlsProbe(r, o);
#else
    o["Ok"] = false;
#endif
  }
  else if (op == "dev.probe") { cloudDevProbe(r["N"] | 0, r["Ms"] | 2000); o["Ok"] = true; }
  else if (op == "dev.otadry") { otaDryRun(); o["Ok"] = true; }
  else if (op == "do.set") {   // cùng liên động / chế độ an toàn như lệnh tay; ghi nhật ký. Đóng ngắt DO CHỈ khi cửa sổ BOOT mở tại board
    if (!apiWindowAtBoard()) { code = fail(o, "press_boot", 403, resp); return true; }
    const int ch = r["Ch"] | -1;
    if (ch < 0 || ch > 7) { code = fail(o, "bad_ch", 400, resp); return true; }
    const uint8_t cur = ioDo();
    const uint8_t want = (r["On"] | false) ? static_cast<uint8_t>(cur | (1U << ch)) : static_cast<uint8_t>(cur & ~(1U << ch));
    String why; const DoWhy w = doRequestMask(want, why);
    if (w != DoWhy::Ok) { o["Why"] = why; code = fail(o, doWhyCode(w), 409, resp); return true; }
    o["Ok"] = true; o["Do"] = ioDo();
  }
  else { return false; }
  serializeJson(o, resp); code = 200; return true;
}
#endif
}  // namespace

/// Cho health.cpp: cùng số liệu như op mem.detail (khối heap theo nhóm kích thước + kích thước cấu hình) để gửi kèm khi vượt ngưỡng.
void debugMemSnapshot(JsonObject out) {
  JsonDocument tmp;
  memDetail(tmp);
  out.set(tmp.as<JsonObjectConst>());
}

int debugRun(const String& body, String& resp) {
  JsonDocument q, o;
  if (deserializeJson(q, body)) { return fail(o, "bad_json", 400, resp); }
  const String op = q["Op"] | "";
  const uint32_t now = millis();
  if (s_lastUse == 0 || now - s_lastUse > kDbgSessionGapMs) { evLog("debug", String(q["By"] | "") == "owner" ? "Cài phần cứng từ webapp (chủ trạm yêu cầu)" : "Quản trị đang debug phần cứng từ xa (chủ trạm đã bật)", false); }
  s_lastUse = now != 0U ? now : 1U;
  if (op != "health.live" && String(q["By"] | "") != "owner") { healthLive(kHealthLiveMs / 1000U, 0); }   // admin đang xem: gửi sức khoẻ dày hơn một lúc
  logf("Debug từ xa: %s", op.c_str());
  wdtFeedSelf();
  const JsonObjectConst r = q.as<JsonObjectConst>();
  if (op == "serial") { return serialOp(r, o, resp); }
  if (op == "rtu.scan") { return rtuScan(r, o, resp); }
  if (op == "tcp") { return tcpOp(r, o, resp); }
  if (op == "tcp.scan") { return tcpScan(r, o, resp); }
#ifdef FW_DEV_PUBKEY2
  { int code = 0; if (devOp(op, r, o, resp, code)) { return code; } }
#endif
  if (op == "mem") { memInfo(o); }
  else if (op == "mem.detail") { memDetail(o); }
  else if (op == "health.live") {   // Sec = nhịp gửi (5..120 s, 0 = tắt), Hold = giữ bao lâu (s, mặc định 10 phút)
    const uint32_t sec = q["Sec"] | kHealthLiveMs / 1000U; const uint32_t hold = q["Hold"] | 0U;
    healthLive(sec, hold); o["Ok"] = true; o["Sec"] = sec; o["Hold"] = hold != 0U ? hold : kHealthLiveHoldMs / 1000U;
  }
  else if (op == "info") { info(o); }
  else if (op == "net.temp") { if (!netTempIp(String(r["Ip"] | ""), min<uint32_t>(r["Sec"] | 0U, kDbgTempIpMaxSec))) { return fail(o, "eth_is_uplink", 409, resp); } }
  else if (op == "modem.profile") { if (!modemProfile(r, o)) { return fail(o, "bad_profile", 400, resp); } }
  else if (op == "log") {
    deserializeJson(o["Events"].to<JsonVariant>(), evRecent(kDbgLogLines));
    deserializeJson(o["Errors"].to<JsonVariant>(), errRecent(kDbgLogLines));
  }
  else if (op == "console") { o["Console"] = conRecent(min<size_t>(r["Max"] | kDbgConsoleDef, kDbgConsoleMax)); }
  else if (op == "wifi.scan") { deserializeJson(o["Nets"].to<JsonVariant>(), wifiScanJson()); }
  else { return fail(o, "unknown_op", 400, resp); }
  o["Ok"] = true; serializeJson(o, resp); return 200;
}
