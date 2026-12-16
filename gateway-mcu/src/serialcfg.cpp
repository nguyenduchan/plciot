// Cài đặt Wi-Fi qua CÁP USB (cổng COM): PC giữ nguyên mạng, không phải nối vào hotspot của board.
// Giao thức: mỗi lệnh là MỘT dòng JSON kết thúc bằng '\n' gửi tới board; board trả MỘT dòng bắt đầu bằng "@@" rồi JSON (các dòng log khác không có "@@").
//   {"cmd":"info"}                              → @@{"Ok":true,"Version","Hw","Mac","Wifi":{…}}
//   {"cmd":"wifi.scan"}                         → @@{"Ok":true,"Nets":[{Ssid,Rssi,Open}]}
//   {"cmd":"wifi.status"}                       → @@{"Ok":true,"Wifi":{…}}
//   {"cmd":"wifi.set","Ssid":"..","Password":".."} → @@{"Ok":true,"Wifi":{…}}  hoặc  @@{"Ok":false,"Err":"wifi_auth_failed"}   (Ssid rỗng = quên mạng)
//   {"cmd":"api","Method":"PUT","Path":"/api/config","Body":{…}} → @@{"Ok":true,"Status":200,"Body":{…}}   MỌI cài đặt như PC admin tại board (cáp USB = có mặt tại board):
//        /api/config (thiết bị, field, RS485, DI/DO, cloud, tên) · /api/network (IP) · /api/wifi · /api/cloud (đăng ký / ghép) · /api/time · /api/offline (logic) ·
//        /api/script · /api/mobile · /api/admins · /api/write (ghi DO / thanh ghi) · /api/device · /api/run · /api/state, /api/events, /api/errors (xem). Body là JSON lồng nhau, tối đa 32 KB một dòng.
//   {"cmd":"net.status"}                       → @@{"Ok":true,"Route":"dw","Data":0}
//   {"cmd":"net.set","Route":"dwg"}             → @@{"Ok":true,"Route":..}  chọn đường nối cloud (d dây · w Wi-Fi · g 4G, thứ tự ưu tiên) — như tab 4G / mạng, không cần BOOT
// An toàn: cắm được cáp USB vào board = có quyền vật lý (nạp lại firmware cũng làm được), nên không cần đăng nhập. Mật khẩu không bao giờ được in ra log.
#include <Arduino.h>
#if !defined(GW_SIM) && ARDUINO_USB_MODE && ARDUINO_USB_CDC_ON_BOOT
#include <hal/usb_serial_jtag_ll.h>
#endif
#include "gw.h"
#include "consts.h"
#include <ArduinoJson.h>

void devSetWifiOff(bool off);

