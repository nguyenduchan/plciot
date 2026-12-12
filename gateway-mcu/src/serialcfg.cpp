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
#include <esp_mac.h>

void devSetWifiOff(bool off);

#ifndef GW_SIM
namespace {
String s_line;
#ifdef FW_DEV_PUBKEY2
String s_dc;                 // dev.link: deviceCode (bí mật, chỉ trong RAM)
#endif

/// MAC gốc của chip (eFuse) — không đổi theo giao diện mạng; dùng cho sổ xuất xưởng.
String chipMac() {
  uint8_t m[6] = {};
  if (esp_efuse_mac_get_default(m) != ESP_OK) { return ""; }
  char s[18];
  snprintf(s, sizeof s, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
  return s;
}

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
  } else if (cmd == "factory.info") {      // trạm xưởng: khoá công khai + chữ ký "factory|<nonce>" chứng minh board giữ khoá riêng
    const String nonce = q["Nonce"] | "";
    if (nonce.length() < 8 || nonce.length() > 64) { r["Ok"] = false; r["Err"] = "bad_nonce"; }
    else {
      r["Ok"] = true; r["Hw"] = idHw(); r["PubKey"] = idPublicKey(); r["Sig"] = idSign("factory|" + nonce);
      r["Mac"] = chipMac(); r["Version"] = FW_VERSION; r["HasCert"] = factoryCertJson().length() > 0;
    }
  } else if (cmd == "factory.set") {       // trạm xưởng: ghi chứng chỉ (board chỉ nhận chứng chỉ của chính khoá mình)
    const String e = factoryCertSet(q["Cert"]);
    r["Ok"] = !e.length(); if (e.length()) { r["Err"] = e; }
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
  } else if (cmd == "dev.certdrop") {      // bản dev: xoá chứng chỉ trong NVS (thử lấy lại từ server)
    factoryCertDrop(); r["Ok"] = !factoryCertJson().length();
  } else if (cmd == "dev.certfetch") {     // bản dev: xin lại chứng chỉ đã ghi sổ trên server
    const String e = cloudFactoryCertFetch();
    r["Ok"] = !e.length(); if (e.length()) { r["Err"] = e; }
  } else if (cmd == "dev.newid") {         // bản dev: bỏ khoá danh tính đang lưu → khởi động lại suy từ eFuse (GIỮ Wi-Fi). Board thành máy mới.
    secretSet("gw_key", ""); factoryCertDrop(); r["Ok"] = true; reply(r); delay(200); ESP.restart();
  } else if (cmd == "dev.link") {          // bản dev: như "Lấy mã gắn tài khoản" trên /m — trả link cho chủ tài khoản duyệt
    String resp; const int st = httpsPostOnCloud("/api/v1/gateway/login/start", "{}", resp);
    JsonDocument j; deserializeJson(j, resp);
    r["Ok"] = st == 200; r["Status"] = st; s_dc = j["deviceCode"] | ""; r["VerifyUrl"] = String(j["verifyUrl"] | ""); r["ExpiresIn"] = j["expiresIn"] | 0;
  } else if (cmd == "dev.linkpoll") {      // bản dev: đã duyệt thì tự ký đăng ký
    String resp; const int st = httpsPostOnCloud("/api/v1/gateway/login/poll", "{\"deviceCode\":\"" + s_dc + "\"}", resp);
    JsonDocument j; deserializeJson(j, resp);
    const String status = j["status"] | "";
    r["Status"] = status.length() ? status : String(j["error"] | "") + " " + String(st);
    r["Ok"] = st == 200;
    if (st == 200 && status == "approved") {
      JsonDocument l; l["Token"] = String(j["token"] | ""); l["Uid"] = j["uid"] | 0LL; l["User"] = String(j["user"] | "");
      String lj, msg; serializeJson(l, lj); s_dc = "";
      r["Ok"] = cloudAction("register", "", lj, msg); r["Msg"] = msg;
    }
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
    if (s_line.length() < kSerialLineMax) s_line += c; else s_line = "";   // dòng quá dài: bỏ
  }
}
#else
void serialCfgLoop() {}
#endif
