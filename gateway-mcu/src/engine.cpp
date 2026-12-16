// Đọc theo chu kỳ PollMs và ghi lệnh — cùng quy tắc với gateway PC (ScadaCore + PackDriverPool + PackCodec):
//   giá trị = giải mã(kiểu, thứ tự word, word từ D) / Scale; field của PLC lỗi bị bỏ khỏi gói (không gửi giá trị cũ);
//   ghi: kiểm Min/Max (đơn vị kỹ thuật), field chỉ đọc bị từ chối, D = v × Scale mã hoá theo kiểu.
#include "gw.h"
#include <math.h>
#include <algorithm>
#include <atomic>

bool g_running = true;
String g_status = "no_devices";

uint32_t g_packGen = 0;

namespace {
// KẾ HOẠCH ĐỌC — Soft AUTOSAR "bộ nhớ tĩnh" (docs/CODING-STANDARD-MCU.md §7): dựng lại CHỈ khi cấu hình đổi (g_packGen); mọi String /
// vector cấp phát lúc đó. Mỗi chu kỳ đọc chỉ ghi số vào ô có sẵn → thread poll 0 cấp phát khi ổn định (Diag.Poll.Heap).
struct Slot {
  Field f;                          // bản sao field — thread poll đọc không cần Lock
  String key;                       // "child.field"
  double next = 0;                  // kết quả chu kỳ đang đọc: CHỈ thread poll ghi; main đọc trong tác vụ chốt (lúc đó poll đang chờ)
  bool nextOk = false, nextBad = false;
  double v = 0;                     // đã chốt — main ghi dưới Lock, thread khác đọc dưới Lock
  bool has = false;                 // vòng đọc gần nhất đọc được (false = vắng khỏi gói, không gửi giá trị cũ)
  bool everOk = false;              // đã từng đọc được (có tuổi số liệu)
  uint32_t lastOk = 0;              // millis lần đọc được gần nhất (giữ cả khi PLC đang lỗi → tính được tuổi)
  bool bad = false;                 // NE43: giá trị ra NGOÀI dải hợp lệ — engineValue coi như mất số liệu
  uint32_t badSince = 0;
  bool hold = false;                // vòng này chưa tới hạn đọc (chu kỳ riêng): giữ giá trị đã chốt (poll ghi, main đọc trong tác vụ chốt)
  int8_t ev = 0;                    // sự kiện NE43 chờ ghi nhật ký (main, sau khi nhả Lock): 1 hỏng · -1 hết hỏng
};
/// Một giao dịch đọc: các ô [first..last] cùng PLC (giao thức + unit + FC), gom liền nhau.
struct Group { size_t first = 0, last = 0; int start = 0, count = 0; bool local = false, tcp = false; uint8_t lane = 0; MbErr err = MbErr::Ok; uint32_t errAt = 0, errN = 0, skipUntil = 0;
  uint32_t errPm = 0, latMs = 0; bool latSeen = false;
  uint32_t readAt = 0; bool readOnce = false; };   // lần đọc gần nhất (cho chu kỳ riêng)   // errPm: ‰ lần đọc lỗi (EMA ~16 lần) · latMs: thời gian đọc thành công (EMA) — cảnh báo sớm trước khi thiết bị "không phản hồi"
std::vector<Slot> s_slots;          // đổi CẢ vector (dựng lại) chỉ ở thread poll, dưới Lock; thread khác chỉ đọc dưới Lock
std::vector<Group> s_groups;        // chỉ thread poll
// "child.field" → ô: mảng (băm FNV-1a, số ô) xếp theo băm, tìm nhị phân + so khoá thật khi trùng băm. Thay std::map: mỗi nút map = một cấp phát
// nhỏ (~40 B + khoá String chép lần nữa) nằm RAM trong; mảng này 8 B / field, liền một khối (PSRAM khi > 4 KB), tìm không cấp phát.
using IndexEntry = std::pair<uint32_t, uint32_t>;
std::vector<IndexEntry> s_index GW_GUARDED_BY(g_lockCap);
uint32_t keyHash(const String& k) { uint32_t h = 2166136261u; for (size_t i = 0; i < k.length(); i++) { h = (h ^ static_cast<uint8_t>(k[i])) * 16777619u; } return h; }
uint32_t s_planGen = UINT32_MAX;    // g_packGen của kế hoạch đang dùng
bool s_packEmpty = true;            // cấu hình không có field nào (no_devices)
int s_cycActive = 0, s_cycOk = 0;   // chu kỳ vừa đọc: số giao dịch / số giao dịch đọc được (poll ghi, main đọc trong tác vụ chốt)
std::shared_ptr<ActJob> s_applyJob; // tác vụ chốt kết quả trên main — dựng MỘT lần (engineBegin)
uint32_t s_cycles = 0, s_skipped = 0, s_heapLast = 0, s_heapMax = 0;   // chẩn đoán vòng đọc (chỉ thread poll ghi)
uint32_t s_applyHeapLast = 0, s_applyHeapMax = 0;                      // chẩn đoán tác vụ chốt (chỉ main ghi)
TaskHandle_t s_task = nullptr;
volatile bool s_reconf = false;   // cấu hình bus đổi (main) → thread poll cấu hình lại UART/TCP dưới BusLock, giữa hai giao dịch
std::atomic<uint32_t> s_seq{0};   // tăng ở luồng đọc, đọc ở loop() (cloud)
std::atomic<bool> s_readAll{false};   // vừa ghi lệnh: vòng kế đọc mọi thiết bị, kể cả thiết bị chu kỳ dài
std::atomic<bool> s_diDirty{false};   // task di báo DI đổi mức
bool s_forceNow = false;              // chốt của s_readAll cho vòng đang đọc (các luồng TCP chỉ đọc)
std::shared_ptr<ActJob> s_localJob;   // tác vụ chốt riêng I/O board trên main
std::atomic<uint32_t> s_loops{0}; // vòng đọc đã chạy xong, KỂ CẢ khi không có gì để đọc — kiểm tra sức khoẻ bản mới (ota.cpp)

uint16_t bs(uint16_t x) { return static_cast<uint16_t>((x << 8) | (x >> 8)); }

double decode(const uint16_t* w0, DType t, bool swap, bool bswap = false) {
  uint16_t w[4] = {}; const int n = t == DType::Float64 ? 4 : (t == DType::UInt32 || t == DType::Int32 || t == DType::Float32) ? 2 : 1;
  for (int i = 0; i < n; i++) { w[i] = swap && n > 1 ? w0[n - 1 - i] : w0[i]; if (bswap) { w[i] = bs(w[i]); } }
  switch (t) {
    case DType::UInt16: case DType::Bool: return w[0];
    case DType::Int16: return static_cast<int16_t>(w[0]);
    case DType::UInt32: return static_cast<double>((static_cast<uint32_t>(w[0]) << 16) | w[1]);
    case DType::Int32: return static_cast<double>(static_cast<int32_t>((static_cast<uint32_t>(w[0]) << 16) | w[1]));
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    case DType::Float32: { uint32_t u = (static_cast<uint32_t>(w[0]) << 16) | w[1]; float f = NAN; memcpy(&f, &u, 4); return isfinite(f) ? f : 0; }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    case DType::Float64: { uint64_t u = (static_cast<uint64_t>(w[0]) << 48) | (static_cast<uint64_t>(w[1]) << 32) | (static_cast<uint64_t>(w[2]) << 16) | w[3]; double d = NAN; memcpy(&d, &u, 8); return isfinite(d) ? d : 0; }
    default: return 0;   // kiểu không hợp lệ (không xảy ra với cấu hình đã kiểm) — không đọc word chưa có
  }
}

/// Mã hoá giá trị thô (đã nhân hệ số). false = ngoài khoảng của kiểu số nguyên.
bool encode(double raw, DType t, bool swap, uint16_t* w, int& n, bool bswap = false) {
  const auto R = [](double x, double lo, double hi, double& out) { out = round(x); return !isnan(out) && out >= lo && out <= hi; };
  double r = NAN;
  switch (t) {
    case DType::UInt16: if (!R(raw, 0, 65535, r)) { return false; } w[0] = static_cast<uint16_t>(r); n = 1; break;
    case DType::Int16: if (!R(raw, -32768, 32767, r)) { return false; } w[0] = static_cast<uint16_t>(static_cast<int16_t>(r)); n = 1; break;
    case DType::Bool: w[0] = raw != 0 ? 1 : 0; n = 1; break;
    case DType::UInt32: { if (!R(raw, 0, 4294967295.0, r)) { return false; } const uint32_t u = static_cast<uint32_t>(r); w[0] = lo16(u >> 16); w[1] = lo16(u); n = 2; break; }
    case DType::Int32: { if (!R(raw, -2147483648.0, 2147483647.0, r)) { return false; } const uint32_t u = static_cast<uint32_t>(static_cast<int32_t>(r)); w[0] = lo16(u >> 16); w[1] = lo16(u); n = 2; break; }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    case DType::Float32: { float f = static_cast<float>(raw); uint32_t u = 0; memcpy(&u, &f, 4); w[0] = lo16(u >> 16); w[1] = lo16(u); n = 2; break; }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    default: { uint64_t u = 0; memcpy(&u, &raw, 8); w[0] = lo16(u >> 48); w[1] = lo16(u >> 32); w[2] = lo16(u >> 16); w[3] = lo16(u); n = 4; break; }
  }
  if (swap && n > 1) { std::reverse(w, w + n); }
  if (bswap) { for (int i = 0; i < n; i++) { w[i] = bs(w[i]); } }
  return true;
}

/// Giá trị kỹ thuật của field từ các word đọc được: chia hệ số; nút bật/tắt có ánh xạ (von/ron) → 1 khi số thô = ron, còn lại 0.
double valueOf(const Field& f, const uint16_t* w) {
  const double raw = decode(w, f.type, f.swap, f.bswap);
  if (f.vmap) { return static_cast<int32_t>(raw) == static_cast<int32_t>(f.ron) ? 1 : 0; }
  return raw / (f.scale > 0 ? f.scale : 1);
}

/// Cùng PLC = cùng giao thức + unit + FC (FC03 và FC04 là hai vùng nhớ khác nhau: không gom chung). So trường, không dựng chuỗi.
bool samePlc(const Field& a, const Field& b) { return a.proto == b.proto && a.unit == b.unit && a.fc == b.fc && a.protocol == b.protocol && a.host == b.host && a.port == b.port && a.everyMs == b.everyMs; }

/// Dựng kế hoạch đọc từ cấu hình hiện tại (thread poll, khi g_packGen đổi): gom field cùng PLC, cách nhau ≤ 8 word, tối đa 100 word/lần.
/// Cấp phát ở ĐÂY (lúc cấu hình đổi), không ở chu kỳ đọc. Trạng thái đã chốt bắt đầu lại (như engineRestart khi cấu hình đổi).
void buildPlan() {
  uint32_t gen = 0; bool packEmpty = true;
  std::vector<Slot> slots;
  {   // chép THẲNG từ g_cfg.pack vào ô (một bản), không dựng thêm bản sao cả danh sách field: nhiều thiết bị thì bản sao tạm này ăn RAM trong (mỗi String dài > 11 ký tự = một cấp phát nhỏ)
    const Lock l; gen = g_packGen; packEmpty = g_cfg.pack.empty();
    slots.reserve(g_cfg.pack.size());
    for (const auto& f : g_cfg.pack) {
      if (f.enabled && f.access != Access::Write && (f.proto == Proto::ModbusRtu || f.proto == Proto::ModbusTcp)) {
        Slot sl; sl.f = f; sl.key = f.child + "." + f.field; slots.push_back(std::move(sl));
      }
    }
  }
  std::sort(slots.begin(), slots.end(), [](const Slot& a, const Slot& b) -> bool {   // String Arduino so sánh trả unsigned char
    if (a.f.protocol != b.f.protocol) { return a.f.protocol < b.f.protocol; }
    if (a.f.host != b.f.host) { return a.f.host < b.f.host; }
    if (a.f.port != b.f.port) { return a.f.port < b.f.port; }
    if (a.f.unit != b.f.unit) { return a.f.unit < b.f.unit; }
    if (a.f.fc != b.f.fc) { return a.f.fc < b.f.fc; }
    if (a.f.everyMs != b.f.everyMs) { return a.f.everyMs < b.f.everyMs; }
    return a.f.rdAddr() < b.f.rdAddr();
  });
  std::vector<Group> groups;
  for (size_t i = 0; i < slots.size();) {
    Group g; g.first = i; g.last = i; g.start = slots[i].f.rdAddr(); g.local = slots[i].f.localIo(); g.tcp = slots[i].f.proto == Proto::ModbusTcp;
    int end = g.start + slots[i].f.words();
    while (g.last + 1 < slots.size() && samePlc(slots[g.last + 1].f, slots[i].f) && slots[g.last + 1].f.rdAddr() - end <= 8 &&
           max(end, slots[g.last + 1].f.rdAddr() + slots[g.last + 1].f.words()) - g.start <= 100) {
      g.last++; end = max(end, slots[g.last].f.rdAddr() + slots[g.last].f.words());
    }
    g.count = end - g.start;
    groups.push_back(g);
    i = g.last + 1;
  }
  {   // phân máy Modbus TCP cho các luồng đọc: cân theo số nhóm (mỗi máy liền nhau vì đã xếp theo host/port) — luồng nhẹ nhất nhận máy kế tiếp
    std::array<size_t, kTcpLanes> load{}; std::array<size_t, kTcpLanes> hosts{};
    std::vector<std::pair<Field, uint8_t>> tab;
    for (size_t gi = 0; gi < groups.size();) {
      if (!groups[gi].tcp) { gi++; continue; }
      const Field& hf = slots[groups[gi].first].f;
      size_t gj = gi, cnt = 0;
      while (gj < groups.size() && groups[gj].tcp && slots[groups[gj].first].f.port == hf.port && slots[groups[gj].first].f.host == hf.host) { cnt++; gj++; }
      constexpr size_t cap = kTcpSlots / kTcpLanes;   // ưu tiên luồng còn khe kết nối (không phải nối lại mỗi chu kỳ), rồi tới luồng nhẹ nhất
      size_t best = 0;
      for (size_t k = 1; k < kTcpLanes; k++) { const bool kf = hosts[k] < cap, bf = hosts[best] < cap; if ((kf && !bf) || (kf == bf && load[k] < load[best])) { best = k; } }
      load[best] += cnt; hosts[best]++;
      for (size_t k = gi; k < gj; k++) { groups[k].lane = static_cast<uint8_t>(best); }
      Field key; key.host = hf.host; key.port = hf.port; tab.emplace_back(key, static_cast<uint8_t>(best));
      gi = gj;
    }
    for (size_t k = 0; k < kTcpLanes; k++) { if (hosts[k] > kTcpSlots / kTcpLanes) { logf("Modbus TCP: luồng %u có %u máy > %u khe kết nối: nối lại mỗi chu kỳ (nên gom thiết bị vào ít máy hơn)", static_cast<unsigned>(k), static_cast<unsigned>(hosts[k]), static_cast<unsigned>(kTcpSlots / kTcpLanes)); } }
    tcpLaneSet(tab);
  }
  std::vector<IndexEntry> index;
  index.reserve(slots.size());
  for (size_t i = 0; i < slots.size(); i++) { index.emplace_back(keyHash(slots[i].key), static_cast<uint32_t>(i)); }
  std::sort(index.begin(), index.end());
  { const Lock l; s_slots.swap(slots); s_index.swap(index); s_packEmpty = packEmpty; }
  s_groups.swap(groups);
  s_planGen = gen;
}

/// Lỗi đọc của một nhóm: ghi nhật ký khi ĐỔI (lỗi mới / có lại), lỗi lặp lại chỉ nhắc mỗi kMbErrLogMs — thiết bị mất kết nối không làm
/// đầy nhật ký và không cấp phát mỗi chu kỳ.
void noteGroup(Group& g, MbErr e, uint32_t latMs) {
  const Field& f = s_slots[g.first].f;
  if (!g.local) {
    g.errPm = (g.errPm * 15U + (e == MbErr::Ok ? 0U : 1000U)) / 16U;
    if (e == MbErr::Ok) { g.latMs = g.latSeen ? (g.latMs * 7U + latMs) / 8U : latMs; g.latSeen = true; }
  }
  if (e == MbErr::Ok) {
    if (g.err != MbErr::Ok) { logf("Đọc %s unit %d D%d..%d: đọc được lại (sau %u lần lỗi)", f.protocol.c_str(), f.unit, g.start, g.start + g.count - 1, static_cast<unsigned>(g.errN)); }
    g.err = MbErr::Ok; g.errN = 0;
    return;
  }
  g.errN++;
  const uint32_t now = millis();
  if (e != g.err || now - g.errAt >= kMbErrLogMs) {
    logf("Đọc %s unit %d D%d..%d lỗi: %s (lần %u)", f.protocol.c_str(), f.unit, g.start, g.start + g.count - 1, mbErrCode(e), static_cast<unsigned>(g.errN));
    g.errAt = now;
  }
  g.err = e;
}

/// MAIN (tác vụ chốt, thread poll đang chờ): giá trị mới + trạng thái + NE43, rồi cảnh báo / gửi bù / telemetry.
void applyCycle() {
  heapWatchStart(HeapSlot::Apply);   // main chốt kết quả + cảnh báo ngưỡng: 0 cấp phát khi ổn định (Diag.Poll.ApplyHeap)
  bool events = false;
  {
    const Lock l;
    const uint32_t now = millis();
    if (s_cycActive == 0) {
      for (auto& sl : s_slots) { sl.has = false; }
      g_status = s_packEmpty ? "no_devices" : "online";
    } else {
      // NE43: chỉ xét field có trong vòng đọc này (field đọc lỗi giữ trạng thái cũ — tuổi số liệu đã lo phần mất kết nối)
      for (auto& sl : s_slots) {
        if (sl.hold) { continue; }
        if (!sl.nextOk) { sl.has = false; continue; }   // PLC lỗi: field vắng khỏi gói (không gửi giá trị cũ)
        sl.v = sl.next; sl.has = true; sl.everOk = true; sl.lastOk = now;
        if (sl.nextBad && !sl.bad) { sl.bad = true; sl.badSince = now; sl.ev = 1; events = true; }
        else if (!sl.nextBad && sl.bad) { sl.bad = false; sl.ev = -1; events = true; }
      }
      g_status = s_cycOk > 0 ? "online" : "plc_fault";   // một PLC lỗi (PLC khác vẫn đọc được) vẫn báo online; field của nó vắng khỏi gói
    }
    s_seq++;
  }
  if (events) {   // đường SỰ KIỆN (hiếm): ghi nhật ký sau khi nhả Lock (evLog lấy khoá khác)
    for (auto& sl : s_slots) {
      if (sl.ev > 0) {
        logf("Cảm biến %s ngoài dải hợp lệ (%g) → coi như mất số liệu, logic về trạng thái an toàn", sl.key.c_str(), sl.v);
        evLog("sensor_fault", "Cảm biến " + sl.key + " ngoài dải hợp lệ (" + String(sl.v, 3) + ") — hỏng / đứt dây?", true);
      } else if (sl.ev < 0) {
        logf("Cảm biến %s trở lại dải hợp lệ (%g)", sl.key.c_str(), sl.v);
        evLog("sensor_ok", "Cảm biến " + sl.key + " hoạt động lại (" + String(sl.v, 3) + ")");
      }
      sl.ev = 0;
    }
  }
  cloudOnNewData();
  s_applyHeapLast = heapWatchStop(HeapSlot::Apply);
  if (s_applyHeapLast > s_applyHeapMax) { s_applyHeapMax = s_applyHeapLast; }
}

/// Một chu kỳ đọc. Khoá bus theo TỪNG giao dịch (không giữ cả vòng): lệnh ghi chen vào giữa hai lần đọc, không phải chờ hết vòng có PLC chậm/mất.
/// Lệnh ghi đang chờ bus. Khoá bus cùng mức ưu tiên: vòng đọc nhả xong lấy lại ngay thì thread ghi (cùng core) chưa kịp chạy → phải nhường hẳn.
std::atomic<uint32_t> s_writeWaiting{0};
struct WriteWaiting { WriteWaiting() { s_writeWaiting++; } ~WriteWaiting() { s_writeWaiting--; } WriteWaiting(const WriteWaiting&) = delete; WriteWaiting& operator=(const WriteWaiting&) = delete; WriteWaiting(WriteWaiting&&) = delete; WriteWaiting& operator=(WriteWaiting&&) = delete; };
/// Gọi TRƯỚC mỗi giao dịch đọc (chưa giữ khoá bus): chờ các lệnh ghi đi trước, có hạn.
void yieldToWrites() {
  for (const uint32_t t0 = millis(); s_writeWaiting.load() != 0U && millis() - t0 < kBusYieldMaxMs;) { wdtFeedSelf(); delay(1); }
}

uint32_t s_hlErrPm = 0, s_hlLatMs = 0, s_hlCycMax = 0, s_hlPollMs = 0, s_cycLast = 0, s_cycPeak = 0; char s_hlErrName[32] = "", s_hlLatName[32] = "";   // số đo cho health (cùng khoá)
int s_devBad = 0; char s_devNames[96] = "";   // tóm tắt thiết bị không phản hồi (thread poll ghi dưới Lock; health đọc)

/// Gom các nhóm đọc ngoài board đang lỗi liền >= kDevDownN lần: mỗi thiết bị (tên con) tính một lần. Không cấp phát (buffer cố định).
void summarizeDevFaults() {
  int n = 0; char names[sizeof(s_devNames)] = ""; size_t len = 0;
  for (size_t gi = 0; gi < s_groups.size(); gi++) {
    const Group& g = s_groups[gi];
    if (g.local || g.err == MbErr::Ok || g.errN < kDevDownN) { continue; }
    const char* nm = s_slots[g.first].f.child.c_str();
    bool dup = false;
    for (size_t gj = 0; gj < gi; gj++) {   // cùng thiết bị đã tính ở nhóm trước
      const Group& h = s_groups[gj];
      if (!h.local && h.err != MbErr::Ok && h.errN >= kDevDownN && strcmp(s_slots[h.first].f.child.c_str(), nm) == 0) { dup = true; break; }
    }
    if (dup) { continue; }
    n++;
    if (len + 3U < sizeof(names)) {
      const int w = snprintf(names + len, sizeof(names) - len, "%s%s", len != 0U ? ", " : "", nm);
      if (w > 0) { len += static_cast<size_t>(w); if (len >= sizeof(names)) { len = sizeof(names) - 1U; } }
    }
  }
  uint32_t errPm = 0, latMs = 0; const char* errNm = ""; const char* latNm = "";
  for (const Group& g : s_groups) {   // thiết bị tệ nhất: lỗi GIÁN ĐOẠN (chưa tới ngưỡng không phản hồi) và đọc chậm nhất
    if (g.local) { continue; }
    const char* nm = s_slots[g.first].f.child.c_str();
    if (g.errN < kDevDownN && g.errPm > errPm) { errPm = g.errPm; errNm = nm; }
    if (g.err == MbErr::Ok && g.latSeen && g.latMs > latMs) { latMs = g.latMs; latNm = nm; }
  }
  const Lock l; s_devBad = n; memcpy(s_devNames, names, sizeof(s_devNames));
  s_hlErrPm = errPm; s_hlLatMs = latMs;
  strncpy(s_hlErrName, errNm, sizeof(s_hlErrName) - 1U); s_hlErrName[sizeof(s_hlErrName) - 1U] = '\0';
  strncpy(s_hlLatName, latNm, sizeof(s_hlLatName) - 1U); s_hlLatName[sizeof(s_hlLatName) - 1U] = '\0';
}

/// MAIN (thread poll đang chờ): chốt riêng I/O trên board, ngoài nhịp vòng đọc.
void applyLocal() {
  bool changed = false;
  {
    const Lock l;
    const uint32_t now = millis();
    for (auto& sl : s_slots) {
      if (!sl.f.localIo() || !sl.nextOk) { continue; }
      changed = changed || !sl.has || sl.v != sl.next;
      sl.v = sl.next; sl.has = true; sl.everOk = true; sl.lastOk = now;
    }
    if (changed) { s_seq++; }
  }
  if (!changed) { return; }
  static uint32_t s_diSentAt = 0;
  if (s_diSentAt == 0U || millis() - s_diSentAt >= kDiExpediteMs) { s_diSentAt = millis() | 1U; cloudExpedite(); }
  cloudOnNewData();
}

/// Thread poll, giữa hai giao dịch hoặc lúc đang chờ: DI đổi → đọc lại I/O board và chốt ngay (không chờ hết vòng RS485 / TCP).
void serviceDi() {
  static uint32_t s_at = 0;
  if (!s_diDirty.load() || millis() - s_at < kDiPushMinMs) { return; }
  s_diDirty = false; s_at = millis();
  std::array<uint16_t, 100> buf{};
  for (auto& g : s_groups) {
    if (!g.local) { continue; }
    buf.fill(0);
    MbErr e = MbErr::Ok;
    { const BusLockFor bus(true, false, 0); e = mbRead(s_slots[g.first].f, g.start, g.count, buf); }
    if (e != MbErr::Ok) { continue; }
    for (size_t k = g.first; k <= g.last; k++) { Slot& sl = s_slots[k]; sl.next = valueOf(sl.f, buf.data() + (sl.f.rdAddr() - g.start)); sl.nextOk = true; }
  }
  if (!actRunJob(s_localJob)) { s_diDirty = true; }   // main bận: thử lại ở lần sau
}

/// Đọc các nhóm của MỘT luồng: tcp = true → luồng đọc Modbus TCP; false → luồng chính (I/O board + RS485). Hai luồng chạy SONG SONG
/// (khoá bus riêng: g_bus / g_tcpBus), mỗi luồng chỉ ghi các ô của nhóm mình → chu kỳ = max(RS485, TCP) chứ không phải tổng.
/// Thiết bị chết không kéo cả chu kỳ: nhóm lỗi liền ≥ kPollBackoffAfter lần được thưa dần; máy TCP không nối được / không gửi được
/// thì các nhóm cùng máy trong chu kỳ này bỏ qua luôn (không chờ nối 2 s từng nhóm).
void readGroups(bool tcp, uint8_t lane, bool lease, int& active, int& okReads) {
  std::array<uint16_t, 100> buf{};
  const Field* downHost = nullptr; MbErr downErr = MbErr::Ok;
  for (auto& g : s_groups) {
    if (g.tcp != tcp || (tcp && g.lane != lane)) { continue; }
    if (lease && !g.local) { continue; }
    active++;
    if (!tcp) { serviceDi(); }
    const uint32_t every = g.local ? 0U : s_slots[g.first].f.everyMs;
    if (every != 0U && g.readOnce && !s_forceNow && millis() - g.readAt + static_cast<uint32_t>(max(0, g_cfg.pollMs)) / 2U < every) {   // chưa tới hạn: giữ giá trị cũ
      if (g.err == MbErr::Ok) { okReads++; }
      for (size_t k = g.first; k <= g.last; k++) { s_slots[k].hold = true; }
      continue;
    }
    g.readAt = millis(); g.readOnce = true;
    buf.fill(0);
    wdtFeedSelf();
    MbErr e = MbErr::Ok;
    const Field& f0 = s_slots[g.first].f;
    const bool hostDead = downHost != nullptr && f0.port == downHost->port && f0.host == downHost->host;
    const bool backoff = !g.local && g.errN >= kPollBackoffAfter && static_cast<int32_t>(millis() - g.skipUntil) < 0;
    if (hostDead || backoff) {
      e = hostDead ? downErr : g.err;
      noteGroup(g, e, 0);
      if (g.tcp && (e == MbErr::ConnectFailed || e == MbErr::TxFailed)) { downHost = &f0; downErr = e; }
      continue;
    }
    if (!g.local) { wdtWhere("chờ lệnh ghi"); yieldToWrites(); }
    const uint32_t rd0 = millis();
    if (g.tcp) { tcpConnectMs(g.lane, g.errN >= kPollBackoffAfter ? kTcpProbeConnectMs : 0U); }   // máy đang lỗi: nối thử ngắn
    { wdtWhere("chờ khoá bus"); const BusLockFor bus(g.local, g.tcp, g.lane); wdtWhere("giao dịch Modbus"); e = mbRead(f0, g.start, g.count, buf); }
    wdtWhere("ghi kết quả nhóm");
    if (!g.local) { wdtNoteBlock("modbus", millis() - rd0); }
    noteGroup(g, e, millis() - rd0);
    if (e != MbErr::Ok) {
      if (!g.local && g.errN >= kPollBackoffAfter && (e == MbErr::Timeout || e == MbErr::ConnectFailed || e == MbErr::TxFailed)) {
        const uint32_t pm = static_cast<uint32_t>(max(100, g_cfg.pollMs));
        g.skipUntil = millis() + min(kPollBackoffMaxMs, pm << min<uint32_t>(g.errN - kPollBackoffAfter, 4U));
      }
      if (g.tcp && (e == MbErr::ConnectFailed || e == MbErr::TxFailed)) { downHost = &f0; downErr = e; }
      continue;
    }
    g.skipUntil = 0;
    okReads++;
    for (size_t k = g.first; k <= g.last; k++) {
      Slot& sl = s_slots[k];
      sl.next = valueOf(sl.f, buf.data() + (sl.f.rdAddr() - g.start));
      sl.nextOk = true; sl.nextBad = !sl.f.validValue(sl.next);
    }
  }
}

static_assert(kTcpLanes <= 4, "thêm WD_POLLTn + tên task cho luồng mới");
constexpr std::array<const char*, 4> kLaneNames = {"pollt", "pollt2", "pollt3", "pollt4"};
std::array<TaskHandle_t, kTcpLanes> s_laneTask{};
std::array<SemaphoreHandle_t, kTcpLanes> s_laneDone{};
volatile bool s_laneLease = false;
std::array<int, kTcpLanes> s_laneActive{}, s_laneOk{};   // kết quả từng luồng TCP: chỉ luồng đó ghi, luồng chính đọc sau khi s_laneDone

/// Luồng đọc Modbus TCP số n: chờ luồng chính báo bắt đầu chu kỳ, đọc mọi nhóm TCP của máy mình phụ trách, báo xong.
void laneTask(void* arg) {
  const size_t n = reinterpret_cast<uintptr_t>(arg);
  const WdId wd = static_cast<WdId>(WD_POLLT + n);   // WD_POLLT..WD_POLLT4 liền nhau
  wdtArm(wd, kMaxBlockMs);
  for (;;) {
    wdtFeed(wd);
    if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000)) == 0U) { continue; }
    int act = 0, ok = 0;
    readGroups(true, static_cast<uint8_t>(n), s_laneLease, act, ok);
    s_laneActive.at(n) = act; s_laneOk.at(n) = ok;
    xSemaphoreGive(s_laneDone.at(n));
  }
}