#ifndef GW_SIM
namespace {
String s_line;
size_t s_lineCap = 0;   // dung lượng đã giữ cho s_line: String += từng ký tự cấp lại bộ đệm mỗi 16 byte → dòng 260 KB (1000 field) chép lại hàng GB, task loop im > 8 s (wdt:loop, đo 2026-12-15)
void lineAppend(char c) {
  if (s_line.length() + 1U >= s_lineCap) {
    s_lineCap = s_lineCap < 1024U ? 1024U : s_lineCap * 2U;
    if (!s_line.reserve(static_cast<unsigned int>(s_lineCap))) { s_line = ""; s_lineCap = 0; return; }
  }
  s_line += c;
}
void lineClear() { s_line = ""; s_lineCap = 0; }

void reply(JsonDocument& d) {
  String s; serializeJson(d, s);
  Serial.print("@@"); Serial.println(s);
}

void handle(const String& line) {
  JsonDocument q, r;
  if (deserializeJson(q, line)) { r["Ok"] = false; r["Err"] = "bad_json"; reply(r); return; }
  String cmd = q["cmd"] | "";
  if (cmd == "info") {
    r["Ok"] = true; r["Version"] = FW_VERSION; r["Hw"] = idHw();
    { static const char* const kP[] = BOARD_PROTOCOLS; JsonArray pr = r["Protocols"].to<JsonArray>(); for (const char* p : kP) pr.add(p); }
    deserializeJson(r["Wifi"].to<JsonVariant>(), wifiStatusJson());
  } else if (cmd == "wifi.scan") {
    r["Ok"] = true; deserializeJson(r["Nets"].to<JsonVariant>(), wifiScanJson());
  } else if (cmd == "wifi.status") {
    r["Ok"] = true; deserializeJson(r["Wifi"].to<JsonVariant>(), wifiStatusJson());
  } else if (cmd == "wifi.set") {
    String ssid = q["Ssid"] | "", pass = q["Password"] | "", e;
    if (wifiConnect(ssid, pass, e)) { r["Ok"] = true; deserializeJson(r["Wifi"].to<JsonVariant>(), wifiStatusJson()); }
    else { r["Ok"] = false; r["Err"] = e; }
  } else if (cmd == "net.status") {        // {"cmd":"net.status"} → Route = thứ tự ưu tiên đang áp dụng (không có modem thì không có 'g'), Data 0/1/2
    r["Ok"] = true; r["Route"] = modemRoute(); r["Data"] = modemDataMode();
  } else if (cmd == "net.set") {           // {"cmd":"net.set","Route":"dwg"} chọn đường nối cloud: d dây · w Wi-Fi · g 4G, theo thứ tự ưu tiên ("g" = chỉ 4G, "w" = chỉ Wi-Fi). Không cần nhấn BOOT
    if (!q["Route"].is<const char*>()) { r["Ok"] = false; r["Err"] = "need_route"; }
    else {
      JsonDocument in; in["Route"] = q["Route"].as<const char*>();
      const String e = modemPut(in.as<JsonObjectConst>());   // chỉ đổi Route, giữ nguyên cài đặt modem còn lại
      r["Ok"] = !e.length(); if (e.length()) { r["Err"] = e; } else { r["Route"] = modemRoute(); r["Data"] = modemDataMode(); }
    }
  } else if (cmd == "api") {               // MỌI cài đặt qua USB: {"cmd":"api","Method":"PUT","Path":"/api/config","Body":{…}} → @@{"Ok":true,"Status":200,"Body":{…}}
    const String m = q["Method"] | "GET", p = q["Path"] | "";
    if (m != "GET" && m != "PUT" && m != "POST" && m != "DELETE") { r["Ok"] = false; r["Err"] = "bad_method"; reply(r); return; }
    String b;
    if (q["Body"].is<const char*>()) { b = q["Body"].as<const char*>(); } else if (!q["Body"].isNull()) { { b.reserve(static_cast<unsigned int>(measureJson(q["Body"])) + 16U); serializeJson(q["Body"], b); } }
    q.clear();   // giải phóng RAM của dòng lệnh dài trước khi chạy route
    String resp; const int st = apiUsb(m, p, b, resp);
    resp.trim();
    if (resp.length() && resp[0] != '{' && resp[0] != '[') { JsonDocument w; w.set(resp); String t; serializeJson(w, t); resp = t; }   // không phải JSON (hiếm): đóng gói thành chuỗi
    Serial.print("@@{\"Ok\":"); Serial.print(st < 300 ? "true" : "false"); Serial.print(",\"Status\":"); Serial.print(st);
    Serial.print(",\"Body\":"); Serial.print(resp.length() ? resp : String("null")); Serial.println("}");
    return;
#ifdef FW_DEV_PUBKEY2
  } else if (cmd == "modem.at") {        // bản dev: {"cmd":"modem.at","List":"<các lệnh AT, cách nhau bằng xuống dòng>"} → log "Modem: AT> …"
    r["Ok"] = modemRaw(q["List"] | "");
  } else if (cmd == "modem.status") {      // bản dev: trạng thái modem như tab 4G
    r["Ok"] = true; modemStatus(r["Modem"].to<JsonObject>());
  } else if (cmd == "modem.set") {         // bản dev: như PUT /api/m/modem
    const String e = modemPut(q.as<JsonObjectConst>());
    r["Ok"] = !e.length(); r["Err"] = e;
  } else if (cmd == "dev.boot") {          // bản dev: {"cmd":"dev.boot","Ms":200} = bấm BOOT; "Ms":11000 = giữ 10 giây (XOÁ cấu hình)
    const uint32_t ms = q["Ms"] | 200u;
    r["Ok"] = ms > 30 && ms <= 15000;
    if (r["Ok"].as<bool>()) { ioBootVirtual(ms); } else { r["Err"] = "bad_ms"; }
  } else if (cmd == "dev.wifi") {          // bản dev: {"cmd":"dev.wifi","Off":true} tắt Wi-Fi (giữ mật khẩu) để thử chỉ 4G
    devSetWifiOff(q["Off"] | false); r["Ok"] = true;
  } else if (cmd == "dev.https") {         // bản dev: {"cmd":"dev.https","Path":"/api/v1/mcu-firmware?ch=dev"}
    String resp; const int st = httpsGetOnCloud(String(SERVER_API_URL) + String(q["Path"] | "/api/v1/mcu-firmware"), resp);
    r["Ok"] = st > 0; r["Status"] = st; r["Bytes"] = resp.length(); r["Err"] = httpsLastError();
  } else if (cmd == "dev.probe") {         // bản dev: {"cmd":"dev.probe","N":60,"Ms":2000} gửi gói thử QoS 1, xem kết quả ở modem.status → Ack
    cloudDevProbe(q["N"] | 0, q["Ms"] | 2000); r["Ok"] = true;
  } else if (cmd == "dev.busy") {          // bản dev: {"cmd":"dev.busy","N":3,"RetryAfter":0} giả lập server bận N lần nối kế tiếp
    cloudDevBusy(q["N"] | 1, q["RetryAfter"] | 0); r["Ok"] = true;
  } else if (cmd == "dev.loss") {          // bản dev: {"cmd":"dev.loss","Tx":5,"Rx":5} cố ý làm mất % khung trên cầu 4G
    modemDevLoss(q["Tx"] | 0, q["Rx"] | 0); r["Ok"] = true;
  } else if (cmd == "dev.otaloss") {       // bản dev: {"cmd":"dev.otaloss","Pct":10} cố ý rơi 10% gói trả lời tải firmware
    otaDevLoss(q["Pct"] | 0); r["Ok"] = true;
  } else if (cmd == "dev.direct") {        // bản dev: {"cmd":"dev.direct","On":false} tắt đường thẳng tới VPS (như admin tắt) → board đi WSS qua Cloudflare
    { const Lock l; g_cfg.cloudDirect = q["On"] | true; }
    cloudRestart(); r["Ok"] = true;
  } else if (cmd == "dev.dns") {           // bản dev: {"cmd":"dev.dns","Fail":true} mọi tên coi như không phân giải được (IP vẫn nối) — thử "DNS hỏng"; {"Fail":false} gỡ
    netDevDnsFail(q["Fail"] | false); cloudRestart(); r["Ok"] = true;
  } else if (cmd == "dev.pintele") {        // bản dev: {"cmd":"dev.pintele","On":true} — server đổi nhịp lưu cũng không hạ nhịp gói giám sát (tới khi khởi động lại)
    cloudPinIdleTele(q["On"] | true); r["Ok"] = true;
  } else if (cmd == "dev.otadry") {
    otaDryRun(); r["Ok"] = true;
  } else if (cmd == "modem.run") {         // bản dev: {"cmd":"modem.run","Op":"apply|reset|info|restart"}
    const String e = modemRun(q["Op"] | "");
    r["Ok"] = !e.length(); r["Err"] = e;
#endif
  } else { r["Ok"] = false; r["Err"] = "unknown_cmd"; }
  reply(r);
}
}  // namespace

