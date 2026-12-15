// Wi-Fi của board (ESP32-S3-WROOM-1U): chế độ STATION chạy SONG SONG với Ethernet — Ethernet vẫn là đường chính (ưu tiên netif cao hơn),
// Wi-Fi để dự phòng / nơi không kéo được dây. Cấu hình qua LAN bằng GatewayApp (API /api/wifi*):
//   GET  /api/wifi/scan  → [{Ssid, Rssi, Open}]            (quét ~3 giây, bỏ trùng SSID giữ sóng mạnh nhất)
//   GET  /api/wifi       → {Saved, Connected, Ssid, Rssi, Ip}  (KHÔNG trả mật khẩu)
//   PUT  /api/wifi {Ssid, Password} → nối thử tối đa ~15 giây; thành công mới lưu NVS ("wifi_ssid"/"wifi_pass"); thất bại giữ cấu hình cũ
//   Ssid rỗng → quên mạng đã lưu.
//   Mất Wi-Fi thì firmware TỰ nối lại (wifi_rejoin.h), không dựa riêng vào auto-reconnect của thư viện; sự cố dài ghi vào nhật ký sự kiện.
#include "gw.h"

#ifdef GW_SIM
// Bản giả lập trên PC không có Wi-Fi.
void wifiBegin() {}
void wifiLoop() {}
bool wifiApOn() { return false; }
void wifiScanStart() {}
String wifiScanState() { return "{\"Scanning\":false,\"Age\":-1,\"Nets\":[]}"; }
String wifiConnectRequest(const String&, const String&) { return "wifi_unsupported"; }
String wifiJobJson() { return "{\"Busy\":false,\"Done\":false}"; }
String wifiScanJson() { return "[]"; }
String wifiStatusJson() { return "{\"Supported\":false,\"Saved\":\"\",\"Connected\":false}"; }
bool wifiConnect(const String&, const String&, String& err) { err = "wifi_unsupported"; return false; }
#else
#include <WiFi.h>
#include <ETH.h>
#include <esp_netif.h>
#include <Network.h>
#include <lwip/sockets.h>
#include <ArduinoJson.h>
#include <DNSServer.h>
#include <esp_wifi.h>
#include <atomic>
#include "wifi_rejoin.h"

namespace {
}