void pollOnce() {
  uint32_t gen = 0; { const Lock l; gen = g_packGen; }
  if (gen != s_planGen) { buildPlan(); }
  heapWatchStart(HeapSlot::Poll);   // từ đây tới khi main nhận kết quả: thread poll không được cấp phát (Diag.Poll.Heap)
  const bool lease = leaseActive();   // chế độ gateway: PC lo thiết bị ngoài, board chỉ đọc I/O của chính nó
  int active = 0, okReads = 0;
  for (auto& sl : s_slots) { sl.nextOk = false; sl.hold = false; }
  s_forceNow = s_readAll.exchange(false);
  std::array<bool, kTcpLanes> run{};
  if (!lease) { for (const auto& g : s_groups) { if (g.tcp && s_laneTask.at(g.lane) != nullptr) { run.at(g.lane) = true; } } }
  s_laneLease = lease;
  for (size_t k = 0; k < kTcpLanes; k++) { if (run.at(k)) { xSemaphoreTake(s_laneDone.at(k), 0); xTaskNotifyGive(s_laneTask.at(k)); } }   // các luồng TCP chạy song song với RS485
  readGroups(false, 0, lease, active, okReads);
  for (size_t k = 0; k < kTcpLanes; k++) {
    if (!run.at(k)) { continue; }
    while (xSemaphoreTake(s_laneDone.at(k), pdMS_TO_TICKS(50)) != pdTRUE) { wdtFeed(WD_POLL); serviceDi(); }   // mỗi luồng TCP tự có watchdog
    active += s_laneActive.at(k); okReads += s_laneOk.at(k);
  }
  summarizeDevFaults();
  if (active == 0) {   // không có gì để đọc: chỉ báo main khi trạng thái phải đổi
    bool idle = false;
    {
      const Lock l;
      idle = g_status == (s_packEmpty ? "no_devices" : "online");
      for (const auto& sl : s_slots) { idle = idle && !sl.has; }
    }
    if (idle) { s_heapLast = heapWatchStop(HeapSlot::Poll); s_loops++; return; }
  }
  s_cycActive = active; s_cycOk = okReads;
  // CHỐT KẾT QUẢ trên main (hàng đợi tác vụ): không xen với lệnh ghi, đổi cấu hình. Main bận quá hạn → bỏ chu kỳ này (đã ghi logErr),
  // giá trị đang có giữ nguyên tới chu kỳ sau.
  const bool applied = actRunJob(s_applyJob);
  s_heapLast = heapWatchStop(HeapSlot::Poll);
  if (s_heapLast > s_heapMax) { s_heapMax = s_heapLast; }
  s_cycles++;
  if (!applied) { s_skipped++; }   // main bận quá hạn: chu kỳ này không được chốt (actions.cpp đã ghi logErr)
  else { s_loops++; }
}

