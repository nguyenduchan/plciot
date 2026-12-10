// NHẬT KÝ LỖI NGHIÊM TRỌNG (/errors.log) — CHỈ lỗi cần kỹ sư sửa sau này (lỗi phần mềm / phần cứng), KHÔNG ghi lỗi do môi trường
// (đọc Modbus thất bại, mất cloud, DNS, HTTPS — vẫn chỉ in cổng USB). Gồm: crash/panic (tóm tắt core dump), watchdog, khởi động lại bất
// thường, RAM thấp, hàng đợi tràn (mất lệnh / dữ liệu), tác vụ main chạy quá lâu, phần cứng không trả lời (TCA9554, W5500, RTC, LittleFS),
// lỗi TLS / khoá danh tính, ghi DO thất bại. Mỗi dòng: giờ, thời gian chạy, phiên bản firmware, RAM trống / thấp nhất, số lần lặp, nội dung.
//
// Ghi: logErr() (mọi thread, KHÔNG cấp phát heap) → vòng RAM tĩnh kErrRamSlots ô → main ghi xuống flash (errLogFlush, sau mỗi lượt
// main + trước mỗi lần khởi động lại có chủ đích). Lỗi lặp (cùng nội dung) trong kErrRepeatMs chỉ tăng số lần — flash không mòn vì
// một lỗi phần cứng chập chờn. File xoay vòng 2 × kErrLogMax. Đọc: GET /api/errors (LAN + GatewayAdmin qua relay).
// Crash: ESP-IDF tự ghi core dump vào phân vùng "coredump" lúc panic; lần khởi động sau errBootCheck() đọc TÓM TẮT (task, PC, nguyên nhân,
// backtrace, mã ELF) → /errors.log + sự kiện "crash" (báo chủ trạm qua cloud) → xoá core dump. Giải mã backtrace: docs/CODING-STANDARD-MCU.md.
#include "gw.h"
#include "consts.h"
#include <LittleFS.h>
#include <array>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#ifndef GW_SIM
#include <esp_core_dump.h>
#include <esp_heap_caps.h>
#endif

namespace {
struct Slot {
  int64_t t = 0; uint32_t up = 0, heap = 0, heapMin = 0, n = 0, hash = 0;
  std::array<char, kErrLineMax> msg{};
};
std::array<Slot, kErrRamSlots> s_ring{};      // chờ ghi xuống flash (chỉ dùng dưới s_mx)
size_t s_pending = 0;
uint32_t s_lost = 0;                           // vòng đầy trước khi main kịp ghi
SemaphoreHandle_t s_mx = xSemaphoreCreateRecursiveMutex();
SemaphoreHandle_t s_fileMx = xSemaphoreCreateRecursiveMutex();   // ghi / đọc file (main ghi, task lan đọc)

struct Seen { uint32_t hash = 0, at = 0, extra = 0; };  // chống lặp: lần ghi gần nhất của mỗi nội dung (CHỈ trong errLogFlush, giữ s_fileMx)
std::array<Seen, 16> s_seen{};
size_t s_seenNext = 0;

const char* kErr = "/errors.log";
const char* kErrOld = "/errors.old";

uint32_t fnv(const char* s) { uint32_t h = 2166136261u; for (; *s; ++s) { h = (h ^ static_cast<uint8_t>(*s)) * 16777619u; } return h; }

/// Khoá của nhật ký lỗi: chờ có hạn kErrLockMs, KHÔNG lấy được thì người gọi bỏ việc (ok == false) — không dùng lockTake/lockStuck vì
/// lockStuck lại ghi vào chính nhật ký này (vòng lặp).
struct MxLock {
  explicit MxLock(SemaphoreHandle_t m) : ok(xSemaphoreTakeRecursive(m, pdMS_TO_TICKS(kErrLockMs)) == pdTRUE), m_(m) {}
  ~MxLock() { if (ok) { xSemaphoreGiveRecursive(m_); } }
  MxLock(const MxLock&) = delete; MxLock& operator=(const MxLock&) = delete; MxLock(MxLock&&) = delete; MxLock& operator=(MxLock&&) = delete;
  const bool ok;
 private:
  SemaphoreHandle_t m_;
};

void record(const char* text) {
  const uint32_t h = fnv(text);
  const MxLock l(s_mx);
  if (!l.ok) { return; }   // khoá kẹt: bỏ dòng này (không treo người gọi)
  for (size_t i = 0; i < s_pending; i++) { Slot& s = s_ring[i]; if (s.hash == h) { s.n++; return; } }   // lặp trong cùng đợt chờ ghi
  if (s_pending >= s_ring.size()) { s_lost++; return; }
  Slot& s = s_ring[s_pending++];
  const time_t t = time(nullptr);
  s.t = t > 1700000000 ? static_cast<int64_t>(t) : 0; s.up = millis() / 1000; s.n = 1; s.hash = h;
#ifndef GW_SIM
  s.heap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT); s.heapMin = heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
#endif
  // flawfinder: ignore — chép có giới hạn kích thước đích, luôn kết thúc bằng 0
  (void)snprintf(s.msg.data(), s.msg.size(), "%s", text);
}
}  // namespace

