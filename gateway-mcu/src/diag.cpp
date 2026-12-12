// HỘP THƯ CHẨN ĐOÁN (/diag.log): lần rớt kết nối + lỗi cần xem, kèm GIỜ XẢY RA, giữ trên board tới khi gửi được lên server
// (gw/<id>/fwq {q:"dc"} → gatewayDrops.js). Mất mạng lâu / khởi động lại giữa chừng vẫn không mất. docs/KEEPALIVE.md.
//
// TẦN SUẤT (tiết kiệm flash và data 4G):
//   ghi flash: rớt chớp nhoáng KHÔNG ghi (gửi ngay khi nối lại); còn kẹt quá kDiagPersistAfterMs mới ghi, hai lần ghi cách nhau
//              ít nhất kDiagWriteGapMs (trừ trước khi khởi động lại có chủ đích).
//   gửi: mỗi kDiagSendGapMs một bản; lỗi lặp cùng nội dung chỉ đếm (kDiagRepeatMs).
// Bản đã gửi chỉ xoá sau khi đường nối còn sống thêm kDiagConfirmMs (lâu hơn hạn tự phát hiện đường chết) — đứt sớm hơn thì gửi
// lại, server bỏ bản trùng theo "ref".
#include "gw.h"
#include "consts.h"
#include <LittleFS.h>
#include <esp_random.h>
#include <array>
#include <cstdio>
#include <cstring>
#include <time.h>