#if ARDUINO_USB_MODE && ARDUINO_USB_CDC_ON_BOOT
// HWCDC (Arduino-ESP32 3.3): begin() xoá cờ ngắt nhận mà không đọc FIFO — gói máy tính gửi lúc board đang khởi động nằm lại đó,
// không còn ngắt nào nữa, cổng từ chối (NAK) mọi gói sau: máy tính ghi bị timeout, board vẫn in log bình thường (tái hiện 2026-12-16).
// Đọc cạn FIFO là cổng nhận lại ngay.
void serialCfgUnstick() {
  uint8_t b[64];
  for (int k = 0; k < 4 && usb_serial_jtag_ll_rxfifo_data_available(); k++) { usb_serial_jtag_ll_read_rxfifo(b, sizeof b); }
}
namespace {
/// Lưới an toàn khi đang chạy: FIFO còn dữ liệu mà hàng đợi rỗng quá kUsbStuckMs = ngắt nhận đã lỡ → giải phóng (mất một gói, máy tính gửi lại).
void usbStuckCheck() {
  static uint32_t since = 0;
  if (Serial.available() || !usb_serial_jtag_ll_rxfifo_data_available()) { since = 0; return; }
  if (since == 0U) { since = millis() | 1U; return; }
  if (millis() - since >= kUsbStuckMs) { since = 0; serialCfgUnstick(); logf("USB: cổng nhận bị kẹt — đã giải phóng"); }
}
}  // namespace
#else
void serialCfgUnstick() {}
namespace { void usbStuckCheck() {} }  // namespace
#endif

void serialCfgLoop() {
  usbStuckCheck();
  for (size_t k = 0; k < kSerialCfgMaxBytes && Serial.available(); k++) {   // có giới hạn mỗi lượt: máy gửi dồn dập không giữ main
    char c = static_cast<char>(Serial.read());
    if (c == '\r') continue;
    if (c == '\n') { String l = std::move(s_line); lineClear(); l.trim(); if (l.length() && l[0] == '{') handle(l); continue; }
    // dòng thường tối đa 512 byte; riêng lệnh "api" (cấu hình lớn) tới kSerialApiLineMax. Quá dài: bỏ
    if (s_line.length() < kSerialCfgLineMax || (s_line.startsWith("{\"cmd\":\"api\"") && s_line.length() < kSerialApiLineMax)) { lineAppend(c); } else { lineClear(); }
  }
}
#else
void serialCfgLoop() {}
void serialCfgUnstick() {}
#endif