void logErr(const char* fmt, ...) {   // NOLINT(cert-dcl50-cpp): như logf — định dạng là hằng, trình biên dịch kiểm (format(printf))
  // flawfinder: ignore — bộ đệm cố định, vsnprintf giới hạn theo sizeof
  char buf[kErrLineMax];
  va_list ap;   // NOLINT(cppcoreguidelines-init-variables): va_list là struct trên Xtensa — khởi tạo bằng va_start
  va_start(ap, fmt);
  // flawfinder: ignore — định dạng là chuỗi hằng ở mọi lời gọi (format(printf))
  if (vsnprintf(buf, sizeof buf, fmt, ap) < 0) { buf[0] = 0; }
  va_end(ap);
  logf("LỖI NGHIÊM TRỌNG: %s", buf);
  record(buf);
}

bool errLogPending() { const MxLock l(s_mx); return l.ok && (s_pending > 0 || s_lost > 0); }

void errLogFlush() {
  std::array<Slot, kErrRamSlots> take{};   // chép ra rồi nhả khoá: thread khác ghi lỗi không phải chờ flash
  size_t n = 0; uint32_t lost = 0;
  {
    const MxLock l(s_mx);
    if (!l.ok) { return; }
    n = s_pending; lost = s_lost;
    for (size_t i = 0; i < n; i++) { take[i] = s_ring[i]; }
    s_pending = 0; s_lost = 0;
  }
  if (!n && !lost) { return; }
  const MxLock f(s_fileMx);
  if (!f.ok) { return; }
  File out = LittleFS.open(kErr, "a");
  if (!out) { return; }
  const uint32_t now = millis();
  for (size_t i = 0; i < n; i++) {
    Slot& s = take[i];
    Seen* seen = nullptr;
    for (auto& x : s_seen) { if (x.at && x.hash == s.hash) { seen = &x; break; } }
    if (seen && now - seen->at < kErrRepeatMs) { seen->extra += s.n; continue; }   // vừa ghi cùng nội dung: chỉ đếm
    const uint32_t count = s.n + (seen ? seen->extra : 0);
    if (!seen) { seen = &s_seen[s_seenNext]; s_seenNext = (s_seenNext + 1) % s_seen.size(); seen->hash = s.hash; }
    seen->at = now ? now : 1; seen->extra = 0;
    JsonDocument d;   // đường sự kiện hiếm (không phải nhịp điều khiển): cấp phát được
    d["t"] = s.t; d["up"] = s.up; d["fw"] = FW_VERSION; d["heap"] = s.heap; d["heapMin"] = s.heapMin; d["n"] = count; d["x"] = s.msg.data();
    serializeJson(d, out); out.print('\n');
    diagAdd("err", s.msg.data(), count, s.t);
  }
  if (lost) { out.printf("{\"up\":%u,\"fw\":\"%s\",\"x\":\"mất %u lỗi (vòng RAM đầy)\"}\n", static_cast<unsigned>(millis() / 1000), FW_VERSION, static_cast<unsigned>(lost)); }
  const size_t sz = out.size(); out.close();
  if (sz > kErrLogMax) { LittleFS.remove(kErrOld); LittleFS.rename(kErr, kErrOld); }
}