namespace {
/// Đường ra Internet QUA MỘT CỔNG CỤ THỂ có thông không: TCP tới CHÍNH máy chủ cloud (broker MQTTS của VPS — đúng địa chỉ trong cấu hình cloud),
/// socket GẮN địa chỉ nguồn của cổng đó (lwIP ESP-IDF định tuyến theo địa chỉ nguồn) → thử được dây mà KHÔNG phải đổi đường mặc định.
/// Gateway chỉ nói chuyện với máy chủ của hệ thống — không thăm dò máy chủ bên thứ ba. Chưa có cấu hình cloud: thử tới máy chủ API nạp sẵn (SERVER_API_URL).
bool reachableVia(const IPAddress& src) {
  // thử tới đúng máy chủ board nối: broker WSS (443 qua Cloudflare); chưa có địa chỉ WSS (vừa lên từ bản MQTTS) → broker MQTTS cũ
  const bool ws = g_cfg.cloudWsHost.length() > 0;
  String host = ws ? g_cfg.cloudWsHost : g_cfg.cloudHost;
  int port = ws ? g_cfg.cloudWsPort : g_cfg.cloudPort;
  // Chưa có địa chỉ broker (board vừa xoá cấu hình / chưa có chủ): thử tới máy chủ API nạp sẵn trong firmware (HTTPS 443). KHÔNG coi là "thông":
  // dây Ethernet cắm vào module RS485-ETH (không ra Internet) từng cướp đường mặc định của Wi-Fi → mọi HTTPS hỏng (sự cố 2026-12-13, ghép lại tài khoản).
  if (!host.length() || port <= 0) {
    host = String(SERVER_API_URL).substring(String("https://").length());
    port = 443;
  }
  IPAddress dst;
  if (!netResolve(host, dst, kReachResolveMs)) return false;   // có hạn: task lan không treo theo DNS
  int s = lwip_socket(AF_INET, SOCK_STREAM, 0);
  if (s < 0) return false;
  bool ok = false;
  sockaddr_in a = {}; a.sin_family = AF_INET; a.sin_addr.s_addr = static_cast<uint32_t>(src);
  if (lwip_bind(s, reinterpret_cast<sockaddr*>(&a), sizeof(a)) == 0) {
    lwip_fcntl(s, F_SETFL, lwip_fcntl(s, F_GETFL, 0) | O_NONBLOCK);
    sockaddr_in d = {}; d.sin_family = AF_INET; d.sin_port = htons(static_cast<uint16_t>(port)); d.sin_addr.s_addr = static_cast<uint32_t>(dst);
    if (lwip_connect(s, reinterpret_cast<sockaddr*>(&d), sizeof(d)) == 0) ok = true;
    else if (errno == EINPROGRESS) {
      fd_set w; FD_ZERO(&w); FD_SET(s, &w);
      timeval tv = {2, 500000};
      if (lwip_select(s + 1, nullptr, &w, nullptr, &tv) > 0) { int e = 0; socklen_t l = sizeof(e); lwip_getsockopt(s, SOL_SOCKET, SO_ERROR, &e, &l); ok = e == 0; }
    }
  }
  lwip_close(s);
  return ok;
}

std::atomic<int> s_reach{0};      // 0 rảnh · 1 đang thử · 2 ra được · 3 không ra được
uint32_t s_reachSrc = 0;
void reachTask(void*) {
  s_reach.store(reachableVia(IPAddress(s_reachSrc)) ? 2 : 3);
  vTaskDelete(nullptr);
}

void setDns(esp_netif_t* h, const IPAddress& a, const IPAddress& b) {
  esp_netif_dns_info_t d = {};
  d.ip.type = ESP_IPADDR_TYPE_V4; d.ip.u_addr.ip4.addr = static_cast<uint32_t>(a); esp_netif_set_dns_info(h, ESP_NETIF_DNS_MAIN, &d);
  d.ip.u_addr.ip4.addr = static_cast<uint32_t>(b); esp_netif_set_dns_info(h, ESP_NETIF_DNS_BACKUP, &d);
}
void setDefaultNetif(int which) {   // 1 = Ethernet, 2 = Wi-Fi
  esp_netif_t* h = esp_netif_get_handle_from_ifkey(which == 1 ? "ETH_DEF" : "WIFI_STA_DEF");
  if (!h) return;
  esp_netif_set_default_netif(h);
  // KHÔNG ép DNS công cộng (8.8.8.8 / 1.1.1.1): mạng công ty chặn DNS ra ngoài (sự cố 2026-11-27 — HTTPS tới plc.dieukhientudong.net lỗi
  // "getaddrinfo() returns 202", không cập nhật firmware được). Wi-Fi dùng đúng DNS DHCP cấp; Ethernet IP tĩnh dùng DNS đồng bộ ở ethDnsSync.
}

/// Ethernet IP TĨNH, DNS tự động (netDnsAuto): DNS = DNS DHCP của Wi-Fi (mạng thật cấp, vd. DNS nhà mạng / DNS nội bộ công ty), không có
/// Wi-Fi thì router Ethernet. Người dùng đặt DNS riêng (GatewayApp → Mạng) thì giữ nguyên. Gọi định kỳ: DHCP Wi-Fi gia hạn có thể đổi DNS.
void ethDnsSync() {
  if (netIsDhcp() || !netDnsAuto() || !ETH.linkUp()) return;
  esp_netif_t* h = esp_netif_get_handle_from_ifkey("ETH_DEF");
  if (!h) return;
  IPAddress z(0, 0, 0, 0), a = z, b = z;
  if (WiFi.status() == WL_CONNECTED) { a = WiFi.dnsIP(0); b = WiFi.dnsIP(1); }
  if (a == z) { a = ETH.gatewayIP(); b = z; }
  if (a == z) return;   // NET_AUTO_IP không có router, Wi-Fi chưa nối: chưa có DNS nào để đặt
  if (b == z || b == a) b = ETH.gatewayIP() != a ? ETH.gatewayIP() : z;
  static IPAddress s_a, s_b;
  if (a == s_a && b == s_b) return;
  s_a = a; s_b = b;
  setDns(h, a, b);
  logf("Ethernet: DNS theo mạng %s%s", a.toString().c_str(), b != z ? (", " + b.toString()).c_str() : "");
}
}  // namespace

