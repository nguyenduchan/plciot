// TRANG CÀI ĐẶT BẰNG ĐIỆN THOẠI cho kỹ thuật viên lắp tủ (không mang laptop): https://<IP board>/m — chi tiết docs/MOBILE-SETUP.md.
//
// Ai vào được: nhấn nút BOOT trên board (cửa sổ cài đặt 10 phút — người đứng cạnh tủ) → "phiên kỹ thuật viên" (KTV).
//   Phiên KTV CHỈ chạm được: cổng RS485 (baud/khung/chu kỳ), thiết bị RS485 theo MẪU từ server, DI/DO của board, đọc/ghi thử.
//   KHÔNG thấy/đổi: cloud, chương trình logic, PC quản trị, mạng, firmware, nhật ký. Board đã có chủ: KHÔNG xoá dữ liệu chủ (khác ghép PC),
//   mỗi lần KTV đăng nhập gửi cảnh báo đỏ về điện thoại chủ trạm (evLog alertOwner). PC quản trị đã đăng nhập cũng dùng được trang này.
// Kênh: HTTPS (chứng chỉ tự ký của board — trình duyệt cảnh báo một lần). Cổng 80 chỉ có trang dẫn sang HTTPS.
// Tắt khi chạy thật: KTV bấm "Hoàn tất lắp đặt" (hoặc PC quản trị PUT /api/mobile {Enabled:false}) → NVS m_off: /m và /api/m/* trả "đã tắt",
//   nút BOOT KHÔNG bật lại. Bật lại: PC quản trị (GatewayApp, LAN) hoặc GatewayAdmin từ xa (chủ trạm cho phép hỗ trợ) — PUT /api/mobile.
// Mẫu thiết bị: board tải GET <server>/api/v1/device-templates (?since=rev → 304 khi không đổi) mỗi lần mở danh sách → kỹ sư sửa trên
//   GatewayAdmin là KTV thấy ngay; mất mạng thì dùng bản lưu /tpl.json. Thiết bị thêm vào = chép hẳn field vào cấu hình (không phụ thuộc server).
//
//   POST /api/m/login {Name}        → {Token}   (cần cửa sổ BOOT)       GET  /api/m/state           cổng, thiết bị, DI/DO, giá trị
//   POST /api/m/catalog {}          → mẫu RS485                          PUT  /api/m/port {Baud,Parity,PollMs}
//   POST /api/m/device {Template,Unit,Title,Show[],Child?}               POST /api/m/remove {Child}
//   POST /api/m/dio {Kind:"do"|"di",Ch,Title,Icon,Fb,Child?}             POST /api/m/probe {Child} | {Template,Unit}
//   POST /api/m/write {Child,Field,Value}                                POST /api/m/do {Ch,On}   (thử chân DO trước khi đặt tên)
//   POST /api/m/finish              → tắt trang (chạy thật)              POST /api/m/logout
//   PUT  /api/m/modem {Enabled,Baud,Apn,User,Pass,Auth,CheckHours,Data}       POST /api/m/modem/run {Op: apply|reset|info|restart|balance|data|promo}
#include "gw.h"
#include "https.h"
#include "consts.h"
#include "mobile_page.h"
#include <LittleFS.h>
#include <esp_random.h>
#include <algorithm>