namespace {
constexpr uint32_t kOffUnknown = UINT32_MAX;
struct Rec {
  bool used = false, open = false, thisBoot = false;
  uint32_t order = 0, madeMs = 0, upAt = 0, sentAt = 0;   // sentAt = 0: chưa gửi trong phiên nối này
  uint32_t off = kOffUnknown, up = 0, rx = 0, tx = 0;
  int64_t at = 0;                                          // epoch giây, 0 = lúc đó chưa có giờ
  uint16_t n = 0;                                          // rớt: số lần nối hỏng · lỗi: số lần lặp
  std::array<char, 17> ref{};
  std::array<char, 13> cause{};
  std::array<char, 5> via{};
  std::array<char, kDiagTextMax + 1> text{};
  std::array<char, kDiagTextMax + 1> err{};
};
std::array<Rec, kDiagMax> s_recs{};
struct Seen { uint32_t hash = 0, at = 0; };
std::array<Seen, 8> s_seen{};
size_t s_seenNext = 0;
uint32_t s_order = 0, s_lost = 0, s_savedAt = 0, s_linkSince = 0, s_lastSend = 0;
bool s_loaded = false, s_dirty = false, s_onFlash = false, s_wasLinked = false;
SemaphoreHandle_t s_mx = xSemaphoreCreateRecursiveMutex();
const char* const kFile = "/diag.log";
const char* const kTmp = "/diag.tmp";

/// Chờ có hạn, không lấy được thì bỏ việc (không dùng lockTake: lockStuck ghi nhật ký lỗi → quay lại đây).
struct DiagLock {
  DiagLock() : ok(xSemaphoreTakeRecursive(s_mx, pdMS_TO_TICKS(kDiagLockMs)) == pdTRUE) {}
  ~DiagLock() { if (ok) { xSemaphoreGiveRecursive(s_mx); } }
  DiagLock(const DiagLock&) = delete; DiagLock& operator=(const DiagLock&) = delete; DiagLock(DiagLock&&) = delete; DiagLock& operator=(DiagLock&&) = delete;
  const bool ok;
};

/// Chép có giới hạn, không cắt giữa một ký tự UTF-8.
template <size_t N> void put(std::array<char, N>& dst, const char* src) {
  size_t n = src != nullptr ? strnlen(src, N) : 0;
  if (n >= N) { n = N - 1; while (n > 0 && (static_cast<uint8_t>(src[n]) & 0xC0U) == 0x80U) { n--; } }
  if (n > 0) { memcpy(dst.data(), src, n); }   // flawfinder: ignore — n <= N - 1 ở dòng trên, dst dài N
  dst[n] = 0;
}
int64_t epochNow() { const time_t t = time(nullptr); return t > 1700000000 ? static_cast<int64_t>(t) : 0; }
/// Bản ghi lúc chưa có giờ (cùng lần khởi động): giờ đã có thì suy ngược từ thời gian chạy.
int64_t whenOf(const Rec& r) {
  const int64_t now = epochNow();
  if (r.at != 0 || !r.thisBoot || now == 0) { return r.at; }
  return now - static_cast<int64_t>(millis() / 1000U - r.upAt);
}

void toJson(const Rec& r, JsonDocument& d) {
  d["ref"] = r.ref.data(); d["ts"] = whenOf(r); d["c"] = r.cause.data(); d["t"] = r.text.data();
  if (r.off != kOffUnknown) { d["off"] = r.off; }
  d["up"] = r.up; d["rx"] = r.rx; d["tx"] = r.tx; d["n"] = r.n;
  if (r.err[0] != 0) { d["e"] = r.err.data(); }
  if (r.via[0] != 0) { d["via"] = r.via.data(); }
}

/// Bản cũ trên flash. Bản còn "đang mở" = board khởi động lại khi chưa nối được: đóng lại, không biết mất bao lâu.
void load() {
  if (s_loaded) { return; }
  s_loaded = true;
  File f = LittleFS.open(kFile, "r");
  if (!f) { return; }
  size_t i = 0;
  // analyze-ok(R3): đọc tệp trên flash — tối đa kDiagMax dòng, không chờ ngoại vi
  while (f.available() && i < s_recs.size()) {
    const String line = f.readStringUntil('\n');
    JsonDocument d;
    if (deserializeJson(d, line)) { continue; }
    Rec& r = s_recs[i++];
    r = Rec();
    r.used = true; r.order = ++s_order; r.at = d["ts"] | static_cast<int64_t>(0);
    r.off = d["off"] | kOffUnknown; r.up = d["up"] | 0U; r.rx = d["rx"] | 0U; r.tx = d["tx"] | 0U; r.n = static_cast<uint16_t>(d["n"] | 0);
    put(r.ref, d["ref"] | ""); put(r.cause, d["c"] | ""); put(r.text, d["t"] | ""); put(r.err, d["e"] | ""); put(r.via, d["via"] | "");
  }
  f.close();
  s_onFlash = i > 0;
}

void save() {
  File f = LittleFS.open(kTmp, "w");
  if (!f) { return; }
  bool any = false;
  for (const Rec& r : s_recs) {
    if (!r.used) { continue; }
    JsonDocument d; toJson(r, d); serializeJson(d, f); f.print('\n'); any = true;
  }
  f.close();
  LittleFS.remove(kFile);
  if (any) { LittleFS.rename(kTmp, kFile); } else { LittleFS.remove(kTmp); }
  s_onFlash = any; s_dirty = false;
  s_savedAt = millis(); if (s_savedAt == 0U) { s_savedAt = 1; }
}

/// Ô trống; đầy thì bỏ bản đã gửi cũ nhất, không có thì bản cũ nhất (đếm vào "lost" để server biết).
Rec& slot() {
  Rec* sent = nullptr; Rec* old = nullptr;
  for (Rec& r : s_recs) {
    if (!r.used) { return r; }
    if (r.open) { continue; }
    if (r.sentAt != 0U && (sent == nullptr || r.order < sent->order)) { sent = &r; }
    if (old == nullptr || r.order < old->order) { old = &r; }
  }
  if (sent != nullptr) { return *sent; }
  s_lost++;
  return old != nullptr ? *old : s_recs[0];
}

Rec& make(const char* cause, const char* text, int64_t at) {
  Rec& r = slot();
  r = Rec();
  r.used = true; r.thisBoot = true; r.order = ++s_order; r.madeMs = millis(); r.upAt = r.madeMs / 1000U;
  r.at = at != 0 ? at : epochNow();
  (void)snprintf(r.ref.data(), r.ref.size(), "%08x%08x", static_cast<unsigned>(esp_random()), static_cast<unsigned>(esp_random()));   // flawfinder: ignore — giới hạn theo kích thước đích
  put(r.cause, cause); put(r.text, text);
  s_dirty = true;
  return r;
}

Rec* openDrop() { for (Rec& r : s_recs) { if (r.used && r.open) { return &r; } } return nullptr; }
void closeDrop(Rec& r) { r.open = false; r.off = millis() - r.madeMs; s_dirty = true; }
uint32_t fnv(const char* s) { uint32_t h = 2166136261U; for (; *s != 0; ++s) { h = (h ^ static_cast<uint8_t>(*s)) * 16777619U; } return h; }

/// Ghi flash đúng nhịp: chưa có gì trên flash thì chỉ ghi khi có bản kẹt quá kDiagPersistAfterMs.
void maybeSave() {
  const uint32_t now = millis();
  if (!s_dirty || (s_savedAt != 0U && now - s_savedAt < kDiagWriteGapMs)) { return; }
  bool stuck = false;
  for (const Rec& r : s_recs) { stuck = stuck || (r.used && r.sentAt == 0U && now - r.madeMs >= kDiagPersistAfterMs); }
  if (stuck || s_onFlash) { save(); }
}
}  // namespace