void task(void*) {
  for (;;) {
    // hạn = chờ PollMs + kMaxBlockMs: báo sống trước MỖI giao dịch Modbus (tối đa ~6 s: TCP nối 2 s + 2 lần đọc 2 s) — một giao dịch treo
    // quá 15 s mới là treo thật
    wdtArm(WD_POLL, static_cast<uint32_t>(max(0, g_cfg.pollMs)) + kMaxBlockMs);
    simHangPoint("poll");
    if (s_reconf) { s_reconf = false; const BusLock b; modbusReconfigure(); }   // baud/parity/host đổi: giữa hai giao dịch, không cắt ngang
    const uint32_t t0 = millis();
    if (g_running && !g_locked) { offlineDrainWrites(); scriptDrainWrites(); pollOnce(); }   // lệnh của chương trình logic tới thiết bị ngoài, rồi đọc; bị khoá (báo mất): không làm gì
    { const uint32_t cyc = millis() - t0; s_cycLast = cyc; if (cyc > s_cycPeak) { s_cycPeak = cyc; } const Lock l; if (cyc > s_hlCycMax) { s_hlCycMax = cyc; } s_hlPollMs = static_cast<uint32_t>(max(0, g_cfg.pollMs)); }   // đo chu kỳ đọc (health: có kịp chu kỳ đặt không)
    const int wait = max(20, g_cfg.pollMs - static_cast<int>(millis() - t0));
    for (const uint32_t w0 = millis();;) {   // lệnh ghi xong → đọc ngay; DI đổi → chỉ cập nhật I/O board rồi chờ tiếp
      const uint32_t gone = millis() - w0;
      if (gone >= static_cast<uint32_t>(wait) || ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(static_cast<uint32_t>(wait) - gone)) == 0U) { break; }
      if (!s_diDirty.load() || s_readAll.load() || s_reconf) { break; }
      if (g_running && !g_locked) { serviceDi(); }
    }
  }
}
}  // namespace