namespace {
struct Tech { String token, name; uint32_t last = 0; IPAddress ip; bool remote = false; };
std::vector<Tech> s_tech;
int s_fails = 0; uint32_t s_failStart = 0;
const char* kTplPath = "/tpl.json";
const HttpRequest* q_ = nullptr;
HttpResponse* r_ = nullptr;
String s_who;   // người đang thao tác (nhật ký)
bool s_remoteTech = false;   // yêu cầu này là của phiên KTV đăng nhập qua cửa sổ mở từ webapp
// Thay đổi gần nhất (để điện thoại ↔ GatewayAdmin thấy việc của nhau): ai, làm gì, ở rev nào
String s_lastBy, s_lastWhat; int s_lastRev = -1;
String s_dc; uint32_t s_dcUntil = 0, s_dcLastPoll = 0;   // gắn tài khoản: deviceCode (bí mật, chỉ trong RAM board)

void send(int st, const String& s) { if (r_) { r_->json(st, s); } }   // r_/q_: KHÔNG sở hữu, chỉ hợp lệ trong mobileHandle
void sendDoc(const JsonDocument& d, int st = 200) { String s; serializeJson(d, s); send(st, s); }
void fail(const String& code, const String& msg, int st = 400) { JsonDocument d; d["Ok"] = false; d["Err"] = code; d["Msg"] = msg; sendDoc(d, st); }
void okMsg(const String& msg = "") { JsonDocument d; d["Ok"] = true; if (msg.length()) { d["Msg"] = msg; } sendDoc(d); }
bool body(JsonDocument& d) { if (!q_ || deserializeJson(d, q_->body)) { fail("bad_json", "Dữ liệu gửi lên hỏng."); return false; } return true; }
String hex(const uint8_t* p, size_t n) { return hexStr(p, n); }

bool techOk(const String& a) {
  if (!a.startsWith("Bearer ")) { return false; }
  String t = a.substring(7); t.trim();
  const uint32_t now = millis();
  for (auto it = s_tech.begin(); it != s_tech.end();) {
    if (now - it->last > kMobileIdleMs) { it = s_tech.erase(it); continue; }
    if (it->token.length() == t.length() && it->token == t) { it->last = now; s_who = "KTV \"" + it->name + "\""; s_remoteTech = it->remote; return true; }
    ++it;
  }
  return false;
}

String slug(const String& s, int maxLen) {
  String o;
  for (const char c : s) { const char l = static_cast<char>(tolower(static_cast<unsigned char>(c))); if (isalnum(static_cast<unsigned char>(l))) { o += l; } else if ((l == '-' || l == '_') && o.length()) { o += '-'; } if (static_cast<int>(o.length()) >= maxLen) { break; } }
  while (o.endsWith("-")) { o.remove(o.length() - 1); }
  return o.length() ? o : String("dev");
}

// ---------------------------------------------------------------- mẫu thiết bị (cache /tpl.json = {rev, templates:[…]} đúng như server trả)
bool loadCatalog(JsonDocument& d) {
  File f = LittleFS.open(kTplPath, "r");
  if (!f) { return false; }
  const bool ok = !deserializeJson(d, f) && d["templates"].is<JsonArray>();
  f.close();
  return ok;
}

/// Tải lại từ server nếu được; trả câu báo trạng thái ("" = mới nhất từ server).
String refreshCatalog(JsonDocument& cache) {
  const bool have = loadCatalog(cache);
  if (!netUp() && !cloudVia4g()) { return have ? "Board chưa có mạng — dùng danh sách đã lưu." : "Board chưa có mạng và chưa từng tải danh sách thiết bị mẫu."; }
  String base = g_cfg.apiUrl.length() ? g_cfg.apiUrl : String(SERVER_API_URL);
  while (base.endsWith("/")) { base.remove(base.length() - 1); }
  String url = base + "/api/v1/device-templates";
  if (have) { url += "?since=" + String(static_cast<double>(cache["rev"] | 0.0), 0); }
  String resp;
  const int st = httpsGetOnCloud(url, resp);   // TLS ~3 s: KHÔNG chạy trên task lan (core 0 cùng task di → watchdog di) mà nhờ task cloud (core 1)
  if (st == 304 && have) { return ""; }
  if (st == 200) {
    JsonDocument n;
    if (!deserializeJson(n, resp) && n["templates"].is<JsonArray>()) {
      File f = LittleFS.open("/tpl.tmp", "w");
      if (f) { f.print(resp); f.close(); LittleFS.rename("/tpl.tmp", kTplPath); }
      cache.set(n);
      logf("Đã tải %u mẫu thiết bị từ server", static_cast<unsigned>(n["templates"].size()));
      return "";
    }
  }
  const String why = st < 0 ? httpsLastError() : "HTTP " + String(st);
  return have ? "Không tải được danh sách mới (" + why + ") — dùng bản đã lưu." : "Không tải được danh sách thiết bị mẫu (" + why + ").";
}

JsonObject findTpl(JsonDocument& cat, const String& id) {
  for (JsonObject t : cat["templates"].as<JsonArray>()) { if (id == (t["id"] | "")) { return t; } }
  return JsonObject();
}

// ---------------------------------------------------------------- cấu hình: sửa trên bản sao → storeValidate → áp dụng
JsonObject rtuConn(JsonObject cfg) {
  for (JsonObject k : cfg["Connections"].as<JsonArray>()) { if (String(k["Protocol"] | "") == "ModbusRtu") { return k; } }
  return JsonObject();
}
/// Có kết nối Modbus RTU chưa; chưa có → tạo theo baud/parity (mặc định 9600 8-N-1). Trả kết nối.
JsonObject ensureRtu(JsonObject cfg, int baud = 9600, const char* parity = "None") {
  JsonObject k = rtuConn(cfg);
  if (!k.isNull()) { return k; }
  if (!cfg["Connections"].is<JsonArray>()) { cfg["Connections"].to<JsonArray>(); }
  k = cfg["Connections"].as<JsonArray>().add<JsonObject>();
  k["Protocol"] = "ModbusRtu"; k["Host"] = "RS485"; k["Port"] = baud;
  const JsonObject o = k["Options"].to<JsonObject>(); o["parity"] = parity;
  return k;
}
void removeChild(JsonDocument& nd, const String& child) {
  const JsonArray pack = nd["Config"]["Pack"].as<JsonArray>();
  for (int i = static_cast<int>(pack.size()) - 1; i >= 0; i--) { if (child == (pack[static_cast<size_t>(i)]["Child"] | "")) { pack.remove(static_cast<size_t>(i)); } }
  const JsonObject fm = nd["Fields"].as<JsonObject>();
  std::vector<String> drop;
  for (const JsonPair kv : fm) { const String k = kv.key().c_str(); if (k.startsWith(child + ".")) { drop.push_back(k); } }
  for (const auto& k : drop) { fm.remove(k); }
  nd["Devices"].as<JsonObject>().remove(child);
}
bool childExists(JsonDocument& nd, const String& child) {
  for (const JsonObject p : nd["Config"]["Pack"].as<JsonArray>()) { if (child == (p["Child"] | "")) { return true; } }
  return false;
}
String childTitle(JsonDocument& nd, const String& child) { const String t = nd["Devices"][child]["Title"] | ""; return t.length() ? t : child; }
String newChild(JsonDocument& nd, const String& base) {
  const String b = slug(base, 24); String c = b;
  for (int i = 2; childExists(nd, c); i++) { c = b + "-" + String(i); }
  return c;
}
/// Lưu bản sao vào cấu hình đang chạy. false = đã trả lỗi.
bool commit(JsonDocument& nd, const String& why) {
  const String e = storeValidate(nd["Config"].as<JsonObjectConst>());
  if (e.length()) { fail("invalid", e); return false; }
  { const Lock l; g_raw.set(nd); }
  const String w = s_who + ": " + why;
  apiApplyChange(w.c_str());
  s_lastBy = s_who; s_lastWhat = why; s_lastRev = g_rev;
  evLog("mobile_cfg", w);
  return true;
}
/// Sửa đồng thời: yêu cầu kèm Rev đã thấy mà cấu hình đã đổi (người kia vừa lưu) → 409, bên gửi tải lại rồi làm lại. Không gửi Rev = bỏ qua kiểm.
bool revOk(JsonDocument& d) {
  if (d["Rev"].isNull() || static_cast<int>(d["Rev"] | -1) == g_rev) { return true; }
  JsonDocument o; o["Ok"] = false; o["Err"] = "rev_conflict"; o["Rev"] = g_rev;
  o["Msg"] = s_lastRev == g_rev && s_lastBy.length() ? s_lastBy + " vừa sửa (" + s_lastWhat + ") — đã tải lại, kiểm tra rồi làm lại." : String("Cấu hình vừa được sửa ở nơi khác — đã tải lại, kiểm tra rồi làm lại.");
  sendDoc(o, 409);
  return false;
}
void copyRaw(JsonDocument& nd) {
  const Lock l; nd.set(g_raw);
  if (!nd["Config"]["Pack"].is<JsonArray>()) { nd["Config"]["Pack"].to<JsonArray>(); }
  if (!nd["Fields"].is<JsonObject>()) { nd["Fields"].to<JsonObject>(); }
  if (!nd["Devices"].is<JsonObject>()) { nd["Devices"].to<JsonObject>(); }
}
/// Bản sao để SỬA. Field giữ chỗ từ tem (Address < 0: enroll lấy danh sách field, chờ khai báo thanh ghi) làm storeValidate từ chối MỌI lần
/// lưu sau đó — kể cả xoá hay thêm một thiết bị khác — nên board đăng ký lại (xoá cấu hình rồi ghép tài khoản) không sửa được gì từ xa
/// (2026-12-13). Bỏ chúng ngay khi mở bản sao: chưa khai báo thì chưa đọc được gì, còn tên field khai báo lại từ thư viện mẫu / DI-DO.
void copyRawEdit(JsonDocument& nd) {
  copyRaw(nd);
  const JsonArray pack = nd["Config"]["Pack"].as<JsonArray>();
  std::vector<String> gone;
  for (int i = static_cast<int>(pack.size()) - 1; i >= 0; i--) {
    const JsonObject p = pack[static_cast<size_t>(i)];
    if (static_cast<int>(p["Address"] | -1) < 0) { gone.push_back(String(p["Child"] | "")); pack.remove(static_cast<size_t>(i)); }
  }
  for (const auto& child : gone) {
    if (child.length() == 0 || childExists(nd, child)) { continue; }   // thiết bị còn field đã khai báo: giữ
    const JsonObject fm = nd["Fields"].as<JsonObject>();
    std::vector<String> drop;
    for (const JsonPair kv : fm) { const String k = kv.key().c_str(); if (k.startsWith(child + ".")) { drop.push_back(k); } }
    for (const auto& k : drop) { fm.remove(k); }
    nd["Devices"].as<JsonObject>().remove(child);
  }
}

// ---------------------------------------------------------------- handlers
/// Đổi chủ cần người ĐỨNG CẠNH board: phiên mở từ webapp (hotspot mở, ai ở gần cũng bắt được) không gắn tài khoản được.
bool needBootForAccount() {
  if (!s_remoteTech || apiWindowAtBoard()) { return false; }
  fail("press_boot", "Cài đặt đang mở từ webapp nên không gắn tài khoản được. Nhấn nút BOOT trên board rồi thử lại.", 403);
  return true;
}

void hLogin() {
  const uint32_t now = millis();
  if (s_fails >= 5 && now - s_failStart < 60000) { fail("too_many_attempts", "Thử quá nhiều lần — chờ 1 phút.", 429); return; }
  if (!apiWindowOpen()) {
    if (now - s_failStart >= 60000) { s_fails = 0; s_failStart = now; }
    s_fails++;
    fail("press_boot", "Nhấn nút BOOT trên board (bên cạnh cổng USB) rồi bấm Đăng nhập trong vòng 10 phút.", 403); return;
  }
  JsonDocument d; if (!body(d)) { return; }
  String name = d["Name"] | ""; name.trim(); if (name.length() > 32) { name = name.substring(0, 32); }
  if (!name.length()) { fail("name_required", "Nhập tên kỹ thuật viên (để chủ trạm biết ai đã cài đặt)."); return; }
  uint8_t r[16]; esp_fill_random(r, sizeof r);
  if (s_tech.size() >= 3) { s_tech.erase(s_tech.begin()); }
  s_tech.push_back({hex(r, sizeof r), name, now, q_->ip, !apiWindowAtBoard()});
  logf("Kỹ thuật viên \"%s\" đăng nhập trang cài đặt điện thoại từ %s", name.c_str(), q_->ip.toString().c_str());
  evLog("tech_login", "Kỹ thuật viên \"" + name + "\" đăng nhập cài đặt tại chỗ bằng điện thoại (" + q_->ip.toString() + ")", true);
  ioBeep(60);
  JsonDocument o; o["Ok"] = true; o["Token"] = s_tech.back().token; o["Name"] = name; sendDoc(o);
}

void hLogout() {
  String t = q_->auth.substring(7); t.trim();
  for (auto it = s_tech.begin(); it != s_tech.end(); ++it) { if (it->token == t) { s_tech.erase(it); break; } }
  okMsg();
}

void hState() {
  JsonDocument d;
  d["Ok"] = true; d["Hw"] = idHw(); d["Version"] = FW_VERSION; d["Who"] = s_who; d["Cloud"] = cloudStateName();
  d["Status"] = g_running ? engineStatus() : String("đã dừng"); d["Gateway"] = leaseActive();   // đang là slave của gateway PC: PC đọc thiết bị, board vẫn đọc thử được
  d["SafeMode"] = safeMode(); d["DoOk"] = ioDoOk();
  { const JsonObject a = d["Account"].to<JsonObject>(); a["Registered"] = g_cfg.mqttId.length() > 0; a["Site"] = g_cfg.site; a["Device"] = g_cfg.device; a["Pending"] = s_dc.length() > 0;
    // link / QR kích hoạt = quyền nhận board → chỉ đưa cho người cài tại chỗ, không qua relay / phiên mở từ webapp
    if (!a["Registered"].as<bool>() && !s_remoteTech && !apiRpcCaller().length()) { claimState(a); } }
  d["TcpOk"] = true;    // board thêm được thiết bị sau module Ethernet (IP riêng từng thiết bị)
  d["DevEvery"] = true;   // board nhận chu kỳ đọc riêng từng thiết bị (webapp hiện ô chọn)
  d["Custom"] = true;   // board nhận danh sách thanh ghi khai tay (webapp hiện màn nhập từng thanh ghi)
  d["Rev"] = g_rev; d["Enabled"] = mobileEnabled(); d["Remote"] = apiRpcCaller().length() > 0;
  { String w, e; netLan(w, e); const JsonObject n = d["Net"].to<JsonObject>(); n["Wifi"] = w; n["Eth"] = e; n["Ap"] = mobileApWanted(); }   // địa chỉ board trong mạng (lần sau vào thẳng)
  { const JsonArray t = d["Techs"].to<JsonArray>(); const uint32_t now = millis(); for (const auto& x : s_tech) { if (now - x.last <= kMobileIdleMs) { t.add(x.name); } } }
  if (s_lastRev >= 0) { const JsonObject lc = d["LastChange"].to<JsonObject>(); lc["By"] = s_lastBy; lc["What"] = s_lastWhat; lc["Rev"] = s_lastRev; }
  {
  const Lock lk;   // đọc thẳng g_raw (chép cả cấu hình 1024 field mất ~1 s); chỉ ĐỌC
  JsonDocument& raw = g_raw;
  const JsonObject cfg = raw["Config"];
  const JsonObject port = d["Port"].to<JsonObject>();
  const JsonObject k = rtuConn(cfg);
  port["Set"] = !k.isNull(); port["Baud"] = k.isNull() ? 9600 : static_cast<int>(k["Port"] | 9600); port["Parity"] = k.isNull() ? String("None") : String(k["Options"]["parity"] | "None");
  port["PollMs"] = cfg["PollMs"] | 500;
  const uint8_t di = ioDi(); const uint8_t dout = ioDo();
  const JsonArray adi = d["Di"].to<JsonArray>(); const JsonArray ado = d["Do"].to<JsonArray>();
  for (int i = 0; i < 8; i++) { adi.add((di >> i) & 1); ado.add((dout >> i) & 1); }
  // thiết bị theo thứ tự xuất hiện
  const JsonArray devs = d["Devices"].to<JsonArray>();
  std::vector<String> order; std::vector<std::vector<JsonObject>> of;   // field gom theo thiết bị trong MỘT lượt duyệt
  for (const JsonObject p : cfg["Pack"].as<JsonArray>()) {
    const String c = p["Child"] | "";
    size_t k = 0;
    while (k < order.size() && order[k] != c) { k++; }
    if (k == order.size()) { order.push_back(c); of.emplace_back(); }
    of[k].push_back(p);
  }
  const FieldIndex fieldMeta(raw["Fields"].as<JsonObjectConst>());
  for (size_t ci = 0; ci < order.size(); ci++) {
    const String& c = order[ci];
    wdtFeedSelf();
    const JsonObject o = devs.add<JsonObject>();
    const JsonObject meta = raw["Devices"][c];
    o["Child"] = c; o["Title"] = childTitle(raw, c); o["Icon"] = String(meta["Template"] | ""); o["Model"] = String(meta["Model"] | "");
    String kind = "other"; int unit = -1, ch = 0;
    const JsonArray fs = o["Fields"].to<JsonArray>();
    bool paused = false;
    for (const JsonObject p : of[ci]) {
      if (const int ev = String(p["Params"]["every"] | "0").toInt(); ev > 0) { o["Every"] = ev; }
      const String proto = p["Protocol"] | ""; const int u = String(p["Params"]["unit"] | "1").toInt(); const int a = p["Address"] | 0;
      if (proto == "ModbusRtu" && u == 0) { kind = "dio"; if (a >= 20 && a <= 27 && !ch) { ch = a - 19; } else if (a >= 10 && a <= 17 && !ch) { ch = -(a - 9); } }
      else if (proto == "ModbusRtu") { kind = "rs485"; unit = u; }
      else if (proto == "ModbusTcp" && kind == "other") { kind = "tcp"; unit = u; const String h = p["Params"]["host"] | ""; if (h.length()) { o["Host"] = h; o["Port"] = String(p["Params"]["port"] | "502").toInt(); } }
      if (!(p["Enabled"] | true)) { paused = true; }
      const String f = p["Field"] | "";
      const JsonObjectConst m = fieldMeta.find(c, f);
      const JsonObject x = fs.add<JsonObject>();
      x["Field"] = f; const String t = m["Title"] | ""; x["Label"] = t.length() ? t : f; x["Unit"] = String(m["Unit"] | ""); x["Access"] = String(p["Access"] | "ReadWrite");
      x["Kind"] = String(m["Kind"] | "auto"); x["On"] = String(m["OnText"] | ""); x["Off"] = String(m["OffText"] | "");
      if (String(p["Params"]["ron"] | "") == "0" && String(p["Params"]["von"] | "") == "1") { x["Nc"] = true; }   // đọc đảo (tiếp điểm thường đóng)
      if (!p["Min"].isNull()) { x["Min"] = p["Min"]; }
      if (!p["Max"].isNull()) { x["Max"] = p["Max"]; }
      if (double v = 0; engineLatest(c + "." + f, v)) { x["Value"] = v; }
    }
    o["Kind"] = kind; if (unit >= 0) { o["Unit"] = unit; } if (ch) { o["Ch"] = ch; } if (paused) { o["Paused"] = true; }
  }
  }
  modemStatus(d["Modem"].to<JsonObject>());
  sendDoc(d);
}

// ---------------------------------------------------------------- modem 4G (modem.cpp): cài đặt + việc (đọc SIM, hỏi số dư…)
void hModem() {
  JsonDocument d; if (!body(d)) { return; }
  const bool on = d["Enabled"] | false;
  const String e = modemPut(d.as<JsonObjectConst>());
  if (e.length()) { fail("invalid", e); return; }
  const String w = s_who + ": " + (on ? "bật / sửa cài đặt modem 4G (APN " + String(d["Apn"] | "") + ")" : String("tắt modem 4G"));
  g_rev++; s_lastBy = s_who; s_lastWhat = "modem 4G"; s_lastRev = g_rev;
  evLog("mobile_cfg", w);
  okMsg(on ? "Đã lưu — board đang cấu hình modem." : "Đã tắt modem — cổng RS485 trở lại cho thiết bị Modbus.");
}

void hModemRun() {
  JsonDocument d; if (!body(d)) { return; }
  const String op = d["Op"] | "";
  const String e = modemRun(op);
  if (e.length()) { fail("modem", e, 409); return; }
  logf("%s: modem — %s", s_who.c_str(), op.c_str());
  okMsg();
}

void hCatalog() {
  JsonDocument cat;
  const String msg = refreshCatalog(cat);
  JsonDocument o; o["Ok"] = true; if (msg.length()) { o["Msg"] = msg; }
  o["Rev"] = cat["rev"] | 0.0;
  if (cat["templates"].is<JsonArray>()) { o["Templates"].set(cat["templates"]); } else { o["Templates"].to<JsonArray>(); }
  sendDoc(o);
}

void hPort() {
  JsonDocument d; if (!body(d)) { return; }
  if (!revOk(d)) { return; }
  const int baud = d["Baud"] | 0; const String par = d["Parity"] | ""; const int poll = d["PollMs"] | 0;
  static const int kBauds[] = {1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200};
  bool bok = false; for (const int b : kBauds) { if (b == baud) { bok = true; } }
  if (!bok) { fail("bad_baud", "Tốc độ baud không hợp lệ."); return; }
  if (par != "None" && par != "Even" && par != "Odd") { fail("bad_parity", "Khung truyền phải là 8-N-1, 8-E-1 hoặc 8-O-1."); return; }
  if (poll < 200 || poll > 60000) { fail("bad_poll", "Chu kỳ đọc từ 0,2 đến 60 giây."); return; }
  JsonDocument nd; copyRawEdit(nd);
  const JsonObject cfg = nd["Config"];
  const JsonObject k = ensureRtu(cfg, baud, par.c_str());
  k["Port"] = baud; if (!k["Options"].is<JsonObject>()) { k["Options"].to<JsonObject>(); } k["Options"]["parity"] = par;
  cfg["PollMs"] = poll;
  if (commit(nd, "cổng RS485 " + String(baud) + " 8-" + par.substring(0, 1) + "-1, đọc mỗi " + String(poll) + " ms")) { okMsg("Đã lưu cổng RS485."); }
}

/// Field của một thiết bị RS485 theo mẫu (chỉ các khoá được chọn). Dùng cho cả thêm thiết bị và đọc thử trước khi thêm.
void tplPack(JsonObject tpl, int unit, const String& child, JsonArrayConst show, JsonArray pack, JsonObject fieldsMeta) {
  for (const JsonObject f : tpl["fields"].as<JsonArray>()) {
    const String key = f["key"] | "";
    bool on = false;
    if (show.isNull()) { on = f["show"] | true;
    } else { for (const JsonVariantConst s : show) { if (key == (s | "")) { on = true; } } }
    if (!on) { continue; }
    const JsonObject p = pack.add<JsonObject>();
    const String acc = f["access"] | "r"; const String type = f["type"] | "UInt16"; const String order = f["order"] | "";
    p["Child"] = child; p["Field"] = key; p["MqttKey"] = ""; p["Address"] = f["addr"] | 0; p["Scale"] = f["scale"] | 1.0;
    p["Protocol"] = "ModbusRtu"; p["Access"] = String(acc == "rw" ? "ReadWrite" : acc == "w" ? "Write" : "Read"); p["DataType"] = type;
    p["WordSwap"] = order == "CDAB" || order == "DCBA"; p["Enabled"] = true;
    if (!f["min"].isNull()) { p["Min"] = f["min"]; }
    if (!f["max"].isNull()) { p["Max"] = f["max"]; }
    const JsonObject pr = p["Params"].to<JsonObject>();
    pr["unit"] = String(unit); pr["fc"] = String(static_cast<int>(f["fc"] | 3));
    if (static_cast<int>(f["wfc"] | 0) == 16) { pr["wfc"] = "16"; }
    if (order == "BA" || order == "BADC" || order == "DCBA") { pr["bswap"] = "1"; }
    for (const char* k : {"raddr", "von", "voff", "ron"}) { if (!f[k].isNull()) { pr[k] = String(static_cast<int32_t>(f[k] | static_cast<int32_t>(0)));   // nút bật/tắt kiểu biến tần (deviceLibrary.js)
    }
    }
    if (!fieldsMeta.isNull()) {
      const JsonObject m = fieldsMeta[child + "." + key].to<JsonObject>();
      m["Kind"] = String(f["kind"] | "auto"); m["Unit"] = String(f["unit"] | ""); m["Title"] = f["label"].is<const char*>() ? String(f["label"].as<const char*>()) : key;
      if (!f["min"].isNull()) { m["Min"] = f["min"]; }
      if (!f["max"].isNull()) { m["Max"] = f["max"]; }
      if (f["on"].is<const char*>()) { m["OnText"] = String(f["on"].as<const char*>()); }
      if (f["off"].is<const char*>()) { m["OffText"] = String(f["off"].as<const char*>()); }
    }
  }
}

/// {"Tcp":{"Host","Port"}} trong thân yêu cầu = thiết bị sau một module Ethernet. false = đã trả lỗi. Không có Tcp → host rỗng (RS485).
bool tcpTarget(JsonDocument& d, String& host, int& port) {
  host = ""; port = 0;
  if (d["Tcp"].isNull()) { return true; }
  host = String(d["Tcp"]["Host"] | ""); host.trim(); port = d["Tcp"]["Port"] | 502;
  IPAddress ip;
  if (!ip.fromString(host.c_str()) || port < 1 || port > 65535) { fail("bad_host", "Địa chỉ IP hoặc cổng của module Ethernet không hợp lệ."); return false; }
  return true;
}
/// Đổi các field vừa tạo của thiết bị sang Modbus TCP tới module host:port.
void toTcp(JsonArray pack, const String& child, const String& host, int port) {
  for (const JsonObject p : pack) {
    if (child != (p["Child"] | "")) { continue; }
    p["Protocol"] = "ModbusTcp"; p["Params"]["host"] = host; p["Params"]["port"] = String(port);
  }
}

/// Slave ID đã dùng bởi thiết bị khác trên cổng RS485 → tên thiết bị đó ("" = trống) + gợi ý số trống nhỏ nhất.
String unitOwner(JsonDocument& nd, int unit, const String& except, int& suggest, const String& host = String(), int port = 0) {
  std::vector<bool> used(248, false); String owner;
  for (const JsonObject p : nd["Config"]["Pack"].as<JsonArray>()) {
    if (String(p["Protocol"] | "") != (host.length() ? "ModbusTcp" : "ModbusRtu")) { continue; }
    if (host.length() && (host != String(p["Params"]["host"] | "") || port != String(p["Params"]["port"] | "502").toInt())) { continue; }   // Slave ID chỉ trùng trên cùng một module
    const String c = p["Child"] | ""; if (c == except) { continue; }
    const int u = String(p["Params"]["unit"] | "1").toInt();
    if (u >= 1 && u <= 247) { used[static_cast<size_t>(u)] = true; }
    if (u == unit && !owner.length()) { owner = childTitle(nd, c); }
  }
  suggest = 0; for (int i = 1; i <= 247; i++) { if (!used[static_cast<size_t>(i)] && i != unit) { suggest = i; break; } }
  return owner;
}

void hDevice() {
  JsonDocument d; if (!body(d)) { return; }
  if (!revOk(d)) { return; }
  const JsonObject custom = d["Custom"];   // chủ gateway khai từng thanh ghi trên webapp: cùng khuôn với một mẫu thiết bị
  const String tid = custom.isNull() ? String(d["Template"] | "") : String("custom");
  String title = d["Title"] | ""; String child = d["Child"] | ""; const int unit = d["Unit"] | 0;
  title.trim(); if (title.length() > 40) { title = title.substring(0, 40); }
  if (unit < 1 || unit > 247) { fail("bad_unit", "Địa chỉ trạm (Slave ID) từ 1 đến 247."); return; }
  JsonDocument cat; if (custom.isNull()) { loadCatalog(cat); }
  const JsonObject tpl = custom.isNull() ? findTpl(cat, tid) : custom;
  if (tpl.isNull()) { fail("no_template", "Không có mẫu thiết bị này trên board — mở lại danh sách để tải mẫu mới."); return; }
  if (!custom.isNull() && tpl["fields"].as<JsonArray>().size() > kCustomFieldsMax) { fail("too_many", "Một thiết bị tối đa " + String(static_cast<unsigned>(kCustomFieldsMax)) + " thanh ghi."); return; }
  if (!title.length()) { title = tpl["name"] | "Thiết bị"; }
  JsonDocument nd; copyRawEdit(nd);
  if (child.length() && !childExists(nd, child)) { fail("no_device", "Thiết bị này không còn (có thể vừa bị xoá ở máy khác)."); return; }
  String host; int port = 0; if (!tcpTarget(d, host, port)) { return; }
  int sug = 0; const String owner = unitOwner(nd, unit, child, sug, host, port);
  if (owner.length()) {
    JsonDocument o; o["Ok"] = false; o["Err"] = "unit_used"; o["Suggest"] = sug;
    o["Msg"] = "Địa chỉ ID " + String(unit) + " đã dùng cho \"" + owner + "\", vui lòng chọn số khác" + (sug ? " (gợi ý: ID " + String(sug) + ")." : String("."));
    sendDoc(o, 409); return;
  }
  const bool editing = child.length() > 0;
  int every = d["Every"] | -1;   // không gửi = giữ chu kỳ cũ
  if (every < 0) { every = 0; for (const JsonObject p : nd["Config"]["Pack"].as<JsonArray>()) { if (editing && child == (p["Child"] | "")) { every = String(p["Params"]["every"] | "0").toInt(); break; } } }
  if (every != 0 && (every < 200 || every > static_cast<int>(kEveryMaxMs))) { fail("bad_poll", "Chu kỳ đọc của thiết bị từ 0,2 đến 60 giây."); return; }
  if (editing) { removeChild(nd, child); } else { child = newChild(nd, custom.isNull() ? tid : String(tpl["id"] | "rs485")); }
  const JsonObject cfg = nd["Config"];
  const bool hadPort = !rtuConn(cfg).isNull() && !host.length();
  const JsonObject k = host.length() ? JsonObject() : ensureRtu(cfg, tpl["serial"]["baud"] | 9600, tpl["serial"]["parity"] | "None");
  const JsonArrayConst show = d["Show"].as<JsonArrayConst>();
  tplPack(tpl, unit, child, show, cfg["Pack"].as<JsonArray>(), nd["Fields"].as<JsonObject>());
  if (!childExists(nd, child)) { fail("no_fields", "Chọn ít nhất một thông số để hiển thị."); return; }
  if (host.length()) { toTcp(cfg["Pack"].as<JsonArray>(), child, host, port); }
  if (every > 0) { for (const JsonObject p : cfg["Pack"].as<JsonArray>()) { if (child == (p["Child"] | "")) { p["Params"]["every"] = String(every); } } }
  const JsonObject dm = nd["Devices"][child].to<JsonObject>();
  dm["Title"] = title; dm["Template"] = String(tpl["icon"] | "dev"); dm["Icon"] = ""; dm["Color"] = ""; dm["Model"] = tid;
  if (!commit(nd, String(editing ? "sửa" : "thêm") + " thiết bị " + String(host.length() ? "Ethernet \"" : "RS485 \"") + title + "\" (" + tid + ", ID " + String(unit) + ")")) { return; }
  JsonDocument o; o["Ok"] = true; o["Child"] = child;
  const int tb = tpl["serial"]["baud"] | 9600; const String tp = tpl["serial"]["parity"] | "None";
  if (hadPort && custom.isNull() && (static_cast<int>(k["Port"] | 0) != tb || String(k["Options"]["parity"] | "") != tp)) {
    o["Msg"] = "Lưu ý: mẫu này mặc định " + String(tb) + " 8-" + tp.substring(0, 1) + "-1, khác cài đặt cổng RS485 hiện tại. Mọi thiết bị trên cùng dây phải cùng tốc độ.";
  }
  sendDoc(o);
}

void hRemove() {
  JsonDocument d; if (!body(d)) { return; }
  if (!revOk(d)) { return; }
  const String child = d["Child"] | "";
  JsonDocument nd; copyRawEdit(nd);
  if (!childExists(nd, child)) { fail("no_device", "Không có thiết bị này."); return; }
  const String t = childTitle(nd, child);
  removeChild(nd, child);
  if (commit(nd, "xoá thiết bị \"" + t + "\"")) { okMsg("Đã xoá " + t + "."); }
}

/// DI/DO của board: DO (tuỳ chọn DI phản hồi) hoặc DI. Child "do<n>"/"di<n>" — kênh đã gán cho thiết bị khác → báo trùng.
void hDio() {
  JsonDocument d; if (!body(d)) { return; }
  if (!revOk(d)) { return; }
  const String kind = d["Kind"] | ""; String title = d["Title"] | ""; const String icon = d["Icon"] | ""; String child = d["Child"] | "";
  const int ch = d["Ch"] | 0; const int fb = d["Fb"] | 0; const bool nc = d["Nc"] | false;   // Nc: tiếp điểm thường đóng (NC) — DI đọc đảo (hở mạch = có tín hiệu)
  title.trim(); if (title.length() > 40) { title = title.substring(0, 40); }
  if ((kind != "do" && kind != "di") || ch < 1 || ch > 8 || fb < 0 || fb > 8 || (kind == "di" && fb)) { fail("bad_request", "Chọn kênh 1–8."); return; }
  if (!title.length()) { title = (kind == "do" ? "DO" : "DI") + String(ch); }
  JsonDocument nd; copyRawEdit(nd);
  if (child.length() && !childExists(nd, child)) { fail("no_device", "Thiết bị này không còn."); return; }
  const int wantDo = kind == "do" ? 20 + ch - 1 : -1; const int wantDi = kind == "di" ? 10 + ch - 1 : fb ? 10 + fb - 1 : -1;
  for (const JsonObject p : nd["Config"]["Pack"].as<JsonArray>()) {
    const String c = p["Child"] | ""; if (c == child) { continue; }
    if (String(p["Protocol"] | "") != "ModbusRtu" || String(p["Params"]["unit"] | "1") != "0") { continue; }
    const int a = p["Address"] | -1;
    if (a == wantDo || (a == 1 && wantDo >= 0 && String(p["Access"] | "") != "Read")) { fail("ch_used", "DO" + String(ch) + " đã dùng cho \"" + childTitle(nd, c) + "\".", 409); return; }
    if (a == wantDi && kind == "di") { fail("ch_used", "DI" + String(ch) + " đã dùng cho \"" + childTitle(nd, c) + "\".", 409); return; }
  }
  if (child.length()) { removeChild(nd, child); } else { child = newChild(nd, kind + String(ch)); }
  const JsonObject cfg = nd["Config"];
  ensureRtu(cfg);
  JsonArray pack = cfg["Pack"].as<JsonArray>();
  const auto add = [&](const String& field, int addr, const String& acc, const String& mkind, const String& label, const String& on, const String& off, bool inv = false) {
    const JsonObject p = pack.add<JsonObject>();
    p["Child"] = child; p["Field"] = field; p["MqttKey"] = ""; p["Address"] = addr; p["Scale"] = 1; p["Protocol"] = "ModbusRtu";
    p["Access"] = acc; p["DataType"] = "UInt16"; p["WordSwap"] = false; p["Enabled"] = true; p["Min"] = 0; p["Max"] = 1;
    { const JsonObject pm = p["Params"].to<JsonObject>(); pm["unit"] = "0"; if (inv) { pm["von"] = "1"; pm["voff"] = "0"; pm["ron"] = "0"; } }   // NC: đọc 0 (tiếp điểm đóng) = "không có tín hiệu"
    JsonObject m = nd["Fields"][child + "." + field].to<JsonObject>();
    m["Kind"] = mkind; m["Unit"] = ""; m["Title"] = label; m["Min"] = 0; m["Max"] = 1;
    if (on.length()) { m["OnText"] = on; }
    if (off.length()) { m["OffText"] = off; }
    return m;
  };
  if (kind == "do") {
    const JsonObject m = add("on", wantDo, "ReadWrite", "toggle", title, String(d["On"] | "Bật"), String(d["Off"] | "Tắt"));
    if (fb) { add("fb", wantDi, "Read", "number", "Phản hồi DI" + String(fb), "", "", nc); m["Feedback"] = "fb"; }
  } else { add("in", wantDi, "Read", "number", title, "", "", nc); }
  const JsonObject dm = nd["Devices"][child].to<JsonObject>();
  dm["Title"] = title; dm["Template"] = icon.length() ? icon : String(kind == "do" ? "do" : "di"); dm["Icon"] = ""; dm["Color"] = "";
  if (!commit(nd, String(kind == "do" ? "DO" : "DI") + String(ch) + " = \"" + title + "\"" + (fb ? " (phản hồi DI" + String(fb) + (nc ? ", NC" : ", NO") + ")" : String("")) + (kind == "di" && nc ? " (NC)" : String("")))) { return; }
  JsonDocument o; o["Ok"] = true; o["Child"] = child; sendDoc(o);
}

String errVi(const String& e) {
  if (e == "timeout") { return "Không trả lời — kiểm tra dây A+/B-, Slave ID, tốc độ baud"; }
  if (e == "bad_crc" || e == "short_frame") { return "Nhiễu / sai khung — kiểm tra baud, parity, điện trở cuối đường dây"; }
  if (e == "wrong_unit") { return "Thiết bị khác trả lời — trùng Slave ID?"; }
  if (e == "illegal_address") { return "Thiết bị báo sai địa chỉ thanh ghi (mẫu không hợp model này?)"; }
  if (e == "illegal_function") { return "Thiết bị không hỗ trợ lệnh đọc này"; }
  if (e == "no_rtu_connection") { return "Chưa lưu cài đặt cổng RS485"; }
  if (e == "read_only") { return "Thông số chỉ đọc"; }
  if (e == "value_out_of_range") { return "Giá trị ngoài khoảng cho phép"; }
  if (e == "toggle_too_fast") { return "Đổi trạng thái quá nhanh (bảo vệ tiếp điểm) — chờ rồi thử lại"; }
  if (e == "safe_mode") { return "Board đang ở chế độ an toàn — không cho BẬT đầu ra"; }
  if (e == "do_unavailable") { return "Không điều khiển được DO (chip TCA9554 không trả lời)"; }
  if (e.startsWith("logic_")) { return "Chương trình logic chặn lệnh này"; }
  if (e == "plc_error") { return "Thiết bị không nhận lệnh ghi"; }
  if (e == "device_paused") { return "Thiết bị đang tạm dừng"; }
  if (e == "modem_owns_rs485") { return "Cổng RS485 đang dành cho modem 4G (Cài đặt → 4G)"; }
  return e;
}

/// Đọc thử: {Child} = mọi field đọc được của thiết bị đã lưu; {Template, Unit} = thông số "đọc thử" của mẫu (chưa lưu).
/// Một thiết bị RS485 dạng "mẫu" (cùng khuôn với Custom của hDevice) để webapp mở ra sửa từng thanh ghi.
void hRegs() {
  JsonDocument d; if (!body(d)) { return; }
  const String child = d["Child"] | "";
  JsonDocument nd; copyRawEdit(nd);
  JsonDocument o; o["Ok"] = true; o["Child"] = child; o["Title"] = childTitle(nd, child);
  const JsonArray out = o["Fields"].to<JsonArray>();
  for (const JsonObject p : nd["Config"]["Pack"].as<JsonArray>()) {
    const int unit = String(p["Params"]["unit"] | "1").toInt();
    const bool eth = String(p["Protocol"] | "") == "ModbusTcp";
    if (child != (p["Child"] | "") || (!eth && (String(p["Protocol"] | "") != "ModbusRtu" || unit == 0))) { continue; }
    if (eth) { o["Tcp"]["Host"] = String(p["Params"]["host"] | ""); o["Tcp"]["Port"] = String(p["Params"]["port"] | "502").toInt(); }
    o["Unit"] = unit;
    const String key = p["Field"] | ""; const JsonObject m = nd["Fields"][child + "." + key];
    const String acc = p["Access"] | "ReadWrite"; const bool swap = p["WordSwap"] | false; const bool bswap = String(p["Params"]["bswap"] | "") == "1";
    const JsonObject f = out.add<JsonObject>();
    f["key"] = key; f["label"] = String(m["Title"] | ""); f["unit"] = String(m["Unit"] | ""); f["kind"] = String(m["Kind"] | "auto");
    f["addr"] = p["Address"] | 0; f["fc"] = String(p["Params"]["fc"] | "3").toInt(); f["type"] = String(p["DataType"] | "UInt16"); f["scale"] = p["Scale"] | 1.0;
    f["order"] = swap ? (bswap ? "DCBA" : "CDAB") : (bswap ? "BADC" : "ABCD");
    f["access"] = acc == "Write" ? "w" : acc == "Read" ? "r" : "rw";
    if (String(p["Params"]["wfc"] | "") == "16") { f["wfc"] = 16; }
    for (const char* k : {"raddr", "von", "voff", "ron"}) { const String v = p["Params"][k] | ""; if (v.length()) { f[k] = v.toInt(); } }
    if (!p["Min"].isNull()) { f["min"] = p["Min"]; }
    if (!p["Max"].isNull()) { f["max"] = p["Max"]; }
    if (m["OnText"].is<const char*>()) { f["on"] = String(m["OnText"].as<const char*>()); }
    if (m["OffText"].is<const char*>()) { f["off"] = String(m["OffText"].as<const char*>()); }
  }
  if (out.size() == 0U) { fail("no_device", "Không có thiết bị này."); return; }
  sendDoc(o);
}

void hProbe() {
  JsonDocument d; if (!body(d)) { return; }
  std::vector<Field> fs; std::vector<String> labels, units;
  const String child = d["Child"] | "";
  if (child.length()) {
    const Lock l;
    for (const auto& f : g_cfg.pack) { if (f.child == child && f.access != Access::Write) {
      fs.push_back(f); const FieldLook fl = fieldLook(f); labels.push_back(fl.label); units.push_back(fl.unit);
    }
    }
    if (fs.empty()) { fail("no_device", "Không có thiết bị này."); return; }
  } else {
    const JsonObject custom = d["Custom"];
    JsonDocument cat; if (custom.isNull()) { loadCatalog(cat); }
    const JsonObject tpl = custom.isNull() ? findTpl(cat, d["Template"] | "") : custom;
    const int unit = d["Unit"] | 0;
    if (tpl.isNull() || unit < 1 || unit > 247) { fail("bad_request", "Chọn loại thiết bị và Slave ID."); return; }
    if (tpl["fields"].as<JsonArray>().size() > kCustomFieldsMax && !custom.isNull()) { fail("too_many", "Quá nhiều thanh ghi."); return; }
    JsonDocument tmp; const JsonArray pack = tmp["p"].to<JsonArray>();
    tplPack(tpl, unit, "probe", tpl["test"].as<JsonArrayConst>(), pack, JsonObject());
    String host; int port = 0; if (!tcpTarget(d, host, port)) { return; }
    for (const JsonObject p : pack) {
      if (String(p["Access"] | "Read") == "Write") { continue; }   // lệnh chỉ ghi: không có gì để đọc
      Field f; f.child = "probe"; f.field = p["Field"] | ""; f.addr = p["Address"] | 0; f.scale = p["Scale"] | 1.0; f.proto = Proto::ModbusRtu; f.protocol = "ModbusRtu";
      if (host.length()) { f.proto = Proto::ModbusTcp; f.protocol = "ModbusTcp"; std::copy(host.begin(), host.end(), f.host.begin()); f.port = static_cast<uint16_t>(port); }
      if (!p["Params"]["raddr"].isNull()) { f.addr = String(p["Params"]["raddr"] | "0").toInt(); }   // trạng thái đọc ở thanh ghi khác
      const String t = p["DataType"] | "UInt16";
      f.type = t == "Int16" ? DType::Int16 : t == "UInt32" ? DType::UInt32 : t == "Int32" ? DType::Int32 : t == "Float32" ? DType::Float32 : t == "Float64" ? DType::Float64 : t == "Bool" ? DType::Bool : DType::UInt16;
      f.swap = p["WordSwap"] | false; f.unit = unit; f.fc = String(p["Params"]["fc"] | "3") == "4" ? 4 : 3; f.bswap = String(p["Params"]["bswap"] | "") == "1";
      fs.push_back(f);
      for (const JsonObject tf : tpl["fields"].as<JsonArray>()) { if (f.field == (tf["key"] | "")) { labels.push_back(tf["label"] | f.field); units.push_back(tf["unit"] | ""); break; } }
    }
  }
  std::vector<double> vals; std::vector<String> errs;
  engineProbe(fs, vals, errs);
  JsonDocument o; const JsonArray items = o["Items"].to<JsonArray>(); int good = 0;
  for (size_t i = 0; i < fs.size(); i++) {
    const JsonObject x = items.add<JsonObject>();
    x["Field"] = fs[i].field; x["Label"] = i < labels.size() ? labels[i] : fs[i].field; x["Unit"] = i < units.size() ? units[i] : String("");
    if (errs[i].length()) { x["Err"] = errVi(errs[i]); } else { x["Value"] = vals[i]; good++; }
  }
  o["Ok"] = good > 0;
  if (!good) { o["Msg"] = items.size() ? String(items[0]["Err"] | "Không đọc được") : String("Không có thông số đọc được"); }
  sendDoc(o);
}

void hWrite() {
  JsonDocument d; if (!body(d)) { return; }
  const String child = d["Child"] | ""; const String field = d["Field"] | "";
  if (!child.length() || !field.length() || !d["Value"].is<double>()) { fail("bad_request", "Thiếu thông số."); return; }
  const String e = engineWrite(child, field, d["Value"].as<double>(), false);
  if (e.length()) { fail(e, errVi(e)); return; }
  logf("%s ghi thử %s.%s = %g", s_who.c_str(), child.c_str(), field.c_str(), d["Value"].as<double>());
  okMsg("Đã ghi.");
}

/// Thử chân DO (kiểm tra đấu dây trước khi đặt tên): qua đúng đường ghi DO của board (an toàn, thời gian tối thiểu, logic).
void hDo() {
  JsonDocument d; if (!body(d)) { return; }
  const int ch = d["Ch"] | 0; const bool on = d["On"] | false;
  if (ch < 1 || ch > 8) { fail("bad_request", "Kênh 1–8."); return; }
  Field f; f.proto = Proto::ModbusRtu; f.protocol = "ModbusRtu"; f.unit = 0; f.addr = 20 + ch - 1;
  const uint16_t w = on ? 1 : 0;
  const MbErr r = mbWrite(f, f.addr, Span<const uint16_t>(&w, 1));
  if (r != MbErr::Ok) { const String e = mbErrCode(r); fail(e, errVi(e)); return; }
  logf("%s thử DO%d = %s", s_who.c_str(), ch, on ? "BẬT" : "TẮT");
  okMsg();
}

// ---------------------------------------------------------------- gắn board vào tài khoản chủ trạm (giản lược "Đăng ký" của GatewayApp)
// Kiểu "device code" (gatewayLogin.js): board xin mã 8 số → KTV đưa mã/link cho chủ trạm → chủ trạm mở webapp (Face ID/TOTP như thường) bấm Duyệt
// → board hỏi poll, nhận token đăng ký ngắn hạn → tự ký register bằng khoá của board (cloudAction "register", như khi GatewayApp đăng ký board).
// Điện thoại KHÔNG cầm mật khẩu/token; deviceCode chỉ nằm trong RAM board. Tài khoản khác đang giữ board → server tạo yêu cầu chuyển chủ.

/// Lưu mã kích hoạt lấy trước (không cần mạng): claim.cpp tự dùng khi board lên được server.
void hAccountCode() {
  if (needBootForAccount()) { return; }
  JsonDocument d; if (!body(d)) { return; }
  String code = d["Code"] | ""; code.replace(" ", ""); code.replace("-", "");
  if (code.length() != 8) { fail("bad_request", "Nhập đủ mã 8 chữ số."); return; }
  for (size_t i = 0; i < code.length(); i++) { if (code[i] < '0' || code[i] > '9') { fail("bad_request", "Mã chỉ gồm chữ số."); return; } }
  claimSetCode(code);
  logf("%s lưu mã kích hoạt", s_who.c_str());
  okMsg("Đã lưu mã. Board lên mạng là tự gắn vào tài khoản.");
}

void hAccountStart() {
  if (needBootForAccount()) { return; }
  if (!netUp() && !cloudVia4g()) { fail("offline", "Board chưa có mạng (cắm dây mạng hoặc cài Wi-Fi bằng GatewayApp)."); return; }
  String resp; const int st = httpsPostOnCloud("/api/v1/gateway/login/start", "{}", resp);
  JsonDocument r;
  if (st != 200 || deserializeJson(r, resp) || !r["deviceCode"].is<const char*>()) {
    fail("server", st < 0 ? "Board không nối được server (" + httpsLastError() + ")." : "Server báo lỗi HTTP " + String(st) + "."); return;
  }
  s_dc = r["deviceCode"].as<const char*>(); s_dcUntil = millis() + static_cast<uint32_t>(r["expiresIn"] | 600) * 1000UL; s_dcLastPoll = 0;
  logf("%s xin mã gắn tài khoản", s_who.c_str());
  JsonDocument o; o["Ok"] = true; o["UserCode"] = String(r["userCode"] | ""); o["VerifyUrl"] = String(r["verifyUrl"] | ""); o["ExpiresIn"] = r["expiresIn"] | 600;
  sendDoc(o);
}

void hAccountPoll() {
  if (needBootForAccount()) { return; }
  JsonDocument o; o["Ok"] = true;
  if (!s_dc.length() || static_cast<int32_t>(millis() - s_dcUntil) > 0) { s_dc = ""; fail("expired", "Mã đã hết hạn — bấm lấy mã mới."); return; }
  if (s_dcLastPoll && millis() - s_dcLastPoll < 2500) { o["Status"] = "pending"; sendDoc(o); return; }   // server chặn hỏi < 2 giây
  s_dcLastPoll = millis();
  String resp; const int st = httpsPostOnCloud("/api/v1/gateway/login/poll", "{\"deviceCode\":\"" + s_dc + "\"}", resp);
  JsonDocument r; deserializeJson(r, resp);
  const String status = r["status"] | ""; const String e = r["error"] | "";
  if (st == 200 && status == "pending") { o["Status"] = "pending"; sendDoc(o); return; }
  if (st == 429) { o["Status"] = "pending"; sendDoc(o); return; }
  if (st != 200 || status != "approved") {
    s_dc = "";
    fail(e.length() ? e : String("server"), e == "denied" ? "Chủ trạm đã từ chối." : e == "expired" ? "Mã đã hết hạn — lấy mã mới." :
         st < 0 ? "Board mất kết nối server." : "Server báo lỗi: " + (e.length() ? e : String(st)));
    return;
  }
  s_dc = "";
  JsonDocument loginDoc; loginDoc["Token"] = String(r["token"] | ""); loginDoc["Uid"] = r["uid"] | 0LL; loginDoc["User"] = String(r["user"] | "");
  String lj, msg; serializeJson(loginDoc, lj);
  const bool ok = cloudAction("register", "", lj, msg);
  evLog("tech_register", s_who + " gắn board vào tài khoản \"" + String(r["user"] | "") + "\": " + msg, false);
  if (!ok) { fail("register", msg); return; }
  g_rev++;
  o["Status"] = "done"; o["User"] = String(r["user"] | ""); o["Msg"] = msg; sendDoc(o);
}

// ---------------------------------------------------------------- Wi-Fi hotspot (chỉ tại chỗ: đổi mạng có thể làm đứt đường nối của chính trang này)
// Quét / nối chạy NỀN (wifi.cpp): API đặt yêu cầu rồi trả ngay; trang hỏi lại (hotspot cài đặt rớt vài giây lúc board quét / đổi kênh).
void hWifiScan() { JsonDocument o; deserializeJson(o, wifiScanState()); o["Ok"] = true; sendDoc(o); }
void hWifiScanStart() { wifiScanStart(); JsonDocument o; o["Ok"] = true; o["Scanning"] = true; sendDoc(o); }
String wifiErrMsg(const String& e) {
  return e == "wifi_not_found" ? String("Không thấy mạng này (sai tên hoặc ngoài tầm sóng).") : e == "wifi_auth_failed" ? String("Sai mật khẩu Wi-Fi.") :
         e == "wifi_timeout" ? String("Nối quá lâu không được — kiểm tra hotspot đã bật và đúng mật khẩu.") : e.length() ? "Không nối được Wi-Fi (" + e + ")." : String();
}
void hWifiGet() {
  JsonDocument o; deserializeJson(o, wifiStatusJson()); o["Ok"] = true;
  JsonDocument j; deserializeJson(j, wifiJobJson()); j["Msg"] = wifiErrMsg(j["Err"] | "");
  o["Job"] = j; sendDoc(o);
}
void hWifiPut() {
  JsonDocument d; if (!body(d)) { return; }
  const String ssid = d["Ssid"] | ""; const String pass = d["Password"] | ""; String e;
  if (ssid.length() > 32 || (pass.length() && (pass.length() < 8 || pass.length() > 63))) { fail("bad_request", "Tên Wi-Fi tối đa 32 ký tự; mật khẩu 8–63 ký tự."); return; }
  if (!ssid.length()) {   // quên mạng đã lưu: nhanh, làm ngay
    if (!wifiConnect(ssid, pass, e)) { fail(e, wifiErrMsg(e)); return; }
    logf("%s đặt Wi-Fi: (quên mạng)", s_who.c_str());
    JsonDocument o; deserializeJson(o, wifiStatusJson()); o["Ok"] = true; sendDoc(o); return;
  }
  e = wifiConnectRequest(ssid, pass);
  if (e.length()) { fail(e, e == "busy" ? String("Board đang quét / nối Wi-Fi — chờ vài giây rồi thử lại.") : wifiErrMsg(e)); return; }
  logf("%s đặt Wi-Fi: %s (nối nền, trang hỏi lại kết quả)", s_who.c_str(), ssid.c_str());
  JsonDocument o; o["Ok"] = true; o["Pending"] = true; sendDoc(o);
}

/// Gắn board vào tài khoản bằng MÃ GHÉP (8 số, dùng một lần) do chủ tài khoản tạo trên webapp (đã qua OTP / Face ID). Wi-Fi cài đặt của board là Wi-Fi
/// MỞ nên KHÔNG gõ mật khẩu ở đây. Board đổi mã lấy token đăng ký ngắn hạn (HTTPS) rồi tự ký register như cũ. Mã không lưu, không ghi nhật ký.
void hAccountLogin() {
  if (needBootForAccount()) { return; }
  JsonDocument d; if (!body(d)) { return; }
  String code = d["Code"] | ""; code.replace(" ", ""); code.replace("-", "");
  if (code.length() != 8) { fail("bad_request", "Nhập đủ mã ghép 8 chữ số."); return; }
  for (size_t i = 0; i < code.length(); i++) { if (code[i] < '0' || code[i] > '9') { fail("bad_request", "Mã ghép chỉ gồm chữ số."); return; } }
  if (!netUp() && !cloudVia4g()) { fail("offline", "Board chưa có internet — nối Wi-Fi hotspot ở tab Wi-Fi (hoặc cắm dây / 4G) rồi thử lại."); return; }
  String resp; const int st = httpsPostOnCloud("/api/v1/gateway/login/code", "{\"code\":\"" + code + "\"}", resp);
  code = "";
  JsonDocument r; deserializeJson(r, resp);
  if (st != 200 || String(r["status"] | "") != "approved") {
    const String e = r["error"] | "";
    fail(e.length() ? e : String("server"), e == "invalid_code" ? "Mã sai, đã dùng hoặc hết hạn (10 phút) — tạo mã mới trên webapp." :
         st == 429 ? "Thử quá nhanh — chờ một phút rồi nhập lại." : st < 0 ? "Board không nối được server (" + httpsLastError() + ")." : "Server báo lỗi: " + (e.length() ? e : String(st)));
    return;
  }
  JsonDocument loginDoc; loginDoc["Token"] = String(r["token"] | ""); loginDoc["Uid"] = r["uid"] | 0LL; loginDoc["User"] = String(r["user"] | "");
  String lj, msg; serializeJson(loginDoc, lj);
  const bool ok = cloudAction("register", "", lj, msg);
  evLog("tech_register", s_who + " gắn board vào tài khoản \"" + String(r["user"] | "") + "\" (mã ghép): " + msg, false);
  if (!ok) { fail("register", msg); return; }
  g_rev++;
  JsonDocument o; o["Ok"] = true; o["Status"] = "done"; o["User"] = String(r["user"] | ""); o["Msg"] = msg; sendDoc(o);
}

/// KTV bấm "Chạy bình thường": KẾT THÚC PHIÊN CÀI ĐẶT — cấu hình đã áp ngay từ lúc lưu; bật lại vòng đọc nếu đang dừng, đóng cửa sổ BOOT, huỷ mọi
/// phiên KTV → Wi-Fi cài đặt tự tắt sau vài giây (mobileApWanted = false). KHÔNG khoá trang: lần sau nhấn BOOT là vào lại cài đặt.
/// (Khoá hẳn trang điện thoại — BOOT cũng không mở — chỉ khi chủ trạm/admin chủ động tắt: PUT /api/mobile {Enabled:false}, GatewayAdmin ⏻.)
void hFinish() {
  int n = 0; { JsonDocument d; copyRaw(d); const JsonObject dm = d["Devices"]; for (const JsonPair kv : dm) { (void)kv; n++; } }
  const String who = s_who;
  s_tech.clear();
  apiCloseWindow();   // (giống mobileEndSetup, nhưng ghi sự kiện kèm số thiết bị bên dưới)
  if (!g_running) { g_running = true; logf("Gateway chạy (KTV hoàn tất lắp đặt)"); }
  engineRestart();
  evLog("setup_done", "Kết thúc cài đặt (" + who + "): " + String(n) + " thiết bị — chuyển sang CHẠY BÌNH THƯỜNG", false);
  JsonDocument o; o["Ok"] = true; o["Devices"] = n;
  o["Msg"] = "Board đã chuyển sang CHẠY BÌNH THƯỜNG với " + String(n) + " thiết bị. Wi-Fi cài đặt tắt sau vài giây. "
             "Muốn cài lại: nhấn nút BOOT trên board, hoặc mở từ webapp. Mất điện có lại board vẫn chạy bình thường.";
  sendDoc(o);
}

String offPage() {
  return "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Cài đặt</title>"
         "<body style='font-family:sans-serif;padding:24px;max-width:480px;margin:auto'><h2>Trang cài đặt điện thoại đã tắt</h2>"
         "<p>Board đang chạy thật nên trang cài đặt bằng điện thoại được tắt để bảo vệ hệ thống.</p>"
         "<p>Muốn mở lại: dùng <b>GatewayApp</b> trên PC quản trị (cửa sổ Waveshare → Cài đặt điện thoại) hoặc liên hệ bộ phận hỗ trợ.</p>";
}

// remote = GatewayAdmin gọi được qua relay (cài đặt từ xa, chủ trạm cho phép hỗ trợ): XEM + SỬA cấu hình + ĐỌC thử — chỉ khi trang cài đặt
// hiện trường đang BẬT (đang lắp đặt, có KTV tại chỗ kiểm tra). Ghi thử / bật-tắt DO / hoàn tất: CHỈ tại chỗ (đóng cắt thiết bị thật).
struct MRoute { const char* method; const char* path; void (*fn)(); bool remote; };
const MRoute kRoutes[] = {
  {"GET", "/api/m/state", hState, true}, {"POST", "/api/m/catalog", hCatalog, true}, {"PUT", "/api/m/port", hPort, true},
  {"POST", "/api/m/device", hDevice, true}, {"POST", "/api/m/remove", hRemove, true}, {"POST", "/api/m/dio", hDio, true},
  {"POST", "/api/m/probe", hProbe, true}, {"POST", "/api/m/regs", hRegs, true}, {"POST", "/api/m/write", hWrite, false}, {"POST", "/api/m/do", hDo, false},
  {"POST", "/api/m/finish", hFinish, false}, {"POST", "/api/m/logout", hLogout, false},
  {"GET", "/api/m/wifi/scan", hWifiScan, false}, {"POST", "/api/m/wifi/scan", hWifiScanStart, false}, {"GET", "/api/m/wifi", hWifiGet, false}, {"PUT", "/api/m/wifi", hWifiPut, false},
  {"POST", "/api/m/account/start", hAccountStart, false}, {"POST", "/api/m/account/poll", hAccountPoll, false}, {"POST", "/api/m/account/login", hAccountLogin, false},
  {"POST", "/api/m/account/code", hAccountCode, false},
  {"PUT", "/api/m/modem", hModem, false}, {"POST", "/api/m/modem/run", hModemRun, false},   // modem 4G: chỉ tại chỗ (gửi tin nhắn, chiếm RS485)
};
}  // namespace

