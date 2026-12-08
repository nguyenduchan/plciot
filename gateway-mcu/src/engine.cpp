// Đọc theo chu kỳ PollMs và ghi lệnh — cùng quy tắc với gateway PC (ScadaCore + PackDriverPool + PackCodec):
//   giá trị = giải mã(kiểu, thứ tự word, word từ D) / Scale; field của PLC lỗi bị bỏ khỏi gói (không gửi giá trị cũ);
//   ghi: kiểm Min/Max (đơn vị kỹ thuật), field chỉ đọc bị từ chối, D = v × Scale mã hoá theo kiểu.
#include "gw.h"
#include <math.h>
#include <algorithm>
#include <atomic>

bool g_running = true;
String g_status = "no_devices";

namespace {
std::map<String, double> s_values;   // "child.field" → giá trị
std::map<String, uint32_t> s_bad;    // "child.field" → millis lúc giá trị ra NGOÀI dải hợp lệ (NE43) — engineValue coi như mất số liệu
std::map<String, uint32_t> s_lastOk; // "child.field" → millis lần đọc được gần nhất (giữ cả khi PLC đang lỗi → tính được tuổi)
TaskHandle_t s_task = nullptr;
volatile bool s_reconf = false;   // cấu hình bus đổi (main) → thread poll cấu hình lại UART/TCP dưới BusLock, giữa hai giao dịch
std::atomic<uint32_t> s_seq{0};   // tăng ở luồng đọc, đọc ở loop() (cloud)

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

String keyOf(const Field& f) { return f.protocol + "|" + String(f.unit) + "|" + String(f.fc); }   // FC03 và FC04 là hai vùng nhớ khác nhau: không gom chung

/// Một chu kỳ đọc: gom field cùng PLC (giao thức + unit), cách nhau ≤ 8 word, tối đa 100 word/lần.
/// Khoá bus theo TỪNG giao dịch (không giữ cả vòng): lệnh ghi chen vào giữa hai lần đọc, không phải chờ hết vòng có PLC chậm/mất.
void pollOnce() {
  std::vector<Field> fields;
  { const Lock l; fields = g_cfg.pack; }   // bản sao: trao đổi với PLC mà không giữ khoá chung
  std::vector<const Field*> rd;
  for (const auto& f : fields) { if (f.enabled && f.access != Access::Write && (f.proto == Proto::ModbusRtu || f.proto == Proto::ModbusTcp) && (!leaseActive() || f.localIo())) { rd.push_back(&f);   // chế độ gateway: PC lo thiết bị ngoài, board chỉ đọc I/O của chính nó
  }
  }
  if (rd.empty()) {
    bool none = fields.empty();
    { const Lock l; if (s_values.empty() && g_status == (none ? "no_devices" : "online")) { return; } }   // không có gì đổi: không làm phiền main
    actRun("kết quả đọc PLC", [&] { { const Lock l; s_values.clear(); g_status = none ? "no_devices" : "online"; s_seq++; } cloudOnNewData(); });
    return;
  }
  std::sort(rd.begin(), rd.end(), [](const Field* a, const Field* b) { const String ka = keyOf(*a); const String kb = keyOf(*b); return ka != kb ? ka < kb : a->rdAddr() < b->rdAddr(); });
  int okReads = 0, badReads = 0;
  std::map<String, double> next;
  std::map<String, double> badNow;   // field đọc được nhưng NGOÀI dải hợp lệ (cảm biến hỏng / đứt dây)
  size_t i = 0;
  while (i < rd.size()) {
    size_t j = i; const int start = rd[i]->rdAddr(); int end = rd[i]->rdAddr() + rd[i]->words();
    while (j + 1 < rd.size() && keyOf(*rd[j + 1]) == keyOf(*rd[i]) && rd[j + 1]->rdAddr() - end <= 8 && max(end, rd[j + 1]->rdAddr() + rd[j + 1]->words()) - start <= 100) {
      j++; end = max(end, rd[j]->rdAddr() + rd[j]->words());
    }
    uint16_t buf[100] = {}; String err;
    wdtFeed(WD_POLL);
    bool ok = false;
    { const BusLockIf bus(!rd[i]->localIo()); ok = mbRead(*rd[i], start, end - start, buf, err); }
    if (ok) {
      okReads++;
      for (size_t k = i; k <= j; k++) {
        const Field& f = *rd[k];
        const String key = f.child + "." + f.field; const double v = valueOf(f, buf + (f.rdAddr() - start));
        next[key] = v;
        if (!f.validValue(v)) { badNow[key] = v; }
      }
    } else {
      badReads++;
      logf("Đọc %s unit %d D%d..%d lỗi: %s", rd[i]->protocol.c_str(), rd[i]->unit, start, end - 1, err.c_str());
    }
    i = j + 1;
  }
  (void)badReads;
  // CHỐT KẾT QUẢ trên main (hàng đợi tác vụ): giá trị mới + trạng thái + cảnh báo / gửi bù / telemetry — không xen với lệnh ghi, đổi cấu hình
  actRun("kết quả đọc PLC", [&] {
    struct SensEv { bool fault = false; String key; double v = 0; };
    std::vector<SensEv> ev;   // ghi nhật ký SAU khi nhả Lock (evLog lấy khoá khác)
    {
      const Lock l;
      const uint32_t now = millis();
      for (const auto& kv : next) { s_lastOk[kv.first] = now; }
      // NE43: chỉ xét field có trong vòng đọc này (field đọc lỗi giữ trạng thái cũ — tuổi số liệu đã lo phần mất kết nối)
      for (const auto& kv : next) {
        const auto b = badNow.find(kv.first); const auto was = s_bad.find(kv.first);
        if (b != badNow.end() && was == s_bad.end()) {
          s_bad[kv.first] = now;
          ev.push_back({true, kv.first, b->second});
        } else if (b == badNow.end() && was != s_bad.end()) {
          s_bad.erase(was);
          ev.push_back({false, kv.first, kv.second});
        }
      }
      s_values.swap(next);
      g_status = okReads > 0 ? "online" : "plc_fault";   // một PLC lỗi (PLC khác vẫn đọc được) vẫn báo online; field của nó vắng khỏi gói
      s_seq++;
    }
    for (const auto& e : ev) {
      if (e.fault) {
        logf("Cảm biến %s ngoài dải hợp lệ (%g) → coi như mất số liệu, logic về trạng thái an toàn", e.key.c_str(), e.v);
        evLog("sensor_fault", "Cảm biến " + e.key + " ngoài dải hợp lệ (" + String(e.v, 3) + ") — hỏng / đứt dây?", true);
      } else {
        logf("Cảm biến %s trở lại dải hợp lệ (%g)", e.key.c_str(), e.v);
        evLog("sensor_ok", "Cảm biến " + e.key + " hoạt động lại (" + String(e.v, 3) + ")");
      }
    }
    cloudOnNewData();
  });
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
    const int wait = max(20, g_cfg.pollMs - static_cast<int>(millis() - t0));
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait));   // lệnh ghi xong → đánh thức đọc ngay
  }
}
}  // namespace

