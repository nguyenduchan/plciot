// SCRIPT LOGIC (Berry, packages/script-engine) — docs/GATEWAY-SCRIPT.md. Firmware giống nhau trên mọi gateway; script là DỮ LIỆU
// (/script.json), đổi qua PUT /api/script (LAN, hoặc server gửi rpc đã ký).
//
// Script CHỈ ĐỀ NGHỊ. Mọi lệnh ra vẫn qua các lớp chặn của board:
//   - giới hạn đặt lúc thêm thiết bị: min / max, chỉ đọc, tạm dừng, thời gian tối thiểu giữa hai lần bật/tắt;
//   - chương trình logic (/offline.json): điều kiện (need), liên động (block), thời gian chạy tối đa (maxon);
//   - chế độ an toàn, khoá thiết bị, PC giữ lease.
// NHƯỜNG: đầu ra đã có hẹn giờ / tự động của chủ trạm / logic mất mạng đang chạy, hoặc vừa thao tác tay (tới khi nạp lại script).
// LỖI (chạy quá lâu, hết bộ nhớ, lỗi chạy): script dừng, đầu ra nó đang bật được TẮT.
//
// Thread: máy ảo chỉ chạy trên task "script"; main áp lệnh DO (scriptIoTick); task đọc ghi thiết bị RS485/TCP (scriptDrainWrites).
#include "gw.h"
#include "script_host.h"
#include <LittleFS.h>
#include <Preferences.h>
#include <array>
#include <cmath>
#include <ctime>
#include <map>
#include <esp_timer.h>
#ifndef GW_SIM
#include <esp_heap_caps.h>
#endif