namespace { volatile int s_mobileOn = -1; }   // -1 = chưa đọc NVS. Đệm lại: đọc NVS mỗi giây làm tràn log "nvs_get_str len fail: m_off NOT_FOUND"

bool mobileEnabled() {
  if (s_mobileOn < 0) { s_mobileOn = secretGet("m_off").length() == 0 ? 1 : 0; }
  return s_mobileOn == 1;
}

void mobileSetEnabled(bool on, const String& by) {
  if (on == mobileEnabled()) { return; }
  secretSet("m_off", on ? "" : (by.length() ? by : String("?")));
  s_mobileOn = on ? 1 : 0;
  if (!on) { s_tech.clear(); }
  logf(on ? "Bật trang cài đặt điện thoại (%s)" : "Tắt trang cài đặt điện thoại — chạy thật (%s)", by.c_str());
  evLog(on ? "mobile_on" : "mobile_off", String(on ? "Bật" : "Tắt") + " trang cài đặt điện thoại (" + by + ")", on);
}

/// Chủ trạm bấm "Kết thúc cài đặt" trên webapp (lệnh server ký) — đã nhấn BOOT mà không cài nữa: về chạy bình thường ngay, không phải ra tủ điện.
void mobileEndSetup(const String& by) {
  const bool was = mobileApWanted();
  s_tech.clear();
  apiCloseWindow();
  if (was) { evLog("setup_end", "Kết thúc cài đặt tại chỗ (" + by + ") — về chạy bình thường", false); }
}