static bool s_apOn = false;
static uint32_t s_bootAt = 0, s_okSince = 0;
static int s_pref = 0;                            // đường ra Internet đang chọn: 0 chưa chọn, 1 dây, 2 Wi-Fi
static std::atomic<bool> s_manual{false};         // người dùng đang quét / đổi mạng: không chen ngang bằng lần nối lại tự động
static std::atomic<uint8_t> s_reason{0};          // mã lý do rớt ĐẦU TIÊN của đợt mất Wi-Fi (task sự kiện ghi)
bool devWifiOff();
namespace { void staBegin(const String& ssid); }

bool devWifiOff() {
#ifdef FW_DEV_PUBKEY2
  return secretGet("dev_wifioff") == "1";
#else
  return false;
#endif
}
void devSetWifiOff(bool off) {
  secretSet("dev_wifioff", off ? "1" : "0");
  const String ssid = secretGet("wifi_ssid");
  if (off) { WiFi.disconnect(false, false); } else if (ssid.length()) { staBegin(ssid); }
}

void wifiBegin() {
  s_bootAt = millis();
  WiFi.mode(WIFI_STA);          // luôn bật radio để quét được kể cả khi chưa có mạng nào lưu
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);       // thông tin mạng nằm trong NVS của ta, không để lib ghi thêm vào flash
  // TẮT tiết kiệm điện Wi-Fi (mặc định modem sleep): gói tới bị giữ tới beacon kế (100–300 ms) → lệnh điều khiển lúc nhanh lúc chậm
  // (đo 2026-11-28: phần lớn ~50–70 ms nhưng có lần 144 / 374 ms). Board chạy nguồn công nghiệp, không dùng pin.
  WiFi.setSleep(false);
  WiFi.setHostname("plciot-gw");
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    const uint8_t r = info.wifi_sta_disconnected.reason;
    if (r != WIFI_REASON_ASSOC_LEAVE && !s_reason) s_reason = r;   // ASSOC_LEAVE = chính ta ngắt
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  String ssid = devWifiOff() ? String("") : secretGet("wifi_ssid");
  if (ssid.length()) {
    WiFi.begin(ssid.c_str(), secretGet("wifi_pass").c_str());
    logf("Wi-Fi: đang nối \"%s\" (đã lưu)", ssid.c_str());
  } else logf("Wi-Fi: chưa cấu hình mạng nào (quét/nối bằng GatewayApp → Wi-Fi…)");
}

// ---- Hotspot cài đặt "PLCIOT-xxxx" (mở, IP 192.168.4.1), phát khi:
//   (a) không dây Ethernet và chưa nối được Wi-Fi nào → PC/điện thoại nối vào cài Wi-Fi bằng GatewayApp;
//   (b) ĐANG LẮP ĐẶT: cửa sổ cài đặt 10 phút (BOOT / chưa có chủ / mở từ webapp) hoặc còn KTV đăng nhập (mobileApWanted) — kỹ thuật viên KHÔNG cần biết IP của board
//       (DHCP), chỉ bắt Wi-Fi này: DNS trả mọi tên về 192.168.4.1 (captive portal) → điện thoại tự bật trang dẫn sang https://192.168.4.1/m.
// Mất điện có lại KHÔNG phát (b) trừ board chưa có chủ (apiUnclaimed): phải nhấn BOOT tại chỗ hoặc chủ trạm mở từ webapp. Board vẫn giữ Wi-Fi/dây đang dùng (AP+STA).
// Mạng mở nhưng API vẫn cần khoá PC đã ghép hoặc cửa sổ BOOT (KTV) — như mạng LAN.
static DNSServer s_dns;
bool wifiApOn() { return s_apOn; }

static String apName() { String m = WiFi.macAddress(); m.replace(":", ""); return "PLCIOT-" + m.substring(m.length() - 4); }

