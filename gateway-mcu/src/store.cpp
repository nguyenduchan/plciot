// Cấu hình của board: /config.json (LittleFS) = ApiConfig {Config, Fields, Devices} đúng như GatewayApp gửi.
// Board chỉ đọc phần mình dùng (g_cfg) nhưng giữ và trả lại nguyên vẹn mọi trường khác → admin sửa rồi gửi lại không mất gì.
// Mật khẩu MQTT KHÔNG nằm trong file: lưu NVS, không bao giờ trả về qua API (giống ConfigModel() của gateway PC).
#include "gw.h"
#include <LittleFS.h>
#include <Preferences.h>
#include <ETH.h>
#include <esp_heap_caps.h>
#include <cmath>
#include <cstdlib>

namespace {
struct PsramAlloc final : ArduinoJson::Allocator {
  PsramAlloc() = default;
  virtual ~PsramAlloc() = default;
  PsramAlloc(const PsramAlloc&) = delete; PsramAlloc& operator=(const PsramAlloc&) = delete; PsramAlloc(PsramAlloc&&) = delete; PsramAlloc& operator=(PsramAlloc&&) = delete;
  void* allocate(size_t n) override { void* p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); return p ? p : malloc(n); }   // NOLINT(cppcoreguidelines-no-malloc): bộ cấp phát của ArduinoJson (PSRAM, dự phòng RAM trong) — đây CHÍNH là nơi quản lý bộ nhớ
  void deallocate(void* p) override { heap_caps_free(p); }
  void* reallocate(void* p, size_t n) override { return heap_caps_realloc(p, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
} s_alloc;
Preferences s_nvs;
const char* kPath = "/config.json";
const char* kTmp = "/config.tmp";   // bản đang ghi: rename đè lên kPath là NGUYÊN TỬ (LittleFS) nên lúc nào cũng còn một bản đầy đủ
}

JsonDocument g_raw(&s_alloc);
Cfg g_cfg;
int g_rev = 0;
SemaphoreHandle_t g_lock = xSemaphoreCreateRecursiveMutex();
SemaphoreHandle_t g_bus = xSemaphoreCreateRecursiveMutex();
static_assert(kTcpLanes == 4, "thêm một xSemaphoreCreateRecursiveMutex() cho mỗi luồng TCP mới");
// Mỗi luồng một khoá. Trước đây chỉ khởi tạo 2/4: luồng 3 và 4 có khoá rỗng → BusLockFor bỏ qua, hai luồng cùng chạm một khe TCP (ghi điều khiển / thử script) không được chặn nhau (phát hiện 2026-12-16).
SemaphoreHandle_t g_tcpBus[kTcpLanes] = {xSemaphoreCreateRecursiveMutex(), xSemaphoreCreateRecursiveMutex(), xSemaphoreCreateRecursiveMutex(), xSemaphoreCreateRecursiveMutex()};
Cap g_lockCap;   // chỉ cho phân tích tĩnh (gw.h)

bool g_locked = false;
String g_lockReason;

void setLocked(bool on, const String& reason) {
  if (on == g_locked && (!on || reason == g_lockReason)) { return; }
  g_locked = on; g_lockReason = on ? (reason.length() ? reason : String("server")) : String("");
  s_nvs.putString("lock", g_lockReason);   // storeReset (giữ BOOT 10 giây) không đụng khoá này
  engineRestart();   // bỏ giá trị cũ; vòng đọc dừng/chạy theo g_locked
  logf(on ? "⚠ THIẾT BỊ BỊ KHOÁ (%s) — dừng đọc/điều khiển, từ chối mọi đăng nhập và ghép PC" : "Thiết bị đã được mở khoá%s", g_lockReason.c_str());
}

namespace {
bool isSecretKey(const char* k) { return !strcmp(k, "wifi_pass") || !strcmp(k, "cloud_pw") || !strcmp(k, "gw_key"); }
String sealedName(const char* k) { return String("s.") + k; }   // NVS: tên tối đa 15 ký tự
}  // namespace

String secretGet(const char* key) {
  if (!isSecretKey(key)) { return s_nvs.isKey(key) ? s_nvs.getString(key, "") : String(""); }   // khoá chưa có: không gọi getString (nó in lỗi NVS NOT_FOUND mỗi lần, ~2 dòng/giây ngập log serial)
  String plain = s_nvs.isKey(key) ? s_nvs.getString(key, "") : String("");
  const String sk = sealedName(key);
  // Wi-Fi: bản chữ thường còn đó là do firmware cũ vừa ghi (mới hơn). Khoá danh tính / mật khẩu MQTT: bản mã luôn thắng.
  if (!s_nvs.isKey(sk.c_str()) || (plain.length() && !strcmp(key, "wifi_pass"))) { return plain; }
  String out;
  if (boxOpen(key, s_nvs.getString(sk.c_str(), ""), out)) { return out; }
  logErr("Không giải mã được \"%s\"", key);
  return "";
}

bool secretUnreadable(const char* key) {
  const String sk = sealedName(key);
  String out;
  return s_nvs.isKey(sk.c_str()) && !boxOpen(key, s_nvs.getString(sk.c_str(), ""), out);
}

void secretSet(const char* key, const String& v) {
  if (!isSecretKey(key)) { s_nvs.putString(key, v); return; }
  const String sk = sealedName(key);
  String sealed;
  if (v.length() && boxSealing() && boxSeal(key, v, sealed) && s_nvs.putString(sk.c_str(), sealed) == sealed.length()) {
    if (s_nvs.isKey(key)) { s_nvs.remove(key); }
    return;
  }
  if (s_nvs.isKey(sk.c_str())) { s_nvs.remove(sk.c_str()); }   // xoá mật khẩu, hoặc phải ghi chữ thường: bỏ bản mã cũ
  s_nvs.putString(key, v);
}
String cloudPassword() { return secretGet("cloud_pw"); }
void setCloudPassword(const String& v) { secretSet("cloud_pw", v); }

namespace {
String macTail() {
  String m = ETH.macAddress(); m.replace(":", ""); m.toLowerCase();
  return m.length() >= 6 ? m.substring(m.length() - 6) : String(static_cast<uint32_t>(ESP.getEfuseMac()), HEX);
}

void defaults() {
  g_raw.clear();
  const JsonObject c = g_raw["Config"].to<JsonObject>();
  c["ConfigSchema"] = 1;
  c["Site"] = "factory1";
  c["Device"] = "wsh-" + macTail();
  c["Mobile"] = "Off";
  c["PollMs"] = 500;
  c["CloudTelemetryMinMs"] = 1000;
  c["Pack"].to<JsonArray>();
  c["Connections"].to<JsonArray>();
  g_raw["Fields"].to<JsonObject>();
  g_raw["Devices"].to<JsonObject>();
}

bool loadJson(const char* path) {
  File f = LittleFS.open(path, "r");
  if (!f) { return false; }
  const bool ok = !deserializeJson(g_raw, f) && g_raw["Config"].is<JsonObject>();
  f.close();
  return ok;
}
}  // namespace

void storeBegin() {
  s_nvs.begin("gw", false);
  g_lockReason = s_nvs.getString("lock", ""); g_locked = g_lockReason.length() > 0;
  if (g_locked) { logf("⚠ Thiết bị đang bị KHOÁ (%s) — chờ server mở khoá", g_lockReason.c_str()); }
  if (!LittleFS.begin(true)) { logErr("LittleFS lỗi — chạy với cấu hình mặc định (không lưu được)"); }
  modemBegin();          // cài đặt modem 4G (/modem.json) — trước storeApply (UART RS485 thuộc modem hay Modbus)
  // config.tmp còn lại và đọc được = lần lưu trước mất điện sau khi ghi xong nhưng trước khi đổi tên → bản MỚI hơn, dùng nó.
  // File ghi dở thì JSON thiếu ngoặc đóng → không đọc được → bỏ, dùng config.json (bản cũ nhưng đầy đủ).
  bool ok = false;
  if (LittleFS.exists(kTmp)) {
    if (loadJson(kTmp) && LittleFS.rename(kTmp, kPath)) { ok = true; logf("Khôi phục cấu hình từ config.tmp (lần lưu trước bị ngắt giữa chừng)"); }
    else { LittleFS.remove(kTmp); }
  }
  if (!ok) { ok = loadJson(kPath); }
  if (!ok) { if (LittleFS.exists(kPath)) { logf("config.json hỏng — dùng mặc định"); } defaults(); }
  storeApply();
}

/// Lưu cấu hình: dựng JSON vào PSRAM dưới Lock (nhanh), GHI FLASH ngoài Lock — cấu hình 1024 field ghi ~3 s, thread khác gọi thì main
/// không đứng chờ. Khoá riêng s_saveMx giữ thứ tự các lần lưu (bản chụp sau ghi sau). KHÔNG gọi khi đang giữ Lock (thứ tự: save → Lock).
bool storeSave() {
  const BlockScope bs("store-save");
  static SemaphoreHandle_t s_saveMx = xSemaphoreCreateRecursiveMutex();
  lockTake(s_saveMx, "save");
  String json;
  {
    const Lock l;
    if (String(g_raw["Config"]["CloudPassword"] | "-").length()) { g_raw["Config"]["CloudPassword"] = ""; }
    g_raw["Config"].remove("GatewayKey");
    json.reserve(static_cast<unsigned int>(measureJson(g_raw)) + 16U);
    serializeJson(g_raw, json);
  }
  bool ok = false;
  if (File f = LittleFS.open(kTmp, "w")) {
    size_t done = 0;
    while (done < json.length()) {
      const size_t n = min<size_t>(kFlashChunkBytes, json.length() - done);
      if (f.write(reinterpret_cast<const uint8_t*>(json.c_str()) + done, n) != n) { break; }
      done += n;
      wdtFeedSelf(); wdtHwFeed();
    }
    f.close();
    // KHÔNG xoá config.json trước: mất điện giữa "xoá" và "đổi tên" sẽ mất hết cấu hình. rename của LittleFS ghi đè nguyên tử.
    if (done == json.length() && done > 0) { ok = LittleFS.rename(kTmp, kPath); } else { LittleFS.remove(kTmp); }
  }
  xSemaphoreGiveRecursive(s_saveMx);
  return ok;
}

namespace {
/// Xoá dữ liệu của chủ hiện tại: cấu hình (site, QR, id/khoá MQTT, thiết bị), mật khẩu cloud, chương trình logic (offline.cpp), nhật ký
/// sự kiện (ota.cpp), dữ liệu chờ gửi bù (backfill.cpp), PC quản trị. GIỮ khoá danh tính (server nhận ra board → chuyển chủ theo người cầm máy).
void wipeOwnerData() {
  // CA nội bộ của mạng (LAN only) là cấu hình HẠ TẦNG của nơi lắp, không phải dữ liệu chủ: giữ qua đổi chủ / reset (nếu không board
  // không còn HTTPS tới máy chủ LAN để ghép chủ mới)
  const String keepCa = String(g_raw["Config"]["CloudApiCa"] | "");
  LittleFS.remove(kTmp);
  LittleFS.remove(kPath);
  for (const char* f : {"/offline.json", "/offline.tmp", "/events.log", "/events.old", "/bf0.q", "/bf1.q", "/bf.pos"}) { LittleFS.remove(f); }
  modemForget();
  secretSet("cloud_pw", "");
  claimForget();   // link / mã kích hoạt cũ chết theo dữ liệu chủ cũ
  apiForgetAdmins();   // mọi PC admin phải ghép lại (nhấn BOOT)
  defaults();
  if (keepCa.length()) { g_raw["Config"]["CloudApiCa"] = keepCa; }
  storeSave();
}
}  // namespace

void storeReset() {
  wipeOwnerData();
  netReset();   // quên IP đã đặt vẫn tìm lại được board: về chế độ tự động (DHCP, không có thì NET_AUTO_IP)
  storeApply();
}

void storeWipeOwner() {
  wipeOwnerData();   // GIỮ mạng (IP / Wi-Fi): PC mới đang nối qua đó. Người gọi phải khởi động lại (RAM còn trạng thái cũ).
}

// ---------------------------------------------------------------- JSON → g_cfg
namespace {
Proto protoOf(const String& s) { return s == "ModbusTcp" ? Proto::ModbusTcp : s == "ModbusRtu" ? Proto::ModbusRtu : s.length() ? Proto::Other : Proto::None; }
Access accessOf(const char* s) { const String v = s ? s : ""; return v == "Read" ? Access::Read : v == "Write" ? Access::Write : Access::ReadWrite; }
DType typeOf(const char* s) {
  const String v = s ? s : "UInt16";
  if (v == "Int16") { return DType::Int16; }
  if (v == "Bool") { return DType::Bool; }
  if (v == "UInt32") { return DType::UInt32; }
  if (v == "Int32") { return DType::Int32; }
  if (v == "Float32") { return DType::Float32; }
  if (v == "Float64") { return DType::Float64; }
  return DType::UInt16;
}
}  // namespace

void storeApply() {
  // KHÔNG lấy BusLock (main không chờ giao dịch RS485): modbus.cpp đọc cấu hình kết nối dưới Lock; baud/parity/host đổi được thread poll
  // áp giữa hai giao dịch (engineRestart → modbusReconfigure dưới BusLock)
  const Lock l;
  const JsonObjectConst c = g_raw["Config"];
  Cfg n;
  n.site = c["Site"] | "factory1"; n.device = c["Device"] | "plc01";
  n.mqttId = c["MqttId"] | ""; n.solution = c["Solution"] | "";
  n.pollMs = max(100, static_cast<int>(c["PollMs"] | 1000));
  n.mobile = c["Mobile"] | "Off";
  n.cloudHost = c["CloudHost"] | ""; n.cloudPort = c["CloudPort"] | CLOUD_DEFAULT_PORT; n.cloudTransport = c["CloudTransport"] | "mqtts";
  n.cloudPin = c["CloudPinSha256"] | "";
  n.cloudDirect = c["CloudDirect"] | true;
  n.cloudWsHost = c["CloudWsHost"] | ""; n.cloudWsPort = c["CloudWsPort"] | 443; n.cloudWsPath = c["CloudWsPath"] | "";
  n.cloudUser = c["CloudUser"] | CLOUD_DEFAULT_USER; n.cmdKey = c["CloudCmdKey"] | "";
  n.apiUrl = c["CloudApiUrl"] | ""; n.qr = c["GatewayQr"] | ""; n.apiCa = c["CloudApiCa"] | "";
  n.sendData = c["CloudSendData"] | true;
  n.teleMinMs = max(kTeleFloorMs, static_cast<int>(c["CloudTelemetryMinMs"] | kTeleFloorMs)); n.idleMs = c["CloudIdleTelemetryMs"] | 0;
  n.cmdMaxAgeSec = c["CmdMaxAgeSec"] | 10; n.remoteCmdPerSec = c["RemoteCmdPerSec"] | 5;
  n.retentionDays = c["CloudRetentionDays"] | 1; n.histIntervalSec = max(1, static_cast<int>(c["LocalHistoryIntervalSec"] | 10));
  for (const JsonObjectConst k : c["Connections"].as<JsonArrayConst>()) {
    Conn x; x.has = true; x.host = k["Host"] | ""; x.port = k["Port"] | 0; x.parity = k["Options"]["parity"] | "Even"; { const String df = k["Options"]["difilter"] | ""; x.diFilterMs = df.length() ? constrain(static_cast<int>(df.toInt()), 0, 500) : 20; }
    const Proto p = protoOf(k["Protocol"] | "");
    if (p == Proto::ModbusRtu) { n.rtu = x; } else if (p == Proto::ModbusTcp) { n.tcp = x; }
  }
  n.pack.reserve(min(c["Pack"].as<JsonArrayConst>().size(), kFieldsMax));
  for (const JsonObjectConst p : c["Pack"].as<JsonArrayConst>()) {
    if (n.pack.size() >= kFieldsMax) { logErr("Cấu hình có quá %u field: chỉ dùng %u field đầu, bỏ phần còn lại", static_cast<unsigned>(c["Pack"].as<JsonArrayConst>().size()), static_cast<unsigned>(kFieldsMax)); break; }
#ifndef GW_SIM
    if ((n.pack.size() & 31U) == 31U && heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) < kPackMinFreeBytes) {
      logErr("RAM trong còn ít (%u B): chỉ nhận %u field đầu, bỏ phần còn lại", static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)), static_cast<unsigned>(n.pack.size()));
      break;
    }