int engineDevFaults(char* names, size_t cap) {
  const Lock l;
  if (names != nullptr && cap > 0U) { strncpy(names, s_devNames, cap - 1U); names[cap - 1U] = '\0'; }
  return s_devBad;
}
void engineHealth(EngHealth& h) {
  const Lock l;
  h.errPct = s_hlErrPm / 10U; h.latMs = s_hlLatMs; h.cycMaxMs = s_hlCycMax; h.pollMs = s_hlPollMs;
  strncpy(h.errName, s_hlErrName, sizeof(h.errName) - 1U); strncpy(h.latName, s_hlLatName, sizeof(h.latName) - 1U);
  s_hlCycMax = 0;   // cửa sổ mới
}
String engineStatus() { const Lock l; return g_status; }

void engineBegin() {
  g_status.reserve(16);   // gán "online" / "plc_fault" / "no_devices" về sau không cấp phát lại
  s_localJob = actJob("cập nhật DI", applyLocal);
  s_applyJob = actJob("kết quả đọc PLC", applyCycle);   // dựng MỘT lần: mỗi chu kỳ chốt kết quả không cấp phát
  xTaskCreatePinnedToCore(task, "poll", kStackPoll, nullptr, 1, &s_task, 1);
  for (size_t k = 0; k < kTcpLanes; k++) {
    s_laneDone.at(k) = xSemaphoreCreateBinary();
    xTaskCreatePinnedToCore(laneTask, kLaneNames.at(k), kStackPollT, reinterpret_cast<void*>(k), kPrioLane, &s_laneTask.at(k), 1);
  }
}

