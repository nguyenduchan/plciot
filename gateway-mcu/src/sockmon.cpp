// Đếm socket lwIP đang mở (Diag.Sock): hết socket → connect() báo errno 23 (ENFILE), cloud / modbus / HTTP đứng lặng lẽ.
// Khi gần cạn (>= kSockWarn) ghi một dòng liệt kê từng socket (loại, cổng cục bộ → cổng xa, nghe) để biết ai đang giữ.
// Lấy mẫu mỗi giây ở thread cloud; không cấp phát heap ngoài chuỗi log lúc cạn.
#include "gw.h"
#include "consts.h"
#include <cstdio>
#ifndef GW_SIM
#include <lwip/sockets.h>
#endif

namespace {
uint32_t s_now = 0, s_max = 0, s_logAt = 0, s_last = 0;
}

uint32_t sockOpenNow() {
#ifndef GW_SIM
  uint32_t n = 0;
  for (int fd = 0; fd < kSockFdScan; fd++) {
    int ty = 0; socklen_t l = sizeof ty;
    if (lwip_getsockopt(fd, SOL_SOCKET, SO_TYPE, &ty, &l) == 0) { n++; }
  }
  return n;
#else
  return 0;
#endif
}

bool sockCanOpen() {   // còn chỗ cho một socket mới mà vẫn chừa kSockReserve cho cloud / cầu modem / HTTP (hết socket = connect() errno 23, cloud đứng)
  const uint32_t n = sockOpenNow();
  if (n + kSockReserve < kSockLimit) { return true; }
  static uint32_t s_warnAt = 0;
  const uint32_t t = millis();
  if (s_warnAt == 0U || t - s_warnAt >= kSockLogGapMs) { s_warnAt = t | 1U; logf("Socket gần cạn (%u/%u): không mở thêm kết nối Modbus TCP", static_cast<unsigned>(n), static_cast<unsigned>(kSockLimit)); }
  return false;
}

void sockSample() {
  const uint32_t t = millis();
  if (t - s_last < kSockSampleMs) { return; }
  s_last = t;
#ifndef GW_SIM
  uint32_t n = 0;
  for (int fd = 0; fd < kSockFdScan; fd++) {
    int ty = 0; socklen_t l = sizeof ty;
    if (lwip_getsockopt(fd, SOL_SOCKET, SO_TYPE, &ty, &l) == 0) { n++; }
  }
  s_now = n; if (n > s_max) { s_max = n; }
  if (n >= kSockWarn && (s_logAt == 0U || t - s_logAt >= kSockLogGapMs)) {
    s_logAt = t | 1U;
    char buf[320]; size_t o = 0;
    for (int fd = 0; fd < kSockFdScan && o + 28 < sizeof buf; fd++) {
      int ty = 0; socklen_t l = sizeof ty;
      if (lwip_getsockopt(fd, SOL_SOCKET, SO_TYPE, &ty, &l) != 0) { continue; }
      int ls = 0; socklen_t l2 = sizeof ls; (void)lwip_getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &ls, &l2);
      sockaddr_in a{}; socklen_t al = sizeof a; unsigned lp = 0, rp = 0;
      if (lwip_getsockname(fd, reinterpret_cast<sockaddr*>(&a), &al) == 0) { lp = ntohs(a.sin_port); }
      al = sizeof a; a = sockaddr_in{};
      if (lwip_getpeername(fd, reinterpret_cast<sockaddr*>(&a), &al) == 0) { rp = ntohs(a.sin_port); }
      o += static_cast<size_t>(snprintf(buf + o, sizeof buf - o, " %c%u>%u%s", ty == SOCK_DGRAM ? 'u' : 't', lp, rp, ls ? "L" : ""));
    }
    logf("Socket: %u/%u đang mở:%s", static_cast<unsigned>(n), static_cast<unsigned>(kSockLimit), buf);
  }
#endif
}

void sockDiag(JsonObject o) { o["Open"] = s_now; o["Max"] = s_max; o["Limit"] = kSockLimit; }