/// Đang lắp đặt tại chỗ: cửa sổ cài đặt còn mở hoặc còn KTV đăng nhập (chưa rảnh 30 phút) — và trang cài đặt chưa tắt.
bool mobileApWanted() {
  if (!mobileEnabled()) { return false; }
  if (apiWindowOpen()) { return true; }
  const uint32_t now = millis();
  for (const auto& t : s_tech) { if (now - t.last <= kMobileIdleMs) { return true; } }
  return false;
}

bool mobileHandle(const HttpRequest& q, HttpResponse& r) {
  // máy nối hotspot cài đặt hỏi BẤT KỲ trang http nào (điện thoại kiểm "có internet" — /generate_204, /hotspot-detect.html…) → trả trang
  // dẫn sang cài đặt: điện thoại thấy "mạng cần đăng nhập" và tự bật trang này (captive portal)
  const bool captive = !q.tls && mobileEnabled() && netApClient(q.ip) && !q.path.startsWith("/api/");
  const bool page = q.path == "/m" || q.path == "/m/" || captive;
  if (!page && !q.path.startsWith("/api/m/")) { return false; }
  q_ = &q; r_ = &r; s_who = ""; s_remoteTech = false;
  // Máy nối hotspot cài đặt (192.168.4.x): phục vụ THẲNG trang + API qua HTTP — cửa sổ "đăng nhập mạng" của iPhone/Android (captive.apple.com…)
  // không mở được HTTPS chứng chỉ tự ký và không chuyển sang trình duyệt, KTV khỏi phải gõ lại địa chỉ. Chỉ hotspot: chỉ có sau khi nhấn BOOT
  // (người đứng cạnh board — cùng mức tin cậy với nút BOOT), mạng LAN vẫn bắt buộc HTTPS.
  const bool apHttp = !q.tls && netApClient(q.ip);
  if (!q.tls && !apHttp) {   // cổng 80 trong LAN: chỉ dẫn sang HTTPS (không gửi token/lệnh qua kênh rõ)
    if (page) {
      const String u = "https://" + netIpFor(q.ip).toString() + (API_PORT == 443 ? String("") : ":" + String(API_PORT)) + "/m";
      r.html("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Cài đặt</title>"
             "<body style='font-family:sans-serif;padding:24px;max-width:480px;margin:auto'><h2>Cài đặt bằng điện thoại</h2>"
             "<p><a href='" + u + "' style='display:inline-block;padding:14px 20px;background:#0a7;color:#fff;border-radius:10px;text-decoration:none;font-size:18px'>Mở trang cài đặt (HTTPS)</a></p>"
             "<p style='color:#555'>Trình duyệt sẽ báo \"kết nối không riêng tư\" vì chứng chỉ do board tự ký → bấm <b>Nâng cao → Tiếp tục</b>.</p>"
             "<p style='color:#555'>Nút không mở được (cửa sổ \"đăng nhập mạng\" của điện thoại)? Mở Chrome / Safari, gõ <b>" + u.substring(8) + "</b>.</p>");
    } else { send(403, "{\"Ok\":false,\"Err\":\"use_https\"}"); }
    return true;
  }
  const String rpc = apiRpcCaller();
  if (rpc.length()) {   // GatewayAdmin qua relay (cloud.cpp đã kiểm chữ ký server, apiRpc đã lọc route)
    for (auto& rt : kRoutes) {
      if (q.path != rt.path || q.method != rt.method) { continue; }
      if (!rt.remote) { fail("remote_route_blocked", "Chỉ làm được tại chỗ.", 403); return true; }
      // Chủ gateway (webapp → server ký, nhãn "owner:<tên>"): thêm / sửa / xoá thiết bị RS485, cổng RS485, danh mục, đọc thử — KHÔNG cần nhấn BOOT
      // (chỉ khai báo việc đọc, không đóng cắt gì). Mọi route khác (dio, modem, ghi…) vẫn chỉ khi cửa sổ cài đặt đang bật / tại chỗ.
      const bool owner = rpc.startsWith("owner:");
      const bool ownerOk = owner && (q.path == "/api/m/device" || q.path == "/api/m/remove" || q.path == "/api/m/port" || q.path == "/api/m/catalog" || q.path == "/api/m/probe" || q.path == "/api/m/dio" || q.path == "/api/m/regs");
      if (owner && !ownerOk && q.method != "GET") { fail("remote_route_blocked", "Chủ trạm chỉ thêm / sửa thiết bị RS485 từ xa.", 403); return true; }
      if (!mobileEnabled() && !(q.method == "GET") && !ownerOk) { fail("mobile_off", "Board đang chạy thật (cài đặt hiện trường đã tắt) — bật lại trước khi sửa.", 403); return true; }
      s_who = owner ? "Chủ trạm (" + rpc.substring(6) + ")" : "GatewayAdmin (" + rpc + ")";
      rt.fn(); return true;
    }
    fail("not_found", "not_found", 404); return true;
  }
  if (!mobileEnabled()) {
    if (page) { r.html(offPage()); r.code = 404; } else { fail("mobile_off", "Trang cài đặt điện thoại đã tắt (board đang chạy thật).", 403); }
    return true;
  }
  if (page) { r.html(String(kMobilePage)); return true; }
  if (q.path == "/api/m/login" && q.method == "POST") { hLogin(); return true; }
  for (auto& rt : kRoutes) {
    if (q.path != rt.path || q.method != rt.method) { continue; }
    if (techOk(q.auth)) { rt.fn(); return true; }
    if (apiAdminToken(q.auth)) { s_who = "PC quản trị"; rt.fn(); return true; }
    fail("unauthorized", "Phiên đã hết — đăng nhập lại (nhấn BOOT nếu cần).", 401);
    return true;
  }
  fail("not_found", "not_found", 404);
  return true;
}