void engineDiag(JsonObject out) {
  out["Cycles"] = s_cycles; out["Skipped"] = s_skipped; out["Heap"] = s_heapLast; out["HeapMax"] = s_heapMax;
  out["CycMs"] = s_cycLast; out["CycPeakMs"] = s_cycPeak; out["Active"] = s_cycActive; out["Ok"] = s_cycOk;
  out["ApplyHeap"] = s_applyHeapLast; out["ApplyHeapMax"] = s_applyHeapMax;
  tcpStatsDiag(out["Tcp"].to<JsonObject>());
  const Lock l;
  out["Fields"] = static_cast<uint32_t>(s_slots.size());
}

void engineDiChanged() {
  s_diDirty = true;
  if (s_task) { xTaskNotifyGive(s_task); }
}

void engineRestart() {
  { const Lock l; for (auto& sl : s_slots) { sl.has = false; sl.everOk = false; sl.bad = false; sl.ev = 0; } }
  if (s_task) { s_reconf = true; xTaskNotifyGive(s_task); }   // thread poll cấu hình lại bus (main không chờ giao dịch RS485 đang chạy)
  else { modbusReconfigure();                                    // trong setup(), chưa có thread poll
  }
}

uint32_t engineSeq() { return s_seq; }

uint32_t engineLoops() { return s_loops; }

