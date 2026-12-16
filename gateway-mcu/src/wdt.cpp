// Watchdog cho chế độ chạy độc lập (trạm không người trông): task nào treo thì board tự khởi động lại thay vì đứng im với DO giữ nguyên.
//   - Watchdog PHẦN MỀM theo từng task, hạn KHÔNG quá kMaxBlockMs (15 s): mọi thao tác chặn (mạng, TLS, DNS, flash) đều có timeout ngắn hơn
//     và báo sống giữa các bước — task im lặng quá hạn = treo thật (kẹt khoá, vòng lặp hỏng, thư viện chờ vô hạn).
//   - Task giám sát tự đăng ký với Task WDT phần cứng: chính nó (hoặc cả scheduler) treo thì chip reset.
//   - RAM: RAM trong (TLS chỉ cấp phát ở đây) thấp dưới ngưỡng liên tục kMemLowMs (rò bộ nhớ / phân mảnh) → khởi động lại có kiểm soát
//     ("wdt:mem") thay vì để bắt tay TLS hỏng mãi, mất cloud vĩnh viễn.
// Quá hạn → ghi tên task vào NVS "wdt" → khởi động lại. Lần sau bootReason() = "wdt:<task>" (log + GET /api/state); safety.cpp đếm
// các lần bất thường liên tiếp → chế độ an toàn.
#include "gw.h"
#include <array>
#include <atomic>
#include <Preferences.h>
#ifndef GW_SIM
#include <esp_task_wdt.h>
#include <esp_system.h>
#include <esp_heap_caps.h>
#else
#include <psapi.h>
#endif

namespace {
struct Slot {
  const char* name;
  volatile uint32_t last;
  volatile uint32_t timeout;     // 0 = chưa canh / đang rảnh
  volatile uint32_t maxGap;      // khoảng im lặng dài nhất (ms) từ lúc khởi động — chẩn đoán "suýt treo"
  volatile uint32_t winGap;      // như maxGap nhưng chỉ trong một cửa sổ đo của health.cpp (wdtHealth đọc xong thì xoá)
  void* task;                    // task gắn với slot (wdtArm) → wdtFeedSelf
  const char* volatile where;    // bước đang chạy do task tự khai (wdtWhere) — in kèm khi watchdog cắn: biết task im ở đâu
  volatile uint32_t winBlk;      // thao tác chặn dài nhất của task này trong cửa sổ đo (ms) — BlockScope / lockTake
  const char* volatile winBlkName;
};
Slot s_slots[WD_COUNT] = {{"loop", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"lan", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"cloud", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"dns", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr},
                          {"poll", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"pollt", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"pollt2", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"pollt3", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"pollt4", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"di", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"modem", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"script", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}, {"sync", 0, 0, 0, 0, nullptr, nullptr, 0, nullptr}};
String s_boot = "unknown";

// RAM
volatile uint32_t s_memMin = 0xFFFFFFFF, s_memLowSince = 0;

void* curTask() {
#ifdef GW_SIM
  return reinterpret_cast<void*>(static_cast<uintptr_t>(GetCurrentThreadId()));   // NOLINT(performance-no-int-to-ptr): chỉ bản giả lập — id thread dùng làm khoá so sánh
#else
  return reinterpret_cast<void*>(xTaskGetCurrentTaskHandle());
#endif
}

// ---- Thao tác chặn có tên (health: task sát hạn watchdog vì thao tác nào) ----
struct Blk { char name[20]; char task[12]; uint32_t ms; };
constexpr size_t kBlkN = 10;
std::array<Blk, kBlkN> s_blk{};
#ifndef GW_SIM
portMUX_TYPE s_blkMux = portMUX_INITIALIZER_UNLOCKED;
#endif

void blkNote(const char* name, const char* prefix, uint32_t ms) {
  if (ms < kBlkMinMs || name == nullptr) { return; }
  std::array<char, 20> full{}; snprintf(full.data(), full.size(), "%s%s", prefix, name);
  const char* me =
#ifndef GW_SIM
      pcTaskGetName(nullptr);
#else
      "sim";
#endif
  const void* t = curTask();
  for (auto& s : s_slots) {   // thao tác dài nhất của TASK này (cho nhận định "task X im vì Y")
    if (s.task == t) { if (ms > s.winBlk) { s.winBlk = ms; s.winBlkName = name; } break; }
  }
#ifndef GW_SIM
  portENTER_CRITICAL(&s_blkMux);
#endif
  size_t pick = kBlkN, minI = 0;
  for (size_t i = 0; i < kBlkN; i++) {
    if (s_blk.at(i).ms != 0U && strncmp(s_blk.at(i).name, full.data(), full.size()) == 0) { pick = i; break; }
    if (s_blk.at(i).ms < s_blk.at(minI).ms) { minI = i; }
  }
  if (pick == kBlkN) { pick = minI; if (s_blk.at(pick).ms >= ms) { pick = kBlkN; } }
  if (pick != kBlkN && ms >= s_blk.at(pick).ms) {
    Blk& b = s_blk.at(pick);
    snprintf(b.name, sizeof b.name, "%s", full.data()); snprintf(b.task, sizeof b.task, "%s", me); b.ms = ms;
  }
#ifndef GW_SIM
  portEXIT_CRITICAL(&s_blkMux);
#endif
}

#ifndef GW_SIM
const char* resetName(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "power_on";
    case ESP_RST_EXT: return "ext_pin";
    case ESP_RST_SW: return "sw";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SDIO: return "sdio";
    default: return "unknown";
  }
}
uint32_t memFree() { return heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT); }
uint32_t memBlock() { return heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT); }
#endif