namespace {
const char* const kScriptPath = "/script.json";
const char* const kScriptTmp = "/script.tmp";

struct Out {                          // đề nghị ghi một field của thiết bị ngoài
  double want = 0, sent = 0;
  bool hasSent = false, paused = false;
  bool resend = false;               // vừa nhường (giờ hẹn / tự động): ghi lại khi được điều khiển tiếp
  uint32_t sentAt = 0, tryAt = 0, toggleAt = 0;
  String err;
};
enum class SState : uint8_t { None, Running, Fault, Disabled };
const char* const kStates[] = {"none", "running", "fault", "disabled"};

struct Cmd { bool pending = false; String src; String err; };

SemaphoreHandle_t s_smx = xSemaphoreCreateRecursiveMutex();   // trạng thái chia sẻ; KHÔNG giữ khi gọi hàm lấy Lock / IoLock
SemaphoreHandle_t s_putMx = xSemaphoreCreateRecursiveMutex(); // một lần nạp mỗi lúc
struct SLock {
  SLock() { lockTake(s_smx, "script"); }
  ~SLock() { xSemaphoreGiveRecursive(s_smx); }
  SLock(const SLock&) = delete; SLock& operator=(const SLock&) = delete; SLock(SLock&&) = delete; SLock& operator=(SLock&&) = delete;
};
TaskHandle_t s_task = nullptr;
Cmd s_cmd;

SState s_state = SState::None;
String s_err, s_name, s_id, s_by, s_sha, s_src;
uint32_t s_rev = 0, s_ver = 0, s_ticks = 0, s_tickMs = 0, s_maxTickMs = 0, s_startedAt = 0;
bool s_healthy = false;

uint8_t s_doReq = 0, s_doWant = 0, s_doPaused = 0, s_doOwned = 0, s_doRelease = 0;
uint8_t s_pulseReq = 0, s_pulseUsed = 0;   // do_pulse: đề nghị MỘT LẦN chờ main áp; chân script đã dùng cho xung
std::array<uint32_t, 8> s_pulseMs{};
std::array<String, 8> s_doWhy;
std::array<const char*, 8> s_doCode{};     // mã cho do_why(n): chuỗi hằng, nullptr / "" = không bị chặn
static_assert(SH_PULSE_MIN_MS == kPulseMinMs && SH_PULSE_MAX_MS == kPulseMaxMs, "giới hạn xung của máy ảo phải khớp consts.h");
std::map<String, Out> s_outs;
std::array<String, kScriptLogLines> s_log;
size_t s_logHead = 0, s_logCount = 0;
String s_lastLine;
uint32_t s_lineSec = 0; unsigned s_lineN = 0;

/// Nhật ký của script (USB + GET /api/script). Dòng lặp liền nhau và quá nhiều dòng mỗi giây bị bỏ.
void note(const String& line) {
  {
    const SLock l;
    const uint32_t sec = millis() / 1000;
    if (sec != s_lineSec) { s_lineSec = sec; s_lineN = 0; }
    if (line == s_lastLine || ++s_lineN > kScriptLogPerSec) { return; }
    s_lastLine = line;
    String stamp = line;
    if (timeTrusted()) {
      const int64_t loc = static_cast<int64_t>(time(nullptr)) + static_cast<int64_t>(offlineTzMin()) * 60;
      const int sec2 = static_cast<int>((loc % 86400 + 86400) % 86400);
      // flawfinder: ignore — bộ đệm cố định, snprintf giới hạn theo sizeof
      char b[16] = {};
      if (snprintf(b, sizeof b, "%02d:%02d:%02d ", sec2 / 3600, (sec2 / 60) % 60, sec2 % 60) > 0) { stamp = String(b) + line; }
    }
    s_log[s_logHead] = stamp;
    s_logHead = (s_logHead + 1) % s_log.size();
    if (s_logCount < s_log.size()) { s_logCount++; }
  }
  logf("Script: %s", line.c_str());
}

bool findField(const String& key, Field& out) {
  const Lock l;
  for (const auto& f : g_cfg.pack) { if (f.child + "." + f.field == key) { out = f; return true; } }
  return false;
}
void limitsOf(const Field& f, sh_field& o) {
  o.writable = f.access != Access::Read; o.local = f.localIo(); o.enabled = f.enabled;
  o.has_min = f.hasMin; o.min = f.min; o.has_max = f.hasMax; o.max = f.max;
  if (f.vmap) { o.has_min = 1; o.min = 0; o.has_max = 1; o.max = 1; }   // nút bật/tắt có giá trị ghi riêng: chỉ 1/0
}
uint32_t freshMs() { return max<uint32_t>(10000, static_cast<uint32_t>(max(0, g_cfg.pollMs)) * 5); }
/// DO đã khai thành field và field đó đang tạm dừng / chỉ đọc → script không được đụng.
bool doBlockedByConfig(int ch) {
  const Lock l;
  for (const auto& f : g_cfg.pack) { if (f.localIo() && f.addr == 20 + ch && (!f.enabled || f.access == Access::Read)) { return true; } }
  return false;
}

// ------------------------------------------------------------ cổng vào/ra của máy ảo (chạy trên task "script")
int ioDiCb(void*, int ch) { return (ioDi() >> (ch - 1)) & 1; }
int ioGetDoCb(void*, int ch) { return (ioDo() >> (ch - 1)) & 1; }
void ioSetDoCb(void*, int ch, int on) {
  const uint8_t b = static_cast<uint8_t>(1U << (ch - 1));
  const SLock l;
  s_doReq |= b;
  s_doWant = static_cast<uint8_t>(on ? (s_doWant | b) : (s_doWant & ~b));
  s_pulseReq = static_cast<uint8_t>(s_pulseReq & ~b);
}
void ioDoPulseCb(void*, int ch, uint32_t ms) {
  const uint8_t b = static_cast<uint8_t>(1U << (ch - 1));
  const SLock l;
  s_pulseReq |= b; s_pulseUsed |= b; s_pulseMs[static_cast<size_t>(ch - 1)] = ms;
  s_doReq = static_cast<uint8_t>(s_doReq & ~b);   // xung thay cho việc giữ mức
  s_doWant = static_cast<uint8_t>(s_doWant & ~b);
}
void ioDiInfoCb(void*, int ch, sh_di* o) {
  const DiStats d = ioDiStats(ch - 1);
  o->rises = d.rises; o->rise_seq = d.riseSeq; o->falls = d.falls; o->state_ms = d.stateMs;
}
void ioDoInfoCb(void*, int ch, sh_do* o) {
  o->wait_ms = ioDoWaitMs(static_cast<uint8_t>(ioDo() ^ (1U << (ch - 1))));
  o->state_ms = ioDoStateMs(ch - 1);   // lấy IoLock: gọi TRƯỚC SLock
  const SLock l;
  o->why = s_doCode[static_cast<size_t>(ch - 1)];
}
int ioDoOkCb(void*) { return ioDoOk() ? 1 : 0; }
int ioQualityCb(void*, const char* key, double* ageS) {
  const String k(key);
  const int32_t age = engineAgeMs(k);
  if (age < 0) { *ageS = -1; return SH_Q_NEVER; }
  *ageS = age / 1000.0;
  if (engineBad(k)) { return SH_Q_RANGE; }
  double v = 0;
  if (static_cast<uint32_t>(age) > freshMs() || !engineValue(k, v)) { return SH_Q_STALE; }
  return SH_Q_GOOD;
}
int ioFieldCb(void*, const char* key, sh_field* out) {
  Field f;
  if (!findField(key, f)) { return 0; }
  limitsOf(f, *out);
  return 1;
}
int ioValCb(void*, const char* key, double* out) {
  const String k(key);
  const int32_t age = engineAgeMs(k);
  double v = 0;
  if (age < 0 || static_cast<uint32_t>(age) > freshMs() || !engineValue(k, v)) { return 0; }
  *out = v;
  return 1;
}
void ioSetCb(void*, const char* key, double v) {
  const SLock l;
  if (s_outs.size() >= kScriptMaxOuts && s_outs.find(key) == s_outs.end()) { return; }
  s_outs[key].want = v;
}
void ioRejectCb(void*, const char* key, double v, const char* why) { note(String(key) + " = " + String(v, 3) + " bị chặn: " + why); }
/// Giây từ lúc khởi động. Bộ đếm 64 bit: không quay vòng như millis() (49,7 ngày), đúng dù script lâu không gọi now().
double ioNowCb(void*) { return static_cast<double>(esp_timer_get_time()) / 1000000.0; }
int ioClockCb(void*, int* h, int* m, int* wd) {
  if (!timeTrusted()) { return 0; }
  const int64_t loc = static_cast<int64_t>(time(nullptr)) + static_cast<int64_t>(offlineTzMin()) * 60;
  const int sec = static_cast<int>((loc % 86400 + 86400) % 86400);
  *h = sec / 3600; *m = (sec / 60) % 60;
  *wd = static_cast<int>(((loc / 86400) % 7 + 7 + 3) % 7) + 1;   // 1 = thứ Hai
  return 1;
}
int ioOnlineCb(void*) { uint32_t down = 0; return safetyLinkDown(down) ? 0 : 1; }
void ioLogCb(void*, const char* msg) { note(msg); }

const sh_io kIo = {nullptr, ioDiCb, ioGetDoCb, ioSetDoCb, ioFieldCb, ioValCb, ioSetCb, ioRejectCb, ioNowCb, ioClockCb, ioOnlineCb, ioLogCb,
                   ioDiInfoCb, ioDoInfoCb, ioDoPulseCb, ioDoOkCb, ioQualityCb};
const sh_limits kLim = {kScriptMemCap, kScriptMaxBeats};

#ifndef GW_SIM
void* psAlloc(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
void psFree(void* p) { heap_caps_free(p); }
#endif

/// Bỏ quyền điều khiển (đổi / gỡ / lỗi script): đầu ra script đang bật được tắt.
void releaseOutputs() {
  const SLock l;
  s_doRelease = static_cast<uint8_t>(s_doRelease | s_doOwned);
  s_doReq = 0; s_doWant = 0; s_doOwned = 0; s_pulseReq = 0; s_pulseUsed = 0;
  for (auto& kv : s_outs) { kv.second.want = 0; }
}

void setTries(uint8_t n) { Preferences p; if (p.begin("script", false)) { p.putString("scr_try", String(static_cast<unsigned>(n))); p.end(); } }
uint8_t tries() {
  Preferences p; uint8_t n = 0;
  if (p.begin("script", false)) { if (p.isKey("scr_try")) { n = static_cast<uint8_t>(p.getString("scr_try", "0").toInt()); } p.end(); }
  return n;
}

void fault(const String& why) {
  releaseOutputs();
  { const SLock l; s_state = SState::Fault; s_err = why; }
  note("DỪNG vì lỗi — " + why);
  evLog("script_fault", "Script logic dừng vì lỗi: " + why, true);
}

/// Chạy trên task "script": thay script đang chạy. "" = ok.
String load(const String& src) {
  sh_close();
  releaseOutputs();
  { const SLock l; s_outs.clear(); s_doPaused = 0; for (auto& w : s_doWhy) { w = ""; } s_doCode.fill(nullptr); s_ticks = 0; s_maxTickMs = 0; s_healthy = false; }
  if (!src.length()) { return ""; }
  // flawfinder: ignore — bộ đệm cố định, sh_load ghi bằng snprintf(…, sizeof)
  char err[200] = {};
  if (sh_load(src.c_str(), src.length(), &kIo, &kLim, err, sizeof err)) { return err; }
  s_startedAt = millis();
  return "";
}

void task(void*) {
  // watchdog mềm riêng cho task script (trước đây KHÔNG có): máy ảo Berry tự ngắt loop() chạy quá lâu, nhưng task kẹt ngoài máy ảo
  // (chờ khoá, mã gốc) thì chỉ watchdog mới bắt được. Nạp script ≤ kScriptLoadMs < hạn này.
  wdtArm(WD_SCRIPT, kScriptTickMs + kMaxBlockMs);
  for (;;) {
    wdtFeed(WD_SCRIPT);
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(kScriptTickMs));
    bool put = false; String src;
    { const SLock l; put = s_cmd.pending; if (put) { src = s_cmd.src; } }
    if (put) {
      const String e = load(src);
      const SLock l;
      s_cmd.err = e; s_cmd.pending = false;   // loadOnTask đang chờ cờ này
      continue;
    }
    if (!sh_loaded() || g_locked) { continue; }
    // flawfinder: ignore — bộ đệm cố định, sh_tick ghi bằng snprintf(…, sizeof)
    char err[200] = {};
    const uint32_t t0 = millis();
    if (sh_tick(err, sizeof err)) { fault(err); continue; }
    const uint32_t dt = millis() - t0;
    bool nowHealthy = false;
    {
      const SLock l;
      s_ticks++; s_tickMs = dt; if (dt > s_maxTickMs) { s_maxTickMs = dt; }
      if (!s_healthy && millis() - s_startedAt >= kScriptHealthyMs) { s_healthy = true; nowHealthy = true; }
    }
    if (nowHealthy) { setTries(0); }
  }
}

/// Gửi lệnh nạp cho task và chờ. "" = ok.
String loadOnTask(const String& src) {
  if (!s_task) {
#ifndef GW_SIM
    sh_set_allocator(psAlloc, psFree);
#endif
    xTaskCreatePinnedToCore(task, "script", kStackScript, nullptr, 1, &s_task, 1);
    if (!s_task) { return "không đủ RAM để chạy script"; }
  }
  { const SLock l; s_cmd.src = src; s_cmd.err = ""; s_cmd.pending = true; }
  xTaskNotifyGive(s_task);
  for (const uint32_t t0 = millis(); millis() - t0 < kScriptLoadMs;) {
    delay(20);
    wdtHwFeed();
    const SLock l;
    if (!s_cmd.pending) { s_cmd.src = ""; return s_cmd.err; }
  }
  return "script không phản hồi khi nạp";
}

bool saveScript() {
  JsonDocument d;
  d["Rev"] = s_rev; d["Id"] = s_id; d["Ver"] = s_ver; d["Name"] = s_name; d["By"] = s_by; d["Src"] = s_src;
  File f = LittleFS.open(kScriptTmp, "w");
  if (!f) { return false; }
  const size_t n = serializeJson(d, f);
  f.close();
  if (!n) { LittleFS.remove(kScriptTmp); return false; }
  return LittleFS.rename(kScriptTmp, kScriptPath);
}

/// Vì sao một đề nghị bật/tắt của script không thực hiện được: mã (cho do_why) + câu giải thích (nhật ký, webapp).
struct Block { const char* code = ""; String text; };
using Blocks = std::array<Block, 8>;
Block fromGate(DoWhy r, const String& w) {
  Block k;
  k.code = doWhyCode(r);
  switch (r) {
    case DoWhy::SafeMode: k.text = "chế độ an toàn: không bật"; break;
    case DoWhy::TooFast: k.text = "chờ đủ thời gian tối thiểu bật/tắt"; break;
    case DoWhy::Need:
    case DoWhy::Interlock: k.text = "bị chặn: " + w; break;
    case DoWhy::Unavailable: k.text = "không ghi được đầu ra"; break;
    case DoWhy::Busy: k.text = "chân đang bật — chưa phát xung được"; break;
    case DoWhy::Ok:
    default: break;
  }
  return k;
}

/// Ghi kết quả của các chân vừa xét (chân khác giữ lý do cũ) và nhật ký khi có thay đổi.
void publishBlocks(uint8_t touched, const Blocks& why, uint8_t from, uint8_t to, uint8_t pulsed) {
  std::array<String, 16> lines; size_t n = 0;
  {
    const SLock l;
    for (int i = 0; i < 8; i++) {
      const uint8_t b = static_cast<uint8_t>(1U << i);
      const size_t k = static_cast<size_t>(i);
      if (((from ^ to) & b) && n < lines.size()) { lines[n++] = "DO" + String(i + 1) + " → " + ((to & b) ? "BẬT" : "TẮT"); }
      if ((pulsed & b) && n < lines.size()) { lines[n++] = "DO" + String(i + 1) + " → xung " + String(s_pulseMs[k]) + " ms"; }
      if (!(touched & b)) { continue; }
      s_doCode[k] = why[k].code;
      if (s_doWhy[k] != why[k].text) {
        s_doWhy[k] = why[k].text;
        if (why[k].text.length() && n < lines.size()) { lines[n++] = "DO" + String(i + 1) + ": " + why[k].text; }
      }
    }
  }
  for (size_t k = 0; k < n; k++) { note(lines[k]); }
}
}  // namespace

