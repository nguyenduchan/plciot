// Cấu hình IP của board. Mặc định TỰ ĐỘNG: vào LAN nào cũng được (DHCP); cắm thẳng module Ethernet (không ai cấp IP) thì dùng
// NET_AUTO_IP. Vẫn đặt được IP tĩnh / DHCP thuần. Lưu NVS riêng (không nằm trong ApiConfig) để admin đẩy cấu hình thiết bị không làm đổi IP.
#include "gw.h"
#include "consts.h"
#include <ETH.h>
#ifndef GW_SIM
#include <WiFi.h>
#include <esp_netif.h>
#include <lwip/dns.h>
#endif

namespace {
uint32_t s_tempStart = 0, s_tempMs = 0;   // đang dùng IP tạm (netTempIp)
bool s_autoFallback = false;            // chế độ tự động đang dùng NET_AUTO_IP (chỉ main đổi)
uint32_t s_dhcpSince = 0;               // mốc bắt đầu chờ DHCP (0 = chưa cắm cáp)
volatile uint32_t s_tcpOkAt = 0;        // lần cuối thiết bị Modbus TCP trả lời

#ifndef GW_SIM
/// Đổi địa chỉ / bật DHCP trên Ethernet có thể XOÁ DNS chung của lwIP (DNS Wi-Fi đã cấp) → board mất phân giải tên (không tải được cấu
/// hình / firmware). Mỗi giây: còn DNS thì nhớ lại; mất mà Wi-Fi đang nối thì đặt lại DNS đã nhớ, chưa từng có thì hỏi router Wi-Fi.
void dnsHeal() {
  static uint32_t s_good = 0;
  const ip_addr_t* const cur = dns_getserver(0);
  const uint32_t now = cur != nullptr ? ip_addr_get_ip4_u32(cur) : 0U;
  if (now != 0U) { s_good = now; return; }
  if (WiFi.status() != WL_CONNECTED) { return; }
  esp_netif_t* const h = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
  if (h == nullptr) { return; }
  esp_netif_dns_info_t d{};
  d.ip.type = ESP_IPADDR_TYPE_V4;
  d.ip.u_addr.ip4.addr = s_good != 0U ? s_good : static_cast<uint32_t>(WiFi.gatewayIP());
  if (esp_netif_set_dns_info(h, ESP_NETIF_DNS_MAIN, &d) == ESP_OK) { logf("DNS bị xoá khi đổi mạng dây — đặt lại %s", IPAddress(d.ip.u_addr.ip4.addr).toString().c_str()); }
}
#endif

bool parseIp(const String& s, IPAddress& out) {
  IPAddress ip;   // fromString kiểm từng octet 0–255, đủ 4 phần, không ký tự thừa (thay sscanf không báo lỗi chuyển đổi)
  if (!ip.fromString(s.c_str())) { return false; }
  out = ip;
  return true;
}
}  // namespace

NetCfg netLoad() {
  NetCfg n;
  const String mode = secretGet("net_mode");
  n.autoIp = mode != "dhcp" && mode != "static";   // chưa đặt gì = tự động
  n.dhcp = n.autoIp || mode == "dhcp";
  n.ip = secretGet("net_ip"); n.mask = secretGet("net_mask"); n.gw = secretGet("net_gw"); n.dns = secretGet("net_dns");
  if (!n.ip.length()) { n.ip = NET_DEFAULT_IP; }
  if (!n.mask.length()) { n.mask = NET_DEFAULT_MASK; }
  if (!n.gw.length()) { n.gw = NET_DEFAULT_GW; }
  if (!n.dns.length()) { n.dns = NET_DEFAULT_DNS; }
  return n;
}

String netValidate(const NetCfg& n) {
  if (n.dhcp) { return ""; }
  IPAddress ip, m, g, d;
  if (!parseIp(n.ip, ip) || ip == IPAddress(0, 0, 0, 0)) { return "Địa chỉ IP không hợp lệ."; }
  if (!parseIp(n.mask, m)) { return "Subnet mask không hợp lệ."; }
  const uint32_t mv = (static_cast<uint32_t>(m[0]) << 24) | (m[1] << 16) | (m[2] << 8) | m[3];
  if (mv == 0 || ((~mv + 1u) & ~mv) != 0u) { return "Subnet mask phải liền bit (vd. 255.255.255.0)."; }
  if (n.gw.length() && !parseIp(n.gw, g)) { return "Gateway không hợp lệ."; }
  if (n.dns.length() && !parseIp(n.dns, d)) { return "DNS không hợp lệ."; }
  if (n.gw.length()) {
    for (int i = 0; i < 4; i++) { if ((ip[i] & m[i]) != (g[i] & m[i])) { return "Gateway phải cùng mạng con với IP của board."; } }
  }
  return "";
}

void netSave(const NetCfg& n) {
  secretSet("net_mode", n.autoIp ? "auto" : n.dhcp ? "dhcp" : "static");
  secretSet("net_ip", n.ip); secretSet("net_mask", n.mask); secretSet("net_gw", n.gw); secretSet("net_dns", n.dns);
}