void die(const char* name, const char* why) {
  logErr("WATCHDOG: %s — khởi động lại", why);   // nhật ký lỗi lưu qua khởi động: biết bước kẹt kể cả khi không cắm USB
  Preferences p; p.begin("gw", false); p.putString("wdt", name); p.end();
  delay(200);
  ESP.restart();
}

#ifndef GW_SIM
/// Task WDT CỨNG (bộ đếm phần cứng của ESP32): hạn kHwWdtSec, quá hạn → panic → chip khởi động lại (CONFIG_ESP_SYSTEM_PANIC_PRINT_REBOOT).
/// Vẫn canh idle task CPU0 như mặc định. Gọi được nhiều lần (đã khởi tạo thì chỉnh lại hạn).
void hwWdtSetup() {
  esp_task_wdt_config_t c = {};
  c.timeout_ms = kHwWdtSec * 1000; c.idle_core_mask = 1 << 0; c.trigger_panic = true;
  if (esp_task_wdt_reconfigure(&c) != ESP_OK) esp_task_wdt_init(&c);
}
#endif

void supervisor(void*) {
#ifndef GW_SIM
  hwWdtSetup();
  esp_task_wdt_add(nullptr);   // task giám sát (watchdog mềm) cũng bị watchdog CỨNG canh: nó treo / scheduler treo → chip reset
#endif
  for (;;) {
#ifndef GW_SIM
    esp_task_wdt_reset();
#endif
    const uint32_t now = millis();
    for (auto& s : s_slots) {
      const uint32_t to = s.timeout;
      if (!to) { continue; }
      const uint32_t el = now - s.last;
      if (el >= 0x80000000UL) { continue; }   // task báo sống SAU khi đọc `now` (luồng khác / lõi kia): hiệu âm, không phải im lặng 4294967295 ms — trước đây bị coi là quá hạn và khởi động lại oan
      if (el > s.maxGap && el < 0x80000000UL) { s.maxGap = el; }
      if (el > s.winGap && el < 0x80000000UL) { s.winGap = el; }
      if (el <= to) { continue; }
      // flawfinder: ignore — bộ đệm cố định, chỉ ghi qua snprintf(…, sizeof) hoặc read(…, sizeof − 1)
      char m[160] = {}; if (snprintf(m, sizeof m, "task \"%s\" không phản hồi %u ms (hạn %u) · bước cuối: %s", s.name, static_cast<unsigned>(el), static_cast<unsigned>(to), s.where != nullptr ? s.where : "?") < 0) { m[0] = 0; }
      die(s.name, m);
    }
#ifndef GW_SIM
    uint32_t f = memFree(), b = memBlock();
    if (f < s_memMin) s_memMin = f;
    if (f < kMemLowBytes || b < kMemBlockBytes) {
      if (!s_memLowSince) { s_memLowSince = now ? now : 1; logErr("RAM trong thấp: trống %u B, khối liền %u B — theo dõi", static_cast<unsigned>(f), static_cast<unsigned>(b)); }
      else if (now - s_memLowSince > kMemLowMs) {
        // flawfinder: ignore — bộ đệm cố định, chỉ ghi qua snprintf(…, sizeof) hoặc read(…, sizeof − 1)
        char m[96]; snprintf(m, sizeof m, "RAM trong thấp liên tục %u s (trống %u B, khối liền %u B)", static_cast<unsigned>(kMemLowMs / 1000), static_cast<unsigned>(f), static_cast<unsigned>(b));
        die("mem", m);
      }
    } else s_memLowSince = 0;
#endif
    delay(kWdCheckMs);
  }
}

