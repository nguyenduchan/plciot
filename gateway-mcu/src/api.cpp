// API cài đặt cho GatewayApp — cùng hợp đồng JSON với gateway PC (tools/GatewayApp/Remote/Contract.cs), nhưng qua KÊNH BẢO MẬT:
//   HTTPS cổng 443, chứng chỉ tự ký từ khoá danh tính của board; GatewayApp ghim khoá (dấu nhận dạng = mã phần cứng idHw).
//   Cổng 80 (HTTP thường) chỉ có trang trạng thái — mọi /api/* trả "use_https".
// Không có mã/mật khẩu cho người dùng nhớ. Admin xác thực bằng KHOÁ CỦA PC (GatewayIdentity của GatewayApp):
//   GET  /api/challenge                 → {Nonce, Hw}           (thử thách ngẫu nhiên, dùng một lần, 60 giây; không cần đồng hồ)
//   POST /api/login {Pubkey,Nonce,Sig,Name[,WebToken]}          Sig = ký "admin-login|<Hw board>|<Nonce>" bằng khoá PC
//        PC đã ghép → vào ngay, bất cứ lúc nào (kể cả board OFFLINE hoàn toàn)
//        chưa ghép → ghép nếu: đang trong CỬA SỔ CÀI ĐẶT (nhấn BOOT; tự mở sau cấp điện CHỈ khi board chưa có chủ — apiUnclaimed — có mặt cạnh board, chạy được offline)
//                              hoặc có WebToken (đăng nhập webapp, OTP) và server xác nhận tài khoản đó sở hữu board (cần Internet)
//        còn lại → 403 not_paired
//   → {Ok, Token, Paired}; mọi yêu cầu sau gửi "Authorization: Bearer <Token>".
//   GET /api/state · GET/PUT /api/config · POST /api/write · /api/run · /api/device · /api/cloud · GET/PUT /api/network
// Tìm thiết bị: UDP 8751 "PLCIOT-DISCOVER" → ApiHello {Kind:"mcu",Name,Hw,Port:443,Tls:true,Ip,Mask,Mac,Version,Protocols:["dio","rs485"]}
//   (trả cả broadcast: khác mạng con vẫn thấy). Giữ BOOT 10 giây = reset: xoá danh sách PC đã ghép.
#include "gw.h"
#include "consts.h"
#include "https.h"
#include <ETH.h>
#include <NetworkUdp.h>
#include <esp_random.h>