void netReset() { NetCfg d; d.dhcp = true; d.autoIp = true; d.ip = NET_DEFAULT_IP; d.mask = NET_DEFAULT_MASK; d.gw = NET_DEFAULT_GW; d.dns = NET_DEFAULT_DNS; netSave(d); }

void netApply() {
  const NetCfg n = netLoad();
  if (n.dhcp) {
#ifndef GW_SIM
    ETH.config();   // (đổi lúc đang chạy) bỏ địa chỉ tĩnh, xin DHCP lại
#endif
    s_autoFallback = false; s_dhcpSince = 0;
    logf("Mạng: %s", n.autoIp ? "tự động (DHCP, không có thì " NET_AUTO_IP ")" : "DHCP");
    return;
  }
  IPAddress ip, m, g, d;
  parseIp(n.ip, ip); parseIp(n.mask, m);
  if (!parseIp(n.gw, g)) { g = IPAddress(0, 0, 0, 0); }
  const bool autoDns = netDnsAuto();
  if (autoDns || !parseIp(n.dns, d)) { d = g;   // DNS tự động: tạm dùng router; wifiLoop đổi sang DNS DHCP của Wi-Fi khi có
  }
  ETH.config(ip, g, m, d);
  logf("Mạng: IP tĩnh %s/%s, gateway %s, DNS %s", n.ip.c_str(), n.mask.c_str(), n.gw.c_str(), autoDns ? "tự động (theo mạng)" : n.dns.c_str());
}

bool netIsDhcp() { return netLoad().dhcp && !s_autoFallback; }
void netTcpAlive() { s_tcpOkAt = millis(); }

bool netTempIp(const String& addr, uint32_t sec) {
  if (sec == 0U) { if (s_tempMs != 0U) { s_tempMs = 0; ETH.config(); netApply(); } return true; }
  if (!s_autoFallback && s_tempMs == 0U) { return false; }   // chỉ khi board cắm thẳng module (không router): đổi IP không cắt đường ra mạng
  IPAddress ip;
  if (!parseIp(addr, ip)) { return false; }
  s_tempStart = millis(); s_tempMs = sec * 1000U;
#ifndef GW_SIM
  ETH.config(ip, IPAddress(0, 0, 0, 0), IPAddress(255, 255, 255, 0));
#endif
  logf("Mạng: đổi tạm IP Ethernet sang %s trong %u giây", addr.c_str(), static_cast<unsigned>(sec));
  return true;
}

void netLoop() {
#ifndef GW_SIM
  if (s_tempMs != 0U) {
    if (millis() - s_tempStart >= s_tempMs) { s_tempMs = 0; s_autoFallback = false; ETH.config(); netApply(); }
    return;
  }
  static uint32_t s_checked = 0;
  if (millis() - s_checked < 1000) { return; }
  s_checked = millis();
  dnsHeal();
  const String mode = secretGet("net_mode");
  if (mode == "dhcp" || mode == "static") { s_autoFallback = false; return; }
  if (!ETH.linkUp()) {   // rút cáp: lần cắm sau (mạng khác) xin DHCP lại từ đầu
    s_dhcpSince = 0;
    if (s_autoFallback) { s_autoFallback = false; ETH.config(); }
    return;
  }
  if (s_autoFallback) {
    if (millis() - s_tcpOkAt < kNetDhcpRetryMs || millis() - s_dhcpSince < kNetDhcpRetryMs) { return; }
    s_autoFallback = false; s_dhcpSince = millis(); ETH.config();
    logf("Mạng: không thiết bị nào trả lời ở " NET_AUTO_IP " — xin DHCP lại");
    return;
  }
  if (ETH.localIP() != IPAddress(0, 0, 0, 0)) { s_dhcpSince = 0; return; }
  if (!s_dhcpSince) { s_dhcpSince = millis(); return; }
  if (millis() - s_dhcpSince < kNetDhcpWaitMs) { return; }
  IPAddress ip; parseIp(NET_AUTO_IP, ip);
  ETH.config(ip, IPAddress(0, 0, 0, 0), IPAddress(255, 255, 255, 0));
  s_autoFallback = true; s_dhcpSince = millis();
  logf("Mạng: không có DHCP — dùng địa chỉ riêng " NET_AUTO_IP "/24 (đặt module Ethernet trong dải này)");
#endif
}

namespace {
[[maybe_unused]] bool wifiUp() {
#ifndef GW_SIM
  return WiFi.status() == WL_CONNECTED && WiFi.localIP() != IPAddress(0, 0, 0, 0);
#else
  return false;
#endif
}
bool sameNet(const IPAddress& a, const IPAddress& b, const IPAddress& mask) { for (int i = 0; i < 4; i++) { if ((a[i] & mask[i]) != (b[i] & mask[i])) { return false; } } return true; }
}  // namespace