// ---- điều phối khởi động lại (loop() thực hiện)
volatile uint32_t s_rebootAt = 0;
const char* volatile s_rebootWhy = "";
}  // namespace

void wdtBegin() {
  Preferences p; p.begin("gw", false);
  const String w = p.isKey("wdt") ? p.getString("wdt", "") : String();
  if (w.length()) { p.remove("wdt"); }
  p.end();
#ifndef GW_SIM
  s_boot = w.length() ? "wdt:" + w : String(resetName(esp_reset_reason()));
#else
  // flawfinder: ignore — CHỈ bản giả lập (GW_SIM) — cấu hình thử nghiệm, không có trên board
  const char* sr = getenv("SIM_RESET");   // bản giả lập: giả lý do khởi động (vd. panic) để thử chế độ an toàn   // NOLINT(concurrency-mt-unsafe): chỉ bản giả lập (GW_SIM), không biên dịch vào board
  s_boot = w.length() ? "wdt:" + w : String(sr && *sr ? sr : "sim");
#endif
  logf("Lý do khởi động: %s", s_boot.c_str());
  xTaskCreatePinnedToCore(supervisor, "wdt", kStackWdt, nullptr, 5, nullptr, 0);
}

void wdtArm(int id, uint32_t timeoutMs) {
  if (id < 0 || id >= WD_COUNT) { return; }
  // hạn tối đa kMaxBlockMs. Ngoại lệ: cloud (kCloudWdMs — một lời gọi connect() TLS đã dài tới ~15 s), poll (= chu kỳ đọc + kMaxBlockMs — ngủ chờ chu kỳ không phải treo) và dns (task gom phần chặn
  // của lwIP, tối đa ~21 s với 3 máy chủ DNS; không task nào chờ nó quá vài giây — xem netdns.cpp)
  if (timeoutMs > kMaxBlockMs && id != WD_POLL && (id < WD_POLLT || id > WD_POLLT4) && id != WD_DNS && id != WD_CLOUD) { timeoutMs = kMaxBlockMs; }
  s_slots[id].task = curTask();
  s_slots[id].last = millis();
  s_slots[id].timeout = timeoutMs;
}

void wdtDisarm(int id) { if (id >= 0 && id < WD_COUNT) { s_slots[id].timeout = 0; } }

void wdtFeed(int id) {
  if (id >= 0 && id < WD_COUNT) { s_slots[id].last = millis(); }
}

void wdtWhere(const char* step) {
  const void* t = curTask();
  for (auto& s : s_slots) { if (s.task == t) { s.where = step; s.last = millis(); return; } }
}

void wdtFeedSelf() {
  const void* t = curTask();
  for (auto& s : s_slots) { if (s.task == t) { s.last = millis(); return; } }
}

String bootReason() { return s_boot; }

/// Chờ khoá quá hạn (lockTake — gw.h): KHOÁ CHẾT hoặc task đang giữ khoá bị treo. Ghi nhật ký lỗi (tên khoá, task chờ, task đang giữ) xuống
/// flash NGAY, rồi abort → panic có core dump (lần khởi động sau errlog có backtrace) → board tự khởi động lại. Thay cho chờ vô hạn
/// (portMAX_DELAY): trước đây task kẹt im lặng tới khi watchdog bắn, không biết khoá nào.
void lockStuck(const char* name, SemaphoreHandle_t m, uint32_t maxMs) {
#ifndef GW_SIM
  const TaskHandle_t h = xSemaphoreGetMutexHolder(m);
  const char* holder = h != nullptr ? pcTaskGetName(h) : "-";
  const char* me = pcTaskGetName(nullptr);
#else
  (void)m;
  const char* holder = "?"; const char* me = "?";
#endif
  logErr("KHOÁ CHẾT: task \"%s\" chờ khoá \"%s\" quá %u ms (đang giữ: \"%s\") — khởi động lại có core dump", me ? me : "?", name, static_cast<unsigned>(maxMs), holder ? holder : "?");
  errLogFlush();   // abort ngay sau đây: ghi xuống flash trước (khoá nhật ký có hạn riêng — kẹt thì bỏ, không treo)
  diagFlush();
  abort();
}