namespace {
/// Nối THẬT: thư viện có thể còn báo WL_CONNECTED sau một số kiểu rớt (AUTH_EXPIRE) → hỏi thêm driver và địa chỉ IP.
bool staReady() {
  wifi_ap_record_t ap = {};
  return WiFi.status() == WL_CONNECTED && esp_wifi_sta_get_ap_info(&ap) == ESP_OK && WiFi.localIP() != IPAddress(0, 0, 0, 0);
}
String reasonText() {
  const uint8_t r = s_reason;
  return r ? "mã " + String(r) + " " + WiFi.STA.disconnectReasonName(static_cast<wifi_err_reason_t>(r)) : String("không rõ mã");
}
void staBegin(const String& ssid) { WiFi.begin(ssid.c_str(), secretGet("wifi_pass").c_str()); }
/// Tắt hẳn khối radio rồi bật lại (gỡ trạng thái kẹt của driver) mà KHÔNG khởi động lại board — DO và logic không bị ảnh hưởng.
void radioRestart(const String& ssid) {
  if (s_apOn) { s_dns.stop(); s_apOn = false; }   // wifiLoop tự phát lại hotspot nếu vẫn cần
  WiFi.disconnect(true, false);
  WiFi.mode(WIFI_OFF);
  delay(200);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  s_pref = 0;                                     // netif Wi-Fi tạo lại: chọn lại đường mặc định
  staBegin(ssid);
}
/// Mỗi giây: theo dõi Wi-Fi đã lưu, tự nối lại khi cần và ghi nhật ký (lý do rớt, thời gian mất).
void rejoinTick(uint32_t now) {
  static WifiRejoin s_rj;
  static bool s_wasUp = false, s_reported = false;
  static uint32_t s_downAt = 0;
  if (s_manual) { s_rj.reset(); s_wasUp = false; s_reported = false; s_downAt = 0; s_reason = 0; return; }
  const String ssid = devWifiOff() ? String("") : secretGet("wifi_ssid");
  const bool up = staReady();
  if (up && !s_wasUp) {
    if (s_reported) evLog("wifi_up", "Wi-Fi nối lại sau " + String((now - s_downAt) / 1000) + " s (" + reasonText() + ", tự thử " + String(s_rj.attempts()) + " lần)");
    s_reported = false; s_downAt = 0; s_reason = 0;
  }
  if (!up && s_wasUp) { logf("Wi-Fi: mất kết nối (%s)", reasonText().c_str()); }
  s_wasUp = up;
  if (!up && ssid.length() && !s_downAt) { s_downAt = now ? now : 1; }

  WifiRejoinIn in;
  in.now = now;
  in.saved = ssid.length() > 0;
  in.staUp = up;
  // Chỉ coi là "Wi-Fi hỏng" khi Wi-Fi nằm trong thứ tự đường nối cloud. Đường chọn riêng 4G ("g") thì cloud mất không do Wi-Fi: ngắt Wi-Fi
  // lúc đó làm mất luôn đường LAN (đọc Modbus TCP) — đo 2026-12-14: chu kỳ đọc 0,8 s → 2,7 s, cloud 4G chưa hồi mà Wi-Fi bị ngắt.
  const String route = modemRoute();
  const bool wifiCarriesCloud = route.length() == 0U || route.indexOf('w') >= 0;
  in.cloudStale = wifiCarriesCloud && s_pref == 2 && cloudWanted() && !cloudLinkOk();
  in.techBusy = mobileApWanted() || (s_apOn && WiFi.softAPgetStationNum() > 0);
  in.canReboot = !in.techBusy && !netEthUp() && !cloudLinkOk() && !leaseActive() && ioDo() == 0 && !sysRebootPending();
  const WifiAct act = s_rj.tick(in);
  if (act == WifiAct::None) return;
  if (!up && !s_reported) { s_reported = true; evLog("wifi_down", "Wi-Fi \"" + ssid + "\" mất kết nối (" + reasonText() + ") — board tự nối lại"); }
  if (act == WifiAct::Reboot) {
    evLog("wifi_reboot", "Mất Wi-Fi quá lâu, mọi DO đang tắt — khởi động lại board một lần");
    sysReboot("mất Wi-Fi quá lâu", kWifiRebootDelayMs);
  } else if (act == WifiAct::RestartRadio) {
    logf("Wi-Fi: khởi động lại radio rồi nối \"%s\" (lần %u)", ssid.c_str(), static_cast<unsigned>(s_rj.attempts()));
    radioRestart(ssid);
  } else {
    if (up) evLog("wifi_stale", "Wi-Fi báo đã nối nhưng mất cloud quá lâu — nối lại Wi-Fi");
    else logf("Wi-Fi: nối lại \"%s\" (lần %u)", ssid.c_str(), static_cast<unsigned>(s_rj.attempts()));
    WiFi.disconnect(false, false);
    staBegin(ssid);
  }
}
}  // namespace