/// Ethernet chỉ tính là "có mạng" khi dây đã cắm (link lên): IP tĩnh vẫn được gán dù rút dây, nên không tin ETH.localIP() một mình.
bool netEthUp();
namespace {
bool ethUp() {
#ifdef GW_SIM
  return ETH.localIP() != IPAddress(0, 0, 0, 0);
#else
  return ETH.linkUp() && ETH.localIP() != IPAddress(0, 0, 0, 0);
#endif
}
}  // namespace

IPAddress netIp() {
  IPAddress e = ETH.localIP();
  if (ethUp()) { return e; }
#ifndef GW_SIM
  if (wifiUp()) return WiFi.localIP();
  if (WiFi.getMode() & WIFI_AP) return WiFi.softAPIP();   // hotspot cài đặt (không dây, chưa Wi-Fi): API vẫn mở ở 192.168.4.1
#endif
  return IPAddress(0, 0, 0, 0);   // dây rút và chưa có Wi-Fi: chưa có mạng
}
bool netEthUp() { return ethUp(); }
bool netWifiUp() { return wifiUp(); }
/// Kết nối trực tiếp của hệ điều hành (MQTT / HTTPS) đi theo đường mặc định: đặt theo thứ tự ưu tiên người cài đặt chọn. Chỉ đặt khi đường đó đang có mạng.
void netPreferChannel(char ch) {
#ifndef GW_SIM
  static char s_cur = 0;
  if (ch == s_cur) { return; }
  if (ch == 'd' && ethUp()) { ETH.setDefault(); s_cur = ch; logf("Mạng: đường mặc định = dây"); }
  else if (ch == 'w' && wifiUp()) { WiFi.STA.setDefault(); s_cur = ch; logf("Mạng: đường mặc định = Wi-Fi"); }
#else
  (void)ch;
#endif
}
bool netUp() { return netIp() != IPAddress(0, 0, 0, 0); }
bool netUplink() {
#ifndef GW_SIM
  return ethUp() || wifiUp();
#else
  return ethUp();
#endif
}
void netLan(String& wifi, String& eth) {
  eth = ethUp() ? ETH.localIP().toString() : String("");
#ifndef GW_SIM
  wifi = wifiUp() ? WiFi.localIP().toString() : String("");
#else
  wifi = "";
#endif
}
bool netApClient(const IPAddress& peer) {
#ifndef GW_SIM
  return (WiFi.getMode() & WIFI_AP) && sameNet(peer, WiFi.softAPIP(), IPAddress(255, 255, 255, 0));
#else
  (void)peer; return false;
#endif
}
IPAddress netIpFor(const IPAddress& peer) {
#ifndef GW_SIM
  if ((WiFi.getMode() & WIFI_AP) && sameNet(peer, WiFi.softAPIP(), IPAddress(255, 255, 255, 0))) return WiFi.softAPIP();
#endif
  if (ethUp() && sameNet(peer, ETH.localIP(), ETH.subnetMask())) { return ETH.localIP();   // gói đến từ dây thì trả IP dây
  }
#ifndef GW_SIM
  if (wifiUp() && sameNet(peer, WiFi.localIP(), WiFi.subnetMask())) return WiFi.localIP();
#endif
  return netIp();
}
String netMaskFor(const IPAddress& peer) {
#ifndef GW_SIM
  if ((WiFi.getMode() & WIFI_AP) && sameNet(peer, WiFi.softAPIP(), IPAddress(255, 255, 255, 0))) return "255.255.255.0";
#endif
  if (ethUp() && sameNet(peer, ETH.localIP(), ETH.subnetMask())) { return netMask(); }
#ifndef GW_SIM
  if (wifiUp() && sameNet(peer, WiFi.localIP(), WiFi.subnetMask())) return WiFi.subnetMask().toString();
#endif
  return netMask();
}

String netMask() { const NetCfg n = netLoad(); return n.dhcp ? ETH.subnetMask().toString() : n.mask; }   // tự động + NET_AUTO_IP: subnetMask đã đúng

/// DNS của Ethernet IP tĩnh là "tự động": người dùng không đặt, hoặc còn giá trị mặc định cũ là DNS công cộng (8.8.8.8 / 1.1.1.1 —
/// firmware trước tự điền; mạng công ty chặn DNS ngoài nên không dùng nữa). Board chỉ nói chuyện với plc.dieukhientudong.net qua DNS của mạng.
bool netDnsAuto() {
  String d = secretGet("net_dns"); d.trim();
  return !d.length() || d == "8.8.8.8" || d == "8.8.4.4" || d == "1.1.1.1" || d == "1.0.0.1";
}

/// Đường ra Internet ưu tiên khi có cả dây và Wi-Fi (wifi.cpp): "auto" (mặc định — Wi-Fi, chỉ lên dây khi thử qua dây ra được Internet) | "wifi" | "eth".
String netPref() { const String p = secretGet("net_pref"); return p == "wifi" || p == "eth" ? p : String("auto"); }