void wdtHwAttachSelf() {
#ifndef GW_SIM
  hwWdtSetup();
  if (esp_task_wdt_add(nullptr) == ESP_OK) logf("Watchdog cứng: main thread trong Task WDT (%u s, quá hạn → khởi động lại)", static_cast<unsigned>(kHwWdtSec));
#endif
}

void wdtHwFeed() {
#ifndef GW_SIM
  if (esp_task_wdt_status(nullptr) == ESP_OK) { esp_task_wdt_reset(); }   // hàm dùng chung còn chạy ở task không đăng ký (lúc khởi động): reset mù sẽ in lỗi liên tục
#endif
}

void wdtDiag(JsonObject out) {
  out["Boot"] = s_boot;
  out["UptimeSec"] = millis() / 1000;
#ifndef GW_SIM
  out["HeapFree"] = memFree();
  out["HeapMin"] = s_memMin == 0xFFFFFFFF ? memFree() : s_memMin;
  out["HeapBlock"] = memBlock();
  out["PsramFree"] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
#else
  PROCESS_MEMORY_COUNTERS_EX pm = {}; pm.cb = sizeof pm;   // bản giả lập: bộ nhớ riêng của tiến trình (thử rò bộ nhớ)
  if (K32GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pm), sizeof pm)) { out["SimPrivateBytes"] = static_cast<uint32_t>(pm.PrivateUsage); out["SimHandles"] = 0; }
  DWORD hc = 0; if (GetProcessHandleCount(GetCurrentProcess(), &hc)) { out["SimHandles"] = static_cast<uint32_t>(hc); }
#endif
  const JsonObject t = out["Tasks"].to<JsonObject>();
  for (const auto& s : s_slots) {
    const JsonObject o = t[s.name].to<JsonObject>();
    o["MaxGapMs"] = s.maxGap;
    o["LimitMs"] = s.timeout;
#ifndef GW_SIM
    if (s.task) o["StackFree"] = static_cast<uint32_t>(uxTaskGetStackHighWaterMark(static_cast<TaskHandle_t>(s.task)));
#endif
  }
}

void wdtNoteBlock(const char* name, uint32_t ms) { blkNote(name, "", ms); }
void wdtNoteLockWait(const char* lock, uint32_t ms) { blkNote(lock, "khoá ", ms); }

void wdtHealth(WdtHealth& h) {
  h = WdtHealth{};
  h.stackFreeMin = UINT32_MAX;
  struct Top { uint32_t pct; const char* name; };
  std::array<Top, 3> top{};
  size_t gapIdx = 0;
  for (size_t i = 0; i < static_cast<size_t>(WD_COUNT); i++) {
    Slot& s = s_slots[i];
    const uint32_t g = s.winGap; s.winGap = 0;
    if (s.timeout != 0U) {
      const uint32_t pct = static_cast<uint32_t>((static_cast<uint64_t>(g) * 100U) / s.timeout);
      if (pct > h.gapPct) { h.gapPct = pct; h.gapTask = s.name; gapIdx = i; }
      for (size_t k = 0; k < top.size(); k++) {   // chèn vào 3 task sát hạn nhất
        if (pct > top.at(k).pct) { for (size_t m = top.size() - 1U; m > k; m--) { top.at(m) = top.at(m - 1U); } top.at(k) = {pct, s.name}; break; }
      }
    }
#ifndef GW_SIM
    if (s.task != nullptr) {
      const uint32_t f = static_cast<uint32_t>(uxTaskGetStackHighWaterMark(static_cast<TaskHandle_t>(s.task)));
      if (f < h.stackFreeMin) { h.stackFreeMin = f; h.stackTask = s.name; }
    }
#endif
  }
  if (h.stackFreeMin == UINT32_MAX) { h.stackFreeMin = 0; }
  // thao tác chặn dài nhất của task im lâu nhất
  { const Slot& g = s_slots[gapIdx];
    if (h.gapPct != 0U && g.winBlk != 0U && g.winBlkName != nullptr) { snprintf(h.gapOp, sizeof h.gapOp, "%s %u ms", g.winBlkName, static_cast<unsigned>(g.winBlk)); } }
  { size_t n = 0; for (const Top& t : top) { if (t.pct == 0U) { break; } n += static_cast<size_t>(snprintf(h.gapTop + n, sizeof h.gapTop - n, "%s%s %u%%", n ? ", " : "", t.name, static_cast<unsigned>(t.pct))); if (n >= sizeof h.gapTop) { break; } } }
  // 3 thao tác chặn dài nhất của cửa sổ (kèm task gọi), rồi xoá bảng cho cửa sổ sau
  {
    std::array<Blk, kBlkN> c{};
#ifndef GW_SIM
    portENTER_CRITICAL(&s_blkMux);
#endif
    c = s_blk; s_blk.fill(Blk{});
#ifndef GW_SIM
    portEXIT_CRITICAL(&s_blkMux);
#endif
    for (auto& s : s_slots) { s.winBlk = 0; s.winBlkName = nullptr; }
    size_t n = 0;
    for (size_t k = 0; k < 3U; k++) {
      size_t best = kBlkN; uint32_t bm = 0;
      for (size_t i = 0; i < kBlkN; i++) { if (c.at(i).ms > bm) { bm = c.at(i).ms; best = i; } }
      if (best == kBlkN) { break; }
      n += static_cast<size_t>(snprintf(h.blkTop + n, sizeof h.blkTop - n, "%s%s %u ms (%s)", n ? ", " : "", c.at(best).name, static_cast<unsigned>(c.at(best).ms), c.at(best).task));
      c.at(best).ms = 0;
      if (n >= sizeof h.blkTop) { break; }
    }
  }
}