#endif
    if ((n.pack.size() & 63U) == 63U) { wdtFeedSelf(); wdtHwFeed(); }
    Field f;
    f.child = p["Child"] | ""; f.field = p["Field"] | ""; String mk = p["MqttKey"] | ""; mk.trim();
    f.wire = mk.length() ? mk : f.field;
    f.addr = p["Address"] | 0; f.scale = p["Scale"] | 1.0;
    if (!p["Min"].isNull()) { f.hasMin = true; f.min = p["Min"]; }
    if (!p["Max"].isNull()) { f.hasMax = true; f.max = p["Max"]; }
    f.protocol = p["Protocol"] | ""; f.proto = protoOf(f.protocol);
    f.access = accessOf(p["Access"]); f.type = typeOf(p["DataType"]);
    f.swap = p["WordSwap"] | false; f.enabled = p["Enabled"] | true;
    f.unit = String(p["Params"]["unit"] | "1").toInt();
    if (f.proto == Proto::ModbusTcp) {
      const String h = p["Params"]["host"] | "";
      if (h.length() > 0 && h.length() < f.host.size()) { std::copy(h.begin(), h.end(), f.host.begin()); f.port = static_cast<uint16_t>(String(p["Params"]["port"] | "502").toInt()); }
    }
    f.fc = String(p["Params"]["fc"] | "3") == "4" ? 4 : 3;
    f.wfc = String(p["Params"]["wfc"] | "") == "16" ? 16 : 0;
    f.bswap = String(p["Params"]["bswap"] | "") == "1";
    f.everyMs = static_cast<uint32_t>(constrain(String(p["Params"]["every"] | "0").toInt(), 0L, static_cast<long>(kEveryMaxMs)));
    { const String a = p["Params"]["vmin"] | ""; const String b = p["Params"]["vmax"] | "";   // dải hợp lệ cảm biến (NE43)
      if (a.length()) { f.hasVmin = true; f.vmin = std::strtod(a.c_str(), nullptr); } if (b.length()) { f.hasVmax = true; f.vmax = std::strtod(b.c_str(), nullptr); } }
    { const String ra = p["Params"]["raddr"] | ""; f.raddr = ra.length() ? static_cast<int>(ra.toInt()) : -1; }
    { const String a = p["Params"]["von"] | ""; const String b = p["Params"]["voff"] | ""; const String ro = p["Params"]["ron"] | "";
      if (a.length() || b.length()) { f.vmap = true; f.von = a.length() ? static_cast<uint16_t>(a.toInt()) : 1; f.voff = b.length() ? static_cast<uint16_t>(b.toInt()) : 0; f.ron = ro.length() ? static_cast<uint16_t>(ro.toInt()) : f.von; } }
    f.minToggleMs = static_cast<uint32_t>(constrain(static_cast<int32_t>(p["MinToggleMs"] | 0), INT32_C(0), INT32_C(3600000)));
    f.lossOffSec = static_cast<uint32_t>(constrain(static_cast<int32_t>(p["LossOffSec"] | 0), INT32_C(0), INT32_C(86400)));
    n.pack.push_back(std::move(f));
  }
  g_cfg = std::move(n);
  g_packGen++;   // vòng đọc dựng lại kế hoạch đọc (engine.cpp) — chỉ lúc cấu hình đổi mới cấp phát
  // DO của board (Unit 0: D20..D27 từng kênh, D1 = cả 8) → thời gian tối thiểu giữa hai lần đổi trạng thái theo từng kênh
  uint32_t mins[8] = {0};
  for (const auto& f : n.pack) {
    if (!f.localIo() || f.access == Access::Read || !f.minToggleMs) { continue; }
    for (int i = 0; i < 8; i++) { if (f.addr == 1 || f.addr == 20 + i) { mins[i] = max(mins[i], f.minToggleMs); } }
  }
  ioDoMinCfg(mins);
  // Tắt khi mất người điều khiển: nhiều field cùng chân → lấy hạn NGẮN nhất (an toàn hơn)
  uint32_t loss[8] = {0};
  for (const auto& f : n.pack) {
    if (!f.localIo() || f.access == Access::Read || !f.lossOffSec) { continue; }
    for (int i = 0; i < 8; i++) { if (f.addr == 1 || f.addr == 20 + i) { loss[i] = loss[i] ? min(loss[i], f.lossOffSec) : f.lossOffSec; } }
  }
  offlineLegacyLoss(loss);
}

