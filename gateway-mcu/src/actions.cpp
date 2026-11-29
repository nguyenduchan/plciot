// HÀNG ĐỢI TÁC VỤ CỦA MAIN THREAD (loop()) — mô hình vòng lặp sự kiện:
//   * MỌI logic / hành động đổi trạng thái chạy LẦN LƯỢT trên main thread, theo thứ tự đến: ghi DO/field, sửa-lưu-áp dụng cấu hình,
//     xử lý lệnh cloud, API cài đặt, chương trình logic, nút BOOT, kết quả vòng đọc PLC… → hai sự kiện tới cùng lúc KHÔNG BAO GIỜ chạy chồng.
//   * Thread khác CHỈ để CHỜ việc chặn lâu (I/O): lan (socket HTTP/TLS, Wi-Fi), cloud (MQTT/HTTPS/tải firmware), poll (giao dịch RS485/TCP),
//     dns (phân giải tên), di (lấy mẫu DI 2 ms — như ngắt). Chờ xong, phần XỬ LÝ được đẩy vào hàng đợi này (actRun / actPost).
//   * Tác vụ trên main phải NGẮN (không chờ mạng / bus): main báo sống cho watchdog mềm + Task WDT cứng mỗi vòng.
// actRun: người gọi (thread khác) chờ CÓ HẠN tới lượt (kActWaitMs, báo sống cho watchdog của mình) → quá hạn: huỷ (chưa chạy), trả false
// ("busy"). Đã bắt đầu thì chờ chạy xong — nên lambda được tham chiếu biến của người gọi. Gọi trên chính main → chạy ngay.
// actPost: xếp hàng rồi đi luôn (không chờ) — lambda phải tự giữ dữ liệu (bắt theo giá trị).
#include "gw.h"
#include <deque>
#include <memory>

namespace {
struct Job {
  const char* name = "";
  std::function<void()> fn;
  volatile int state = 0;            // 0 = chờ, 1 = đang chạy, 2 = xong, 3 = huỷ (người gọi hết kiên nhẫn trước khi tới lượt)
};
std::deque<std::shared_ptr<Job>> s_q;
SemaphoreHandle_t s_mx = xSemaphoreCreateRecursiveMutex();
volatile void* s_mainId = nullptr;
[[maybe_unused]] TaskHandle_t s_mainTask = nullptr;   // chỉ dùng trên board (bản giả lập: event Win32)
#ifdef GW_SIM
HANDLE s_mainEv = CreateEventA(nullptr, FALSE, FALSE, nullptr);   // bản giả lập: main thread không phải task giả → dùng event Win32
#endif
uint32_t s_done = 0, s_dropped = 0, s_maxRunMs = 0, s_maxWaitMs = 0, s_maxQueued = 0;   // đổi dưới QLock hoặc chỉ trên main
const char* volatile s_running = nullptr;
struct QLock { QLock() { xSemaphoreTakeRecursive(s_mx, portMAX_DELAY); } ~QLock() { xSemaphoreGiveRecursive(s_mx); }  QLock(const QLock&) = delete; QLock& operator=(const QLock&) = delete; QLock(QLock&&) = delete; QLock& operator=(QLock&&) = delete; };   // giữ vài µs

void* selfId() {
#ifdef GW_SIM
  return reinterpret_cast<void*>(static_cast<uintptr_t>(GetCurrentThreadId()));   // NOLINT(performance-no-int-to-ptr): chỉ bản giả lập — id thread dùng làm khoá so sánh
#else
  return reinterpret_cast<void*>(xTaskGetCurrentTaskHandle());
#endif
}

bool push(const std::shared_ptr<Job>& j) {
  {
    const QLock l;
    if (s_q.size() >= kActQueueMax) { s_dropped++; logErr("Hàng đợi main đầy (%u) — bỏ \"%s\"", static_cast<unsigned>(s_q.size()), j->name); return false; }
    s_q.push_back(j);
    if (s_q.size() > s_maxQueued) { s_maxQueued = static_cast<uint32_t>(s_q.size()); }
  }
  actWake();   // đánh thức main ngay (không chờ hết lượt ngủ)
  return true;
}
}  // namespace

