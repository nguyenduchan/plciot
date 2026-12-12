// ĐO DỮ LIỆU qua từng đường mạng (Ethernet · Wi-Fi · 4G), cộng theo NGÀY (ngày Việt Nam), báo server mỗi kNetReportMs (docs/NET-USAGE.md).
//   Ethernet / Wi-Fi: chen vào netif của lwIP, đếm MỌI gói IP vào/ra (gồm tiêu đề IP/TCP, gói gửi lại, DNS, DHCP, ARP và cả truy cập trong LAN).
//   4G: TCP/IP nằm trong modem, board chỉ thấy luồng byte qua cầu RS485 → modem.cpp cộng thêm tiêu đề gói + ACK + mở phiên (ƯỚC LƯỢNG).
// Server nhận SỐ CỘNG DỒN của từng ngày (gói mất không mất số); board ghi flash TRƯỚC khi gửi nên sau mất điện số không nhỏ hơn số đã báo.
// Phần chưa ghi flash giữ thêm trong RTC RAM (cập nhật mỗi kNetHookMs): khởi động lại không mất điện (phần mềm, panic, watchdog) không mất số.
#include "gw.h"
#include "consts.h"
#include <LittleFS.h>
#include <atomic>
#ifndef GW_SIM
#include <esp_attr.h>
#include <esp_netif.h>
#include <esp_netif_net_stack.h>
#include <lwip/netif.h>
#include <lwip/pbuf.h>
#include <lwip/tcpip.h>
#endif

