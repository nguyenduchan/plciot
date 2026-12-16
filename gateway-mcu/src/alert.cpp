// Cảnh báo ngưỡng low/high TÍNH TẠI GATEWAY — bản C++ của scada/src/Plciot.Scada.Core/AlertEngine.cs:
// so từng giá trị vừa đọc với ngưỡng người dùng đặt; khi CHUYỂN trạng thái (ok → low/high) phát lên <base>/alert
//   {"schema":1,"k":"tank1.level","lv":"high","v":95.2,"txt":"Bồn nước: Mức nước vượt ngưỡng cao (95.2 %)","ts":…}
// Mỗi mức của cùng một field báo lại sau tối thiểu 5 phút.
// Soft AUTOSAR (docs/CODING-STANDARD-MCU.md §7): danh sách field có ngưỡng dựng lại CHỈ khi cấu hình đổi (g_packGen); mỗi chu kỳ chỉ
// so số với số (không chép cấu hình, không phân tích JSON) — chỉ khi thật sự phát cảnh báo mới dựng chuỗi.
#include "gw.h"
#include <math.h>

namespace {
enum class Lv : uint8_t { Ok, Low, High };
struct Watch {
  String key;                        // "child.field" — tra giá trị (engineLatest)
  String path;                       // "child.wire" — khoá cảnh báo gửi server
  FieldLook lim;
  Lv st = Lv::Ok;
  uint32_t lowAt = 0, highAt = 0;    // millis lần báo gần nhất của từng mức (0 = chưa báo)
};
std::vector<Watch> s_watch;
uint32_t s_gen = UINT32_MAX;

/// Dựng lại danh sách (main, khi cấu hình đổi) — giữ trạng thái + mốc báo của field còn tồn tại (không báo lại khi chỉ sửa nhãn).
void rebuild(uint32_t gen) {
  std::vector<Watch> next;
  const Lock l;   // duyệt thẳng g_cfg.pack dưới khoá: không chép cả danh sách field (tốn RAM trong khi nhiều thiết bị)
  const FieldIndex index(g_raw["Fields"].as<JsonObjectConst>());
  for (const auto& f : g_cfg.pack) {
    wdtFeedSelf();
    FieldLook lim = fieldLook(f, &index);
    if (!lim.hasLow && !lim.hasHigh) { continue; }
    Watch w; w.key = f.child + "." + f.field; w.path = f.child + "." + f.wire; w.lim = std::move(lim);
    for (const auto& o : s_watch) { if (o.path == w.path) { w.st = o.st; w.lowAt = o.lowAt; w.highAt = o.highAt; break; } }
    next.push_back(std::move(w));
  }
  s_watch.swap(next);
  s_gen = gen;
}

String fire(const Watch& w, Lv lv, double x) {   // đường SỰ KIỆN: dựng bản tin cảnh báo
  const bool high = lv == Lv::High;
  // flawfinder: ignore — bộ đệm cố định, chỉ ghi qua snprintf(…, sizeof) hoặc read(…, sizeof − 1)
  char num[24] = {}; if (snprintf(num, sizeof num, "%g", round(x * 10) / 10) < 0) { num[0] = 0; }
  const String txt = w.lim.devTitle + ": " + w.lim.label + (high ? " vượt ngưỡng cao (" : " xuống dưới ngưỡng thấp (") + num + (w.lim.unit.length() ? " " + w.lim.unit : "") + ")";
  JsonDocument a;
  a["schema"] = 1; a["k"] = w.path; a["lv"] = high ? "high" : "low"; a["v"] = round(x * 1000) / 1000; a["txt"] = txt; a["ts"] = nowMs();
  String s; serializeJson(a, s);
  return s;
}
}  // namespace

void alertEvaluate(std::vector<String>& fired) {
  uint32_t gen = 0; { const Lock l; gen = g_packGen; }
  if (gen != s_gen) { rebuild(gen); }
  const uint32_t now = millis();
  for (auto& w : s_watch) {
    double x = 0;
    if (!engineLatest(w.key, x)) { continue; }   // chu kỳ này không đọc được: giữ trạng thái
    const Lv next = w.lim.hasHigh && x > w.lim.high ? Lv::High : w.lim.hasLow && x < w.lim.low ? Lv::Low : Lv::Ok;
    const Lv was = w.st;
    w.st = next;
    if (next == Lv::Ok || next == was) { continue; }
    uint32_t& at = next == Lv::High ? w.highAt : w.lowAt;
    if (at != 0 && now - at < kAlertCooldownMs) { continue; }
    at = now != 0 ? now : 1;
    fired.push_back(fire(w, next, x));
  }
}
