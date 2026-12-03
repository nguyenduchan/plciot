// QUYẾT ĐỊNH khi nào tự nối lại Wi-Fi — thuần logic (không gọi phần cứng) để thử được trên PC: test/wifi_rejoin_test.cpp.
// Lý do (sự cố 2026-12-03): Wi-Fi rớt lúc ~04:30, auto-reconnect của thư viện bỏ cuộc (chỉ thử lại với vài mã lý do), board sống
// nhưng mất mạng ~18 giờ tới khi khởi động lại. Ba mức, nhẹ trước:
//   1. mất Wi-Fi ≥ kWifiRejoinAfterMs → ngắt + nối lại, giãn dần; cứ lần thứ kWifiRadioEvery khởi động lại cả khối radio;
//   2. Wi-Fi báo ĐÃ NỐI nhưng mất cloud ≥ kWifiStaleMs (nối "ảo") → nối lại, giãn dần tới kWifiStaleMaxMs;
//   3. mất Wi-Fi ≥ kWifiRebootMs và nơi gọi cho phép (mọi DO tắt…) → khởi động lại. Chỉ MỘT lần cho mỗi lần từng nối được: router tắt
//      cả ngày thì board không khởi động lại vòng vòng.
#pragma once
#include "consts.h"
#include <cstdint>

struct WifiRejoinIn {
  uint32_t now = 0;
  bool saved = false;         // có mạng Wi-Fi đã lưu
  bool staUp = false;         // đã nối AP và có IP
  bool cloudStale = false;    // Wi-Fi là đường ra Internet, cloud cần nối mà chưa nối được
  bool techBusy = false;      // đang lắp đặt / có máy nối hotspot
  bool canReboot = false;     // khởi động lại lúc này không làm hại gì
};

enum class WifiAct : uint8_t { None, Rejoin, RestartRadio, Reboot };

class WifiRejoin {
 public:
  WifiAct tick(const WifiRejoinIn& in) {
    if (!in.saved) { reset(); return WifiAct::None; }
    return in.staUp ? whileUp(in) : whileDown(in);
  }
  /// Quên đợt đang theo dõi (người dùng đang tự đổi mạng).
  void reset() { down_ = false; stale_ = false; staleGap_ = kWifiStaleMs; attempts_ = 0; }
  uint32_t attempts() const { return attempts_; }                       // số lần đã thử trong đợt mất Wi-Fi hiện tại / vừa xong

 private:
  WifiAct whileDown(const WifiRejoinIn& in) {
    stale_ = false;
    if (!down_) { down_ = true; downAt_ = in.now; markAt_ = in.now; wait_ = kWifiRejoinAfterMs; gap_ = kWifiRejoinGapMs; attempts_ = 0; }
    if (everUp_ && in.canReboot && in.now - downAt_ >= kWifiRebootMs) { everUp_ = false; return WifiAct::Reboot; }
    if (in.now - markAt_ < wait_) { return WifiAct::None; }
    markAt_ = in.now;
    wait_ = in.techBusy ? kWifiRejoinTechMs : gap_;
    gap_ = gap_ >= kWifiRejoinGapMaxMs / 2U ? kWifiRejoinGapMaxMs : gap_ * 2U;
    attempts_++;
    return !in.techBusy && attempts_ % kWifiRadioEvery == 0U ? WifiAct::RestartRadio : WifiAct::Rejoin;
  }
  WifiAct whileUp(const WifiRejoinIn& in) {
    down_ = false;
    everUp_ = true;
    if (!in.cloudStale) { stale_ = false; staleGap_ = kWifiStaleMs; return WifiAct::None; }
    if (!stale_) { stale_ = true; staleAt_ = in.now; }
    if (in.now - staleAt_ < staleGap_) { return WifiAct::None; }
    stale_ = false;
    staleGap_ = staleGap_ >= kWifiStaleMaxMs / 2U ? kWifiStaleMaxMs : staleGap_ * 2U;
    return WifiAct::Rejoin;
  }

  bool down_ = false, stale_ = false, everUp_ = false;
  uint32_t downAt_ = 0, markAt_ = 0, wait_ = 0, gap_ = 0, staleAt_ = 0, staleGap_ = kWifiStaleMs, attempts_ = 0;
};
