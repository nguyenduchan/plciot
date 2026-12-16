// Phân giải tên CÓ HẠN GIỜ. getaddrinfo của lwIP chặn tới ~7 s cho MỖI máy chủ DNS (4 lần hỏi: 1+1+2+3 s), 2–3 máy chủ → 14–21 s:
// gọi thẳng trong task mạng là task đó "treo" quá hạn watchdog (và trước đây cả loop() đứng: API LAN, nút BOOT, LED, lệnh cloud).
// Ở đây phần chặn dồn vào task riêng "dns": người gọi xếp tên vào hàng rồi CHỜ CÓ HẠN (maxMs, vẫn báo sống cho watchdog của mình);
// hết hạn thì báo lỗi "dns_timeout", task "dns" vẫn hỏi tiếp và ghi kết quả vào bộ đệm cho lần sau. Kết quả đúng cũng nằm trong bộ đệm
// DNS của lwIP → getaddrinfo ngay sau đó (esp_http_client, NetworkClientSecure::connect(host)) trả tức thì, không chặn nữa.
#include "gw.h"
#ifndef GW_SIM
#include <lwip/netdb.h>
#include <lwip/sockets.h>
#endif

namespace {
struct Entry { IPAddress ip; uint32_t at = 0; bool ok = false; int code = 0; };
std::map<String, Entry> s_cache;
std::vector<String> s_queue;
String s_busy;                                   // tên task "dns" đang hỏi
SemaphoreHandle_t s_mx = nullptr;
TaskHandle_t s_task = nullptr;
struct DLock { DLock() { lockTake(s_mx, "dns"); } ~DLock() { xSemaphoreGiveRecursive(s_mx); }  DLock(const DLock&) = delete; DLock& operator=(const DLock&) = delete; DLock(DLock&&) = delete; DLock& operator=(DLock&&) = delete; };   // chỉ giữ vài µs
// lwIP: ≤ 7 s / máy chủ DNS × tối đa 3 máy chủ (CONFIG_LWIP_DNS_MAX_SERVERS) = 21 s. Task "dns" là nơi DUY NHẤT được phép chặn lâu hơn
// kMaxBlockMs — đó là phần chặn đã chuyển khỏi các task chính; quá hạn này mới là lwIP treo thật.

bool isIp(const String& h, IPAddress& ip) { return ip.fromString(h.c_str()); }

void task(void*) {
  wdtArm(WD_DNS, kDnsWdMs);
  for (;;) {
    wdtFeed(WD_DNS);
    String h;
    { const DLock l; if (!s_queue.empty()) { h = s_queue.front(); s_queue.erase(s_queue.begin()); s_busy = h; } }
    if (!h.length()) { ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000)); continue; }
    simHangPoint("dns");
    addrinfo hints = {}, *res = nullptr;
    hints.ai_family = AF_INET; hints.ai_socktype = SOCK_STREAM;
    const uint32_t t0 = millis();
    const int e = getaddrinfo(h.c_str(), nullptr, &hints, &res);
    Entry en; en.code = e;
    if (e == 0 && res && res->ai_addr) {
      const uint8_t* b = reinterpret_cast<const uint8_t*>(&(reinterpret_cast<const sockaddr_in*>(res->ai_addr)->sin_addr));
      en.ip = IPAddress(b[0], b[1], b[2], b[3]);
      en.ok = en.ip != IPAddress(0, 0, 0, 0);
    }
    if (res) { freeaddrinfo(res); }
    const uint32_t dt = millis() - t0;
    en.at = millis(); if (!en.at) { en.at = 1; }
    {
      const DLock l;
      if (s_cache.size() >= kDnsMaxEntries && !s_cache.count(h)) {   // đầy: bỏ mục cũ nhất (bộ đệm không phình mãi)
        auto old = s_cache.begin();
        for (auto it = s_cache.begin(); it != s_cache.end(); ++it) { if (it->second.at - old->second.at > 0x80000000UL) { old = it; } }
        s_cache.erase(old);
      }
      s_cache[h] = en;
      s_busy = "";
    }
    if (!en.ok) { logf("DNS: không phân giải được %s (mã %d, %u ms)", h.c_str(), e, static_cast<unsigned>(dt));
    } else if (dt > 3000) { logf("DNS: %s → %s chậm (%u ms)", h.c_str(), en.ip.toString().c_str(), static_cast<unsigned>(dt)); }
  }
}
}  // namespace

void netDnsBegin() {
  if (s_mx) { return; }
  s_mx = xSemaphoreCreateRecursiveMutex();
  xTaskCreatePinnedToCore(task, "dns", kStackDns, nullptr, 1, &s_task, 0);
}

static volatile bool s_devDnsFail = false;   // bản dev: giả lập DNS hỏng (chỉ đặt bằng lệnh USB dev.dns, mất khi khởi động lại)
void netDevDnsFail(bool on) { s_devDnsFail = on; }

bool netResolve(const String& host, IPAddress& ip, uint32_t maxMs, String* err) {
  if (!host.length()) { if (err) { *err = "dns_empty"; } return false; }
  if (isIp(host, ip)) { return true; }
  if (s_devDnsFail) { if (err) { *err = "dns_failed"; } return false; }
  if (!s_mx) { netDnsBegin(); }
  const uint32_t t0 = millis();
  bool asked = false;
  for (;;) {
    {
      const DLock l;
      const auto it = s_cache.find(host);
      const uint32_t now = millis();
      if (it != s_cache.end()) {
        const Entry& e = it->second;
        const uint32_t age = now - e.at;
        if (e.ok && age < kDnsOkTtlMs) { ip = e.ip; return true; }
        // lỗi mới đây (≤ 5 s) và mình chưa hỏi lại: trả lỗi ngay, không dồn hàng hỏi lại liên tục
        if (!e.ok && age < kDnsFailTtlMs && (!asked || e.at - t0 < 0x80000000UL)) { if (err) { *err = "dns_failed"; } return false; }
      }
      if (!asked) {
        bool queued = s_busy == host;
        for (const auto& q : s_queue) { if (q == host) { queued = true; } }
        if (!queued) {
          if (s_queue.size() >= kDnsMaxQueue) { if (err) { *err = "dns_busy"; } return false; }
          s_queue.push_back(host);
        }
        asked = true;
        if (s_task) { xTaskNotifyGive(s_task); }
      }
    }
    if (millis() - t0 >= maxMs) { if (err) { *err = "dns_timeout"; } logf("DNS: %s chưa có kết quả sau %u ms — bỏ qua lần này", host.c_str(), static_cast<unsigned>(maxMs)); return false; }
    wdtFeedSelf();
    delay(20);
  }
}