/// Đọc thử ngay (trang cài đặt điện thoại): đọc các field (gom như vòng đọc), không đụng giá trị/telemetry. out[i] = giá trị, err[i] = "" hoặc mã lỗi.
void engineMemStats(JsonObject o) {
  const Lock l;
  o["IndexEntries"] = static_cast<uint32_t>(s_index.size());   // 8 B / field, một khối liền
  o["Slots"] = static_cast<uint32_t>(s_slots.size());           // ô giá trị hiện tại (dữ liệu nóng của vòng đọc)
  o["SizeofSlot"] = static_cast<uint32_t>(sizeof(Slot));
}

void engineProbe(const std::vector<Field>& fs, std::vector<double>& out, std::vector<String>& errs) {
  out.assign(fs.size(), 0); errs.assign(fs.size(), "");
  for (size_t i = 0; i < fs.size(); i++) {
    const Field& f = fs[i];
    std::array<uint16_t, 4> buf{};
    MbErr e = MbErr::Ok;
    { const BusLockFor bus(f.localIo(), f.proto == Proto::ModbusTcp, tcpLaneOf(f)); e = mbRead(f, f.rdAddr(), f.words(), buf); }
    if (e == MbErr::Ok) { out[i] = valueOf(f, buf.data());
    } else { errs[i] = mbErrCode(e); }
    wdtFeedSelf();   // gọi từ task lan (trang điện thoại / cài đặt từ xa qua task cloud): báo sống cho đúng task gọi
  }
}