namespace {
const char* const kProtocols[] = BOARD_PROTOCOLS;
HttpServer s_https(API_PORT, true);
HttpServer s_http(STATUS_PORT, false);
NetworkUDP s_udp;
uint32_t s_windowUntil = 0;
bool s_windowRemote = false;   // cửa sổ đang mở do chủ trạm bấm trên webapp
struct Session { String token; uint32_t last = 0; String pk; };
std::vector<Session> s_sessions;
struct Nonce { String v; uint32_t at = 0; };
std::vector<Nonce> s_nonces;
int s_fails = 0; uint32_t s_failStart = 0;
bool s_started = false;
uint32_t s_restartAt = 0;   // đổi IP: trả lời xong mới khởi động lại

// yêu cầu/trả lời đang xử lý (một kết nối mỗi lúc)
const HttpRequest* q_ = nullptr;
HttpResponse* r_ = nullptr;

void send(int status, const String& json) { if (r_) { r_->json(status, json); } }   // r_/q_: KHÔNG sở hữu, chỉ hợp lệ trong dispatch
void ok() { send(200, String("{\"Ok\":true,\"Running\":") + (g_running ? "true" : "false") + "}"); }
void err(const String& e, int status = 400) {
  JsonDocument d; d["Ok"] = false; d["Err"] = e; d["Running"] = g_running;
  String s; serializeJson(d, s); send(status, s);
}
bool body(JsonDocument& d) { if (!q_ || deserializeJson(d, q_->body)) { err("bad_json"); return false; } return true; }
bool windowOpen() { return static_cast<int32_t>(s_windowUntil - millis()) > 0; }
volatile bool s_usb = false;   // yêu cầu đang xử lý đến từ CÁP USB (serialcfg.cpp → apiUsb): có cáp = có mặt tại board, như nhấn BOOT
/// Cửa sổ mở TẠI BOARD (nhấn BOOT / board chưa có chủ lúc cấp điện), không phải chủ trạm mở từ webapp. Chỉ loại này được ghép PC admin / đổi tài khoản.
/// Yêu cầu qua cáp USB cũng tính là tại board (cắm được cáp = có quyền vật lý).
bool windowAtBoard() { return s_usb || (windowOpen() && !s_windowRemote); }
String hex(const uint8_t* p, size_t n) { return hexStr(p, n, true); }

String s_sessionPk;   // khoá PC của phiên đang xử lý (authed() đặt)
String s_rpcAdm;      // yêu cầu đang xử lý đến từ xa (rpc có chữ ký server, cloud.cpp đã kiểm): tên máy GatewayAdmin; "" = LAN
bool tokenOk(const String& a) {
  if (!a.startsWith("Bearer ")) { return false; }
  String t = a.substring(7); t.trim();
  const uint32_t now = millis();
  for (auto it = s_sessions.begin(); it != s_sessions.end();) {
    if (now - it->last > kSessionIdleMs) { it = s_sessions.erase(it); continue; }
    if (it->token.length() == t.length() && it->token == t) { it->last = now; s_sessionPk = it->pk; return true; }
    ++it;
  }
  return false;
}
bool authed() { return s_usb || s_rpcAdm.length() || tokenOk(q_->auth); }

// ---------------------------------------------------------------- PC quản trị (NVS "admins"): [{Pk,Name,How,Active,Waited}]
// Quy tắc (như chuyển chủ gateway trên server): board chưa có PC quản trị → ghép là dùng ngay (cài mới / vừa reset).
// Đã có PC quản trị → PC mới ghép bằng BOOT ở trạng thái CHỜ: PC quản trị cũ đồng ý (ngay) hoặc từ chối; không ai từ chối thì
// tự kích hoạt sau 24 giờ board có điện (Waited, cộng dồn qua các lần khởi động). Chủ board xác nhận bằng webapp → kích hoạt ngay.
/// Danh sách PC quản trị (NVS "admins") vào d — tham số ra, không trả JsonDocument theo giá trị (Clang Static Analyzer: StackAddressEscape).
void loadAdmins(JsonDocument& d) { d.clear(); if (deserializeJson(d, secretGet("admins")) || !d.is<JsonArray>()) { d.to<JsonArray>(); } }
void saveAdmins(const JsonDocument& d) { String s; serializeJson(d, s); secretSet("admins", s); }
int activeAdmins() { int n = 0; JsonDocument d; loadAdmins(d); for (const JsonObject a : d.as<JsonArray>()) { if (a["Active"] | true) { n++; } } return n; }
String adminId(const String& pk) { return sha256Hex(reinterpret_cast<const uint8_t*>(pk.c_str()), pk.length()).substring(0, 12); }

/// Trạng thái PC theo khoá: 0 = chưa ghép, 1 = đang chờ, 2 = đang dùng. Chờ đủ 24 giờ → tự chuyển sang dùng (lưu lại).
int adminState(const String& pk, uint32_t* remainMin = nullptr) {
  JsonDocument d; loadAdmins(d);
  for (const JsonObject a : d.as<JsonArray>()) {
    if (pk != (a["Pk"] | "")) { continue; }
    if (a["Active"] | true) { return 2; }
    const uint32_t waited = a["Waited"] | 0u;
    if (waited >= PAIR_WAIT_MS) { a["Active"] = true; saveAdmins(d); logf("PC \"%s\" chờ đủ 24 giờ không ai từ chối — đã kích hoạt", reinterpret_cast<const char*>(a["Name"] | "")); return 2; }
    if (remainMin) { *remainMin = (PAIR_WAIT_MS - waited) / 60000 + 1; }
    return 1;
  }
  return 0;
}

void addAdmin(const String& pk, const String& name, const char* how, bool active) {
  JsonDocument d; loadAdmins(d); const JsonArray arr = d.as<JsonArray>();
  for (size_t i = 0; i < arr.size(); i++) { if (pk == (arr[i]["Pk"] | "")) { arr.remove(i); break; } }
  while (arr.size() >= kMaxAdmins) { arr.remove(0);   // đầy: bỏ PC ghép lâu nhất
  }
  const JsonObject a = arr.add<JsonObject>(); a["Pk"] = pk; a["Name"] = name; a["How"] = how; a["Active"] = active; a["Waited"] = 0;
  saveAdmins(d);
  logf(active ? "Đã ghép PC quản trị \"%s\" (%s) — từ nay vào thẳng" : "PC \"%s\" (%s) xin ghép — chờ PC quản trị cũ đồng ý/từ chối, hoặc tự kích hoạt sau 24 giờ", name.c_str(), how);
  evLog(active ? "pc_paired" : "pc_pair_request", String(active ? "Đã ghép PC quản trị mới \"" : "PC lạ \"") + name + "\" (" + how + ")" + (active ? "" : " xin ghép quản trị"), true);
  if (!active) { ioBeep(150); }
}

/// Cộng thời gian chờ cho PC đang chờ (gọi trong apiLoop). Ghi NVS mỗi 10 phút để không mòn flash; mất điện thì mất tối đa 10 phút đếm.
uint32_t s_pendLast = 0, s_pendUnsaved = 0;   // chỉ thread lan (apiLoop)
void tickPending() {
  uint32_t& last = s_pendLast; uint32_t& unsaved = s_pendUnsaved;
  if (!last) { last = millis() | 1u; }
  const uint32_t now = millis(); const uint32_t dt = now - last;
  if (dt < 1000) { return; }
  last = now; unsaved += dt;
  if (unsaved < (PAIR_WAIT_MS < 3600000UL ? 1000UL : 600000UL)) { return;   // bản giả lập rút ngắn 24 giờ: ghi mỗi giây
  }
  const uint32_t add = unsaved;
  const bool saved = actRun("ghép PC: cộng giờ chờ", [add] {   // danh sách PC quản trị: đọc-sửa-ghi trên main (handler đăng nhập/duyệt cũng sửa nó)
    JsonDocument d; loadAdmins(d); bool any = false;
    for (const JsonObject a : d.as<JsonArray>()) { if (!(a["Active"] | true)) { a["Waited"] = static_cast<uint32_t>(a["Waited"] | 0u) + add; any = true; } }
    if (any) { saveAdmins(d); }
  });
  if (saved) { unsaved = 0; }   // main bận: giữ phần chưa cộng, lần sau cộng tiếp (không mất giờ chờ)
}

// ---------------------------------------------------------------- handlers
void hChallenge() {
  uint8_t r[16]; esp_fill_random(r, sizeof r);
  const uint32_t now = millis();
  for (auto it = s_nonces.begin(); it != s_nonces.end();) { if (now - it->at > kNonceTtlMs) { it = s_nonces.erase(it); } else { ++it; } }
  if (s_nonces.size() >= 8) { s_nonces.erase(s_nonces.begin()); }
  s_nonces.push_back({hex(r, sizeof r), now});
  JsonDocument d; d["Nonce"] = s_nonces.back().v; d["Hw"] = idHw(); d["Window"] = windowAtBoard();
  String s; serializeJson(d, s); send(200, s);
}

void hLogin() {
  uint32_t now = millis();
  if (s_fails >= kLoginMaxFails && now - s_failStart < kLoginFailWinMs) { err("too_many_attempts", 429); return; }
  const auto fail = [&](const char* e, int code) {
    if (now - s_failStart >= kLoginFailWinMs) { s_fails = 0; s_failStart = now; }
    if (++s_fails == kLoginMaxFails) { evLog("login_fail", "Đăng nhập quản trị sai 5 lần trong 1 phút từ " + q_->ip.toString() + " — tạm khoá 60 giây", true); }
    err(e, code);
  };
  JsonDocument d; if (!body(d)) { return; }
  const String pk = d["Pubkey"] | ""; const String nonce = d["Nonce"] | ""; const String sig = d["Sig"] | ""; const String name = d["Name"] | ""; const String web = d["WebToken"] | "";
  bool fresh = false;
  for (auto it = s_nonces.begin(); it != s_nonces.end(); ++it) { if (it->v == nonce && now - it->at <= kNonceTtlMs) { s_nonces.erase(it); fresh = true; break; } }
  if (!fresh) { fail("bad_nonce", 401); return; }   // thử thách dùng một lần: chặn phát lại
  if (!verifySig(pk, "admin-login|" + idHw() + "|" + nonce, sig)) { fail("bad_signature", 401); return; }
  uint32_t remain = 0;
  int st = adminState(pk, &remain);
  bool newly = false;
  String why;
  if (st != 2 && web.length() && cloudOwnsBoard(web, why)) { addAdmin(pk, name, "webapp", true); newly = true; st = 2; }   // chủ board xác nhận: dùng ngay
  // Người cầm board được tin (mô hình: chỉ chống tấn công từ internet): nhấn BOOT (hoặc board mới chưa có PC) → PC này dùng NGAY,
  // không cần gì từ PC cũ (bán/chuyển board). Board ĐANG CÓ CHỦ (PC quản trị khác) → PC lạ = người mới: phải đồng ý XOÁ dữ liệu chủ cũ
  // (Wipe=true; thiếu → wipe_required để GatewayApp hỏi trước) — không lộ cấu hình/nhật ký/chương trình của chủ cũ. Giữ mạng + khoá danh tính.
  bool wiped = false;
  if (st != 2 && windowAtBoard()) {
    if (activeAdmins() > 0) {
      if (!(d["Wipe"] | false)) { err("wipe_required", 409); return; }
      storeWipeOwner(); wiped = true;
      evLog("owner_wiped", "PC lạ \"" + name + "\" ghép bằng nút BOOT: đã xoá dữ liệu chủ cũ", false);
      s_restartAt = millis() + kRestartReplyMs;   // trả lời xong mới khởi động lại (RAM còn trạng thái của chủ cũ)
    }
    addAdmin(pk, name, "BOOT", true); newly = true; st = 2;
  }
  if (st == 0) { err(web.length() ? (why.length() ? why : String("not_owner")) : String("not_paired"), 403); return; }
  if (st == 1) {   // đang chờ: PC quản trị cũ đồng ý, chủ board xác nhận webapp, hoặc hết 24 giờ
    JsonDocument o; o["Ok"] = false; o["Err"] = "pair_pending"; o["RemainMin"] = remain; o["Running"] = g_running;
    String s; serializeJson(o, s); send(403, s); return;
  }
  uint8_t r[16]; esp_fill_random(r, sizeof r);
  if (s_sessions.size() >= 4) { s_sessions.erase(s_sessions.begin());   // tối đa 4 phiên
  }
  s_sessions.push_back({hex(r, sizeof r), now, pk});
  logf("Admin \"%s\" đăng nhập từ %s (HTTPS)", name.c_str(), q_->ip.toString().c_str());
  evLog("pc_login", "PC quản trị \"" + name + "\" đăng nhập từ " + q_->ip.toString());
  JsonDocument o; o["Ok"] = true; o["Token"] = s_sessions.back().token; o["Paired"] = newly; if (wiped) { o["Wiped"] = true; }
  String s; serializeJson(o, s); send(200, s);
}

void hAdmins() {
  JsonDocument d, o; loadAdmins(d); const JsonArray out = o.to<JsonArray>();
  for (const JsonObject a : d.as<JsonArray>()) {
    const String pk = a["Pk"] | ""; const bool act = a["Active"] | true; const uint32_t w = a["Waited"] | 0u;
    const JsonObject x = out.add<JsonObject>();
    x["Id"] = adminId(pk); x["Name"] = a["Name"] | ""; x["How"] = a["How"] | ""; x["Active"] = act;
    x["RemainMin"] = act ? 0u : (w >= PAIR_WAIT_MS ? 0u : (PAIR_WAIT_MS - w) / 60000 + 1); x["Self"] = pk == s_sessionPk;
  }
  String s; serializeJson(o, s); send(200, s);
}

/// PC quản trị đang dùng: đồng ý (kích hoạt ngay) / từ chối PC đang chờ, hoặc gỡ một PC (không gỡ được PC quản trị cuối cùng).
void hAdminAction() {
  JsonDocument d; if (!body(d)) { return; }
  const String id = d["Id"] | ""; const String action = d["Action"] | "";
  JsonDocument all; loadAdmins(all); const JsonArray arr = all.as<JsonArray>();
  for (size_t i = 0; i < arr.size(); i++) {
    const String pk = arr[i]["Pk"] | "";
    if (adminId(pk) != id) { continue; }
    const String name = arr[i]["Name"] | "";
    if (action == "approve") { arr[i]["Active"] = true; saveAdmins(all); logf("Đã đồng ý PC \"%s\"", name.c_str()); ok(); return; }
    if (action == "reject" || action == "remove") {
      const bool act = arr[i]["Active"] | true;
      if (act && activeAdmins() <= 1) { err("Không gỡ được PC quản trị cuối cùng (giữ BOOT 10 giây để reset board nếu cần)."); return; }
      arr.remove(i); saveAdmins(all);
      for (auto it = s_sessions.begin(); it != s_sessions.end();) { if (it->pk == pk) { it = s_sessions.erase(it); } else { ++it; } }
      logf(action == "reject" ? "Đã từ chối PC \"%s\"" : "Đã gỡ PC \"%s\"", name.c_str()); ok(); return;
    }
    err("bad_request"); return;
  }
  err("không có PC này", 404);
}

void hState() {
  JsonDocument d;
  d["Running"] = g_running; d["Status"] = g_running ? engineStatus() : String("đã dừng");
  d["Mode"] = leaseActive() ? "gateway" : "standalone"; if (leaseActive()) { d["LeaseHolder"] = leaseHolder().toString(); }
  d["Cloud"] = cloudStateName(); d["Rev"] = g_rev; d["Customer"] = true; d["Fingerprint"] = fingerprint();
  d["DoOk"] = ioDoOk(); d["TimeSource"] = timeSource(); d["BootReason"] = bootReason();   // độ tin cậy khi chạy độc lập (GatewayApp chưa hiện, bỏ qua trường lạ)
  d["SafeMode"] = safeMode(); d["BootFails"] = safetyBootFails();
  wdtDiag(d["Diag"].to<JsonObject>());
  engineSensorFaults(d["Diag"]["SensorFaults"].to<JsonArray>());
  ioCtlDiag(d["Diag"]["CtlHeap"].to<JsonObject>());
  sockDiag(d["Diag"]["Sock"].to<JsonObject>());
  cloudDiag(d["Diag"]["Tele"].to<JsonObject>());
  engineDiag(d["Diag"]["Poll"].to<JsonObject>());     // vòng đọc RS485 / Modbus TCP: Heap phải 0 khi ổn định (Soft AUTOSAR — bộ nhớ tĩnh)   // nhịp điều khiển: phải 0 cấp phát heap   // NE43: cảm biến ngoài dải hợp lệ
  actDiag(d["Diag"]["Act"].to<JsonObject>());   // hàng đợi tác vụ: đã chạy / bị huỷ vì chờ quá lâu / lượt chạy và chờ dài nhất   // RAM, stack còn lại, lượt dài nhất từng task (theo dõi rò bộ nhớ / suýt treo; GatewayApp bỏ qua trường lạ)
  engineAges(d["AgeMs"].to<JsonObject>());
  engineValues(d["Values"].to<JsonObject>());
  String s; serializeJson(d, s); send(200, s);
}

void hGetConfig() {
  String s;
  { const Lock l; g_raw["Config"]["CloudPassword"] = ""; serializeJson(g_raw, s); }
  send(200, s);
}

/// Bản tin <base>/config đúng như board sẽ publish lên cloud (chỉ đọc): để GatewayApp xem trước / kiểm thử cặp lệnh ↔ phản hồi (fb).
void hConfigMessage() { send(200, configMessage()); }

/// Một bước nặng của việc lưu / áp cấu hình (1024 field ≈ 220 KB: mỗi bước vài giây) = MỘT tác vụ riêng trên main. Gọi từ thread khác:
/// giữa hai bước main chạy vòng lặp của nó (watchdog, nút BOOT, I/O, kết quả đọc PLC). Đang ở trên main: chạy ngay, báo sống trước mỗi bước.
bool configStep(const char* name, const std::function<void()>& step) {
  return actRun(name, [&] {
    wdtWhere(name); wdtHwFeed();
    const uint32_t t0 = millis();
    step();
    if (millis() - t0 >= kActSlowMs) { logf("%s: %u ms", name, static_cast<unsigned>(millis() - t0)); }
  }, kConfigStepWaitMs);
}

bool applyChange(const char* why) {
  wdtWhere("cấu hình: ghi flash"); wdtHwFeed();
  storeSave();   // ngay trên thread gọi (không phải tác vụ main): ghi flash lâu, tự báo sống theo khối
  const bool ok = configStep("cấu hình: áp dụng", [] { storeApply(); })
    && configStep("cấu hình: khởi động lại vòng đọc", [&] { engineRestart(); cloudRestart(); g_rev++; logf("%s (rev %d)", why, g_rev); });
  if (!ok) { logErr("Main bận quá lâu: cấu hình chưa áp dụng xong (%s)", why); }
  return ok;
}

/// Chạy ở THREAD GỌI (blockingRoute): đọc + kiểm tra JSON lớn không giữ main; phần đổi trạng thái đẩy về main thành từng bước.
void hPutConfig() {
  JsonDocument in(jsonPsram());
  if (!body(in)) { return; }
  const JsonObject c = in["Config"];
  if (c.isNull()) { err("bad_request"); return; }
  if (s_rpcAdm.length()) {
    // GatewayAdmin qua cloud (chủ trạm đã bật "Hỗ trợ từ xa"): sửa được thiết bị/field/chu kỳ… như gateway PC, nhưng GIỮ thông số cloud và
    // danh tính (giống MainForm.Remote.cs fromCloud) — sửa nhầm là cắt luôn kết nối đang dùng, phải ra tủ điện mới cứu được.
    const auto pinned = [](const String& k) { return k.startsWith("Cloud") || k == "Site" || k == "Device" || k == "Mobile" || k == "MqttId" || k == "GatewayQr" || k == "Solution"; };
    std::vector<String> drop;
    for (const JsonPair kv : c) { const String k = kv.key().c_str(); if (pinned(k)) { drop.push_back(k); } }
    for (const auto& k : drop) { c.remove(k);   // không xoá trong lúc duyệt
    }
    JsonDocument cur;
    { const Lock l; cur.set(g_raw["Config"]); }
    for (JsonPair kv : cur.as<JsonObject>()) { const String k = kv.key().c_str(); if (pinned(k)) { c[k] = kv.value(); } }
    c["CloudPassword"] = "";   // để trống = giữ mật khẩu MQTT hiện có
  }
  const String e = storeValidate(c);
  if (e.length()) { err(e); return; }
  const String pw = c["CloudPassword"] | "";
  c["CloudPassword"] = "";
  c.remove("GatewayKey");
  const bool taken = configStep("cấu hình: nhận", [&] {
    if (pw.length()) { setCloudPassword(pw); }   // để trống = giữ mật khẩu hiện có
    const Lock l; g_raw = std::move(in); if (!g_raw["Fields"].is<JsonObject>()) { g_raw["Fields"].to<JsonObject>(); } if (!g_raw["Devices"].is<JsonObject>()) { g_raw["Devices"].to<JsonObject>(); }
  });
  if (!taken || !applyChange("Quản trị viên đã cập nhật cấu hình gateway")) { err("busy"); return; }
  ok();
}

/// CA nội bộ của mạng LAN only (docs/LAN-ONLY.md §5): {"Ca":"-----BEGIN CERTIFICATE-----…"}; rỗng = xoá (về bộ CA công cộng).
/// KHÔNG nằm trong danh sách rpc từ xa (kRemote) và khoá "Cloud*" bị ghim khi sửa từ xa: chỉ đặt tại chỗ (USB / PC admin trong LAN).
void hPutCloudCa() {
  JsonDocument d; if (!body(d)) { return; }
  const String ca = d["Ca"] | "";
  const String e = apiCaCheck(ca);
  if (e.length()) { err(e); return; }
  { const Lock l; if (ca.length()) { g_raw["Config"]["CloudApiCa"] = ca; } else { g_raw["Config"].remove("CloudApiCa"); } }
  storeSave(); storeApply(); g_rev++;
  if (ca.length()) { logf("Đã nạp CA nội bộ cho HTTPS tới server (%u byte)", static_cast<unsigned>(ca.length())); }
  else { logf("Đã xoá CA nội bộ — HTTPS dùng bộ CA công cộng"); }
  ok();
}

void hWrite() {
  JsonDocument d; if (!body(d)) { return; }
  const String child = d["Child"] | ""; const String field = d["Field"] | "";
  if (!child.length() || !field.length() || !d["Value"].is<double>()) { err("bad_request"); return; }
  const String e = engineWrite(child, field, d["Value"].as<double>(), false);
  if (e.length()) { err(e); } else { ok(); }
}

/// Lease chế độ gateway: {Action:"acquire"|"release", TtlSec} — PC đang giữ gia hạn bằng nhịp tim (mỗi vài giây); PC khác bị từ chối (lease_held).
void hLease() {
  JsonDocument d; if (!body(d)) { return; }
  const String action = d["Action"] | "acquire";
  if (action == "release") { if (leaseActive() && leaseHolder() == q_->ip) { leaseRelease(); } }
  else if (action == "acquire") {
    if (leaseActive() && leaseHolder() != q_->ip) { err("lease_held", 409); return; }
    int ttl = d["TtlSec"] | kLeaseTtlDefSec; ttl = ttl < kLeaseTtlMinSec ? kLeaseTtlMinSec : ttl > kLeaseTtlMaxSec ? kLeaseTtlMaxSec : ttl;
    leaseSet(q_->ip, static_cast<uint32_t>(ttl) * 1000);
    // thời gian tối thiểu giữa hai lần đổi trạng thái DO1..DO8 theo cấu hình gateway PC (BoardLease.DoMinMs); không gửi = giữ giá trị cũ
    const JsonArrayConst dm = d["DoMinMs"].as<JsonArrayConst>();
    if (!dm.isNull()) { uint32_t ms[8] = {0}; int i = 0; for (const JsonVariantConst v : dm) { if (i >= 8) { break; } const int32_t x = v | static_cast<int32_t>(0); ms[i++] = static_cast<uint32_t>(constrain(x, INT32_C(0), INT32_C(3600000))); } ioDoMinLease(ms); }
  } else { err("bad_request"); return; }
  JsonDocument o; o["Ok"] = true; o["Running"] = g_running; o["Mode"] = leaseActive() ? "gateway" : "standalone";
  o["TtlMs"] = leaseRemainingMs(); o["Port"] = MBS_PORT;
  String s; serializeJson(o, s); send(200, s);
}

void hRun() {
  JsonDocument d; if (!body(d)) { return; }
  g_running = d["Run"] | true;
  logf(g_running ? "Gateway chạy" : "Gateway tạm dừng (admin)");
  engineRestart();
  ok();
}

void hDevice() {
  JsonDocument d; if (!body(d)) { return; }
  const String child = d["Child"] | ""; const bool en = d["Enabled"] | true;
  if (!child.length()) { err("bad_request"); return; }
  int n = 0;
  { const Lock l; for (const JsonObject p : g_raw["Config"]["Pack"].as<JsonArray>()) { if (child == (p["Child"] | "")) { p["Enabled"] = en; n++; } } }
  if (!n) { err("không có thiết bị này"); return; }
  applyChange(en ? "Thiết bị chạy lại" : "Thiết bị tạm dừng");
  ok();
}

void hCloud() {
  JsonDocument d; if (!body(d)) { return; }
  const String action = d["Action"] | ""; const String api = d["Api"] | ""; const String value = d["Value"] | "";
  if (!action.length()) { err("bad_request"); return; }
  String msg;
  const bool r = cloudAction(action, api, value, msg);
  if (r) { g_rev++; }
  JsonDocument o; o["Ok"] = r; if (!r) { o["Err"] = msg; } o["Msg"] = msg; o["Running"] = g_running;
  String s; serializeJson(o, s); send(200, s);
}

void hGetNetwork() {
  const NetCfg n = netLoad();
  JsonDocument d;
  d["Dhcp"] = n.dhcp; d["Auto"] = n.autoIp; d["Ip"] = n.ip; d["Mask"] = n.mask; d["Gateway"] = n.gw; d["Dns"] = n.dns;
  d["Mac"] = ETH.macAddress(); d["Current"] = netIp().toString(); d["Pref"] = netPref();
  String s; serializeJson(d, s); send(200, s);
}

/// Đổi IP: kiểm tra → lưu NVS → trả lời → khởi động lại sau 1,5 giây (admin nối lại bằng IP mới; PC đã ghép nên không cần BOOT).
void hPutNetwork() {
  JsonDocument d; if (!body(d)) { return; }
  NetCfg n = netLoad();
  n.autoIp = d["Auto"] | false;
  n.dhcp = n.autoIp || (d["Dhcp"] | false);
  if (!n.dhcp) {
    n.ip = String(d["Ip"] | ""); n.mask = String(d["Mask"] | NET_DEFAULT_MASK); n.gw = String(d["Gateway"] | ""); n.dns = String(d["Dns"] | NET_DEFAULT_DNS);
    n.ip.trim(); n.mask.trim(); n.gw.trim(); n.dns.trim();
  }
  const String pref = String(d["Pref"] | "");   // đường ra Internet ưu tiên (tuỳ chọn): auto | wifi | eth
  if (pref.length() && pref != "auto" && pref != "wifi" && pref != "eth") { err("Đường ưu tiên phải là auto, wifi hoặc eth."); return; }
  const String e = netValidate(n);
  if (e.length()) { err(e); return; }
  netSave(n);
  if (pref.length()) { secretSet("net_pref", pref); }
  logf("Admin đổi mạng: %s — khởi động lại", n.dhcp ? "DHCP" : (n.ip + "/" + n.mask + " gw " + n.gw).c_str());
  s_restartAt = millis() + kRestartReplyMs;
  JsonDocument o; o["Ok"] = true; o["Running"] = g_running; o["Msg"] = n.dhcp ? String("Board khởi động lại và xin IP bằng DHCP.") : "Board khởi động lại với IP " + n.ip + ".";
  String s; serializeJson(o, s); send(200, s);
}


/// Cập nhật firmware qua mạng: POST /api/ota, thân = firmware.bin thô, header X-Sha256 = SHA-256 (hex) của file.
/// Chỉ PC admin đã đăng nhập (kênh HTTPS đã ghim khoá). Ghi vào phân vùng OTA kia, kiểm SHA-256 rồi mới đổi phân vùng khởi động và khởi động lại;
/// hỏng giữa chừng (đứt mạng, sai SHA) → bản đang chạy giữ nguyên. Lease/khoá cấu hình không đổi.
void hOta() {
  if (!q_->readBody || !q_->contentLen) { err("bad_request"); return; }   // bản giả lập: ghi ra SIM_DATA/ota-new.bin (sim/include/Update.h)
  // chìa khoá 2 lớp: chữ ký nhà phát triển (X-Fw-Version + X-Fw-Sig ký "fw1|<sha256>|<phiên bản>") + chủ trạm đã duyệt (board có chủ)
  String e;
  if (!otaStart(q_->contentLen, q_->fwVersion, q_->sha256, q_->fwSig, "LAN " + q_->ip.toString(), e)) {
    // từ chối ngay đầu nhưng PC vẫn đang gửi file: đọc bỏ phần còn lại rồi mới trả lời (không thì PC chỉ thấy "đứt kết nối")
    std::vector<uint8_t> sink(2048); size_t left = q_->contentLen; const uint32_t t0 = millis();
    uint32_t lastData = t0;   // đọc bỏ có tiến triển thì tiếp (tối đa 60 s), đứng im 10 s thì thôi
    while (left && millis() - t0 < kOtaDrainMaxMs && millis() - lastData < kOtaUploadStallMs) { const int n = q_->readBody(sink.data(), min(left, sink.size())); if (n < 0) { break; } if (n == 0) { delay(1); continue; } left -= static_cast<size_t>(n); lastData = millis(); wdtFeedSelf(); }
    err(e, e == "ota_not_approved" ? 403 : 400); return;
  }
  std::vector<uint8_t> buf(2048);   // mỗi lần nhận firmware (heap — không giữ 2 KB RAM tĩnh suốt đời)
  size_t got = 0; uint32_t lastData = millis();
  while (got < q_->contentLen) {
    const int n = q_->readBody(buf.data(), buf.size());
    if (n < 0) { break; }
    if (n == 0) { if (millis() - lastData > kOtaUploadStallMs) { break; } delay(1); continue; }   // đứng im 10 s = đứt (dưới hạn watchdog 15 s của task lan)
    wdtFeedSelf();   // có dữ liệu = có tiến triển
    lastData = millis();
    if (!otaWrite(buf.data(), static_cast<size_t>(n), e)) { err(e); return; }
    got += static_cast<size_t>(n);
  }
  if (got != q_->contentLen) { otaAbort(); logf("OTA: đứt giữa chừng (%u/%u)", static_cast<unsigned>(got), static_cast<unsigned>(q_->contentLen)); err("ota_incomplete"); return; }
  if (!otaFinish(e)) { err(e); return; }
  JsonDocument o; o["Ok"] = true; o["Running"] = g_running; o["Msg"] = "Đã nạp firmware, board khởi động lại (tự quay về bản cũ nếu bản mới không chạy ổn).";
  String s; serializeJson(o, s); send(200, s);
}

/// Wi-Fi: quét mạng, xem trạng thái, nối (mật khẩu chỉ đi vào, không bao giờ trả ra).
void hWifiScan() { send(200, wifiScanJson()); }
void hWifiGet() { send(200, wifiStatusJson()); }
void hWifiPut() {
  JsonDocument d; if (!body(d)) { return; }
  const String ssid = d["Ssid"] | ""; const String pass = d["Password"] | ""; String e;
  if (!wifiConnect(ssid, pass, e)) { err(e); return; }
  JsonDocument o; deserializeJson(o, wifiStatusJson()); o["Ok"] = true; o["Running"] = g_running;
  String s; serializeJson(o, s); send(200, s);
}

/// Trang trạng thái (cổng 80 và 443) — không lộ bí mật: để kỹ thuật viên kiểm tra nhanh bằng trình duyệt.
void hRoot() {
  String h = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Gateway Waveshare</title>"
             "<body style='font-family:sans-serif;max-width:560px;margin:24px auto;padding:0 16px'><h2>Gateway Waveshare</h2><table>";
  const auto row = [&](const char* k, const String& v) { h += "<tr><td style='color:#666;padding-right:16px'>"; h += k; h += "</td><td>" + v + "</td></tr>"; };
  if (g_locked) { row("⚠ TRẠNG THÁI", "<b style='color:#c00'>THIẾT BỊ BỊ KHOÁ</b> — đã báo mất. Liên hệ nhà cung cấp."); }
  row("Thiết bị", g_cfg.site + "/" + g_cfg.device);
  row("Trạng thái", g_running ? engineStatus() : String("đã dừng"));
  row("Cloud", cloudStateName());
  row("Số field", String(g_cfg.pack.size()));
  { const NetCfg n = netLoad(); row("Mạng", n.dhcp ? String(n.autoIp ? "Tự động" : "DHCP") + " — đang dùng " + netIp().toString() : "IP tĩnh " + n.ip + " / " + n.mask + ", gateway " + n.gw); }
  row("MAC", ETH.macAddress());
  row("Mã phần cứng", idHw() + " (dấu nhận dạng khi GatewayApp kết nối)");
  { const int act = activeAdmins(); JsonDocument ad; loadAdmins(ad); const int all = static_cast<int>(ad.as<JsonArray>().size()); row("PC quản trị", String(act) + " đang dùng" + (all > act ? ", " + String(all - act) + " đang chờ" : String(""))); }
  row("Phiên bản", FW_VERSION);
  row("Ghép PC mới", windowAtBoard() ? "đang mở (GatewayApp → \"Kết nối Waveshare\")" : "nhấn nút BOOT trên board để mở 10 phút, hoặc đăng nhập webapp trong GatewayApp");
  h += "</table><p style='color:#666'>Cài đặt bằng GatewayApp (HTTPS cổng " + String(API_PORT) + ").</p>";
  if (mobileEnabled() && !g_locked) {
    const String u = "https://" + netIp().toString() + (API_PORT == 443 ? String("") : ":" + String(API_PORT)) + "/m";
    h += "<p><a href='" + u + "' style='display:inline-block;padding:14px 20px;background:#0a7;color:#fff;border-radius:10px;text-decoration:none;font-size:18px'>📱 Cài đặt bằng điện thoại</a></p>"
         "<p style='color:#666;font-size:14px'>Trình duyệt sẽ báo \"kết nối không riêng tư\" (chứng chỉ của board tự ký) → bấm <b>Nâng cao → Tiếp tục</b>. Cần nhấn nút BOOT trên board để đăng nhập.</p>";
  }
  r_->html(h);
}

/// Logic khi mất mạng (offline.cpp): GET = chính sách + trạng thái chạy; PUT {Rev,TzMin,Do:[…]} (Rev khác = người khác vừa sửa → 409);
/// POST /api/offline/test {Sec} = thử mất mạng (0 = dừng).
void hOfflineGet() { JsonDocument d; offlineGet(d); d["Ok"] = true; String s; serializeJson(d, s); send(200, s); }
void hOfflinePut() {
  JsonDocument d; if (!body(d)) { return; }
  uint32_t rev = 0;
  const String e = offlinePut(d.as<JsonObjectConst>(), rev, s_rpcAdm.length() ? "từ xa: " + s_rpcAdm : String("LAN"));
  if (e == "rev_conflict") { err(e, 409); return; }
  if (e.length()) { err(e); return; }
  JsonDocument o; o["Ok"] = true; o["Rev"] = rev; o["Running"] = g_running; String s; serializeJson(o, s); send(200, s);
}
/// Script logic (script.cpp): GET = script + trạng thái + nhật ký + giới hạn thiết bị; PUT {Rev, Src, Name, Id, Ver} (Src "" = gỡ).
void hScriptGet() { JsonDocument d; scriptGet(d); d["Ok"] = true; String s; serializeJson(d, s); send(200, s); }
void hScriptPut() {
  JsonDocument d; if (!body(d)) { return; }
  uint32_t rev = 0;
  const String e = scriptPut(d.as<JsonObjectConst>(), rev, s_rpcAdm.length() ? "từ xa: " + s_rpcAdm : String("LAN"));
  if (e == "rev_conflict") { err(e, 409); return; }
  if (e.length()) { err(e); return; }
  JsonDocument o; o["Ok"] = true; o["Rev"] = rev; String s; serializeJson(o, s); send(200, s);
}
void hOfflineTest() {
  JsonDocument d; if (!body(d)) { return; }
  const int32_t sec = d["Sec"] | static_cast<int32_t>(0);
  if (sec < 0 || sec > 3600) { err("bad_request"); return; }
  offlineTest(static_cast<uint32_t>(sec));
  ok();
}

/// Nhật ký sự kiện (cập nhật, duyệt, quay về bản cũ, ghép/đăng nhập PC…) — 100 dòng mới nhất; trạng thái cập nhật firmware.
void hErrors() { send(200, "{\"Ok\":true,\"Errors\":" + errRecent(kErrorsReturned) + "}"); }   // nhật ký lỗi nghiêm trọng (errlog.cpp)
void hEvents() { send(200, "{\"Ok\":true,\"Events\":" + evRecent(kEventsReturned) + "}"); }
void hOtaState() { send(200, otaStatusJson()); }
/// Board là slave của gateway PC (không tự lên cloud): gateway PC chuyển tiếp lệnh "cho phép cập nhật" do SERVER ký (xem ota.cpp).
void hOtaNonce() { JsonDocument o; o["Nonce"] = otaNonce(); o["CloudId"] = g_cfg.mqttId; String s; serializeJson(o, s); send(200, s); }
void hOtaAllow() {
  JsonDocument d; if (!body(d)) { return; }
  String e;
  if (!otaAllowRelay(String(d["Packet"] | ""), "gateway LAN " + q_->ip.toString(), e)) { err(e, e == "bad_sig" ? 403 : 400); return; }
  send(200, otaStatusJson());
}

/// Giờ của board (quản lý giờ khi offline — rtc.cpp): nguồn giờ, RTC, độ lệch, lần đặt gần nhất.
void hTimeGet() { send(200, rtcStatusJson()); }
/// PC quản trị đặt giờ theo đồng hồ PC: {Ms: UTC ms, Force?}. Đã có giờ server thì cần Force (409 time_from_server).
void hTimePut() {
  JsonDocument d; if (!body(d)) { return; }
  const int64_t ms = d["Ms"] | static_cast<int64_t>(0);
  String name;
  { JsonDocument a; loadAdmins(a); for (const JsonObject x : a.as<JsonArray>()) { if (String(x["Pk"] | "") == s_sessionPk) { name = x["Name"] | ""; break; } } }
  const String by = "PC " + (name.length() ? "\"" + name + "\"" : String("quản trị")) + " (" + q_->ip.toString() + ")";
  String e;
  if (!rtcSetFromPc(ms, by, d["Force"] | false, e)) { err(e, e == "time_from_server" ? 409 : 400); return; }
  send(200, rtcStatusJson());
}

/// Trang cài đặt điện thoại (mobile.cpp): GET = đang bật?; PUT {Enabled} — PC quản trị (hoặc GatewayAdmin từ xa) bật lại sau khi KTV đã "Hoàn tất lắp đặt".
void hMobileGet() { send(200, String("{\"Ok\":true,\"Enabled\":") + (mobileEnabled() ? "true" : "false") + "}"); }
void hMobilePut() {
  JsonDocument d; if (!body(d)) { return; }
  if (!d["Enabled"].is<bool>()) { err("bad_request"); return; }
  mobileSetEnabled(d["Enabled"].as<bool>(), s_rpcAdm.length() ? "từ xa: " + s_rpcAdm : "PC quản trị " + q_->ip.toString());
  hMobileGet();
}

struct Route { const char* method; const char* path; void (*fn)(); bool auth; };
const Route kRoutes[] = {
  {"GET", "/", hRoot, false},
  {"GET", "/api/challenge", hChallenge, false}, {"POST", "/api/login", hLogin, false},
  {"GET", "/api/state", hState, true}, {"GET", "/api/config", hGetConfig, true}, {"GET", "/api/config-message", hConfigMessage, true}, {"PUT", "/api/config", hPutConfig, true}, {"PUT", "/api/cloud-ca", hPutCloudCa, true},
  {"POST", "/api/write", hWrite, true}, {"POST", "/api/lease", hLease, true}, {"POST", "/api/run", hRun, true}, {"POST", "/api/device", hDevice, true},
  {"POST", "/api/cloud", hCloud, true}, {"GET", "/api/admins", hAdmins, true}, {"POST", "/api/admins", hAdminAction, true}, {"GET", "/api/network", hGetNetwork, true}, {"PUT", "/api/network", hPutNetwork, true}, {"POST", "/api/ota", hOta, true},
  {"GET", "/api/events", hEvents, true}, {"GET", "/api/errors", hErrors, true}, {"GET", "/api/ota", hOtaState, true}, {"GET", "/api/ota/nonce", hOtaNonce, true}, {"POST", "/api/ota/allow", hOtaAllow, true},
  {"GET", "/api/offline", hOfflineGet, true}, {"PUT", "/api/offline", hOfflinePut, true}, {"POST", "/api/offline/test", hOfflineTest, true},
  {"GET", "/api/script", hScriptGet, true}, {"PUT", "/api/script", hScriptPut, true},
  {"GET", "/api/wifi/scan", hWifiScan, true}, {"GET", "/api/wifi", hWifiGet, true}, {"PUT", "/api/wifi", hWifiPut, true},
  {"GET", "/api/time", hTimeGet, true}, {"PUT", "/api/time", hTimePut, true},
  {"GET", "/api/mobile", hMobileGet, true}, {"PUT", "/api/mobile", hMobilePut, true},
};

// Một yêu cầu mỗi lúc: route dùng biến chung (q_, r_, s_rpcAdm, phiên KTV…). Task "lan" (HTTPS/HTTP) và task "cloud" (cài đặt từ xa qua
// MQTT rpc) cùng vào đây → khoá; chờ có hạn (báo sống) rồi trả 503 "busy" — không task nào treo theo yêu cầu dài của task kia.
SemaphoreHandle_t s_apiMx = xSemaphoreCreateRecursiveMutex();
bool apiTake() {
  const uint32_t t0 = millis();
  for (;;) {
    if (xSemaphoreTakeRecursive(s_apiMx, pdMS_TO_TICKS(500)) == pdTRUE) { return true; }
    wdtFeedSelf();
    if (millis() - t0 >= kApiWaitMs) { return false; }
  }
}

/// Route phải CHỜ I/O lâu → chạy ở thread gọi (lan / cloud); phần đổi trạng thái bên trong tự đẩy về main (engineWrite, áp kit…).
/// Mọi route khác (xem/sửa cấu hình, DO, chương trình logic, mạng, PC quản trị…) chạy TRỌN trên main qua hàng đợi tác vụ.
bool blockingRoute(const HttpRequest& q) {
  static const char* const kBlocking[][2] = {
    {"POST", "/api/ota"},                                   // nhận firmware (phút)
    {"PUT", "/api/config"},                                 // đọc + kiểm tra JSON lớn; áp dụng đẩy về main từng bước (hPutConfig)
    {"GET", "/api/wifi/scan"}, {"PUT", "/api/wifi"},        // quét ~4 s / nối thử ≤ 12 s
    {"POST", "/api/cloud"},                                 // đăng ký / enroll qua HTTPS
    {"POST", "/api/write"},                                 // ghi field RS485/TCP (chờ thiết bị)
    {"POST", "/api/m/catalog"}, {"POST", "/api/m/account/start"}, {"POST", "/api/m/account/poll"}, {"POST", "/api/m/account/login"},   // HTTPS tới server
    {"GET", "/api/m/wifi/scan"}, {"PUT", "/api/m/wifi"},   // quét ~4 s / nối thử ≤ 12 s
    {"POST", "/api/m/probe"}, {"POST", "/api/m/write"},     // đọc / ghi thử RS485
    {"POST", "/sim/rpc"},                                   // bản giả lập: như gói rpc (tự chọn main / thread như apiRpc)
  };
  for (auto& b : kBlocking) { if (q.method == b[0] && q.path == b[1]) { return true; } }
  if (q.method == "POST" && q.path == "/api/login" && q.body.indexOf("WebToken") >= 0) { return true;   // hỏi server chủ board (HTTPS)
  }
  return false;
}

void dispatchRaw(const HttpRequest& q, HttpResponse& r);
/// Một yêu cầu (LAN hoặc cài đặt từ xa): giữ khoá API (một yêu cầu mỗi lúc — biến q_/r_ chung), rồi chạy trên main hoặc ở thread gọi.
/// Main KHÔNG BAO GIỜ lấy khoá API: thread gọi giữ nó và chờ main chạy xong.
void runRequest(const HttpRequest& q, HttpResponse& r) {   // NOLINT(misc-no-recursion): vòng gọi chỉ có ở bản giả lập (/sim/rpc), sâu đúng 1 tầng
  if (blockingRoute(q)) { dispatchRaw(q, r);
  } else if (!actRun("yêu cầu API", [&] { dispatchRaw(q, r); })) { r.json(503, "{\"Ok\":false,\"Err\":\"busy\"}"); }
  q_ = nullptr; r_ = nullptr;
}
void dispatch(const HttpRequest& q, HttpResponse& r) {
  if (!apiTake()) { r.json(503, "{\"Ok\":false,\"Err\":\"busy\"}"); return; }
  runRequest(q, r);
  xSemaphoreGiveRecursive(s_apiMx);
}

void dispatchRaw(const HttpRequest& q, HttpResponse& r) {   // NOLINT(misc-no-recursion): xem runRequest
  q_ = &q; r_ = &r;
  if (g_locked && q.path != "/") {   // báo mất trộm: không cho ai đăng nhập / cài đặt (kể cả PC đã ghép)
    JsonDocument d; d["Ok"] = false; d["Err"] = "device_locked"; d["Reason"] = g_lockReason;
    String s; serializeJson(d, s); send(423, s); return;
  }
#ifdef GW_SIM
  // CHỈ bản giả lập (tools/mobile_setup_test.py): gọi apiRpc như gói rpc server đã ký (bỏ qua MQTT + chữ ký) để thử luật phía board
  // flawfinder: ignore — CHỈ bản giả lập (GW_SIM) — cấu hình thử nghiệm, không có trên board
  if (q.path == "/sim/rpc" && getenv("SIM_RPC_TEST")) {   // NOLINT(concurrency-mt-unsafe): chỉ bản giả lập (GW_SIM), không biên dịch vào board
    JsonDocument d; deserializeJson(d, q.body);
    String resp; const int st = apiRpc(d["m"] | "GET", d["p"] | "", d["b"] | "", d["adm"] | "", d["appr"] | "", resp);
    r.json(st, resp); return;
  }
  // thay cho lệnh {sys:"setup_begin"} server ký (chủ trạm mở cài đặt từ webapp)
  // flawfinder: ignore — chỉ xét biến có đặt hay không, chỉ có ở bản giả lập
  if (q.path == "/sim/remote-open" && getenv("SIM_RPC_TEST")) { r.json(apiOpenWindowRemote(SETUP_WINDOW_MS) ? 200 : 423, "{}"); return; }   // NOLINT(concurrency-mt-unsafe): chỉ bản giả lập
#endif
  if (mobileHandle(q, r)) { return;   // trang cài đặt điện thoại /m + /api/m/* (tự kiểm HTTPS, phiên KTV/PC, đã tắt hay chưa)
  }
  if (!q.tls && q.path != "/") {   // cổng 80: chỉ trang trạng thái, không nhận lệnh cấu hình qua kênh không mã hoá
    JsonDocument d; d["Ok"] = false; d["Err"] = "use_https"; d["Port"] = API_PORT;
    String s; serializeJson(d, s); send(403, s); return;
  }
  for (auto& rt : kRoutes) {
    if (q.path != rt.path || q.method != rt.method) { continue; }
    if (rt.auth && !authed()) { err("unauthorized", 401); return; }
    rt.fn(); return;
  }
  err("not_found", 404);
}

bool udpLoop() {
  const int n = s_udp.parsePacket();
  if (n <= 0) { return false; }
  // flawfinder: ignore — bộ đệm cố định, chỉ ghi qua snprintf(…, sizeof) hoặc read(…, sizeof − 1)
  char buf[32] = {0};
  const int len = s_udp.read(buf, sizeof buf - 1);
  if (len != 15 || strncmp(buf, "PLCIOT-DISCOVER", 15) != 0) { return true; }
  const IPAddress to = s_udp.remoteIP(); const uint16_t port = s_udp.remotePort();
  JsonDocument d;
  d["Kind"] = "mcu"; d["Name"] = g_cfg.mqttId.length() ? g_cfg.site + "/" + g_cfg.device : g_cfg.device;
  d["Hw"] = idHw(); d["Port"] = API_PORT; d["Tls"] = true; d["Version"] = FW_VERSION; if (g_locked) { d["Locked"] = true; }
  d["Ip"] = netIpFor(to).toString(); d["Mask"] = netMaskFor(to); d["Mac"] = ETH.macAddress();
  { const JsonArray pr = d["Protocols"].to<JsonArray>(); for (const char* p : kProtocols) { pr.add(p); } }
  String s; serializeJson(d, s);
  // trả lời cả unicast lẫn broadcast (như công cụ cấu hình của Waveshare): máy admin KHÁC mạng con vẫn thấy board để đổi IP
  s_udp.beginPacket(to, port); s_udp.print(s); s_udp.endPacket();
  s_udp.beginPacket(IPAddress(255, 255, 255, 255), port); s_udp.print(s); s_udp.endPacket();
  return true;
}
}  // namespace