void sysReboot(const char* why, uint32_t inMs) {
  uint32_t at = millis() + inMs; if (!at) { at = 1; }
  if (s_rebootAt && static_cast<int32_t>(s_rebootAt - at) <= 0) { return;   // đã hẹn sớm hơn
  }
  s_rebootWhy = why ? why : "";
  s_rebootAt = at;
}
bool sysRebootPending() { return s_rebootAt != 0; }

/// Máy trạng thái (main, không chặn): tới giờ → nhờ thread cloud báo "rebooting" + ngắt MQTT gọn → chờ nó xong (tối đa kRebootCloudMs,
/// thread cloud kẹt thì thôi) → TẮT mọi DO → khởi động lại.
namespace {
uint32_t s_downAt = 0;   // chỉ main
}  // namespace
void sysRebootTick() {
  const uint32_t at = s_rebootAt;
  if (!at || static_cast<int32_t>(millis() - at) < 0) { return; }
  if (!s_downAt) { s_downAt = millis() ? millis() : 1; logf("Khởi động lại: %s", reinterpret_cast<const char*>(s_rebootWhy)); cloudRequestGoingDown("rebooting"); return; }
  if (!cloudGoingDownDone() && millis() - s_downAt < kRebootCloudMs) { return; }
  s_rebootAt = 0;
  netMeterFlush();
  enterSafeState(s_rebootWhy);
  delay(200);
  ESP.restart();
}

#ifdef GW_SIM
/// SIM_HANG=<task>:<giây>[:<sau giây>] — task đó treo (không báo sống) một lần sau khi chạy được "sau giây" (mặc định 8).
/// Lần khởi động do watchdog (bootReason wdt:*) thì không treo nữa → thử trọn vòng treo → watchdog → khởi động lại → chạy bình thường.
namespace {
std::atomic<bool> s_simHangDone{false};   // bản giả lập: treo đúng một lần
}  // namespace
void simHangPoint(const char* task) {
  // flawfinder: ignore — CHỈ bản giả lập (GW_SIM) — cấu hình thử nghiệm, không có trên board
  const char* e = getenv("SIM_HANG");   // NOLINT(concurrency-mt-unsafe): chỉ bản giả lập (GW_SIM), không biên dịch vào board
  if (s_simHangDone || !e || !*e || s_boot.startsWith("wdt:")) { return; }
  const String v = e; const int c = v.indexOf(':');
  if (c < 0 || strRange(v, 0, c) != task) { return; }
  const int c2 = v.indexOf(':', static_cast<unsigned>(c + 1));
  const uint32_t sec = static_cast<uint32_t>(strRange(v, c + 1, c2 < 0 ? static_cast<int>(v.length()) : c2).toInt()); const uint32_t after = c2 < 0 ? 8u : static_cast<uint32_t>(strFrom(v, c2 + 1).toInt());
  if (millis() < after * 1000UL) { return; }
  s_simHangDone = true;
  logf("[sim] SIM_HANG: task \"%s\" treo %u s", task, static_cast<unsigned>(sec));
  delay(sec * 1000UL);
  logf("[sim] SIM_HANG: task \"%s\" hết treo", task);
}
#endif
