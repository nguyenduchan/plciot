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
  if (!ip.fromString(host)) { return false; }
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

/// Một lần gửi / nhận thô trên RS485 (mọi giao thức: Modbus, DL/T645…).
int serialOp(JsonObjectConst q, JsonDocument& o, String& resp) {
  std::vector<uint8_t> tx;
  if (!unhex(String(q["Hex"] | ""), tx) || tx.empty() || tx.size() > kMbFrameMax) { return fail(o, "bad_hex", 400, resp); }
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
  const uint32_t waitMs = min<uint32_t>(q["WaitMs"] | kDbgWaitDefMs, kDbgWaitMaxMs);
  const BusLock b;   // cùng module với vòng đọc: không chen lệnh vào giữa giao dịch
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
  else if (op == "dev.probe") { cloudDevProbe(r["N"] | 0, r["Ms"] | 2000); o["Ok"] = true; }
  else if (op == "dev.otadry") { otaDryRun(); o["Ok"] = true; }
  else if (op == "do.set") {   // cùng liên động / chế độ an toàn như lệnh tay; ghi nhật ký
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

int debugRun(const String& body, String& resp) {
  JsonDocument q, o;
  if (deserializeJson(q, body)) { return fail(o, "bad_json", 400, resp); }
  const String op = q["Op"] | "";
  const uint32_t now = millis();
  if (s_lastUse == 0 || now - s_lastUse > kDbgSessionGapMs) { evLog("debug", String(q["By"] | "") == "owner" ? "Cài phần cứng từ webapp (chủ trạm yêu cầu)" : "Quản trị đang debug phần cứng từ xa (chủ trạm đã bật)", false); }
  s_lastUse = now != 0U ? now : 1U;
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