// ---------------------------------------------------------------- kiểm tra cấu hình admin gửi (tập con của ScadaConfig.Validate + giới hạn của board)
namespace {
bool safeName(const String& s, int maxLen) {
  if (s.length() < 1 || static_cast<int>(s.length()) > maxLen) { return false; }
  for (const char ch : s) { if (!isalnum(static_cast<unsigned char>(ch)) && ch != '_' && ch != '-') { return false; } }
  return true;
}
String wireOf(JsonObjectConst p) { String mk = p["MqttKey"] | ""; mk.trim(); return mk.length() ? mk : String(p["Field"] | ""); }
uint32_t wireHash(const String& child, const String& wire) {   // FNV-1a
  uint32_t h = 2166136261U;
  for (const char ch : child) { h = (h ^ static_cast<uint8_t>(ch)) * 16777619U; }
  h = (h ^ 1U) * 16777619U;
  for (const char ch : wire) { h = (h ^ static_cast<uint8_t>(ch)) * 16777619U; }
  return h;
}
bool wireOk(const String& s) {
  if (s.length() < 1 || s.length() > 32) { return false; }
  for (const char ch : s) { if (!isalnum(static_cast<unsigned char>(ch)) && ch != '_') { return false; } }
  return true;
}
}  // namespace

String apiCaCheck(const String& pem) {
  if (pem.isEmpty()) { return ""; }
  static const char kBegin[] = "-----BEGIN CERTIFICATE-----";
  static const char kEnd[] = "-----END CERTIFICATE-----";
  if (pem.length() > kApiCaMaxBytes) { return "CA quá lớn (tối đa " + String(static_cast<unsigned>(kApiCaMaxBytes)) + " byte)."; }
  const int b = pem.indexOf(kBegin);
  const int e = pem.indexOf(kEnd);
  if (b != 0 || e <= b || pem.indexOf(kBegin, static_cast<unsigned int>(b) + 1U) >= 0) { return "CA phải là MỘT chứng chỉ PEM (-----BEGIN CERTIFICATE-----)."; }
  for (size_t i = 0; i < pem.length(); i++) {
    const char ch = pem[i];
    const bool okCh = (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '+' || ch == '/' || ch == '=' || ch == '-' || ch == ' ' || ch == '\n' || ch == '\r';
    if (!okCh) { return "CA có ký tự không hợp lệ."; }
  }
  return "";
}

String storeValidate(JsonObjectConst c) {
  { const String ce = apiCaCheck(c["CloudApiCa"] | ""); if (ce.length()) { return ce; } }
  if (!safeName(c["Site"] | "", 48) || !safeName(c["Device"] | "", 48)) { return "Site/Device chỉ gồm chữ, số, '_' và '-'."; }
  if (static_cast<int>(c["PollMs"] | 1000) < 100) { return "Chu kỳ đọc tối thiểu 100 ms."; }
  bool useRtu = false, useTcp = false;
  // khoá MQTT trùng: băm (thiết bị, khoá) của từng field rồi xếp — một mảng liền (PSRAM). std::map 1024 nút nằm trong RAM trong:
  // làm cạn RAM, fopen không cấp được khoá → abort (đo 2026-12-16)
  std::vector<std::pair<uint32_t, uint32_t>> seenWire;   // (băm, số thứ tự trong Pack)
  seenWire.reserve(max(c["Pack"].as<JsonArrayConst>().size(), static_cast<size_t>(kExtMemMinBytes / sizeof(std::pair<uint32_t, uint32_t>))));
  uint32_t index = 0;
  for (JsonObjectConst p : c["Pack"].as<JsonArrayConst>()) {
    const String child = p["Child"] | ""; const String field = p["Field"] | ""; const String proto = p["Protocol"] | "";
    const String what = child + "." + field;
    const int addr = p["Address"] | -1; const double scale = p["Scale"] | 0.0;
    if (child.length() == 0 || field.length() == 0) { return "Pack: child/field không được trống."; }
    if (addr < 0 || scale <= 0) { return "Pack: " + what + " chưa khai báo thanh ghi D / hệ số (mở trang Thiết bị để khai báo)."; }
    if (proto != "ModbusRtu" && proto != "ModbusTcp") {
      return what + ": gateway Waveshare chỉ chạy Modbus RTU (RS485) và Modbus TCP" + (proto.length() ? " — không chạy " + proto + "." : " — field chưa gán giao thức.");
    }
    if (modemEnabled() && proto == "ModbusRtu" && String(p["Params"]["unit"] | "1") != "0") { return what + ": cổng RS485 đang dành cho modem 4G — tắt modem (Cài đặt → 4G) rồi mới thêm thiết bị RS485."; }
    Field tmp; tmp.type = typeOf(p["DataType"]);
    const String unit = p["Params"]["unit"] | "";
    if (unit.length() == 0 || unit.toInt() < 0 || (unit.toInt() == 0 && unit != "0")) { return what + ": thiếu Unit ID."; }
    // I/O trên board (Modbus RTU Unit 0) chỉ có D0..D55; thiết bị Modbus ngoài: đúng địa chỉ thanh ghi của hãng, 0..65535
    if (proto == "ModbusRtu" && unit == "0") { if (addr + tmp.words() > 300) { return what + ": I/O trên board vượt quá D299."; } }
    else if (addr + tmp.words() > 65536) { return what + ": địa chỉ thanh ghi vượt quá 65535."; }
    { const String fc = p["Params"]["fc"] | "3"; if (fc != "3" && fc != "4") { return what + ": chỉ đọc được FC03 hoặc FC04."; } if (fc == "4" && String(p["Access"] | "ReadWrite") != "Read") { return what + ": thanh ghi FC04 (input) chỉ đọc."; } }
    {   // tuỳ chọn của mẫu thiết bị: thanh ghi trạng thái riêng + giá trị ghi bật/tắt (chỉ kiểu 1 word)
      const auto u16ok = [&](const char* k) { const String s = p["Params"][k] | ""; if (!s.length()) { return true; } const int32_t n = s.toInt(); return (String(n) == s) && n >= 0 && n <= 65535; };
      for (const char* k : {"raddr", "von", "voff", "ron"}) { if (!u16ok(k)) { return what + ": Params." + k + " phải là số 0–65535."; } }
      const String ra = p["Params"]["raddr"] | "";
      if (ra.length() && ra.toInt() + tmp.words() > 65536) { return what + ": thanh ghi trạng thái vượt quá 65535."; }
      const bool vm = String(p["Params"]["von"] | "").length() || String(p["Params"]["voff"] | "").length();
      const auto numOk = [&](const char* k, double& out) {   // số thực: "-0.15", "21" (không nhận chữ thừa)
        const String s = p["Params"][k] | ""; if (!s.length()) { return true; }
        char* end = nullptr; out = std::strtod(s.c_str(), &end); return end && *end == 0 && std::isfinite(out); };
      double lo = 0, hi = 0;
      if (!numOk("vmin", lo) || !numOk("vmax", hi)) { return what + ": Params.vmin / vmax (dải hợp lệ cảm biến) phải là số."; }
      if (String(p["Params"]["vmin"] | "").length() && String(p["Params"]["vmax"] | "").length() && lo >= hi) { return what + ": Params.vmin phải nhỏ hơn vmax."; }
      if (vm && tmp.words() != 1) { return what + ": giá trị ghi bật/tắt chỉ dùng cho kiểu 1 thanh ghi (UInt16/Int16/Bool)."; }
    }
    const String host = p["Params"]["host"] | "";
    if (proto == "ModbusTcp" && host.length()) {
      const int32_t pt = String(p["Params"]["port"] | "502").toInt();
      if (host.length() >= kHostMax || pt < 1 || pt > 65535) { return what + ": địa chỉ / cổng module Modbus TCP không hợp lệ."; }
    }
    if (proto == "ModbusRtu") { useRtu = true; } else if (!host.length()) { useTcp = true; }
    String mk = p["MqttKey"] | ""; mk.trim(); const String wire = mk.length() ? mk : field;
    if (!wireOk(wire)) { return "Pack: khoá MQTT \"" + wire + "\" của " + what + " chỉ gồm chữ, số, '_' (tối đa 32 ký tự)."; }
    seenWire.emplace_back(wireHash(child, wire), index++);
    if (!p["Min"].isNull() && !p["Max"].isNull() && static_cast<double>(p["Min"]) > static_cast<double>(p["Max"])) { return "Pack: Min không được lớn hơn Max."; }
    { const int32_t mt = p["MinToggleMs"] | static_cast<int32_t>(0); if (mt < 0 || mt > INT32_C(3600000)) { return what + ": thời gian tối thiểu giữa 2 lần bật/tắt phải từ 0 đến 3600 giây."; } }
    { const int32_t lo = p["LossOffSec"] | static_cast<int32_t>(0); if (lo < 0 || lo > INT32_C(86400)) { return what + ": thời gian tắt khi mất kết nối phải từ 0 đến 86400 giây."; } }
  }
  std::sort(seenWire.begin(), seenWire.end());
  const JsonArrayConst pack = c["Pack"].as<JsonArrayConst>();
  for (size_t i = 1; i < seenWire.size(); i++) {
    if (seenWire[i].first != seenWire[i - 1].first) { continue; }
    const JsonObjectConst a = pack[seenWire[i - 1].second]; const JsonObjectConst b = pack[seenWire[i].second];   // trùng băm (hiếm): so chuỗi thật
    const String child = a["Child"] | ""; const String wire = wireOf(a);
    if (child == (b["Child"] | "") && wire == wireOf(b)) { return "Pack: khoá MQTT \"" + wire + "\" bị trùng trong thiết bị " + child + "."; }
  }
  bool hasRtu = false, hasTcp = false;
  for (const JsonObjectConst k : c["Connections"].as<JsonArrayConst>()) {
    const String pr = k["Protocol"] | "";
    if (pr == "ModbusRtu") {
      hasRtu = true; const int baud = k["Port"] | 0; const String par = k["Options"]["parity"] | "";
      if (baud < 1200 || baud > 115200) { return "Kết nối Modbus RTU: tốc độ baud (ô Cổng) phải từ 1200 đến 115200."; }
      if (par != "Even" && par != "None" && par != "Odd") { return "Kết nối Modbus RTU: Parity phải là Even, None hoặc Odd."; }
      { const String df = k["Options"]["difilter"] | ""; if (df.length() && (df.toInt() < 0 || df.toInt() > 500 || (df != "0" && df.toInt() == 0))) { return "Kết nối Modbus RTU: lọc rung DI phải từ 0 đến 500 ms."; } }
    } else if (pr == "ModbusTcp") {
      hasTcp = true; const String h = k["Host"] | ""; const int port = k["Port"] | 0;
      if (h.length() == 0) { return "Kết nối Modbus TCP: thiếu địa chỉ."; }
      if (port < 1 || port > 65535) { return "Kết nối Modbus TCP: cổng không hợp lệ."; }
    }
  }
  if (useRtu && !hasRtu) { return "Thiếu kết nối cho giao thức Modbus RTU (RS485)."; }
  if (useTcp && !hasTcp) { return "Thiếu kết nối cho giao thức Modbus TCP."; }
  return "";
}

// ---------------------------------------------------------------- bản tin config (ConfigBuilder.cs + MetaDescriber/FieldMeta.ResolveFull của GatewayApp)
namespace {
struct Resolved { String kind, unit, title; double min = 0, max = 0; };
}  // namespace

namespace {
Resolved resolve(const Field& p, JsonObjectConst m) {
  String f = p.field; f.toLowerCase();
  Resolved r{"number", "", p.field, 0, 100};
  const auto is = [&](std::initializer_list<const char*> xs) { for (auto x : xs) { if (f == x) { return true; } } return false; };
  if (is({"level", "lvl", "tank"})) { r = {"tank", "%", "", 0, 100};
  } else if (is({"run", "on", "v", "enable", "start", "pump"})) { r = {"toggle", "", "", 0, 1};
  } else if (is({"speed", "sp", "setpoint", "freq", "rpm_sp"})) { r = {"slider", "%", "", 0, 100};
  } else if (is({"flow"})) { r = {"gauge", "L/phút", "", 0, 100};
  } else if (is({"t", "temp", "temperature"})) { r = {"gauge", "°C", "", 0, 100};
  } else if (is({"h", "hum", "humidity"})) { r = {"gauge", "%", "", 0, 100};
  } else if (is({"p", "pressure", "bar"})) { r = {"gauge", "bar", "", 0, 10};
  } else if (is({"kw", "power"})) { r = {"gauge", "kW", "", 0, 100};
  } else if (is({"rpm"})) { r = {"gauge", "rpm", "", 0, 3000};
  } else if (is({"hours"})) { r = {"number", "h", "", 0, 100}; }
  String mk = m["Kind"] | "auto"; if (mk != "auto" && mk.length()) { r.kind = std::move(mk); }
  String mu = m["Unit"] | ""; if (mu.length()) { r.unit = std::move(mu); }
  r.min = !m["Min"].isNull() ? static_cast<double>(m["Min"]) : p.hasMin ? p.min : r.min;
  r.max = !m["Max"].isNull() ? static_cast<double>(m["Max"]) : p.hasMax ? p.max : r.max;
  String t = m["Title"] | ""; t.trim(); r.title = t.length() ? t : p.field;
  return r;
}
}  // namespace

ArduinoJson::Allocator* jsonPsram() { return &s_alloc; }

FieldIndex::FieldIndex(JsonObjectConst fields) {
  v_.reserve(fields.size());
  for (const JsonPairConst kv : fields) { v_.emplace_back(kv.key().c_str(), kv.value().as<JsonObjectConst>()); }
  std::sort(v_.begin(), v_.end(), [](const auto& a, const auto& b) { return strcmp(a.first, b.first) < 0; });
}
JsonObjectConst FieldIndex::find(const String& child, const String& field) const {
  const String key = child + "." + field;
  const auto it = std::lower_bound(v_.begin(), v_.end(), key.c_str(), [](const auto& a, const char* k) { return strcmp(a.first, k) < 0; });
  return it != v_.end() && key == it->first ? it->second : JsonObjectConst();
}

FieldLook fieldLook(const Field& p, const FieldIndex* index) {
  const Lock l;
  FieldLook o;
  const JsonObjectConst m = index != nullptr ? index->find(p.child, p.field) : g_raw["Fields"][p.child + "." + p.field].as<JsonObjectConst>();
  const Resolved r = resolve(p, m);
  String t = g_raw["Devices"][p.child]["Title"] | ""; t.trim();
  o.devTitle = t.length() ? t : p.child; o.label = r.title; o.unit = r.unit;
  if (r.kind == "tank" || r.kind == "gauge") {
    if (!m["Low"].isNull()) { o.hasLow = true; o.low = m["Low"]; }
    if (!m["High"].isNull()) { o.hasHigh = true; o.high = m["High"]; }
  }
  return o;
}

String configMessage() {
  const Lock l;
  JsonDocument d(&s_alloc);
  d["gw"] = g_cfg.device;
  d["solution"] = g_cfg.solution;
  {   // địa chỉ trong mạng nội bộ: webapp chủ trạm hiện "Mở cài đặt tại chỗ" (trình duyệt không tự quét LAN được)
    String w, e; netLan(w, e);
    const JsonObject lan = d["lan"].to<JsonObject>();
    if (w.length()) { lan["wifi"] = w; }
    if (e.length()) { lan["eth"] = e; }
    lan["setup"] = mobileEnabled();
    lan["active"] = mobileApWanted();   // đang cài đặt tại chỗ (đã nhấn BOOT / KTV đăng nhập) → webapp hiện + nút "Kết thúc cài đặt"
  }
  const JsonArray devs = d["devices"].to<JsonArray>();
  const FieldIndex fm(g_raw["Fields"].as<JsonObjectConst>()); const JsonObjectConst dm = g_raw["Devices"];
  std::vector<String> order; std::vector<std::vector<const Field*>> of;   // field gom theo thiết bị trong MỘT lượt duyệt
  for (const auto& p : g_cfg.pack) {
    size_t k = 0;
    while (k < order.size() && order[k] != p.child) { k++; }
    if (k == order.size()) { order.push_back(p.child); of.emplace_back(); }
    of[k].push_back(&p);
  }
  for (size_t k = 0; k < order.size(); k++) {
    const String& child = order[k];
    wdtFeedSelf();
    const JsonObject dev = devs.add<JsonObject>();
    const JsonObjectConst meta = dm[child];
    String title = meta["Title"] | ""; title.trim();
    dev["id"] = child; dev["name"] = title.length() ? title : child;
    const String tpl = meta["Template"] | ""; if (tpl.length()) { dev["icon"] = tpl; }
    const String color = meta["Color"] | ""; if (color.length()) { dev["color"] = color; }
    const JsonArray fields = dev["fields"].to<JsonArray>();
    for (const Field* fp : of[k]) {
      const Field& p = *fp;
      const JsonObjectConst m = fm.find(child, p.field);
      const Resolved r = resolve(p, m);
      const bool writable = p.access != Access::Read;
      const bool ranged = r.kind == "tank" || r.kind == "gauge" || r.kind == "slider";
      const JsonObject o = fields.add<JsonObject>();
      o["key"] = p.wire; o["lbl"] = r.title;
      if (r.unit.length()) { o["unit"] = r.unit; }
      o["widget"] = r.kind == "toggle" ? "switch" : r.kind == "slider" ? "slider" : r.kind == "number" ? "kpi" : r.kind == "tank" ? "tank" : "gauge";
      if (writable) { o["writable"] = true; }
      if (ranged) { o["min"] = r.min; o["max"] = r.max; }
      else { if (p.hasMin) { o["min"] = p.min; } if (p.hasMax) { o["max"] = p.max; } }
      if (r.kind == "toggle") { const String on = m["OnText"] | ""; const String off = m["OffText"] | ""; if (on.length()) { o["on"] = on; } if (off.length()) { o["off"] = off; } }
      if (writable && p.minToggleMs) { o["toggleMs"] = p.minToggleMs;   // giống ConfigBuilder.cs: server/webapp chặn bật/tắt quá nhanh
      }
      // Phản hồi thật: field đầu vào (DI nối cảm biến/relay) cùng thiết bị → gửi khoá wire để webapp đối chiếu lệnh với trạng thái thực.
      if (r.kind == "toggle" && writable) {
        const String fbf = m["Feedback"] | "";
        if (fbf.length() && fbf != p.field) { for (const auto& q : g_cfg.pack) { if (q.child == child && q.field == fbf) { o["fb"] = q.wire; break; } } }
      }
      if (r.kind == "tank" || r.kind == "gauge") { if (!m["Low"].isNull()) { o["low"] = m["Low"]; } if (!m["High"].isNull()) { o["high"] = m["High"]; } }
    }
  }
  // Chương trình logic của board (offline.cpp) — server lưu, webapp chỉ XEM (sơ đồ khối). Kèm tên DI/DO/giá trị để vẽ cho dễ đọc.
  // Thứ tự khoá Lock → OLock (offline.cpp không lấy Lock khi đang giữ OLock).
  const JsonObject lg = d["logic"].to<JsonObject>();
  offlineCloud(lg);
  const JsonObject nm = lg["names"].to<JsonObject>();
  const JsonObject nDo = nm["do"].to<JsonObject>(); const JsonObject nDi = nm["di"].to<JsonObject>(); JsonObject nF = nm["f"].to<JsonObject>();
  const JsonObject keys = lg["keys"].to<JsonObject>();   // DO → "<thiết bị>.<khoá MQTT>" của nút điều khiển (webapp đặt nút hẹn giờ cạnh nút đó)
  for (const auto& p : g_cfg.pack) {
    if (!p.localIo()) { continue; }
    const FieldLook fl = fieldLook(p, &fm);
    const String label = fl.devTitle.length() && fl.devTitle != fl.label ? fl.devTitle + " · " + fl.label : fl.label;
    if (p.addr >= 20 && p.addr <= 27 && p.access != Access::Read) { keys[String(p.addr - 19)] = p.child + "." + p.wire; }
    if (p.addr >= 20 && p.addr <= 27) { nDo[String(p.addr - 19)] = label;
    } else if (p.addr >= 10 && p.addr <= 17) { nDi[String(p.addr - 9)] = label; }
  }
  const auto nameField = [&](const String& key) {
    if (!key.length() || !nF[key].isNull()) { return; }
    for (const auto& p : g_cfg.pack) { if (p.child + "." + p.field == key) {
      const FieldLook fl = fieldLook(p, &fm);
      String s = (fl.devTitle.length() ? fl.devTitle + " · " : String("")) + fl.label;
      if (fl.unit.length()) { s += " (" + fl.unit + ")"; }
      nF[key] = s; return;
    }
    }
  };
  // đầu ra là field của thiết bị RS485 / Modbus TCP (mcu-0.4.0): tên + nút điều khiển (webapp đặt nút ⏰) như gateway PC
  const JsonObject nOut = nm["out"].to<JsonObject>();
  for (const JsonObject o : lg["do"].as<JsonArray>()) {
    nameField(o["Field"] | "");
    for (const JsonObject c : o["Need"].as<JsonArray>()) { nameField(c["Field"] | ""); }
    for (const JsonVariant b : o["Block"].as<JsonArray>()) { if (b.is<const char*>()) { nameField(b.as<const char*>()); } }
    const String out = o["Out"] | "";
    if (!out.length()) { continue; }
    nameField(out);
    nOut[out] = nF[out];
    for (const auto& p : g_cfg.pack) { if (p.child + "." + p.field == out && p.access != Access::Read) { keys[out] = p.child + "." + p.wire; break; } }
  }
  if (nOut.size() == 0) { nm.remove("out"); }
  String out; serializeJson(d, out);
  return out;
}
