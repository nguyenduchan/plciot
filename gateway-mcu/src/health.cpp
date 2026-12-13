// SỨC KHOẺ BOARD (kiểu health-manager của telematics): đo định kỳ RAM trong, khối liền, PSRAM, flash, stack, task im lâu, nhiệt độ
// và khởi động lại bất thường; CHỈ gửi lên server (gw/<id>/fwq {q:"hl"}) khi ĐỔI MỨC (ok ↔ warn ↔ crit) — không gửi liên tục — kèm
// ảnh chụp các số đo để server có bối cảnh. Mỗi ngày MỘT bản tổng hợp ({k:"day", a:{<số đo>:[trung bình, min, max]}}) dù không vượt ngưỡng, để server vẽ xu hướng và đoán sớm. Server: cloud/app/src/gatewayHealth.js.
// LỖI KHÔNG MẤT KHI OFFLINE / KHỞI ĐỘNG LẠI: hàng đợi bản tin (/health.q) và log chi tiết (/health.dump) được lưu vào flash, gửi khi có mạng lại
// (kèm giờ board lúc xảy ra → server biết lỗi xảy ra khi nào dù báo trễ). Chạy ở thread cloud (healthService), không đụng vòng đọc / điều khiển. Ngưỡng: consts.h (kHealth*). Bản tin chưa gửi được (mất mạng)
// giữ tối đa kQ bản, bản cũ nhất bỏ trước; server bỏ bản trùng theo "ref".
#include "gw.h"
#include "consts.h"
#include <Preferences.h>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#ifndef GW_SIM
#include <LittleFS.h>
#include <esp_heap_caps.h>
#include <esp_random.h>
#endif