/// Ghi một field. PHẦN LOGIC (tìm field, khoảng giá trị, chương trình logic chặn, mã hoá; DO trên board = ghi I2C ~1 ms) chạy trên MAIN qua
/// hàng đợi tác vụ; GIAO DỊCH RS485 / Modbus TCP (chờ tới vài giây) chạy ở THREAD GỌI (cloud, lan, poll) — không bao giờ trên main.
/// Ghi xong, cập nhật trạng thái (chương trình logic, đánh thức vòng đọc) lại trên main.
String engineWrite(const String& child, const String& key, double v, bool byWire, bool byLogic) {
  String res; bool bus = false;
  Field copy; uint16_t w[4]; int n = 0; String fk;
  const auto prep = [&] {
    bool found = false;
    {
      const Lock l;
      for (const auto& p : g_cfg.pack) {
        const String& k = byWire ? p.wire : p.field;
        if (k.equalsIgnoreCase(key) && (child.length() == 0 || p.child.equalsIgnoreCase(child))) { copy = p; found = true; break; }
      }
    }
    if (g_locked) { res = "device_locked"; return; }
    if (!found) { res = "unknown_key"; return; }
    const Field* f = &copy;
    if ((f->hasMin && v < f->min) || (f->hasMax && v > f->max)) { logf("Từ chối %s.%s = %g: ngoài khoảng", f->child.c_str(), f->field.c_str(), v); res = "value_out_of_range"; return; }
    if (f->access == Access::Read) { res = "read_only"; return; }
    if (!f->enabled) { res = "device_paused"; return; }
    if (f->vmap && v != 0 && v != 1) { res = "value_out_of_range"; return; }   // nút bật/tắt có giá trị ghi riêng: chỉ nhận 1/0
    if (!encode(f->vmap ? (v != 0 ? f->von : f->voff) : v * f->scale, f->type, f->swap, w, n, f->bswap)) { res = "bad_value"; return; }
    fk = f->child + "." + f->field;
    if (f->localIo()) {   // DO trên board: ghi ngay trên main (I2C ~1 ms; localWrite có chặn riêng: an toàn, thời gian tối thiểu, logic)
      const MbErr e = mbWrite(*f, f->addr, Span<const uint16_t>(w, static_cast<size_t>(n)));
      if (e != MbErr::Ok) {
        logf("Ghi %s lỗi: %s", fk.c_str(), mbErrCode(e));
        const bool told = e == MbErr::TooFast || e == MbErr::SafeMode || e == MbErr::LogicNeed || e == MbErr::LogicInterlock;   // lý do người dùng hiểu được
        res = told ? String(mbErrCode(e)) : String("plc_error");
        return;
      }
      logf("Điều khiển: %s = %g → D%d", fk.c_str(), v, f->addr);
      if (s_task) { xTaskNotifyGive(s_task); }
      return;
    }
    String why, g = offlineGuardField(fk, v, byLogic, why);   // thiết bị RS485/TCP: chặn theo chương trình logic
    if (g.length()) { logf("Chương trình logic chặn lệnh: %s", why.c_str()); res = std::move(g); return; }
    bus = true;
  };
  if (!actRun("lệnh ghi: kiểm tra", prep)) { return "busy"; }
  if (!bus) { return res; }
  if (actOnMain()) { logf("Ghi %s: giao dịch RS485 không được chạy trên main — bỏ", fk.c_str()); return "busy"; }
  MbErr e = MbErr::Ok;
  {
    const WriteWaiting ww; const BusLockFor b(copy.localIo(), copy.proto == Proto::ModbusTcp, tcpLaneOf(copy));
    e = mbWrite(copy, copy.addr, Span<const uint16_t>(w, static_cast<size_t>(n)));   // chờ thiết bị ở thread này
    // Chưa gửi được (khe bị đóng / nối hỏng): ghi cùng một giá trị là việc lặp lại được → thử lại đúng một lần, không để lệnh điều khiển hỏng vì một gói rớt
    if (e == MbErr::TxFailed || e == MbErr::ConnectFailed) { delay(kWriteRetryMs); e = mbWrite(copy, copy.addr, Span<const uint16_t>(w, static_cast<size_t>(n))); }
  }
  if (e != MbErr::Ok) { logf("Ghi %s lỗi: %s", fk.c_str(), mbErrCode(e)); return "plc_error"; }
  const bool noted = actRun("lệnh ghi: xong", [&] {
    logf("Điều khiển: %s = %g → D%d", fk.c_str(), v, copy.addr);
    offlineFieldWritten(fk, v, byLogic);
    s_readAll = true;
    if (s_task) { xTaskNotifyGive(s_task); }
  });
  if (!noted) { logf("Ghi %s: thiết bị đã nhận nhưng main bận — chương trình logic chưa biết lệnh này", fk.c_str()); }
  return "";
}