void actWake() {
#ifdef GW_SIM
  SetEvent(s_mainEv);
#else
  if (s_mainTask) xTaskNotifyGive(s_mainTask);
#endif
}

#ifndef GW_SIM
void IRAM_ATTR actWakeFromIsr() {
  if (!s_mainTask) return;
  BaseType_t hp = pdFALSE;
  vTaskNotifyGiveFromISR(s_mainTask, &hp);
  if (hp) portYIELD_FROM_ISR();
}
#endif

void actBindMain() {
  s_mainId = selfId();
#ifndef GW_SIM
  s_mainTask = xTaskGetCurrentTaskHandle();
#endif
}

bool actOnMain() { return s_mainId && s_mainId == selfId(); }

bool actRun(const char* name, std::function<void()> fn, uint32_t waitMs) {
  if (!s_mainId || actOnMain()) { fn(); return true; }   // trên main (lồng trong tác vụ) / trước khi main chạy vòng lặp (setup): chạy ngay
  const auto j = std::make_shared<Job>();
  j->name = name; j->fn = std::move(fn);
  if (!push(j)) { return false; }
  const uint32_t t0 = millis();
  for (;;) {
    const int st = j->state;
    if (st == 2) { break; }
    if (st == 0 && millis() - t0 >= waitMs) {
      const QLock l;
      if (j->state == 0) {   // chưa tới lượt: huỷ (không chạy về sau với dữ liệu đã cũ)
        j->state = 3; s_dropped++;
        logErr("Hàng đợi main: \"%s\" chờ quá %u ms (đang chạy \"%s\") — huỷ", name, static_cast<unsigned>(waitMs), s_running ? s_running : "-");
        return false;
      }
    }
    wdtFeedSelf();
    delay(1);
  }
  const uint32_t w = millis() - t0;
  if (w > s_maxWaitMs) { s_maxWaitMs = w; }
  return true;
}

bool actPost(const char* name, std::function<void()> fn) {
  if (!s_mainId) { fn(); return true; }
  const auto j = std::make_shared<Job>();
  j->name = name; j->fn = std::move(fn);
  return push(j);
}

/// main: chạy các tác vụ đang chờ (tối đa kActBudgetMs mỗi lượt, báo sống giữa các tác vụ) — phần còn lại để lượt sau, việc định kỳ
/// của main (nút BOOT, LED…) không bị bỏ đói. Trả true nếu còn tác vụ chờ.
bool actLoop() {
  const uint32_t t0 = millis();
  for (;;) {
    std::shared_ptr<Job> j;
    {
      const QLock l;
      while (!s_q.empty() && !j) { j = s_q.front(); s_q.pop_front(); if (j->state == 3) { j.reset(); } }
      if (!j) { return false; }
      j->state = 1; s_running = j->name;
    }
    const uint32_t a = millis();
    j->fn();
    const uint32_t dt = millis() - a;
    if (dt > s_maxRunMs) { s_maxRunMs = dt; }
    if (dt > kActSlowMs) { logErr("Main: tác vụ \"%s\" chạy %u ms (tác vụ trên main phải ngắn)", j->name, static_cast<unsigned>(dt)); }
    s_running = nullptr;
    s_done++;
    j->state = 2;
    wdtFeed(WD_LOOP);
    if (millis() - t0 >= kActBudgetMs) { const QLock l; return !s_q.empty(); }
  }
}

/// main ngủ chờ tác vụ mới tối đa ms (thức ngay khi có tác vụ).
void actIdle(uint32_t ms) {
  if (!ms) { return; }
#ifndef GW_SIM
  ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(ms));
#else
  WaitForSingleObject(s_mainEv, ms);
#endif
}

void actDiag(JsonObject out) {
  const QLock l;
  out["Queued"] = static_cast<uint32_t>(s_q.size()); out["MaxQueued"] = s_maxQueued; out["Done"] = s_done; out["Dropped"] = s_dropped;
  out["MaxRunMs"] = s_maxRunMs; out["MaxWaitMs"] = s_maxWaitMs; out["Running"] = s_running ? s_running : "";
}