namespace {   // ---- việc Wi-Fi chạy NỀN (quét / nối) cho trang cài đặt điện thoại
// Quét / nối làm radio rời kênh của hotspot cài đặt vài giây → điện thoại rớt khỏi hotspot và phản hồi HTTP đồng bộ bị mất (trang "không bấm được",
// 2026-12-13, tools/board-setup-probe.ps1). Nên API chỉ ĐẶT YÊU CẦU rồi trả ngay; wifiLoop (main) làm; trang hỏi lại kết quả, tự thử lại khi mất kết nối.
std::atomic<uint8_t> s_req{0};   // 1 = quét · 2 = nối
std::atomic<uint8_t> s_job{0};   // 0 rảnh · 1 đang quét · 2 đang nối
uint32_t s_jobT0 = 0;
String s_cSsid, s_cPass, s_oSsid, s_oPass;                  // yêu cầu nối + mạng đã lưu trước đó (để quay về nếu hỏng)
String s_scanJson = "[]"; uint32_t s_scanAt = 0;            // kết quả quét gần nhất
struct JobRes { bool done = false, ok = false; String op, ssid, err; };
JobRes s_res;
SemaphoreHandle_t s_jobMx = xSemaphoreCreateMutex();
struct JobLock {
  JobLock() { xSemaphoreTake(s_jobMx, portMAX_DELAY); }
  ~JobLock() { xSemaphoreGive(s_jobMx); }
  JobLock(const JobLock&) = delete; JobLock& operator=(const JobLock&) = delete; JobLock(JobLock&&) = delete; JobLock& operator=(JobLock&&) = delete;
};

/// Danh sách mạng từ kết quả quét n (đã quét xong): bỏ trùng SSID giữ sóng mạnh nhất, bỏ mạng ẩn.
String scanCollect(int n) {
  JsonDocument d; JsonArray arr = d.to<JsonArray>();
  if (n > 0) {
    for (int k = 0; k < n && k < 256; k++) {
      const uint8_t i = static_cast<uint8_t>(k);
      String s = WiFi.SSID(i);
      if (!s.length()) continue;
      bool dup = false;
      for (JsonObject o : arr) if (s == o["Ssid"].as<String>()) { dup = true; if (WiFi.RSSI(i) > o["Rssi"].as<int>()) o["Rssi"] = WiFi.RSSI(i); break; }
      if (dup) continue;
      JsonObject o = arr.add<JsonObject>();
      o["Ssid"] = s; o["Rssi"] = WiFi.RSSI(i); o["Open"] = WiFi.encryptionType(i) == WIFI_AUTH_OPEN;
    }
  }
  String out; serializeJson(d, out);
  logf("Wi-Fi: quét thấy %d mạng", static_cast<int>(arr.size()));
  return out;
}

void jobStep() {
  const uint8_t req = s_req.exchange(0);
  if (req != 0U && s_job.load() == 0U) {
    if (req == 1U) {
      s_manual = true; WiFi.scanDelete();
      if (WiFi.scanNetworks(true, true, false, kWifiScanChanMs) == WIFI_SCAN_FAILED) { s_manual = false; logf("Wi-Fi: không bắt đầu quét được"); return; }
      s_job = 1; s_jobT0 = millis();
    } else {
      String ssid, pass;
      { const JobLock l; ssid = s_cSsid; pass = s_cPass; }
      s_oSsid = secretGet("wifi_ssid"); s_oPass = secretGet("wifi_pass");
      s_manual = true; WiFi.disconnect(false, false); WiFi.begin(ssid.c_str(), pass.c_str());
      s_job = 2; s_jobT0 = millis();
    }
    return;
  }
  const uint8_t j = s_job.load();
  if (j == 1U) {
    const int n = WiFi.scanComplete();
    if (n == WIFI_SCAN_RUNNING && millis() - s_jobT0 < kWifiScanMaxMs) return;
    const String js = scanCollect(n);
    WiFi.scanDelete();
    { const JobLock l; s_scanJson = js; s_scanAt = millis() | 1U; }
    s_job = 0; s_manual = false;
  } else if (j == 2U) {
    const wl_status_t st = WiFi.status();
    const bool timeout = millis() - s_jobT0 >= kWifiConnectMs;
    if (st != WL_CONNECTED && st != WL_NO_SSID_AVAIL && st != WL_CONNECT_FAILED && !timeout) return;
    String ssid, pass;
    { const JobLock l; ssid = s_cSsid; pass = s_cPass; }
    if (st == WL_CONNECTED) {
      secretSet("wifi_ssid", ssid); secretSet("wifi_pass", pass);
      logf("Wi-Fi: đã nối \"%s\" — IP %s, sóng %d dBm", ssid.c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI());
      const JobLock l; s_res.done = true; s_res.ok = true; s_res.err = "";
    } else {
      const String err = st == WL_NO_SSID_AVAIL ? "wifi_not_found" : st == WL_CONNECT_FAILED ? "wifi_auth_failed" : "wifi_timeout";
      logf("Wi-Fi: nối \"%s\" thất bại (%s)", ssid.c_str(), err.c_str());
      WiFi.disconnect(false, false);
      if (s_oSsid.length()) WiFi.begin(s_oSsid.c_str(), s_oPass.c_str());   // quay về mạng đã lưu trước đó
      const JobLock l; s_res.done = true; s_res.ok = false; s_res.err = err;
    }
    s_job = 0; s_manual = false;
  }
}
}  // namespace

