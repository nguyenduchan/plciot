// Bù dữ liệu offline — cùng quy tắc với GatewayApp (LocalHistoryDb.cs + MainForm.History.cs, docs/PROTOCOL.md "Bù dữ liệu offline"):
//   lúc cloud bật + tem đã có user mà KHÔNG nối được, mỗi LocalHistoryIntervalSec giây ghi một mốc {ts, d} vào flash;
//   nối lại thì gửi bù cũ nhất trước, ~10 bản tin/giây, dạng {"schema":2,"bf":1,"ts":<ms gốc>,"d":{…}}, bỏ mốc quá hạn lưu của gói.
// Board không có SQLite: hàng đợi là 2 file dòng trên LittleFS (bf0 cũ, bf1 mới). Đầy (mỗi file > 1 MB) thì bỏ file cũ nhất.
#include "gw.h"
#include <LittleFS.h>

namespace {
const char* F0 = "/bf0.q"; const char* F1 = "/bf1.q"; const char* FPOS = "/bf.pos";
int64_t s_lastStep = 0;
size_t s_pos = 0;            // vị trí đọc trong bf0 (hoặc bf1 khi bf0 đã hết)
size_t s_nextPos = 0;        // vị trí sau gói đang gửi
bool s_posLoaded = false;
int s_unsaved = 0;
String s_file;               // file đang đọc

void loadPos() {
  if (s_posLoaded) { return; }
  s_posLoaded = true;
  File f = LittleFS.open(FPOS, "r");
  if (f) { { const int32_t v = f.parseInt(); s_pos = v > 0 ? static_cast<size_t>(v) : 0; } f.close(); }
}
void savePos() { File f = LittleFS.open(FPOS, "w"); if (f) { f.print(String(static_cast<uint32_t>(s_pos))); f.close(); } s_unsaved = 0; }

String dPart(const String& tele) {
  const int i = tele.indexOf("\"d\":");
  if (i < 0 || !tele.endsWith("}")) { return ""; }
  const int end = tele.lastIndexOf(",\"part\":");   // phần của gói đã tách: bỏ đuôi ,"part":i,"parts":n
  return tele.substring(static_cast<unsigned>(i + 4), end > i ? static_cast<unsigned>(end) : tele.length() - 1);
}
}  // namespace

bool backfillDue(bool cloudOk) {
  if (cloudOk || !timeSynced()) { return false; }
  bool needSync = false; int64_t step = 0;
  { const Lock l; needSync = g_cfg.cloudOn() && g_cfg.sendData && g_cfg.mqttId.length(); step = static_cast<int64_t>(g_cfg.histIntervalSec) * 1000; }
  if (!needSync || step <= 0) { return false; }
  const int64_t now = nowMs();
  return now - now % step != s_lastStep;
}

void backfillRecord(const std::vector<String>& parts, bool cloudOk) {
  bool needSync = false;
  { const Lock l; needSync = g_cfg.cloudOn() && g_cfg.sendData && g_cfg.mqttId.length(); }
  if (!needSync || cloudOk || parts.empty() || !timeSynced()) { return; }
  const int64_t step = static_cast<int64_t>(g_cfg.histIntervalSec) * 1000; const int64_t now = nowMs();
  if (step <= 0) { return; }   // khoảng lưu 0 / âm: không có mốc (tránh chia cho 0)
  const int64_t slot = now - now % step;
  if (slot == s_lastStep) { return; }
  s_lastStep = slot;
  File f1 = LittleFS.open(F1, "a");
  if (!f1) { return; }
  const size_t size = f1.size();
  // gói lớn đã tách theo thiết bị: mỗi phần một dòng cùng mốc ts (server nhận từng phần, bỏ trùng theo nội dung)
  for (const auto& tele : parts) {
    const String d = dPart(tele);
    if (d.length() == 0) { continue; }
    f1.printf("%lld\t", static_cast<long long>(slot)); f1.print(d); f1.print('\n');   // NOLINT(runtime/int): %lld của printf cần đúng kiểu long long
  }
  f1.close();
  if (size > kBackfillFileCap) {   // xoay: bỏ mốc cũ nhất (bf0) — giống giới hạn số ngày giữ, nhưng theo dung lượng flash
    const bool dropped = LittleFS.exists(F0);
    if (LittleFS.exists(F0)) { LittleFS.remove(F0); }
    LittleFS.rename(F1, F0);
    loadPos(); s_pos = 0; savePos();
    if (dropped) { logf("Hàng đợi gửi bù đầy — bỏ phần dữ liệu offline cũ nhất"); }
  }
}

bool backfillNext(String& payload) {
  loadPos();
  int64_t oldest = 0;
  { const Lock l; if (g_cfg.retentionDays > 0) { oldest = nowMs() - static_cast<int64_t>(g_cfg.retentionDays) * 86400000LL; } }
  for (int guard = 0; guard < 200; guard++) {
    s_file = LittleFS.exists(F0) ? F0 : F1;
    File f = LittleFS.open(s_file, "r");
    if (!f) { return false; }
    if (s_pos >= f.size()) {
      f.close();
      LittleFS.remove(s_file); s_pos = 0; savePos();
      if (s_file == F1) { return false;      // đã hết cả hai file
      }
      continue;
    }
    f.seek(s_pos);
    String line;
    size_t used = 0;
    static std::array<uint8_t, 512> blk{};   // chỉ main; theo khối: đọc từng byte một dòng 15 KB mất ~0,5 s
    for (;;) {
      const int n = static_cast<int>(f.read(blk.data(), blk.size()));
      if (n <= 0) { break; }
      const auto* nl = static_cast<const uint8_t*>(memchr(blk.data(), '\n', static_cast<size_t>(n)));
      const size_t take = nl != nullptr ? static_cast<size_t>(nl - blk.data()) : static_cast<size_t>(n);
      line.concat(reinterpret_cast<const char*>(blk.data()), static_cast<unsigned int>(take));
      used += take + (nl != nullptr ? 1U : 0U);
      if (nl != nullptr) { break; }
    }
    s_nextPos = s_pos + used; f.close();
    const int tab = line.indexOf('\t');
    const int64_t ts = tab > 0 ? strtoll(line.substring(0, static_cast<unsigned>(tab)).c_str(), nullptr, 10) : 0;   // strtoll: không có hành vi không xác định khi tràn (CERT ERR34)
    if (tab <= 0 || (oldest > 0 && ts < oldest)) { s_pos = s_nextPos; continue; }   // hỏng / quá hạn lưu của gói: cloud không nhận → bỏ
    payload = "{\"schema\":2,\"bf\":1,\"ts\":" + String(ts) + ",\"d\":" + line.substring(static_cast<unsigned>(tab + 1)) + "}";
    return true;
  }
  return false;
}

void backfillAck() {
  s_pos = s_nextPos;
  if (++s_unsaved >= 20) { savePos();   // không ghi flash mỗi gói; khởi động lại có thể gửi trùng vài mốc — server bỏ mốc trùng ts
  }
}

size_t backfillPending() {
  size_t n = 0;
  if (File f = LittleFS.open(F0, "r")) { n += f.size(); f.close(); }
  if (File f = LittleFS.open(F1, "r")) { n += f.size(); f.close(); }
  return n > s_pos ? n - s_pos : 0;
}