void scriptBegin() {
  File f = LittleFS.open(kScriptPath, "r");
  if (!f) { return; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  if (!ok) { logf("script.json hỏng — không chạy script"); return; }
  s_rev = d["Rev"] | 0U; s_ver = d["Ver"] | 0U; s_id = d["Id"] | ""; s_name = d["Name"] | ""; s_by = d["By"] | ""; s_src = d["Src"] | "";
  if (!s_src.length()) { return; }
  s_sha = sha256Hex(reinterpret_cast<const uint8_t*>(s_src.c_str()), s_src.length());
  const uint8_t n = tries();
  if (n >= kScriptMaxBootTries) {
    s_state = SState::Disabled; s_err = "board khởi động lại nhiều lần khi đang chạy script — đã tắt, nạp lại script để thử tiếp";
    logErr("Script: %s", s_err.c_str());
    return;
  }
  setTries(static_cast<uint8_t>(n + 1));
  const String e = loadOnTask(s_src);
  if (e.length()) { s_state = SState::Fault; s_err = e; logf("Script \"%s\" không nạp được: %s", s_name.c_str(), e.c_str()); return; }
  s_state = SState::Running;
  logf("Script \"%s\" v%u đang chạy (rev %u)", s_name.c_str(), static_cast<unsigned>(s_ver), static_cast<unsigned>(s_rev));
}

String scriptPut(JsonObjectConst in, uint32_t& rev, const String& via) {
  if (xSemaphoreTakeRecursive(s_putMx, pdMS_TO_TICKS(kScriptLoadMs)) != pdTRUE) { return "busy"; }
  const auto done = [](const String& r) { xSemaphoreGiveRecursive(s_putMx); return r; };
  if (!in["Rev"].isNull() && static_cast<uint32_t>(in["Rev"] | 0) != s_rev) { return done("rev_conflict"); }
  if (!in["Src"].is<const char*>()) { return done("bad_request"); }
  const String src = in["Src"].as<const char*>();
  if (src.length() > SH_SRC_MAX) { return done("script dài quá " + String(SH_SRC_MAX) + " byte"); }
  setTries(0);
  const String e = loadOnTask(src);
  if (e.length()) {   // script mới hỏng: giữ script cũ, nạp lại
    note("script mới bị từ chối: " + e);
    if (s_state == SState::Running && s_src.length()) { loadOnTask(s_src); }
    return done(e);
  }
  {
    const SLock l;
    s_rev++; s_src = src; s_ver = in["Ver"] | 0U; s_id = in["Id"] | ""; s_name = in["Name"] | ""; s_by = via; s_err = "";
    s_state = src.length() ? SState::Running : SState::None;
    s_sha = src.length() ? sha256Hex(reinterpret_cast<const uint8_t*>(src.c_str()), src.length()) : String("");
    rev = s_rev;
  }
  if (!saveScript()) { return done("Không lưu được script.json"); }
  const String what = src.length() ? "nạp \"" + s_name + "\" v" + String(s_ver) + " (" + s_sha.substring(0, 8) + ")" : String("gỡ script");
  note(what + " — rev " + String(rev) + ", " + via);
  evLog("script_changed", "Script logic: " + what + " (" + via + ")", true);
  cloudExpedite();
  return done("");
}

void scriptGet(JsonDocument& out) {
  const uint8_t pulsing = ioPulsing();   // lấy IoLock: gọi TRƯỚC SLock
  {
    const SLock l;
    out["Rev"] = s_rev; out["Id"] = s_id; out["Ver"] = s_ver; out["Name"] = s_name; out["Sha"] = s_sha; out["By"] = s_by; out["Src"] = s_src;
    out["State"] = kStates[static_cast<int>(s_state)]; out["Err"] = s_err;
    out["Ticks"] = s_ticks; out["TickMs"] = s_tickMs; out["MaxTickMs"] = s_maxTickMs;
    out["Mem"] = static_cast<uint32_t>(sh_mem_used()); out["MemPeak"] = static_cast<uint32_t>(sh_mem_peak()); out["MemCap"] = static_cast<uint32_t>(kScriptMemCap);
    const uint8_t cur = ioDo();
    const JsonArray da = out["Do"].to<JsonArray>();
    for (int i = 0; i < 8; i++) {
      const uint8_t b = static_cast<uint8_t>(1U << i);
      if (!((s_doReq | s_doPaused | s_pulseUsed) & b)) { continue; }
      const JsonObject o = da.add<JsonObject>();
      const bool pulse = (s_pulseUsed & b) && !(s_doReq & b);
      if (pulse) { o["Pulse"] = true; }
      o["Ch"] = i + 1; o["Want"] = ((pulse ? pulsing : s_doWant) & b) ? 1 : 0; o["Out"] = (cur & b) ? 1 : 0; o["Paused"] = (s_doPaused & b) != 0; o["Why"] = s_doWhy[static_cast<size_t>(i)];
    }
    const JsonArray oa = out["Out"].to<JsonArray>();
    for (const auto& kv : s_outs) {
      const JsonObject o = oa.add<JsonObject>();
      o["Key"] = kv.first; o["Want"] = kv.second.want; if (kv.second.hasSent) { o["Sent"] = kv.second.sent; } o["Paused"] = kv.second.paused; o["Err"] = kv.second.err;
    }
    const JsonArray la = out["Log"].to<JsonArray>();
    for (size_t k = 0; k < s_logCount; k++) { la.add(s_log[(s_logHead + s_log.size() - s_logCount + k) % s_log.size()]); }
  }
  // giới hạn từng thiết bị (server chạy testcase theo đúng bảng này)
  const Lock l;
  const JsonArray fa = out["Fields"].to<JsonArray>();
  for (const auto& f : g_cfg.pack) {
    sh_field lim = {}; limitsOf(f, lim);
    const JsonObject o = fa.add<JsonObject>();
    o["Key"] = f.child + "." + f.field; o["W"] = lim.writable != 0; o["Local"] = lim.local != 0; o["En"] = lim.enabled != 0;
    if (lim.has_min) { o["Min"] = lim.min; }
    if (lim.has_max) { o["Max"] = lim.max; }
  }
}

void scriptIoTick() {
  uint8_t req = 0, want = 0, release = 0, paused = 0, pulse = 0;
  std::array<uint32_t, 8> pulseMs{};
  {
    const SLock l;
    req = s_doReq; want = s_doWant; release = s_doRelease; paused = s_doPaused;
    pulse = s_pulseReq; pulseMs = s_pulseMs; s_pulseReq = 0;   // xung: dùng một lần, bị chặn cũng không để dành
  }
  if (!req && !release && !pulse) { return; }
  const uint8_t asked = static_cast<uint8_t>(req | pulse);
  Blocks why;
  if (g_locked || leaseActive()) {
    const Block k = g_locked ? Block{"locked", "thiết bị đang bị khoá"} : Block{"lease", "PC đang giữ quyền điều khiển — script tạm dừng"};
    for (auto& w : why) { w = k; }
    publishBlocks(asked, why, 0, 0, 0);
    return;
  }
  const uint8_t yield = offlineOwnedDo();
  uint8_t blockedCfg = 0;
  for (int i = 0; i < 8; i++) { if ((asked & (1U << i)) && doBlockedByConfig(i)) { blockedCfg = static_cast<uint8_t>(blockedCfg | (1U << i)); } }
  // ai được ưu tiên: script nhường tay, hẹn giờ, tự động, logic mất mạng — xét TRƯỚC khi đề nghị với trọng tài
  const auto yields = [&](uint8_t b) {
    if (paused & b) { return Block{"paused", "đã thao tác tay / tự tắt — script nhường"}; }
    if (yield & b) { return Block{"yield", "đang trong giờ hẹn / tự động / logic mất mạng — script nhường"}; }
    if (blockedCfg & b) { return Block{"config", "thiết bị tạm dừng hoặc chỉ đọc"}; }
    return Block{};
  };
  uint8_t from = 0, to = 0, released = 0, started = 0;
  {
    DoBatch batch;
    uint8_t wrote = 0;   // chân đã được trọng tài nhận trong đợt này
    for (int i = 0; i < 8; i++) {
      const uint8_t b = static_cast<uint8_t>(1U << i);
      const size_t k = static_cast<size_t>(i);
      const bool mine = (req & b) != 0;
      if (!mine && !(release & b)) { continue; }
      const bool on = mine && (want & b);
      if (mine) {
        why[k] = yields(b);
        if (why[k].code[0]) { continue; }
        ioPulseCancel(b);   // set_do = giữ mức: xung đang chạy không tự tắt nữa
      }
      if (((batch.to() & b) != 0) == on) { released = static_cast<uint8_t>(released | b); continue; }
      String w;
      const DoWhy r = batch.request(i, on, w);
      if (r != DoWhy::Ok) { why[k] = fromGate(r, w); continue; }
      released = static_cast<uint8_t>(released | b); wrote = static_cast<uint8_t>(wrote | b);
    }
    if (!batch.commit()) {
      released = 0;
      for (int i = 0; i < 8; i++) { if (wrote & (1U << i)) { why[static_cast<size_t>(i)] = fromGate(DoWhy::Unavailable, ""); } }
    }
    from = batch.from(); to = batch.to();
  }
  for (int i = 0; i < 8; i++) {
    const uint8_t b = static_cast<uint8_t>(1U << i);
    const size_t k = static_cast<size_t>(i);
    if (!(pulse & b)) { continue; }
    why[k] = yields(b);
    if (why[k].code[0]) { continue; }
    String w;
    const DoWhy r = doPulse(i, pulseMs[k], w);
    if (r == DoWhy::Ok) { started = static_cast<uint8_t>(started | b); }
    else { why[k] = fromGate(r, w); }
  }
  {
    const SLock l;
    s_doRelease = static_cast<uint8_t>(s_doRelease & ~released & ~req & ~started);
    s_doOwned = static_cast<uint8_t>(((s_doOwned | (req & to)) & ~(from & ~to)) | started);
  }
  publishBlocks(static_cast<uint8_t>(asked | release), why, from, to, started);
  if (to != from || started) { cloudExpedite(); }
}

void scriptDrainWrites() {
  struct Job { String key; double v = 0; };
  std::vector<Job> jobs;
  {
    const SLock l;
    if (s_outs.empty()) { return; }
    for (const auto& kv : s_outs) { if (!kv.second.paused) { jobs.push_back({kv.first, kv.second.want}); } }
  }
  if (g_locked || leaseActive()) { return; }
  for (const auto& j : jobs) {
    Field f;
    if (!findField(j.key, f) || f.localIo()) { continue; }
    if (offlineOwnsField(j.key)) {
      const SLock l;
      const auto it = s_outs.find(j.key);
      if (it != s_outs.end()) { it->second.resend = true; }
      continue;
    }
    const uint32_t now = millis();
    double rb = 0; const int32_t age = engineAgeMs(j.key);
    const bool canRead = f.access != Access::Write && f.raddr < 0 && age >= 0 && static_cast<uint32_t>(age) <= freshMs() && engineValue(j.key, rb);
    bool send = false;
    {
      const SLock l;
      const auto it = s_outs.find(j.key);
      if (it == s_outs.end()) { continue; }
      const Out& o = it->second;
      const bool changed = !o.hasSent || o.resend || o.sent != j.v;
      const bool drift = !changed && canRead && std::fabs(rb - j.v) > 1e-3 + std::fabs(j.v) * 1e-3 && static_cast<uint32_t>(age) < now - o.sentAt;
      send = (changed && now - o.tryAt >= kScriptWriteGapMs) || (drift && now - o.tryAt >= kScriptRetryMs);
      if (send && o.err.length() && now - o.tryAt < kScriptRetryMs) { send = false; }
      // đầu ra bật/tắt: giữ thời gian tối thiểu giữa hai lần đổi như đã khai lúc thêm thiết bị
      if (send && f.minToggleMs && o.hasSent && (o.sent != 0) != (j.v != 0) && now - o.toggleAt < f.minToggleMs) { send = false; }
    }
    if (!send || (j.v != 0 && safeMode())) { continue; }
    const String e = engineWrite(f.child, f.field, j.v, false, true);
    {
      const SLock l;
      const auto it = s_outs.find(j.key);
      if (it == s_outs.end()) { continue; }
      Out& o = it->second;
      o.tryAt = millis(); o.err = e;
      if (!e.length()) {
        if (!o.hasSent || (o.sent != 0) != (j.v != 0)) { o.toggleAt = o.tryAt; }
        o.hasSent = true; o.resend = false; o.sent = j.v; o.sentAt = o.tryAt;
      }
    }
    note(j.key + " = " + String(j.v, 3) + (e.length() ? " không ghi được: " + e : String("")));
    if (!e.length()) { cloudExpedite(); }
  }
}

void scriptNoteManual(uint8_t changed) {
  uint8_t hit = 0;
  {
    const SLock l;
    hit = static_cast<uint8_t>(changed & (s_doReq | s_pulseUsed) & ~s_doPaused);
    s_pulseReq = static_cast<uint8_t>(s_pulseReq & ~changed);
    s_doPaused = static_cast<uint8_t>(s_doPaused | hit);
    s_doOwned = static_cast<uint8_t>(s_doOwned & ~changed);
    s_doRelease = static_cast<uint8_t>(s_doRelease & ~changed);
  }
  for (int i = 0; i < 8; i++) { if (hit & (1U << i)) { note("DO" + String(i + 1) + " thao tác tay / tự tắt — script nhường tới khi nạp lại"); } }
}

void scriptNoteManualField(const String& key) {
  bool hit = false;
  {
    const SLock l;
    const auto it = s_outs.find(key);
    if (it != s_outs.end() && !it->second.paused) { it->second.paused = true; hit = true; }
  }
  if (hit) { note(key + " thao tác tay / tự tắt — script nhường tới khi nạp lại"); }
}