namespace {
enum class Lv : uint8_t { Ok, Warn, Crit };
const char* lvName(Lv l) { return l == Lv::Crit ? "crit" : l == Lv::Warn ? "warn" : "ok"; }

constexpr size_t kQ = 8;
std::array<String, kQ> s_q;
size_t s_qN = 0;
uint32_t s_lastSend = 0, s_lastSample = 0, s_lastSnap = 0;
bool s_bootSnapSent = false;
bool s_started = false, s_crashChecked = false;
uint32_t s_liveUntil = 0, s_liveEveryMs = kHealthLiveMs, s_lastLive = 0;   // s_liveUntil = 0: không gửi dày
String s_liveMsg;                                                          // bản live chưa gửi (chỉ giữ MỘT bản mới nhất, không xếp hàng)

struct Metric { const char* kind; Lv lv = Lv::Ok; uint32_t sentAt = 0; };
enum Idx : size_t { M_HEAP, M_BLOCK, M_PSRAM, M_FS, M_STACK, M_GAP, M_TEMP, M_CRASH, M_DEV, M_COUNT };
std::array<Metric, M_COUNT> s_m = {{{"heap"}, {"block"}, {"psram"}, {"fs"}, {"stack"}, {"gap"}, {"temp"}, {"crash"}, {"dev"}}};

/// Tích luỹ trong ngày: trung bình / min / max của từng số đo (mỗi lần đo; xoá sau khi gửi bản tổng hợp).
struct Acc { double sum = 0, mn = 0, mx = 0; uint32_t n = 0;
  void add(double v) { if (n == 0U) { mn = v; mx = v; } else { if (v < mn) { mn = v; } if (v > mx) { mx = v; } } sum += v; n++; } };
struct Day { Acc heap, block, psram, fs, stack, gap, temp; };
Day s_day;

struct Snap {
  uint32_t heapFree = 0, heapBlock = 0, heapMin = 0, psramPct = 100, fsPct = 0, stackMin = 0, gapPct = 0, up = 0;
  int temp = 0; bool hasTemp = false;
  const char* stackTask = ""; const char* gapTask = "";
  uint32_t crashN = 0;
};
Snap s_snap;

#ifndef GW_SIM
const char* const kQFile = "/health.q";         // hàng đợi bản tin chưa gửi (mỗi dòng một bản)
const char* const kDumpFile = "/health.dump";   // dòng 1 = ref, phần còn lại = JSON log chi tiết chưa gửi hết
#endif

/// Bộ cấp phát ArduinoJson vào PSRAM (dự phòng RAM trong): tài liệu log chi tiết dựng đúng lúc RAM trong đang thấp, không được ăn thêm.
struct PsAlloc final : ArduinoJson::Allocator {
  PsAlloc() = default;
  virtual ~PsAlloc() = default;
  PsAlloc(const PsAlloc&) = delete; PsAlloc& operator=(const PsAlloc&) = delete; PsAlloc(PsAlloc&&) = delete; PsAlloc& operator=(PsAlloc&&) = delete;
#ifndef GW_SIM
  void* allocate(size_t n) override { void* p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); return p != nullptr ? p : malloc(n); }   // NOLINT(cppcoreguidelines-no-malloc)
  void deallocate(void* p) override { heap_caps_free(p); }
  void* reallocate(void* p, size_t n) override { return heap_caps_realloc(p, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
#else
  void* allocate(size_t n) override { return malloc(n); }   // NOLINT(cppcoreguidelines-no-malloc)
  void deallocate(void* p) override { free(p); }            // NOLINT(cppcoreguidelines-no-malloc)
  void* reallocate(void* p, size_t n) override { return realloc(p, n); }   // NOLINT(cppcoreguidelines-no-malloc)
#endif
} s_psAlloc;

// Log chi tiết đang chờ gửi (MỘT bản, trong PSRAM). Gửi từng mảnh {q:"hl",k:"dump",ref,i,last,d}; server ghép theo ref rồi lưu.
char* s_dump = nullptr; size_t s_dumpLen = 0, s_dumpPos = 0; uint16_t s_dumpIdx = 0; String s_dumpRef;
std::array<uint32_t, M_COUNT> s_lastDump{};   // theo loại số đo; trước đây cố định 8 phần tử → loại thứ 9 (dev) ném out_of_range → abort
uint32_t s_dumpHourAt = 0, s_dumpHourN = 0;

void dumpFree() {
#ifndef GW_SIM
  heap_caps_free(s_dump);
#else
  free(s_dump);   // NOLINT(cppcoreguidelines-no-malloc)
#endif
  s_dump = nullptr; s_dumpLen = 0; s_dumpPos = 0; s_dumpIdx = 0; s_dumpRef = String();
#ifndef GW_SIM
  LittleFS.remove(kDumpFile);
#endif
}

void qPersist(const std::array<String, 8>& q, size_t n) {
#ifndef GW_SIM
  if (n == 0U) { LittleFS.remove(kQFile); return; }
  File f = LittleFS.open(kQFile, "w");
  if (!f) { return; }
  for (size_t i = 0; i < n; i++) { f.println(q.at(i)); }
  f.close();
#else
  (void)q; (void)n;
#endif
}

size_t qLoad(std::array<String, 8>& q) {
  size_t n = 0;
#ifndef GW_SIM
  File f = LittleFS.open(kQFile, "r");
  if (!f) { return 0; }
  while (f.available() && n < q.size()) {
    String line = f.readStringUntil('\n'); line.trim();
    if (line.length() > 2U && line.startsWith("{")) { q.at(n++) = line; }
  }
  f.close();
#else
  (void)q;
#endif
  return n;
}

String newRef() {
  std::array<char, 17> r{};
#ifndef GW_SIM
  snprintf(r.data(), r.size(), "%08x%08x", static_cast<unsigned>(esp_random()), static_cast<unsigned>(esp_random()));   // NOLINT(cert-err33-c): ref chỉ để chống trùng
#else
  snprintf(r.data(), r.size(), "%08x%08x", static_cast<unsigned>(millis()), static_cast<unsigned>(s_qN));
#endif
  return String(r.data());
}

void addSnap(JsonObject s) {
  s["hf"] = s_snap.heapFree; s["hb"] = s_snap.heapBlock; s["hm"] = s_snap.heapMin; s["pf"] = s_snap.psramPct; s["fu"] = s_snap.fsPct;
  s["sf"] = s_snap.stackMin; s["sn"] = s_snap.stackTask; s["gp"] = s_snap.gapPct; s["gn"] = s_snap.gapTask; s["up"] = s_snap.up;
  if (s_snap.hasTemp) { s["tc"] = s_snap.temp; }
  s["rb"] = bootReason(); s["cc"] = s_snap.crashN;
}

void putAcc(JsonObject a, const char* k, const Acc& c) {
  if (c.n == 0U) { return; }
  const JsonArray r = a[k].to<JsonArray>();
  r.add(static_cast<int64_t>(c.sum / static_cast<double>(c.n) + 0.5)); r.add(static_cast<int64_t>(c.mn)); r.add(static_cast<int64_t>(c.mx));
}

void liveBuild() {
  JsonDocument d;
  d["q"] = "hl"; d["k"] = "live"; d["ts"] = timeSynced() ? static_cast<int64_t>(time(nullptr)) : 0;
  addSnap(d["s"].to<JsonObject>());
  d["every"] = s_liveEveryMs / 1000U;
  s_liveMsg = String(); serializeJson(d, s_liveMsg);
}

String enqueue(const char* kind, Lv lv, double value, double threshold, const char* detail) {
  JsonDocument d;
  const String ref = newRef();
  d["q"] = "hl"; d["ref"] = ref; d["ts"] = timeSynced() ? static_cast<int64_t>(time(nullptr)) : 0; d["k"] = kind;
  const bool isDay = strcmp(kind, "day") == 0;
  if (isDay) {
    const JsonObject a = d["a"].to<JsonObject>();
    putAcc(a, "heap", s_day.heap); putAcc(a, "block", s_day.block); putAcc(a, "psram", s_day.psram); putAcc(a, "fs", s_day.fs);
    putAcc(a, "stack", s_day.stack); putAcc(a, "gap", s_day.gap); putAcc(a, "temp", s_day.temp);
    s_day = Day{};
  }
  if (strcmp(kind, "snap") == 0) { d["boot"] = 1; }   // gói "vừa khởi động": server coi mức cảnh báo cũ là lỗi thời (board chỉ báo khi ĐỔI mức)
  if (!isDay) { d["lv"] = lvName(lv); d["v"] = value; d["th"] = threshold; if (detail != nullptr && *detail != '\0') { d["t"] = detail; } }
  addSnap(d["s"].to<JsonObject>());
  String j; serializeJson(d, j);
  if (s_qN == kQ) { for (size_t i = 1; i < kQ; i++) { s_q[i - 1] = s_q[i]; } s_qN--; }   // đầy: bỏ bản cũ nhất
  s_q[s_qN++] = j;
  qPersist(s_q, s_qN);   // sống qua khởi động lại / mất mạng
  return ref;
}

/// Dựng log chi tiết (vượt ngưỡng): ảnh chụp số đo, bảng task (stack dư, im lâu), heap theo nhóm kích thước, sự kiện + lỗi gần đây, console. Giữ trong PSRAM.
void dumpBuild(const char* kind, Lv lv, double value, double threshold, const char* detail, const String& ref, size_t idx) {
  if (s_dump != nullptr) { return; }   // đang gửi bản trước
  const uint32_t now = millis();
  if (s_lastDump.at(idx) != 0U && now - s_lastDump.at(idx) < kHealthDumpGapMs) { return; }
  if (s_dumpHourAt == 0U || now - s_dumpHourAt >= 3600UL * 1000U) { s_dumpHourAt = now != 0U ? now : 1U; s_dumpHourN = 0; }
  if (s_dumpHourN >= kHealthDumpPerHour) { return; }
  JsonDocument d(&s_psAlloc);
  d["fw"] = FW_VERSION; d["k"] = kind; d["lv"] = lvName(lv); d["v"] = value; d["th"] = threshold;
  if (detail != nullptr && *detail != '\0') { d["t"] = detail; }
  addSnap(d["s"].to<JsonObject>());
  wdtDiag(d["wd"].to<JsonObject>());
  debugMemSnapshot(d["mem"].to<JsonObject>());
  deserializeJson(d["ev"].to<JsonVariant>(), evRecent(12));
  deserializeJson(d["err"].to<JsonVariant>(), errRecent(10));
  d["con"] = conRecent(kHealthDumpConsole);
  if (measureJson(d) > kHealthDumpMax) { d["con"] = conRecent(600); }
  if (measureJson(d) > kHealthDumpMax) { d.remove("ev"); }
  const size_t len = measureJson(d);
  if (len == 0U || len > kHealthDumpMax) { return; }
#ifndef GW_SIM
  s_dump = static_cast<char*>(heap_caps_malloc(len + 1U, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
#else
  s_dump = static_cast<char*>(malloc(len + 1U));   // NOLINT(cppcoreguidelines-no-malloc)
#endif
  if (s_dump == nullptr) { return; }
  s_dumpLen = serializeJson(d, s_dump, len + 1U); s_dumpPos = 0; s_dumpIdx = 0; s_dumpRef = ref;
  s_lastDump.at(idx) = now != 0U ? now : 1U; s_dumpHourN++;
#ifndef GW_SIM
  File f = LittleFS.open(kDumpFile, "w");   // lưu để không mất khi board khởi động lại / còn offline
  if (f) { f.println(ref); f.write(reinterpret_cast<const uint8_t*>(s_dump), s_dumpLen); f.close(); }
#endif
}

/// Nạp lại log chi tiết chưa gửi hết từ flash (sau khởi động lại).
void dumpLoad() {
#ifndef GW_SIM
  File f = LittleFS.open(kDumpFile, "r");
  if (!f) { return; }
  String ref = f.readStringUntil('\n'); ref.trim();
  const size_t len = f.size() > f.position() ? static_cast<size_t>(f.size() - f.position()) : 0U;
  if (ref.length() >= 8U && len > 0U && len <= kHealthDumpMax) {
    s_dump = static_cast<char*>(heap_caps_malloc(len + 1U, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (s_dump != nullptr) { s_dumpLen = f.readBytes(s_dump, len); s_dump[s_dumpLen] = 0; s_dumpPos = 0; s_dumpIdx = 0; s_dumpRef = ref; }
  }
  f.close();
  if (s_dump == nullptr) { LittleFS.remove(kDumpFile); }
#endif
}

/// Mảnh kế tiếp của log chi tiết (không cắt giữa ký tự UTF-8); rỗng khi không có gì chờ.
String dumpNextChunk(bool& last, size_t& used) {
  last = false; used = 0;
  if (s_dump == nullptr || s_dumpPos >= s_dumpLen) { return String(); }
  size_t n = s_dumpLen - s_dumpPos;
  if (n > kHealthDumpChunk) { n = kHealthDumpChunk; while (n > 0U && (static_cast<uint8_t>(s_dump[s_dumpPos + n]) & 0xC0U) == 0x80U) { n--; } }
  std::array<char, kHealthDumpChunk + 1> part{};
  if (n > kHealthDumpChunk) { n = kHealthDumpChunk; }
  memcpy(part.data(), s_dump + s_dumpPos, n);   // flawfinder: ignore — n <= kHealthDumpChunk, part dài kHealthDumpChunk + 1
  part[n] = 0;
  JsonDocument m;
  m["q"] = "hl"; m["k"] = "dump"; m["ref"] = s_dumpRef; m["i"] = s_dumpIdx; m["d"] = static_cast<const char*>(part.data());
  used = n;
  last = s_dumpPos + n >= s_dumpLen;
  if (last) { m["last"] = true; }
  String j; serializeJson(m, j);
  return j;
}

/// Mức của một số đo. lowerIsWorse: heap/block/psram/stack (càng thấp càng xấu). Trễ 10%: muốn hạ mức phải vượt ngưỡng một khoảng.
Lv levelOf(Lv cur, double v, double warn, double crit, bool lowerIsWorse) {
  const double sgn = lowerIsWorse ? -1.0 : 1.0;
  const double x = v * sgn, w = warn * sgn, c = crit * sgn;
  const double slack = (warn < 0 ? -warn : warn) * 0.1;
  if (x >= c) { return Lv::Crit; }
  if (cur == Lv::Crit && x >= c - slack) { return Lv::Crit; }
  if (x >= w) { return Lv::Warn; }
  if (cur != Lv::Ok && x >= w - slack) { return cur == Lv::Crit ? Lv::Warn : cur; }
  return Lv::Ok;
}

void judge(Idx i, double v, double warn, double crit, bool lowerIsWorse, const char* detail = nullptr) {
  Metric& m = s_m.at(i);
  const Lv now = levelOf(m.lv, v, warn, crit, lowerIsWorse);
  const uint32_t t = millis() != 0U ? millis() : 1U;
  const bool changed = now != m.lv;
  const bool repeat = now == Lv::Crit && m.sentAt != 0U && t - m.sentAt >= kHealthRepeatMs;   // đang crit kéo dài: nhắc lại mỗi giờ
  if (changed || repeat) {
    const String ref = enqueue(m.kind, now, v, now == Lv::Crit ? crit : warn, detail);
    m.sentAt = t;
    if (now != Lv::Ok && changed) { dumpBuild(m.kind, now, v, now == Lv::Crit ? crit : warn, detail, ref, static_cast<size_t>(i)); }
  }
  m.lv = now;
}

void sample() {
  WdtHealth w; wdtHealth(w);
  s_snap.up = millis() / 1000U;
  s_snap.stackMin = w.stackFreeMin; s_snap.stackTask = w.stackTask;
  s_snap.gapPct = w.gapPct; s_snap.gapTask = w.gapTask;
  s_day.stack.add(w.stackFreeMin); s_day.gap.add(w.gapPct);
#ifndef GW_SIM
  s_snap.heapFree = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  s_snap.heapBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  s_snap.heapMin = heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  const size_t pt = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
  s_snap.psramPct = pt != 0U ? static_cast<uint32_t>((static_cast<uint64_t>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)) * 100U) / pt) : 100U;
  const size_t ft = LittleFS.totalBytes();
  s_snap.fsPct = ft != 0U ? static_cast<uint32_t>((static_cast<uint64_t>(LittleFS.usedBytes()) * 100U) / ft) : 0U;
  const float tc = temperatureRead();
  s_snap.hasTemp = tc > -40.0F && tc < 150.0F; s_snap.temp = static_cast<int>(tc);
  s_day.heap.add(s_snap.heapFree); s_day.block.add(s_snap.heapBlock); s_day.psram.add(s_snap.psramPct); s_day.fs.add(s_snap.fsPct);
  if (s_snap.hasTemp) { s_day.temp.add(s_snap.temp); }
  judge(M_HEAP, s_snap.heapFree, kHealthHeapWarn, kHealthHeapCrit, true);
  judge(M_BLOCK, s_snap.heapBlock, kHealthBlockWarn, kHealthBlockCrit, true);
  if (pt != 0U) { judge(M_PSRAM, s_snap.psramPct, kHealthPsramWarnPct, kHealthPsramCritPct, true); }
  if (ft != 0U) { judge(M_FS, s_snap.fsPct, kHealthFsWarnPct, kHealthFsCritPct, false); }
  if (s_snap.hasTemp) { judge(M_TEMP, s_snap.temp, kHealthTempWarn, kHealthTempCrit, false); }
#endif
  { char dn[96]; const int nd = engineDevFaults(dn, sizeof(dn)); judge(M_DEV, nd, kHealthDevWarn, kHealthDevCrit, false, nd > 0 ? dn : nullptr); }   // thiết bị RS485 / TCP không phản hồi → báo cả chủ trạm
  judge(M_STACK, s_snap.stackMin, kHealthStackWarn, kHealthStackCrit, true, w.stackTask);
  judge(M_GAP, s_snap.gapPct, kHealthGapWarnPct, kHealthGapCritPct, false, w.gapTask);
}

bool abnormal(const String& r) {
  return r == "panic" || r == "int_wdt" || r == "task_wdt" || r == "wdt" || r == "brownout" || r.startsWith("wdt:");
}

/// Khởi động lại bất thường: đếm LIÊN TIẾP (NVS) — sập lặp lại là vòng lặp cần sửa gấp. Chạy ổn kHealthStableMs thì xoá đếm.
void crashAtBoot() {
  Preferences p; p.begin("gw", false);
  uint32_t n = static_cast<uint32_t>(p.getString("hcrash", "0").toInt());   // chuỗi: Preferences của bản giả lập chỉ có getString / putString
  const String r = bootReason();
  if (abnormal(r)) {
    n++; p.putString("hcrash", String(n));
    const Lv lv = n >= kHealthCrashCrit ? Lv::Crit : Lv::Warn;
    s_m.at(M_CRASH).lv = lv; s_m.at(M_CRASH).sentAt = millis() != 0U ? millis() : 1U;
    const String ref = enqueue("crash", lv, n, lv == Lv::Crit ? kHealthCrashCrit : kHealthCrashWarn, r.c_str());
    dumpBuild("crash", lv, n, lv == Lv::Crit ? kHealthCrashCrit : kHealthCrashWarn, r.c_str(), ref, static_cast<size_t>(M_CRASH));   // evRecent / errRecent đọc từ flash: còn lại sau khi sập
  }
  p.end();
  s_snap.crashN = n;
}

void crashStable() {
  if (s_snap.crashN == 0U || millis() < kHealthStableMs || s_m.at(M_CRASH).lv == Lv::Ok) { if (s_snap.crashN == 0U) { s_crashChecked = true; } return; }
  Preferences p; p.begin("gw", false); p.putString("hcrash", "0"); p.end();
  s_snap.crashN = 0; s_m.at(M_CRASH).lv = Lv::Ok;
  enqueue("crash", Lv::Ok, 0, kHealthCrashWarn, "ổn định trở lại");
  s_crashChecked = true;
}
}  // namespace

void healthLive(uint32_t sec, uint32_t holdSec) {
  if (sec == 0U) { s_liveUntil = 0; s_liveMsg = String(); return; }
  sec = sec < kHealthLiveMinSec ? kHealthLiveMinSec : sec > kHealthLiveMaxSec ? kHealthLiveMaxSec : sec;
  const uint32_t hold = holdSec == 0U ? kHealthLiveHoldMs : (holdSec > kHealthLiveHoldMaxSec ? kHealthLiveHoldMaxSec : holdSec) * 1000U;
  s_liveEveryMs = sec * 1000U;
  const uint32_t until = millis() + hold;
  s_liveUntil = until != 0U ? until : 1U;
}

void healthService(bool linked, bool (*send)(const String&)) {
  const uint32_t now = millis();
  if (!s_started) {
    s_started = true; s_lastSample = now; s_lastSnap = now;
    s_qN = qLoad(s_q); dumpLoad();   // lỗi chưa gửi từ lần chạy trước
    crashAtBoot();
  }
  if (now - s_lastSample >= kHealthSampleMs) { s_lastSample = now; sample(); }
  if (!s_crashChecked) { crashStable(); }
  if (linked && !s_bootSnapSent) { s_bootSnapSent = true; sample(); enqueue("snap", Lv::Ok, 0, 0, nullptr); }
  if (linked && now - s_lastSnap >= kHealthDayMs) { s_lastSnap = now; sample(); enqueue("day", Lv::Ok, 0, 0, nullptr); }
  if (s_liveUntil != 0U) {
    if (static_cast<int32_t>(s_liveUntil - now) <= 0) { s_liveUntil = 0; s_liveMsg = String(); }   // hết hạn: về nhịp thường
    else if (linked && now - s_lastLive >= s_liveEveryMs) { s_lastLive = now; sample(); liveBuild(); }
  }
  if (linked && s_liveMsg.length() > 0U && now - s_lastSend >= 1000U && send(s_liveMsg)) { s_liveMsg = String(); s_lastSend = now != 0U ? now : 1U; return; }
  if (linked && s_qN == 0U && s_dump != nullptr && now - s_lastSend >= 2000U) {   // bản tin thường gửi hết rồi mới tới log chi tiết
    bool last = false; size_t used = 0;
    const String chunk = dumpNextChunk(last, used);
    if (chunk.length() == 0U || used == 0U) { dumpFree(); }
    else if (send(chunk)) {
      s_lastSend = now != 0U ? now : 1U; s_dumpIdx++; s_dumpPos += used;
      if (last) { dumpFree(); }
    }
    return;
  }
  if (!linked || s_qN == 0U || now - s_lastSend < 2000U) { return; }
  if (send(s_q[0])) {
    for (size_t i = 1; i < s_qN; i++) { s_q[i - 1] = s_q[i]; }
    s_qN--; s_q[s_qN] = String();
    qPersist(s_q, s_qN);
    s_lastSend = now != 0U ? now : 1U;
  }
}