String engineStatus() { const Lock l; return g_status; }

void engineBegin() { xTaskCreatePinnedToCore(task, "poll", kStackPoll, nullptr, 1, &s_task, 1); }

void engineRestart() {
  { const Lock l; s_values.clear(); s_lastOk.clear(); s_bad.clear(); }
  if (s_task) { s_reconf = true; xTaskNotifyGive(s_task); }   // thread poll cấu hình lại bus (main không chờ giao dịch RS485 đang chạy)
  else { modbusReconfigure();                                    // trong setup(), chưa có thread poll
  }
}

uint32_t engineSeq() { return s_seq; }

/// Đọc thử ngay (trang cài đặt điện thoại): đọc các field (gom như vòng đọc), không đụng giá trị/telemetry. out[i] = giá trị, err[i] = "" hoặc mã lỗi.
void engineProbe(const std::vector<Field>& fs, std::vector<double>& out, std::vector<String>& errs) {
  out.assign(fs.size(), 0); errs.assign(fs.size(), "");
  for (size_t i = 0; i < fs.size(); i++) {
    const Field& f = fs[i];
    uint16_t buf[4] = {}; String err;
    bool ok = false;
    { const BusLockIf bus(!f.localIo()); ok = mbRead(f, f.rdAddr(), f.words(), buf, err); }
    if (ok) { out[i] = valueOf(f, buf);
    } else { errs[i] = err; }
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
      String err;
      if (!mbWrite(*f, f->addr, w, n, err)) { logf("Ghi %s lỗi: %s", fk.c_str(), err.c_str()); res = err == "toggle_too_fast" || err == "safe_mode" || err.startsWith("logic_") ? err : "plc_error"; return; }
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
  String err; bool ok = false;
  { const BusLock b; ok = mbWrite(copy, copy.addr, w, n, err); }   // chờ thiết bị ở thread này
  if (!ok) { logf("Ghi %s lỗi: %s", fk.c_str(), err.c_str()); return "plc_error"; }
  actRun("lệnh ghi: xong", [&] {
    logf("Điều khiển: %s = %g → D%d", fk.c_str(), v, copy.addr);
    offlineFieldWritten(fk, v, byLogic);
    if (s_task) { xTaskNotifyGive(s_task); }
  });
  return "";
}

void engineValues(JsonObject out) {
  const Lock l;
  for (const auto& kv : s_values) { out[kv.first] = kv.second; }
}

void engineAges(JsonObject out) {
  const Lock l;
  const uint32_t now = millis();
  for (const auto& kv : s_lastOk) { out[kv.first] = now - kv.second; }
}

bool engineValue(const String& key, double& v) {
  const Lock l;
  if (s_bad.count(key)) { return false; }   // ngoài dải hợp lệ (NE43) = không có số liệu tin được
  const auto it = s_values.find(key);
  if (it == s_values.end()) { return false; }
  v = it->second;
  return true;
}

bool engineBad(const String& key) { const Lock l; return s_bad.count(key) != 0; }

void engineSensorFaults(JsonArray out) {
  const Lock l;
  for (const auto& kv : s_bad) {
    const JsonObject o = out.add<JsonObject>(); o["Key"] = kv.first;
    const auto v = s_values.find(kv.first); if (v != s_values.end()) { o["Value"] = v->second; }
    o["ForSec"] = (millis() - kv.second) / 1000UL;
  }
}

int32_t engineAgeMs(const String& key) {
  const Lock l;
  const auto it = s_lastOk.find(key);
  return it == s_lastOk.end() ? -1 : static_cast<int32_t>(min<uint32_t>(millis() - it->second, INT32_MAX));
}

String engineTelemetry() {
  const Lock l;
  if (s_values.empty()) { return ""; }
  JsonDocument d;
  d["schema"] = 2;
  const JsonObject dd = d["d"].to<JsonObject>();
  for (const auto& f : g_cfg.pack) {
    const auto it = s_values.find(f.child + "." + f.field);
    if (it == s_values.end()) { continue; }
    const JsonObject c = dd[f.child].is<JsonObject>() ? dd[f.child].as<JsonObject>() : dd[f.child].to<JsonObject>();
    c[f.wire] = it->second;
  }
  String s; serializeJson(d, s);
  return s;
}

/// Gói telemetry để GỬI: bình thường MỘT gói chung cho cả gateway; vượt `budget` byte (giới hạn bản tin 4096 của broker + server)
/// thì tách theo THIẾT BỊ CON thành nhiều gói {"schema":2,"d":{…},"part":i,"parts":n} — không cắt giữa một thiết bị.
/// Cùng quy tắc với GatewayApp (scada TelemetrySplit.cs). Thiết bị một mình vượt budget (quá nhiều field) bị bỏ + log.
std::vector<String> engineTelemetryParts(size_t budget) {
  std::vector<String> out;
  String full = engineTelemetry();
  if (!full.length()) { return out; }
  if (full.length() <= budget) { out.push_back(full); return out; }
  JsonDocument doc;
  if (deserializeJson(doc, full) || !doc["d"].is<JsonObject>()) { return out; }
  const size_t room = budget - 48;   // {"schema":2,"d":{ … },"part":NN,"parts":NN}
  std::vector<String> groups; String cur;
  for (JsonPair kv : doc["d"].as<JsonObject>()) {
    String e = "\"" + String(kv.key().c_str()) + "\":";
    String v; serializeJson(kv.value(), v); e += v;
    if (e.length() > room) {   // báo tối đa mỗi phút một lần (hàm này chạy mỗi lần gửi — 1 giây/lần khi có người xem)
      static std::atomic<uint32_t> s_warnAt{0};   // cppcheck-suppress threadsafety-threadsafety ; atomic: main + thread cloud cùng gọi
      if (!s_warnAt.load() || millis() - s_warnAt.load() > 60000) { s_warnAt.store(millis() | 1); logf("Thiết bị %s có quá nhiều field (%u byte) — không gửi được lên cloud", kv.key().c_str(), static_cast<unsigned>(e.length())); }
      continue;
    }
    if (cur.length() && cur.length() + 1 + e.length() > room) { groups.push_back(cur); cur = ""; }
    if (cur.length()) { cur += ","; }
    cur += e;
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