void apiCloseWindow() { if (windowOpen()) { logf("Đóng cửa sổ cài đặt tại chỗ"); } s_windowUntil = 0; }

/// Chủ trạm mở cài đặt tại chỗ từ webapp. Đang có cửa sổ mở tại board thì giữ nguyên (không hạ quyền người đang đứng cạnh).
bool apiOpenWindowRemote(uint32_t ms) {
  if (g_locked) { return false; }
  if (windowAtBoard()) { return true; }
  s_windowRemote = true;
  s_windowUntil = millis() + ms;
  logf("Chủ trạm mở cài đặt tại chỗ %u giây từ webapp", static_cast<unsigned>(ms / 1000));
  return true;
}

void apiOpenWindow(uint32_t ms) {
  if (g_locked) { logf("Thiết bị bị khoá — nút BOOT không mở ghép PC"); return; }
  s_windowRemote = false;
  s_windowUntil = millis() + ms;
  logf("Mở ghép PC admin %u giây — GatewayApp → \"Kết nối Waveshare\" (HTTPS %s:%d, mã phần cứng %s)",
       static_cast<unsigned>(ms / 1000), netIp().toString().c_str(), API_PORT, idHw().c_str());
}

void apiForgetAdmins() { secretSet("admins", "[]"); }

int apiRpc(const String& method, const String& path, const String& body, const String& adm, const String& appr, String& resp) {   // NOLINT(misc-no-recursion): xem runRequest
  // Board chỉ mở cho cài đặt từ xa: xem trạng thái/nhật ký + đọc/ghi CHƯƠNG TRÌNH LOGIC. Thử mất mạng (đóng/ngắt DO thật),
  // ghi DO, đổi cấu hình thiết bị/mạng/cloud, OTA, PC quản trị: CHỈ tại chỗ.
  static const char* const kRemote[][2] = {
    {"GET", "/api/state"}, {"GET", "/api/config"}, {"GET", "/api/config-message"},
    {"PUT", "/api/config"},   // cửa sổ cài đặt đầy đủ của GatewayAdmin: hPutConfig giữ nguyên thông số cloud + danh tính khi đi từ xa
    {"GET", "/api/offline"}, {"PUT", "/api/offline"}, {"GET", "/api/script"}, {"PUT", "/api/script"}, {"GET", "/api/events"}, {"GET", "/api/errors"}, {"GET", "/api/ota"},
    {"GET", "/api/mobile"}, {"PUT", "/api/mobile"},   // bật lại trang cài đặt điện thoại cho kỹ thuật viên (GatewayAdmin hỗ trợ từ xa)
    // cài đặt hiện trường cùng lúc với KTV (mobile.cpp tự chặn sửa khi trang đã tắt; ghi thử / DO / hoàn tất chỉ tại chỗ)
    {"GET", "/api/m/state"}, {"POST", "/api/m/catalog"}, {"PUT", "/api/m/port"}, {"POST", "/api/m/device"}, {"POST", "/api/m/remove"},
    {"POST", "/api/m/dio"}, {"POST", "/api/m/probe"}, {"POST", "/api/m/regs"},
  };
  // Debug phần cứng từ xa: chỉ khi server gắn mã "debug" vào phần được ký (chủ trạm đang bật). Không đi qua cổng LAN.
  if (path == "/api/debug") {
    if (method != "POST" || appr != "debug") { resp = "{\"Ok\":false,\"Err\":\"debug_not_enabled\"}"; return 403; }
    if (g_locked) { resp = "{\"Ok\":false,\"Err\":\"device_locked\"}"; return 423; }
    return debugRun(body, resp);
  }
  // Server đẩy cấu hình (thay hỏi HTTPS định kỳ): chỉ rpc do server ký, kèm mã "cfg".
  if (path == "/api/cfgpush") {
    if (method != "POST" || appr != "cfg") { resp = "{\"Ok\":false,\"Err\":\"cfg_not_allowed\"}"; return 403; }
    return cfgPushApply(body, resp);
  }
  bool allowed = false;
  for (auto& r : kRemote) { if (method == r[0] && path == r[1]) { allowed = true; break; } }
  if (!allowed) { resp = "{\"Ok\":false,\"Err\":\"remote_route_blocked\"}"; return 403; }
  // Đổi chương trình logic từ xa: chỉ khi CHỦ TRẠM đã duyệt trên webapp (server gắn mã duyệt "appr" vào phần được ký).
  if (method == "PUT" && (path == "/api/offline" || path == "/api/script") && !appr.length()) { resp = "{\"Ok\":false,\"Err\":\"owner_approval_required\"}"; return 403; }
  HttpRequest q; q.method = method; q.path = path; q.body = body; q.tls = true;
  HttpResponse r;
  if (!apiTake()) { resp = "{\"Ok\":false,\"Err\":\"busy\"}"; return 503; }   // đang có yêu cầu LAN dài (OTA, quét Wi-Fi…)
  s_rpcAdm = (adm.length() ? adm : String("GatewayAdmin")) + (appr.length() ? ", chủ trạm duyệt " + appr : String(""));
  runRequest(q, r);
  s_rpcAdm = "";
  xSemaphoreGiveRecursive(s_apiMx);
  resp = r.body;
  return r.code;
}