void engineValues(JsonObject out) {
  const Lock l;
  for (const auto& sl : s_slots) { if (sl.has) { out[sl.key] = sl.v; } }
}

void engineAges(JsonObject out) {
  const Lock l;
  const uint32_t now = millis();
  for (const auto& sl : s_slots) { if (sl.everOk) { out[sl.key] = now - sl.lastOk; } }
}

bool engineHasValues() {
  const Lock l;
  for (const auto& sl : s_slots) { if (sl.has) { return true; } }
  return false;
}

namespace {
/// Ô của key (đang giữ Lock); nullptr = không có trong kế hoạch đọc.
const Slot* slotOf(const String& key) GW_REQUIRES(g_lockCap) {
  const uint32_t h = keyHash(key);
  auto it = std::lower_bound(s_index.begin(), s_index.end(), IndexEntry{h, 0});
  for (; it != s_index.end() && it->first == h; ++it) {
    if (it->second < s_slots.size() && s_slots[it->second].key == key) { return &s_slots[it->second]; }
  }
  return nullptr;
}
}  // namespace

bool engineValue(const String& key, double& v) {
  const Lock l;
  const Slot* sl = slotOf(key);
  if (sl == nullptr || sl->bad || !sl->has) { return false; }   // ngoài dải hợp lệ (NE43) = không có số liệu tin được
  v = sl->v;
  return true;
}

bool engineLatest(const String& key, double& v) {
  const Lock l;
  const Slot* sl = slotOf(key);
  if (sl == nullptr || !sl->has) { return false; }
  v = sl->v;
  return true;
}

bool engineBad(const String& key) { const Lock l; const Slot* sl = slotOf(key); return sl != nullptr && sl->bad; }

void engineSensorFaults(JsonArray out) {
  const Lock l;
  for (const auto& sl : s_slots) {
    if (!sl.bad) { continue; }
    const JsonObject o = out.add<JsonObject>(); o["Key"] = sl.key;
    if (sl.has) { o["Value"] = sl.v; }
    o["ForSec"] = (millis() - sl.badSince) / 1000UL;
  }
}

int32_t engineAgeMs(const String& key) {
  const Lock l;
  const Slot* sl = slotOf(key);
  if (sl == nullptr || !sl->everOk) { return -1; }
  // thiết bị chu kỳ riêng dài hơn chu kỳ chung: phần chờ theo lịch không tính là "số liệu cũ" (logic mất mạng / script)
  const uint32_t poll = static_cast<uint32_t>(max(0, g_cfg.pollMs));
  const uint32_t planned = sl->f.everyMs > poll ? sl->f.everyMs - poll : 0U;
  const uint32_t age = millis() - sl->lastOk;
  return static_cast<int32_t>(min<uint32_t>(age > planned ? age - planned : 0U, INT32_MAX));
}

String engineTelemetry() {
  const Lock l;
  bool any = false;
  for (const auto& sl : s_slots) { any = any || sl.has; }
  if (!any) { return ""; }
  JsonDocument d;
  d["schema"] = 2;
  const JsonObject dd = d["d"].to<JsonObject>();
  for (const auto& f : g_cfg.pack) {   // theo thứ tự cấu hình (nhóm theo thiết bị con)
    const Slot* sl = slotOf(f.child + "." + f.field);
    if (sl == nullptr || !sl->has) { continue; }
    const JsonObject c = dd[f.child].is<JsonObject>() ? dd[f.child].as<JsonObject>() : dd[f.child].to<JsonObject>();
    c[f.wire] = sl->v;
  }
  String s; serializeJson(d, s);
  return s;
}

/// Gói telemetry để GỬI: bình thường MỘT gói chung cho cả gateway; vượt `budget` byte (giới hạn bản tin 4096 của broker + server)
/// thì tách theo THIẾT BỊ CON thành nhiều gói {"schema":2,"d":{…},"part":i,"parts":n}. Thiết bị một mình vượt budget thì chia tiếp theo
/// field qua nhiều gói (server + webapp gộp theo field) — không bỏ dữ liệu.
std::vector<String> engineTelemetryParts(size_t budget) {
  std::vector<String> out;
  String full = engineTelemetry();
  if (!full.length()) { return out; }
  if (full.length() <= budget) { out.push_back(full); return out; }
  JsonDocument doc(jsonPsram());
  if (deserializeJson(doc, full) || !doc["d"].is<JsonObject>()) { return out; }
  const size_t room = budget - 48;   // {"schema":2,"d":{ … },"part":NN,"parts":NN}
  std::vector<String> groups; String cur;
  const auto add = [&](const String& e) {
    if (cur.length() && cur.length() + 1 + e.length() > room) { groups.push_back(cur); cur = ""; }
    if (cur.length()) { cur += ","; }
    cur += e;
  };
  for (JsonPair kv : doc["d"].as<JsonObject>()) {
    const String head = "\"" + String(kv.key().c_str()) + "\":";
    String v; serializeJson(kv.value(), v);
    if (head.length() + v.length() <= room) { add(head + v); continue; }
    String body;
    for (JsonPair fv : kv.value().as<JsonObject>()) {
      String one = "\"" + String(fv.key().c_str()) + "\":";
      String val; serializeJson(fv.value(), val); one += val;
      if (body.length() && head.length() + body.length() + one.length() + 3 > room) { add(head + "{" + body + "}"); body = ""; }
      if (body.length()) { body += ","; }
      body += one;
    }
    if (body.length()) { add(head + "{" + body + "}"); }
  }
  if (cur.length()) { groups.push_back(cur); }
  for (size_t i = 0; i < groups.size(); i++) {
    String p = "{\"schema\":2,\"d\":{" + groups[i] + "}";
    if (groups.size() > 1) { p += ",\"part\":" + String(i + 1) + ",\"parts\":" + String(groups.size()); }
    p += "}";
    out.push_back(p);
  }
  return out;
}
