// An toàn khi chạy độc lập (trạm không người trông):
//   1. CHẾ ĐỘ AN TOÀN khi khởi động lại liên tục: panic / watchdog / sụt áp ≥ kSafeAfter lần liền, mỗi lần chưa chạy đủ kStableMs.
//      Nguyên nhân hay gặp: tải trên DO gây sụt áp → reset → bật lại tải → reset... Giữ DO TẮT, từ chối lệnh BẬT ("safe_mode")
//      cho tới khi chạy ổn định kSafeHoldMs. Tắt nguồn bật lại (power_on) hay khởi động lại bình thường (OTA, đổi mạng) xoá bộ đếm.
//   2. THEO DÕI NGƯỜI ĐIỀU KHIỂN (cloud / PC giữ lease): safetyLinkDown() cho offline.cpp quyết định DO khi mất mạng.
#include "gw.h"
#include <Preferences.h>

namespace {

uint32_t s_bootMs = 0, s_fails = 0;
volatile bool s_safe = false;
bool s_cleared = false;

volatile bool s_expected = false;
volatile uint32_t s_lastUp = 0;                   // millis lần cuối còn người điều khiển (hoặc chưa cần ai)
bool s_hadLease = false;
volatile bool s_wasDown = false;               // đang mất người điều khiển (loop ghi, task io đọc)

bool abnormal(const String& r) {
  return r.startsWith("wdt") || r == "panic" || r == "int_wdt" || r == "task_wdt" || r == "brownout";
}

void saveFails(uint32_t n) { Preferences p; p.begin("gw", false); p.putString("bootfail", String(n)); p.end(); }
}  // namespace

void safetyBegin() {
  s_bootMs = millis(); s_lastUp = s_bootMs;
  Preferences p; p.begin("gw", false);
  uint32_t n = p.isKey("bootfail") ? static_cast<uint32_t>(p.getString("bootfail", "0").toInt()) : 0;
  p.end();
  n = abnormal(bootReason()) ? n + 1 : 0;
  saveFails(n);
  s_fails = n;
  s_safe = n >= kSafeAfter;
  if (s_safe) { logf("⚠ CHẾ ĐỘ AN TOÀN: khởi động lại bất thường %u lần liền (%s) — DO giữ TẮT, từ chối lệnh BẬT trong %u phút",
                   static_cast<unsigned>(n), bootReason().c_str(), static_cast<unsigned>(kSafeHoldMs / 60000));
  } else if (n) { logf("Khởi động lại bất thường lần %u liên tiếp (%s)", static_cast<unsigned>(n), bootReason().c_str()); }
}

bool safeMode() { return s_safe; }
uint32_t safetyBootFails() { return s_fails; }

void safetyLink(bool cloudExpected, bool lease, bool cloudUp) {
  if (lease) { s_hadLease = true;   // đã từng có PC giữ lease: PC mất thì vẫn là mất người điều khiển (kể cả cloud tắt)
  }
  const bool expected = cloudExpected || lease || s_hadLease; const bool up = lease || cloudUp;
  if (!expected || up) { s_lastUp = millis(); }
  if (s_wasDown && up) { logf("Có lại người điều khiển (%s)", lease ? "PC giữ lease" : "cloud"); }
  s_wasDown = expected && !up;
  s_expected = expected;
}

void safetyTick() {
  const uint32_t now = millis(); const uint32_t up = now - s_bootMs;
  if (!s_cleared && up >= kStableMs) { s_cleared = true; if (s_fails) { saveFails(0); } }
  if (s_safe && up >= kSafeHoldMs) { s_safe = false; logf("Hết chế độ an toàn (đã chạy ổn định %u phút) — nhận lệnh DO bình thường", static_cast<unsigned>(up / 60000)); }

}

bool safetyLinkExpected() { return s_expected; }

bool safetyLinkDown(uint32_t& downMs) {
  if (!s_expected) { downMs = 0; return false; }
  downMs = millis() - s_lastUp;
  return s_wasDown;
}
