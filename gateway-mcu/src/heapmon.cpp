// ĐO CẤP PHÁT HEAP trong đường điều khiển chu kỳ (quy ước PLC / IEC 61508: không cấp phát động trong vòng điều khiển —
// heap phân mảnh dần làm hệ chạy lâu ngày hỏng). Main bật đếm quanh đoạn cần đo (heapWatchStart/Stop); chỉ đếm cấp phát
// của CHÍNH thread đó, thread khác cấp phát song song không tính.
//   Board: linker --wrap=malloc/calloc/realloc (platformio.ini) — bắt cả String của Arduino, operator new (libstdc++ gọi malloc),
//          ArduinoJson. Không bắt heap_caps_* gọi thẳng (bộ cấp phát PSRAM của cấu hình — chỉ dùng lúc nạp cấu hình).
//   Giả lập: thay operator new (msvcrt nhập malloc qua DLL, --wrap không với tới) — String giả lập là std::string (SSO: chuỗi ngắn
//          không cấp phát) nên số đo trên giả lập THẤP hơn board; số chuẩn là của board (GET /api/status → Diag.CtlHeap).
#include "gw.h"
#include <cstdlib>
#include <new>

namespace {
// Mỗi ô đếm cho MỘT thread: Ctl = main trong nhịp điều khiển (ioTick), Poll = thread poll trong một chu kỳ đọc. nullptr = không đếm.
constexpr size_t kSlots = 3;   // Ctl · Poll · Apply
volatile void* s_watch[kSlots] = {nullptr, nullptr, nullptr};
volatile uint32_t s_count[kSlots] = {0, 0, 0};
size_t slotIdx(HeapSlot s) { return s == HeapSlot::Poll ? 1U : s == HeapSlot::Apply ? 2U : 0U; }

void* selfThread() {
#ifdef GW_SIM
  return reinterpret_cast<void*>(static_cast<uintptr_t>(GetCurrentThreadId()));   // NOLINT(performance-no-int-to-ptr): id thread chỉ để so sánh
#else
  return reinterpret_cast<void*>(xTaskGetCurrentTaskHandle());
#endif
}

inline void note() {
  if (s_watch[0] == nullptr && s_watch[1] == nullptr && s_watch[2] == nullptr) { return; }   // đường nhanh: không ai đang đo
  const void* const me = selfThread();
  for (size_t i = 0; i < kSlots; i++) { if (s_watch[i] == me) { s_count[i] = s_count[i] + 1; } }
}
}  // namespace

void heapWatchStart(HeapSlot s) { const size_t i = slotIdx(s); s_count[i] = 0; s_watch[i] = selfThread(); }

uint32_t heapWatchStop(HeapSlot s) { const size_t i = slotIdx(s); s_watch[i] = nullptr; return s_count[i]; }

#if defined(GW_SIM) && defined(GW_SIM_COUNT_NEW)
// NOLINTBEGIN(cppcoreguidelines-no-malloc,hicpp-no-malloc): thay operator new toàn cục chỉ để ĐẾM — vẫn cấp phát bằng malloc như mặc định
void* operator new(size_t n) { note(); void* p = std::malloc(n ? n : 1); if (!p) { std::abort(); } return p; }
void* operator new[](size_t n) { note(); void* p = std::malloc(n ? n : 1); if (!p) { std::abort(); } return p; }
void* operator new(size_t n, const std::nothrow_t&) noexcept { note(); return std::malloc(n ? n : 1); }
void* operator new[](size_t n, const std::nothrow_t&) noexcept { note(); return std::malloc(n ? n : 1); }
void operator delete(void* p) noexcept { std::free(p); }
void operator delete[](void* p) noexcept { std::free(p); }
void operator delete(void* p, size_t) noexcept { std::free(p); }
void operator delete[](void* p, size_t) noexcept { std::free(p); }
// NOLINTEND(cppcoreguidelines-no-malloc,hicpp-no-malloc)
#elif !defined(GW_SIM)
extern "C" {
// NOLINTBEGIN(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp,readability-identifier-naming): tên do linker --wrap quy định
void* __real_malloc(size_t n);
void* __real_calloc(size_t n, size_t sz);
void* __real_realloc(void* p, size_t n);
void* __wrap_malloc(size_t n) { note(); return __real_malloc(n); }
void* __wrap_calloc(size_t n, size_t sz) { note(); return __real_calloc(n, sz); }
void* __wrap_realloc(void* p, size_t n) { note(); return __real_realloc(p, n); }
// NOLINTEND(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp,readability-identifier-naming)
}
#endif