String errRecent(int n) {
  errLogFlush();   // gồm cả lỗi còn trong RAM
  const MxLock f(s_fileMx);
  if (!f.ok) { return "[]"; }
  std::vector<String> lines;
  for (const char* p : {kErrOld, kErr}) {
    File fl = LittleFS.open(p, "r"); if (!fl) { continue; }
    // analyze-ok(R3): đọc tệp nhật ký trên flash — kích thước có hạn (2 × 16 KB), không chờ ngoại vi
    while (fl.available()) { String s = fl.readStringUntil('\n'); s.trim(); if (s.length()) { lines.push_back(s); if (static_cast<int>(lines.size()) > n) { lines.erase(lines.begin()); } } }
    fl.close();
  }
  String out = "[";
  for (size_t i = 0; i < lines.size(); i++) { if (i) { out += ','; } out += lines[i]; }
  return out + "]";
}

void errBootCheck() {
  const String br = bootReason();
  if (br != "power_on" && br != "sw" && br != "sim" && br != "deepsleep") { logErr("Khởi động lại bất thường: %s", br.c_str()); }
#ifndef GW_SIM
  if (esp_core_dump_image_check() != ESP_OK) { return; }   // không có core dump (hoặc hỏng)
  static esp_core_dump_summary_t s;   // ~ vài trăm byte: tĩnh, không chiếm stack của setup()
  if (esp_core_dump_get_summary(&s) == ESP_OK) {
    // flawfinder: ignore — bộ đệm cố định, snprintf giới hạn theo kích thước còn lại
    char bt[12 * 16 + 1] = {};
    size_t pos = 0;
    const uint32_t depth = s.exc_bt_info.depth < 16 ? s.exc_bt_info.depth : 16;
    for (uint32_t i = 0; i < depth && pos + 12 < sizeof bt; i++) {
      const int w = snprintf(bt + pos, sizeof bt - pos, " 0x%08x", static_cast<unsigned>(s.exc_bt_info.bt[i]));
      if (w < 0) { break; }
      pos += static_cast<size_t>(w);
    }
    // 8 ký tự đầu của mã ELF: chép CÓ GIỚI HẠN tường minh (cắt là có chủ đích — snprintf cắt ngầm bị -Wformat-truncation báo)
    std::array<char, 9> elfBuf{};
    const char* sha = reinterpret_cast<const char*>(s.app_elf_sha256);
    for (size_t i = 0; i + 1 < elfBuf.size() && i < sizeof s.app_elf_sha256 && sha[i] != '\0'; i++) { elfBuf[i] = sha[i]; }
    const char* elf = elfBuf.data();
    logErr("CRASH task \"%s\" PC 0x%08x cause %u vaddr 0x%08x%s · backtrace%s · elf %s",
           s.exc_task, static_cast<unsigned>(s.exc_pc), static_cast<unsigned>(s.ex_info.exc_cause), static_cast<unsigned>(s.ex_info.exc_vaddr),
           s.exc_bt_info.corrupted ? " (backtrace hỏng)" : "", bt, elf);
    evLog("crash", String("Board bị lỗi phần mềm (crash) ở task \"") + s.exc_task + "\" — đã tự khởi động lại; chi tiết trong nhật ký lỗi (/api/errors)", true);
  }
  (void)esp_core_dump_image_erase();   // đã báo: xoá để lần sau không báo lại
#endif
}