/// Cài đặt qua cáp USB (lệnh {"cmd":"api"} ở serialcfg.cpp): chạy MỘT route /api/* như PC admin đã ghép, đầy đủ quyền như tại board
/// (không bị chặn theo danh sách "từ xa", sửa được cả thông số cloud). Trả mã HTTP, resp = thân trả lời (JSON).
int apiUsb(const String& method, const String& path, const String& body, String& resp) {
  if (!path.startsWith("/api/") || path == "/api/ota" || path == "/api/login" || path == "/api/challenge") { resp = "{\"Ok\":false,\"Err\":\"usb_route_blocked\"}"; return 403; }
  HttpRequest q; q.method = method; q.path = path; q.body = body; q.tls = true;
  HttpResponse r;
  if (!apiTake()) { resp = "{\"Ok\":false,\"Err\":\"busy\"}"; return 503; }
  s_usb = true;
  runRequest(q, r);
  s_usb = false;
  xSemaphoreGiveRecursive(s_apiMx);
  resp = r.body;
  return r.code;
}

bool apiTryTake() { return xSemaphoreTakeRecursive(s_apiMx, pdMS_TO_TICKS(0)) == pdTRUE; }
void apiGive() { xSemaphoreGiveRecursive(s_apiMx); }
bool apiStarted() { return s_started; }
bool apiAdminToken(const String& a) { return tokenOk(a); }
String apiRpcCaller() { return s_rpcAdm; }
bool apiWindowOpen() { return windowOpen(); }
bool apiWindowAtBoard() { return windowAtBoard(); }
void apiApplyChange(const char* why) { applyChange(why); }