namespace {
constexpr size_t kEthTx = 0, kEthRx = 1, kWifiTx = 2, kWifiRx = 3, kLteTx = 4, kLteRx = 5, kCounters = 6;
std::array<std::atomic<uint32_t>, kCounters> s_cnt{};   // byte từ lúc board khởi động (tràn vòng: chỉ lấy hiệu)

struct Day { uint32_t day = 0; std::array<uint32_t, kCounters> v{}; };
const char* const kPath = "/netdays.json";
const char* const kTmpPath = "/netdays.tmp";
const char* const kOldPath = "/simdays.json";     // bản trước chỉ đếm byte 4G (chưa kể tiêu đề gói)
SemaphoreHandle_t s_mx = nullptr;
std::vector<Day> s_days;                          // giữ bằng NLock (cùng s_seen, s_dirty)
std::array<uint32_t, kCounters> s_seen{};         // phần của s_cnt đã cộng vào s_days
bool s_dirty = false;
uint32_t s_savedAt = 0, s_collectAt = 0;
[[maybe_unused]] uint32_t s_hookAt = 0;   // bản giả lập không móc lwIP

// Bản sao 2 ngày gần nhất trong RTC RAM: [dấu, (ngày, 6 bộ đếm) × 2, tổng kiểm]. Mảng uint32 thuần để lúc khởi động KHÔNG bị gán lại.
constexpr size_t kKeepDays = 2, kKeepRow = kCounters + 1U, kKeepWords = kKeepDays * kKeepRow + 2U;
#ifdef GW_SIM
std::array<uint32_t, kKeepWords> s_keep{};
#else
RTC_NOINIT_ATTR std::array<uint32_t, kKeepWords> s_keep;
#endif
uint32_t keepSum() {   // FNV-1a theo từ: RTC RAM sau khi cấp điện là rác
  uint32_t h = 2166136261U;
  for (size_t i = 0; i + 1U < kKeepWords; i++) { h = (h ^ s_keep.at(i)) * 16777619U; }
  return h;
}

struct NLock {
  NLock() { lockTake(s_mx, "netmeter"); }
  ~NLock() { xSemaphoreGiveRecursive(s_mx); }
  NLock(const NLock&) = delete; NLock& operator=(const NLock&) = delete; NLock(NLock&&) = delete; NLock& operator=(NLock&&) = delete;
};

Day& dayOf(uint32_t day) {
  if (s_days.empty() || s_days.back().day != day) {
    Day d; d.day = day; s_days.push_back(d);
    if (s_days.size() > kNetDays) { s_days.erase(s_days.begin()); }
  }
  return s_days.back();
}
void keepStore() {   // giữ khoá
  s_keep.fill(0U);
  s_keep.at(0) = kNetRtcMagic;
  const size_t n = s_days.size() < kKeepDays ? s_days.size() : kKeepDays;
  for (size_t k = 0; k < n; k++) {
    const Day& d = s_days.at(s_days.size() - n + k);
    const size_t at = 1U + k * kKeepRow;
    s_keep.at(at) = d.day;
    for (size_t i = 0; i < kCounters; i++) { s_keep.at(at + 1U + i) = d.v.at(i); }
  }
  s_keep.at(kKeepWords - 1U) = keepSum();
}
/// Sau load(): lấy lại phần đếm chưa kịp ghi flash trước khi khởi động lại (số của một ngày chỉ tăng → lấy giá trị lớn hơn).
void keepRestore() {   // giữ khoá
  if (s_keep.at(0) != kNetRtcMagic || s_keep.at(kKeepWords - 1U) != keepSum()) { return; }
  for (size_t k = 0; k < kKeepDays; k++) {
    const size_t at = 1U + k * kKeepRow;
    const uint32_t day = s_keep.at(at);
    if (day == 0U) { continue; }
    Day* x = nullptr;
    for (Day& d : s_days) { if (d.day == day) { x = &d; } }
    if (x == nullptr) {
      if (!s_days.empty() && s_days.back().day > day) { continue; }
      x = &dayOf(day);
    }
    for (size_t i = 0; i < kCounters; i++) {
      const uint32_t v = s_keep.at(at + 1U + i);
      if (v > x->v.at(i)) { x->v.at(i) = v; s_dirty = true; }
    }
  }
}
/// Cộng byte mới vào ngày hôm nay (giữ khoá). Chưa có giờ thì để lại, tính khi có giờ.
void collect() {
  if (!timeSynced()) { return; }
  const auto today = static_cast<uint32_t>((nowMs() / 1000 + kVnOffsetSec) / 86400);
  bool changed = false;
  for (size_t i = 0; i < kCounters; i++) {
    const uint32_t now = s_cnt.at(i).load();
    const uint32_t add = now - s_seen.at(i);
    if (add == 0U) { continue; }
    dayOf(today).v.at(i) += add; s_seen.at(i) = now; s_dirty = true; changed = true;
  }
  if (changed) { keepStore(); }
}
void putDay(JsonArray a, const Day& d) {
  const JsonArray e = a.add<JsonArray>(); e.add(d.day);
  for (const uint32_t v : d.v) { e.add(v); }
}
void save() {   // giữ khoá
  if (!s_dirty) { return; }
  JsonDocument d;
  const JsonArray a = d.to<JsonArray>();
  for (const Day& x : s_days) { putDay(a, x); }
  File f = LittleFS.open(kTmpPath, "w");
  if (!f) { return; }
  const size_t n = serializeJson(d, f); f.close();
  if (n > 0 && LittleFS.rename(kTmpPath, kPath)) { s_dirty = false; }
}
void load() {
  const bool old = !LittleFS.exists(kPath);
  File f = LittleFS.open(old ? kOldPath : kPath, "r");
  if (!f) { return; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  if (!ok) { return; }
  for (const JsonVariantConst e : d.as<JsonArrayConst>()) {
    if (s_days.size() >= kNetDays || !e[0].is<uint32_t>()) { continue; }
    Day x; x.day = e[0].as<uint32_t>();
    if (old) {   // chuyển số cũ {ngày, byte} (cộng 10% tiêu đề như webapp trước đây tính) để chu kỳ cước đang chạy không bị mất
      const uint32_t b = e[1].as<uint32_t>(); x.v.at(kLteTx) = b + b / 10U; s_dirty = true;
    } else {
      for (size_t i = 0; i < kCounters; i++) { x.v.at(i) = e[i + 1U].as<uint32_t>(); }
    }
    s_days.push_back(x);
  }
}

#ifndef GW_SIM
struct Hook { struct netif* nif = nullptr; netif_input_fn input = nullptr; netif_linkoutput_fn output = nullptr; };
std::array<Hook, 2> s_hook{};   // [0] Ethernet, [1] Wi-Fi station (hotspot cài đặt không tính: không ra Internet)

uint32_t ipBytes(const struct pbuf* p) { return p != nullptr && p->tot_len > kEthHeaderBytes ? static_cast<uint32_t>(p->tot_len - kEthHeaderBytes) : 0U; }
err_t onInput(struct pbuf* p, struct netif* n) {
  for (size_t k = 0; k < s_hook.size(); k++) {
    const Hook& h = s_hook.at(k);
    if (h.nif == n && h.input != nullptr) { s_cnt.at(k * 2U + 1U).fetch_add(ipBytes(p)); return h.input(p, n); }
  }
  return tcpip_input(p, n);
}
err_t onOutput(struct netif* n, struct pbuf* p) {
  for (size_t k = 0; k < s_hook.size(); k++) {
    const Hook& h = s_hook.at(k);
    if (h.nif == n && h.output != nullptr) { s_cnt.at(k * 2U).fetch_add(ipBytes(p)); return h.output(n, p); }
  }
  return ERR_IF;
}
/// Chạy trong thread TCP/IP. netif được tạo lại (Wi-Fi tắt/bật) thì con trỏ hàm về mặc định → chen lại.
esp_err_t hookNetifs(void* /*ctx*/) {
  const std::array<const char*, 2> keys = {"ETH_DEF", "WIFI_STA_DEF"};
  for (size_t k = 0; k < keys.size(); k++) {
    esp_netif_t* e = esp_netif_get_handle_from_ifkey(keys.at(k));
    if (e == nullptr) { continue; }
    auto* n = static_cast<struct netif*>(esp_netif_get_netif_impl(e));
    if (n == nullptr || n->input == nullptr || n->linkoutput == nullptr) { continue; }
    Hook& h = s_hook.at(k);
    if (n->input != &onInput) { h.nif = n; h.input = n->input; n->input = &onInput; }
    if (n->linkoutput != &onOutput) { h.nif = n; h.output = n->linkoutput; n->linkoutput = &onOutput; }
  }
  return ESP_OK;
}
#endif

void hookTick() {
#ifndef GW_SIM
  if (s_hookAt != 0U && millis() - s_hookAt < kNetHookMs) { return; }
  s_hookAt = millis() != 0U ? millis() : 1U;
  (void)esp_netif_tcpip_exec(&hookNetifs, nullptr);
#endif
}
}  // namespace

void netMeterBegin() {
  s_mx = xSemaphoreCreateRecursiveMutex();
  { const NLock l; load(); keepRestore(); }
  hookTick();
}

void netMeterModem(uint32_t tx, uint32_t rx) { s_cnt.at(kLteTx).fetch_add(tx); s_cnt.at(kLteRx).fetch_add(rx); }

void netMeterLoop() {
  hookTick();
  if (millis() - s_collectAt < kNetHookMs) { return; }
  s_collectAt = millis();
  const NLock l;
  collect();   // vào RTC RAM ngay, flash thì thưa
  if (millis() - s_savedAt < kNetSaveMs) { return; }
  s_savedAt = millis();
  save();
}

void netMeterFlush() { const NLock l; collect(); save(); }

String netMeterReport(uint32_t& sentDay) {
  JsonDocument d;
  d["q"] = "net";
  {
    const NLock l;
    collect(); save();   // ghi flash trước khi gửi
    const JsonArray a = d["d"].to<JsonArray>();
    // từ ngày liền trước lần báo gần nhất (lần đầu sau khởi động: tất cả) — bù được những ngày mất mạng
    for (const Day& x : s_days) { if (x.day + 1U >= sentDay) { putDay(a, x); } }
    if (a.size() == 0U) { return ""; }
    sentDay = s_days.back().day;
  }
  String out; serializeJson(d, out);
  return out;
}

void netMeterDays4g(JsonArray out) {
  const NLock l;
  collect();
  for (const Day& x : s_days) {
    const uint32_t b = x.v.at(kLteTx) + x.v.at(kLteRx);
    if (b == 0U) { continue; }
    const JsonArray e = out.add<JsonArray>(); e.add(x.day); e.add(b);
  }
}