void wifiLoop() {
  jobStep();   // việc nền (quét / nối) chạy mỗi vòng, không chờ nhịp 1 giây bên dưới
  if (s_apOn) s_dns.processNextRequest();   // captive portal: trả lời DNS của máy nối hotspot (nhiều lần mỗi giây)
  static uint32_t last = 0;
  if (millis() - last < 1000) return;
  last = millis();
  rejoinTick(millis());
  bool eth = netEthUp(), sta = staReady();
  // CHỌN ĐƯỜNG RA INTERNET (netif mặc định) khi có cả Ethernet và Wi-Fi — cài "net_pref" (GatewayApp / PUT /api/network {Pref}):
  //   "wifi" = luôn Wi-Fi; "eth" = luôn dây; "auto" (mặc định) = Wi-Fi, CHỈ dùng dây khi đã THỬ QUA DÂY (socket gắn IP dây, không đổi đường)
  //   nối được máy chủ cloud. Dây cắm thẳng PC để cài đặt (không Internet) thì không bao giờ cướp đường của Wi-Fi; dây vào switch có Internet
  //   → tự lên dây (ổn định hơn). Dây đang dùng mà thử hỏng 3 lần liền → về Wi-Fi. Chỉ một cổng có mạng → dùng cổng đó.
  //   Sự cố 2026-11-27: Ethernet cắm PC được chọn làm đường chính (MQTT cũ vẫn đi Wi-Fi nên tưởng dây ổn) → DNS/HTTPS hỏng, mất webapp.
  static int s_fails = 0;
  static bool s_ethOk = false;
  static uint32_t s_probeAt = 0;
  uint32_t now = millis();
  int want;
  if (eth && sta) {
    String pref = netPref();
    if (pref == "wifi") want = 2;
    else if (pref == "eth") want = 1;
    else {
      // Thử Ethernet có ra Internet không chạy ở task riêng: DNS (≤ 3 s) + nối TCP (≤ 2,5 s) mỗi 30 s từng chặn task "lan" cả 2,5–5 s
      // (lệnh USB, HTTP, Modbus slave đứng theo) khi dây cắm thẳng vào module RS485-ETH / PC — đo trên board lúc OTA qua 4G.
      const int rs = s_reach.load();
      if (rs >= 2) {
        s_reach.store(0);
        const bool ok = rs == 2;
        if (ok) { s_fails = 0; if (!s_ethOk) { s_ethOk = true; logf("Ethernet ra được Internet — dùng dây làm đường chính"); } }
        else if (s_ethOk && ++s_fails >= 3) { s_ethOk = false; s_fails = 0; logf("Ethernet không còn ra Internet — chuyển về Wi-Fi"); }
        else if (!s_ethOk && s_pref != 2) logf("Ethernet không ra Internet (vd. cắm thẳng PC) — Internet đi Wi-Fi, dây chỉ dùng trong LAN");
      } else if (rs == 0 && (!s_probeAt || now - s_probeAt >= (s_ethOk ? 60000UL : 30000UL))) {
        s_probeAt = now ? now : 1;
        s_reachSrc = static_cast<uint32_t>(ETH.localIP());
        s_reach.store(1);
        if (xTaskCreatePinnedToCore(reachTask, "reach", kStackReach, nullptr, 1, nullptr, 0) != pdPASS) { s_reach.store(0); }
      }
      want = s_ethOk ? 1 : 2;
    }
  } else {
    want = eth ? 1 : (sta ? 2 : 0);
    if (!eth || !sta) { s_ethOk = false; s_fails = 0; s_probeAt = 0; }
  }
  static uint32_t s_dnsAt = 0;
  if (eth && (!s_dnsAt || now - s_dnsAt >= 5000)) { s_dnsAt = now; if (!s_dnsAt) s_dnsAt = 1; ethDnsSync(); }   // DNS Ethernet theo DNS của mạng (DHCP Wi-Fi gia hạn/đổi)
  if (want && want != s_pref) {
    setDefaultNetif(want);
    logf("Mạng chính: %s", want == 1 ? "Ethernet" : "Wi-Fi");
    if (s_pref) cloudRestart();   // đổi đường: nối MQTT lại để khỏi chờ timeout của socket cũ
    s_pref = want;
  }
  bool saved = secretGet("wifi_ssid").length() > 0;
  uint32_t grace = saved ? 30000 : 10000;   // mạng đã lưu cần thời gian nối; chưa lưu thì chờ ETH báo link
  bool tech = mobileApWanted();
  bool wantAp = tech || (!eth && !sta && millis() - s_bootAt > grace);
  if (wantAp) s_okSince = 0;
  if (wantAp && !s_apOn) {
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP(apName().c_str(), nullptr, 1, 0, 4);   // mở, tối đa 4 máy (đang nối Wi-Fi thì AP theo kênh của Wi-Fi đó)
    s_dns.setErrorReplyCode(DNSReplyCode::NoError);
    s_dns.start(53, "*", WiFi.softAPIP());              // captive portal: mọi tên miền → board
    s_apOn = true;
    if (tech) logf("Wi-Fi cài đặt cho kỹ thuật viên: nối \"%s\" (không mật khẩu) → điện thoại tự mở trang, hoặc https://%s/m", apName().c_str(), WiFi.softAPIP().toString().c_str());
    else logf("Hotspot cài đặt: nối Wi-Fi \"%s\" (không mật khẩu), mở GatewayApp → tìm thiết bị / IP %s", apName().c_str(), WiFi.softAPIP().toString().c_str());
  } else if (!wantAp && s_apOn) {
    if (!s_okSince) s_okSince = millis();
    if (millis() - s_okSince > 5000) {   // hết lắp đặt và đã có dây / Wi-Fi ổn định → tắt hotspot
      s_dns.stop();
      WiFi.softAPdisconnect(true);
      WiFi.mode(WIFI_STA);
      s_apOn = false; s_okSince = 0;
      logf("Hotspot cài đặt: đã tắt (%s)", eth ? "có Ethernet" : sta ? "có Wi-Fi" : "hết lắp đặt");
    }
  }
}