/// Board CHƯA CÓ CHỦ: chưa gắn tài khoản và chưa ghép PC quản trị (đã khai thiết bị hay chưa không tính).
bool apiUnclaimed() {
  String id; { const Lock l; id = g_cfg.mqttId; }   // đã gắn tài khoản = có mqttId (16 hex) server cấp
  return activeAdmins() == 0 && id.length() != 16 && mobileEnabled();
}

void apiBegin() {
  // Mất điện có lại = chạy BÌNH THƯỜNG: KHÔNG tự mở cửa sổ cài đặt (ghép PC / KTV đăng nhập / Wi-Fi cài đặt) — người lạ rút điện cắm lại
  // không vào được. Chỉ board chưa có chủ mở sẵn 10 phút sau mỗi lần cấp điện; board đã có chủ: nhấn BOOT tại chỗ, hoặc chủ trạm mở từ
  // webapp. Trước đây mọi board chưa ghép PC đều mở — board lắp bằng điện thoại (không có PC) mở lại sau MỖI lần mất điện.
  if (apiUnclaimed()) { logf("Board chưa có chủ: mở cửa sổ cài đặt 10 phút sau khi cấp điện"); apiOpenWindow(SETUP_WINDOW_MS); }
  else { logf("Khởi động bình thường — cài đặt tại chỗ: nhấn BOOT trên board (mở 10 phút)"); }
}

bool apiLoop() {
  if (!s_started) {
    if (!netUp()) { return false;   // chờ có IP (Ethernet hoặc Wi-Fi) mới mở cổng
    }
    s_https.begin(); s_http.begin(); s_udp.begin(DISCOVER_PORT); s_started = true;
    logf("Cài đặt: https://%s:%d (trang trạng thái http://%s/) — tìm thiết bị UDP %d",
         netIp().toString().c_str(), API_PORT, netIp().toString().c_str(), DISCOVER_PORT);
  }
  bool busy = s_https.handle(dispatch);
  busy = s_http.handle(dispatch) || busy;
  busy = udpLoop() || busy;
  tickPending();
  if (s_restartAt && static_cast<int32_t>(millis() - s_restartAt) >= 0) { s_restartAt = 0; sysReboot("đổi mạng / đổi chủ", 0); }   // loop() điều phối: báo cloud → TẮT DO → restart
  return busy;
}