void diagAdd(const char* cause, const char* text, uint32_t count, int64_t at) {
  const DiagLock l;
  if (!l.ok) { return; }
  load();
  std::array<char, kDiagTextMax + 1> t{}; put(t, text);
  const auto add = static_cast<uint16_t>(count < UINT16_MAX ? count : UINT16_MAX);
  for (Rec& r : s_recs) {
    if (r.used && !r.open && r.sentAt == 0U && strcmp(r.cause.data(), cause) == 0 && strcmp(r.text.data(), t.data()) == 0) {
      r.n = static_cast<uint16_t>(r.n + add); s_dirty = true; return;
    }
  }
  const uint32_t h = fnv(t.data()) ^ fnv(cause);
  const uint32_t now = millis();
  for (const Seen& s : s_seen) { if (s.at != 0U && s.hash == h && now - s.at < kDiagRepeatMs) { return; } }   // vừa báo rồi
  s_seen[s_seenNext] = {h, now != 0U ? now : 1U}; s_seenNext = (s_seenNext + 1) % s_seen.size();
  make(cause, t.data(), at).n = add;
}

void diagEvent(const char* type, const char* text) {
  for (const char* k : {"ota_fail", "ota_badsig", "ota_rollback", "ota_denied", "safe_mode"}) {
    if (strcmp(type, k) == 0) { diagAdd(type, text, 1, 0); return; }
  }
}

void diagDropBegin(const char* cause, const char* text, const char* via, uint32_t upSec, uint32_t rxIdleSec, uint32_t txIdleSec) {
  const DiagLock l;
  if (!l.ok) { return; }
  load();
  if (Rec* o = openDrop()) { closeDrop(*o); }
  Rec& r = make(cause, text, 0);
  r.open = true; r.up = upSec; r.rx = rxIdleSec; r.tx = txIdleSec; put(r.via, via);
}

void diagDropRetry(const char* err) {
  const DiagLock l;
  if (!l.ok) { return; }
  if (Rec* r = openDrop()) { if (r->n < UINT16_MAX) { r->n++; } put(r->err, err); s_dirty = true; }
}

void diagDropEnd() {
  const DiagLock l;
  if (!l.ok) { return; }
  if (Rec* r = openDrop()) { closeDrop(*r); }
}

void diagService(bool linked, bool (*send)(const String&)) {
  String json; std::array<char, 17> ref{};
  {
    const DiagLock l;
    if (!l.ok) { return; }
    load();
    const uint32_t now = millis();
    if (linked != s_wasLinked) {
      s_wasLinked = linked; s_linkSince = now;
      if (!linked) { for (Rec& r : s_recs) { if (r.sentAt != 0U) { r.sentAt = 0; } } }   // đứt trước khi chắc đã tới: gửi lại
    }
    if (linked) {
      for (Rec& r : s_recs) { if (r.used && r.sentAt != 0U && now - r.sentAt >= kDiagConfirmMs) { r.used = false; r.sentAt = 0; s_dirty = true; } }
      if (now - s_linkSince >= kDiagSendDelayMs && now - s_lastSend >= kDiagSendGapMs) {
        const Rec* next = nullptr;
        for (const Rec& r : s_recs) { if (r.used && !r.open && r.sentAt == 0U && (next == nullptr || r.order < next->order)) { next = &r; } }
        if (next != nullptr) {
          JsonDocument d; toJson(*next, d); d["q"] = "dc";
          if (s_lost != 0U) { d["lost"] = s_lost; }
          serializeJson(d, json); ref = next->ref;
        }
      }
    }
    maybeSave();
  }
  if (!json.length() || !send(json)) { return; }   // gửi NGOÀI khoá: send lấy khoá MQTT / hàng gửi
  const DiagLock l;
  if (!l.ok) { return; }
  s_lastSend = millis(); s_lost = 0;
  for (Rec& r : s_recs) { if (r.used && strcmp(r.ref.data(), ref.data()) == 0) { r.sentAt = s_lastSend != 0U ? s_lastSend : 1U; } }
}

void diagFlush() {
  const DiagLock l;
  if (l.ok && s_loaded && s_dirty) { save(); }
}
