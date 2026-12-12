// Cài đặt Wi-Fi qua CÁP USB (cổng COM): PC giữ nguyên mạng, không phải nối vào hotspot của board.
// Giao thức: mỗi lệnh là MỘT dòng JSON kết thúc bằng '\n' gửi tới board; board trả MỘT dòng bắt đầu bằng "@@" rồi JSON (các dòng log khác không có "@@").
//   {"cmd":"info"}                              → @@{"Ok":true,"Version","Hw","Mac","Wifi":{…}}
//   {"cmd":"wifi.scan"}                         → @@{"Ok":true,"Nets":[{Ssid,Rssi,Open}]}
//   {"cmd":"wifi.status"}                       → @@{"Ok":true,"Wifi":{…}}
//   {"cmd":"wifi.set","Ssid":"..","Password":".."} → @@{"Ok":true,"Wifi":{…}}  hoặc  @@{"Ok":false,"Err":"wifi_auth_failed"}   (Ssid rỗng = quên mạng)
// An toàn: cắm được cáp USB vào board = có quyền vật lý (nạp lại firmware cũng làm được), nên không cần đăng nhập. Mật khẩu không bao giờ được in ra log.
#include "gw.h"
#include "consts.h"
#include <ArduinoJson.h>

void devSetWifiOff(bool off);

#ifndef GW_SIM
namespace {
String s_line;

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
#ifdef FW_DEV_PUBKEY2
  } else if (cmd == "modem.at") {          // bản dev: {"cmd":"modem.at","List":"<các lệnh AT, cách nhau bằng xuống dòng>"} → log "Modem: AT> …"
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

void serialCfgLoop() {
  for (size_t k = 0; k < kSerialCfgMaxBytes && Serial.available(); k++) {   // có giới hạn mỗi lượt: máy gửi dồn dập không giữ main
    char c = static_cast<char>(Serial.read());
    if (c == '\r') continue;
    if (c == '\n') { String l = s_line; s_line = ""; l.trim(); if (l.length() && l[0] == '{') handle(l); continue; }
    if (s_line.length() < 512) s_line += c; else s_line = "";   // dòng quá dài: bỏ
  }
}
#else
void serialCfgLoop() {}
#endif