namespace {
struct ManualHold {   // giữ cờ "người dùng đang thao tác Wi-Fi" trong suốt phạm vi
  ManualHold() { s_manual = true; }
  ~ManualHold() { s_manual = false; }
  ManualHold(const ManualHold&) = delete; ManualHold& operator=(const ManualHold&) = delete; ManualHold(ManualHold&&) = delete; ManualHold& operator=(ManualHold&&) = delete;
};
}  // namespace

String wifiScanJson() {   // đồng bộ (GatewayApp qua LAN / debug / USB): không có hotspot cài đặt để làm rớt
  const ManualHold hold;
  wdtFeedSelf();
  const int n = WiFi.scanNetworks(false, true, false, kWifiScanChanMs);   // ~14 kênh × 300 ms ≈ 4 s
  wdtFeedSelf();
  const String out = scanCollect(n);
  WiFi.scanDelete();
  return out;
}

void wifiScanStart() { if (s_job.load() == 0U) s_req = 1; }

String wifiScanState() {
  const bool busy = s_job.load() == 1U || s_req.load() == 1U;
  const JobLock l;
  return String("{\"Scanning\":") + (busy ? "true" : "false") + ",\"Age\":" + (s_scanAt ? String((millis() - s_scanAt) / 1000U) : String("-1")) + ",\"Nets\":" + s_scanJson + "}";
}

String wifiConnectRequest(const String& ssid, const String& pass) {
  if (ssid.length() > 32) return "wifi_ssid_too_long";
  if (ssid.length() && pass.length() && (pass.length() < 8 || pass.length() > 63)) return "wifi_password_length";
  if (s_job.load() != 0U || s_req.load() != 0U) return "busy";
  { const JobLock l; s_cSsid = ssid; s_cPass = pass; s_res = JobRes(); s_res.op = "connect"; s_res.ssid = ssid; }
  s_req = 2;
  return "";
}

String wifiJobJson() {
  JsonDocument d;
  d["Busy"] = s_job.load() == 2U || s_req.load() == 2U;
  { const JobLock l; d["Op"] = s_res.op; d["Done"] = s_res.done; d["Ok"] = s_res.ok; d["Err"] = s_res.err; d["Ssid"] = s_res.ssid; }
  String out; serializeJson(d, out); return out;
}

String wifiStatusJson() {
  JsonDocument d;
  bool up = WiFi.status() == WL_CONNECTED;
  d["Supported"] = true; d["Saved"] = secretGet("wifi_ssid"); d["Connected"] = up;
  if (up) { d["Ssid"] = WiFi.SSID(); d["Rssi"] = WiFi.RSSI(); d["Ip"] = WiFi.localIP().toString(); }
  d["Mac"] = WiFi.macAddress();
  String out; serializeJson(d, out); return out;
}

bool wifiConnect(const String& ssid, const String& pass, String& err) {
  const ManualHold hold;
  if (!ssid.length()) {   // quên mạng đã lưu
    secretSet("wifi_ssid", ""); secretSet("wifi_pass", "");
    WiFi.disconnect(true, false);
    logf("Wi-Fi: đã quên mạng đã lưu");
    return true;
  }
  if (ssid.length() > 32) { err = "wifi_ssid_too_long"; return false; }
  if (pass.length() && (pass.length() < 8 || pass.length() > 63)) { err = "wifi_password_length"; return false; }
  String oldSsid = secretGet("wifi_ssid"), oldPass = secretGet("wifi_pass");
  WiFi.disconnect(false, false);
  WiFi.begin(ssid.c_str(), pass.c_str());
  uint32_t t0 = millis(); wl_status_t st = WL_IDLE_STATUS;
  while (millis() - t0 < kWifiConnectMs) {
    st = WiFi.status();
    if (st == WL_CONNECTED || st == WL_NO_SSID_AVAIL || st == WL_CONNECT_FAILED) break;
    wdtFeedSelf();
    delay(250);
  }
  if (st == WL_CONNECTED) {
    secretSet("wifi_ssid", ssid); secretSet("wifi_pass", pass);
    logf("Wi-Fi: đã nối \"%s\" — IP %s, sóng %d dBm", ssid.c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI());
    return true;
  }
  err = st == WL_NO_SSID_AVAIL ? "wifi_not_found" : st == WL_CONNECT_FAILED ? "wifi_auth_failed" : "wifi_timeout";
  logf("Wi-Fi: nối \"%s\" thất bại (%s)", ssid.c_str(), err.c_str());
  WiFi.disconnect(false, false);
  if (oldSsid.length()) WiFi.begin(oldSsid.c_str(), oldPass.c_str());   // quay về mạng đã lưu trước đó
  return false;
}
#endif
