// Cầu nối cloud — chạy ĐỘC LẬP trên board, cùng logic với gateway C#:
//   CloudBridge.cs  : MQTT qua WSS (ws.cpp; TLS kiểm CA + tên miền — board chỉ dùng kênh này, bản ≤ mcu-0.4.x dùng MQTTS ghim chứng chỉ), LWT "offline" retain, đồng bộ lại status/config khi nối,
//                     telemetry theo TelemetryGate (có người xem / không ai xem / vừa có lệnh), chưa có user thì không gửi data.
//   ScadaHost.cs    : lệnh cloud phải có chữ ký server (CloudCmdKey), chống phát lại (ts ± CmdMaxAgeSec, id đã thấy),
//                     sys:claimed/unclaimed/live, lệnh theo khoá {id,child,key,v}, giới hạn RemoteCmdPerSec, ack lên <base>/ack.
//   MainForm.cs     : đăng ký (register, bằng phiên webapp admin chuyển xuống) / enroll (QR), áp kit, hỏi lại cấu hình server định kỳ.
#include "gw.h"
#include <ETH.h>
#include <NetworkClientSecure.h>
#include <PubSubClient.h>
#include "ws.h"
#include <esp_http_client.h>
#include <esp_crt_bundle.h>
#include <mbedtls/base64.h>
#include <esp_random.h>
#include <sys/time.h>
#include <time.h>
#include <deque>
#ifndef GW_SIM
#include <lwip/sockets.h>
#endif

namespace {
NetworkClientSecure s_tls;
WsClient s_ws(s_tls);            // MQTT qua WebSocket (wss://) — kênh cloud duy nhất
PubSubClient s_mqtt(s_ws);
enum class St : uint8_t { Disabled, Disconnected, Connecting, Connected };
volatile St s_state = St::Disabled;
volatile bool s_restart = false;
volatile bool s_link = false;
volatile bool s_goDownReq = false, s_goDownDone = false;
// chỉ thread cloud dùng
String s_mqttHost;               // tên broker cho PubSubClient (giữ con trỏ)
uint32_t s_lanAt = 0; String s_lan;   // lần kiểm địa chỉ LAN gần nhất
const char* volatile s_goDownSt = "rebooting";            // MQTT đang nối — task khác đọc cờ này, KHÔNG gọi s_mqtt.connected() (nó có thể stop() socket)
// Khoá MQTT/TLS: PubSubClient + NetworkClientSecure không an toàn đa luồng. Task "cloud" giữ khi nối / loop(); task khác (cloudGoingDown,
// cloudPublishFwq) chờ CÓ HẠN rồi bỏ qua — không bao giờ treo theo kết nối cloud đang kẹt. Là khoá TRONG CÙNG: giữ nó thì không lấy khoá khác.
SemaphoreHandle_t s_mqMx = xSemaphoreCreateRecursiveMutex();
struct MqLock {
  bool ok;
  explicit MqLock(uint32_t ms = portMAX_DELAY) : ok(xSemaphoreTakeRecursive(s_mqMx, ms == portMAX_DELAY ? static_cast<TickType_t>(portMAX_DELAY) : pdMS_TO_TICKS(ms)) == pdTRUE) {}
  ~MqLock() { if (ok) { xSemaphoreGiveRecursive(s_mqMx); } }
  MqLock(const MqLock&) = delete; MqLock& operator=(const MqLock&) = delete; MqLock(MqLock&&) = delete; MqLock& operator=(MqLock&&) = delete;
};
// Gói đến: callback của PubSubClient chỉ CHÉP vào hàng (đang giữ khoá MQTT); xử lý (kiểm chữ ký, ghi PLC, cài đặt từ xa, OTA) chạy sau
// khi nhả khoá → xử lý lâu không chặn publish của task khác, và không có vòng khoá MQTT <-> khoá API.
struct InMsg { String topic; std::string payload; };
std::vector<InMsg> s_inbox;
size_t s_inboxBytes = 0;
volatile bool s_wanted = false;   // cloud cần nối (chưa xét có mạng hay không) — wifi.cpp đọc
uint32_t s_nextTry = 0, s_backoff = kMqttBackoffMinMs;
uint32_t s_lastTele = 0, s_expediteUntil = 0, s_liveUntil = 0;
volatile bool s_telePending = false;
String s_lastStatus;
uint32_t s_nextRefresh = 0, s_nextBackfill = 0;
uint32_t s_refreshDueAt = 0, s_lastCmdAt = 0;   // hoãn đồng bộ cấu hình (HTTPS) khi đang có người điều khiển
std::map<String, uint32_t> s_seenIds;   // id lệnh → millis (chặn phát lại)
uint32_t s_rateSec = 0; int s_rateCount = 0;

/// Số ngẫu nhiên đều trong [0, maxMs] (giãn lần nối lại giữa các board).
uint32_t jitterMs(uint32_t maxMs) {
  if (maxMs == 0U) { return 0U; }
  uint32_t r = 0U;
  esp_fill_random(&r, sizeof r);
  return r % (maxMs + 1U);
}
String base() { const Lock l; return "gw/" + g_cfg.mqttId; }   // dưới g_lock: g_cfg bị thay từ task khác (KHÔNG gọi khi đang giữ khoá MQTT)
}  // namespace
/// Logic tại biên vừa đổi đầu ra: gửi telemetry ngay (không chờ chu kỳ gửi chậm khi không ai xem webapp).
void cloudExpedite() { s_expediteUntil = millis() + kExpediteMs; }
namespace {
// thông số kết nối cloud lúc nối gần nhất: cấu hình đổi mà các thông số này giữ nguyên thì KHÔNG nối lại (xem cloudRestart)
String s_connKey;
volatile bool s_republish = false;
String connKey() {
  const String pw = cloudPassword();
  return g_cfg.mobile + "|" + g_cfg.cloudWsHost + "|" + String(g_cfg.cloudWsPort) + "|" + g_cfg.cloudWsPath + "|" + g_cfg.cloudUser + "|" + g_cfg.mqttId + "|" + sha256Hex(reinterpret_cast<const uint8_t*>(pw.c_str()), pw.length());
}
bool live() { return static_cast<int32_t>(s_liveUntil - millis()) > 0; }

bool mqttIdOk(const String& s) {
  if (s.length() != 16) { return false; }
  for (const char c : s) { if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) { return false; } }
  return true;
}

TaskHandle_t s_cloudTask = nullptr;
// Hàng chờ gửi: main (và thread khác ngoài cloud) không chờ khoá MQTT — xếp hàng, thread cloud gửi ở lượt sau (giữ thứ tự).
struct OutMsg { String kind, payload; bool retain = false; };
std::deque<OutMsg> s_outbox;
SemaphoreHandle_t s_outMx = xSemaphoreCreateRecursiveMutex();
volatile void* s_cloudThread = nullptr;
void* selfThread() {
#ifdef GW_SIM
  return reinterpret_cast<void*>(static_cast<uintptr_t>(GetCurrentThreadId()));   // NOLINT(performance-no-int-to-ptr): chỉ bản giả lập — id thread dùng làm khoá so sánh
#else
  return reinterpret_cast<void*>(xTaskGetCurrentTaskHandle());
#endif
}
bool sendNow(const char* kind, const String& payload, bool retain, uint32_t lockMs);
bool publish(const char* kind, const String& payload, bool retain, uint32_t lockMs = kMqttLockMs) {
  if (s_cloudThread != selfThread()) {
    xSemaphoreTakeRecursive(s_outMx, portMAX_DELAY);
    if (s_outbox.size() >= kOutboxMax) { logErr("Hàng chờ gửi cloud đầy — bỏ gói %s cũ nhất", s_outbox.front().kind.c_str()); s_outbox.pop_front(); }
    s_outbox.push_back({String(kind), payload, retain});
    xSemaphoreGiveRecursive(s_outMx);
    if (s_cloudTask) { xTaskNotifyGive(s_cloudTask);   // thread cloud đang ngủ (chưa nối) → dậy gửi
    }
    return true;
  }
  return sendNow(kind, payload, retain, lockMs);
}
/// THREAD CLOUD: gửi các gói main xếp hàng (mất kết nối: giữ lại, gửi khi nối lại — tối đa kOutboxMax).
void flushOutbox() {
  for (int k = 0; k < static_cast<int>(kOutboxMax); k++) {
    OutMsg m;
    xSemaphoreTakeRecursive(s_outMx, portMAX_DELAY);
    const bool any = !s_outbox.empty(); if (any) { m = s_outbox.front(); s_outbox.pop_front(); }
    xSemaphoreGiveRecursive(s_outMx);
    if (!any) { return; }
    if (!sendNow(m.kind.c_str(), m.payload, m.retain, kMqttLockMs)) {   // chưa gửi được: trả lại đầu hàng, thử lượt sau
      xSemaphoreTakeRecursive(s_outMx, portMAX_DELAY); s_outbox.push_front(m); xSemaphoreGiveRecursive(s_outMx);
      return;
    }
  }
}
bool sendNow(const char* kind, const String& payload, bool retain, uint32_t lockMs) {
  const String t = base() + "/" + kind;   // trước khi lấy khoá MQTT (base() lấy g_lock)
  const MqLock l(lockMs);
  if (!l.ok) { logf("Gửi %s: kết nối cloud đang bận — bỏ qua", kind); return false; }
  if (!s_mqtt.connected()) { return false; }
  const bool ok = s_mqtt.publish(t.c_str(), reinterpret_cast<const uint8_t*>(payload.c_str()), payload.length(), retain);
  if (!ok) { logf("Gửi %s lỗi (%u byte)", t.c_str(), payload.length()); }
  return ok;
}

String ack(const String& id, bool ok, const String& err = "") {
  JsonDocument d;
  if (id.length()) { d["id"] = id; } else { d["id"] = nullptr; }
  d["ok"] = ok;
  if (err.length()) { d["err"] = err; }
  String s; serializeJson(d, s); return s;
}
void sendAck(const String& json) { logf("GW→Cloud ack %s", json.c_str()); publish("ack", json, false); }
void reject(const String& id, const String& err) { logf("Từ chối lệnh từ cloud: %s", err.c_str()); sendAck(ack(id, false, err)); }

/// TelemetryGate.GapMs: vừa có lệnh → 0; có người xem → minMs; không ai xem → max(idleMs, minMs); idleMs ≤ 0 → minMs.
uint32_t gapMs() {
  if (static_cast<int32_t>(s_expediteUntil - millis()) > 0) { return 0; }
  if (g_cfg.idleMs <= 0 || live()) { return static_cast<uint32_t>(max(0, g_cfg.teleMinMs)); }
  return static_cast<uint32_t>(max(0, max(g_cfg.idleMs, g_cfg.teleMinMs)));
}

bool takeToken() {
  const uint32_t sec = millis() / 1000;
  if (sec != s_rateSec) { s_rateSec = sec; s_rateCount = 0; }
  return ++s_rateCount <= max(1, g_cfg.remoteCmdPerSec);
}

/// Chống phát lại: "ts" lệch quá CmdMaxAgeSec → stale_cmd; id đã thấy trong 5 phút → replayed_cmd.
String checkReplay(JsonObjectConst r, const String& id) {
  // lệnh KHÔNG có ts thì không kiểm được độ tươi → từ chối (trước đây bỏ qua kiểm: gói ký cũ không ts phát lại được mãi)
  if (g_cfg.cmdMaxAgeSec > 0 && !r["ts"].is<int64_t>()) { return "stale_cmd"; }
  if (g_cfg.cmdMaxAgeSec > 0) {
    if (!timeSynced()) { return "clock_not_synced";   // không biết giờ thì không kiểm được độ tươi của lệnh → từ chối (an toàn)
    }
    const int64_t d = nowMs() - r["ts"].as<int64_t>();
    if (llabs(d) > static_cast<int64_t>(g_cfg.cmdMaxAgeSec) * 1000) { logf("Từ chối lệnh cũ/lệch đồng hồ: lệch %lld s", d / 1000); return "stale_cmd"; }
  }
  if (id.length() == 0) { return ""; }
  const uint32_t now = millis();
  for (auto it = s_seenIds.begin(); it != s_seenIds.end();) { if (now - it->second > kSeenIdTtlMs) { it = s_seenIds.erase(it); } else { ++it; } }
  if (s_seenIds.count(id)) { return "replayed_cmd"; }
  if (s_seenIds.size() >= kSeenIdMax) { return "rate_limited"; }
  s_seenIds[id] = now;
  return "";
}

// ---------------------------------------------------------------- cài đặt từ xa (GatewayAdmin → server → gw/<id>/rpc, docs/REMOTE-ADMIN.md)
// Board không giải nén gzip: server gửi thân dạng base64 thường ("enc":"b64", nằm trong phần được ký) và board trả "enc":"b64".
String b64enc(const String& s) {
  size_t n = 0;
  mbedtls_base64_encode(nullptr, 0, &n, reinterpret_cast<const uint8_t*>(s.c_str()), s.length());
  std::vector<uint8_t> o(n + 1);
  if (mbedtls_base64_encode(o.data(), o.size(), &n, reinterpret_cast<const uint8_t*>(s.c_str()), s.length())) { return ""; }
  String r; r.concat(reinterpret_cast<const char*>(o.data()), n); return r;
}
bool b64dec(const String& s, String& out) {
  size_t n = 0;
  std::vector<uint8_t> o(s.length() * 3 / 4 + 4);
  if (mbedtls_base64_decode(o.data(), o.size(), &n, reinterpret_cast<const uint8_t*>(s.c_str()), s.length())) { return false; }
  out = ""; out.concat(reinterpret_cast<const char*>(o.data()), n); return true;
}

/// Trả lời chia phần ≤ 3000 ký tự (đường ingest của server chặn gói > 4 KB).
void rpcReply(const String& rid, int st, const String& body) {
  const String z = b64enc(body);
  const unsigned n = max<unsigned>(1, (z.length() + kRpcPartChars - 1) / kRpcPartChars);
  for (unsigned i = 0; i < n; i++) {
    JsonDocument d;
    d["rid"] = rid; d["i"] = i; d["n"] = n; d["st"] = st; d["enc"] = "b64";
    d["z"] = z.substring(i * kRpcPartChars, min<unsigned>(z.length(), (i + 1) * kRpcPartChars));
    String s; serializeJson(d, s); publish("rpcr", s, false);
  }
}

void onRpc(const String& raw) {
  String key, mid; { const Lock l; key = g_cfg.cmdKey; mid = g_cfg.mqttId; }
  if (!key.length()) { logf("Bỏ yêu cầu cài đặt từ xa: chưa có khoá ký của server"); return; }
  String plain;
  if (!verifySigned("rpc1", raw, mid, key, plain)) {
    logf("Từ chối cài đặt từ xa: thiếu/sai chữ ký server");
    evLog("rpc_badsig", "Yêu cầu cài đặt từ xa sai chữ ký server — bị từ chối", true);
    return;
  }
  JsonDocument d;
  if (deserializeJson(d, plain)) { return; }
  String rid = d["rid"] | "";
  if (!rid.length() || rid.length() > 64) { return; }
  if (!timeSynced()) { rpcReply(rid, 503, "{\"Ok\":false,\"Err\":\"clock_not_synced\"}"); return; }
  const int64_t dt = nowMs() - (d["ts"] | INT64_C(0));
  if (llabs(dt) > static_cast<int64_t>(kRpcMaxAgeMs)) { rpcReply(rid, 401, "{\"Ok\":false,\"Err\":\"stale_rpc\"}"); return; }
  bool dup = false;
  actRun("rpc: chống phát lại", [&] {   // s_seenIds dùng chung với lệnh cloud (main)
    const uint32_t now = millis();
    for (auto it = s_seenIds.begin(); it != s_seenIds.end();) { if (now - it->second > kSeenIdTtlMs) { it = s_seenIds.erase(it); } else { ++it; } }
    const String seenKey = "rpc:" + rid;
    if (s_seenIds.count(seenKey)) { dup = true; } else { s_seenIds[seenKey] = now; }
  });
  if (dup) { return;   // phát lại: im lặng
  }
  const String b = d["b"] | ""; const String enc = d["enc"] | ""; String body;
  if (b.length() && (enc != "b64" || !b64dec(b, body))) { rpcReply(rid, 415, "{\"Ok\":false,\"Err\":\"bad_body_encoding\"}"); return; }
  const String m = d["m"] | ""; const String p = d["p"] | ""; const String adm = d["adm"] | ""; const String appr = d["appr"] | ""; String resp;
  const int st = apiRpc(m, p, body, adm, appr, resp);
  logf("Cài đặt từ xa (%s): %s %s → %d", adm.c_str(), m.c_str(), p.c_str(), st);
  rpcReply(rid, st, resp);
}

// ---------------------------------------------------------------- GIỜ TỪ SERVER (không NTP bên thứ ba, không cần DNS)
// Board chỉ nói chuyện với máy chủ của hệ thống: giờ lấy từ VPS. Qua kết nối MQTT đang có (broker theo IP): board hỏi gw/<id>/fwq
// {q:"time", n:<nonce>} → server trả gw/<id>/fw gói {sys:"time", ms, n} KÝ bằng khoá lệnh (cmd1, gắn mqttId). Nonce một lần + trả lời trong
// 10 s → không phát lại được giờ cũ. Đường phụ: header Date của HTTPS tới plc.dieukhientudong.net (timeFromDate). Không có giờ là board
// từ chối mọi lệnh ký (ts) — kể cả cho phép cập nhật / khởi động lại từ xa (sự cố 2026-11-27: DNS nhà hỏng → NTP hỏng → mất đường sửa).
String s_timeNonce; uint32_t s_timeAskAt = 0, s_timeOkAt = 0;
void askServerTime() {
  uint8_t r[12]; esp_fill_random(r, sizeof r);
  s_timeNonce = hexStr(r, sizeof r);
  s_timeAskAt = millis(); if (!s_timeAskAt) { s_timeAskAt = 1; }
  JsonDocument d; d["q"] = "time"; d["n"] = s_timeNonce;
  String j; serializeJson(d, j); publish("fwq", j, false);
}
void onServerTime(const String& raw) {
  String plain;
  if (!g_cfg.cmdKey.length() || !verifyCmd(raw, g_cfg.mqttId, g_cfg.cmdKey, plain)) { logf("Bỏ gói giờ: thiếu/sai chữ ký server"); return; }
  JsonDocument d;
  if (deserializeJson(d, plain) || String(d["sys"] | "") != "time") { return; }
  if (!s_timeNonce.length() || String(d["n"] | "") != s_timeNonce || millis() - s_timeAskAt > kTimeReplyMs) { logf("Bỏ gói giờ: sai nonce / quá hạn"); return; }
  s_timeNonce = "";
  int64_t ms = d["ms"] | INT64_C(0);
  if (ms < 1700000000000LL) { return; }
  ms += (millis() - s_timeAskAt) / 2;   // bù nửa thời gian đi-về
  struct timeval tv = {}; tv.tv_sec = static_cast<decltype(tv.tv_sec)>(ms / 1000); tv.tv_usec = static_cast<decltype(tv.tv_usec)>((ms % 1000) * 1000);
  const bool first = !timeSynced();
  settimeofday(&tv, nullptr);
  rtcNoteNetTime();
  s_timeOkAt = millis(); if (!s_timeOkAt) { s_timeOkAt = 1; }
  if (first) { logf("Đặt giờ theo server (MQTT, có chữ ký)"); }
}

// Đo độ trễ lệnh điều khiển NGAY TRÊN BOARD (gửi kèm ack: "t":[kiểm chữ ký ms, ghi đầu ra ms, lượt loop() dài nhất 10 s gần đây ms]).
// Lệnh chỉ được xử lý khi loop() tới lượt cloudLoop(): việc khác trong loop() chặn lâu = lệnh chờ lâu.
uint32_t s_loopPrev = 0, s_loopMax = 0, s_loopMaxPrev = 0, s_loopWin = 0;
void noteLoopGap() {
  const uint32_t now = millis();
  if (s_loopPrev) { const uint32_t g = now - s_loopPrev; if (g > s_loopMax) { s_loopMax = g; } }
  s_loopPrev = now;
  if (now - s_loopWin >= kLoopStatWinMs) { s_loopWin = now; s_loopMaxPrev = s_loopMax; s_loopMax = 0; }
}

/// Lệnh ghi (field) đã qua mọi kiểm tra trên main — thread cloud làm phần I/O (engineWrite: RS485 chờ trong thread, cập nhật trạng thái trên main).
struct CmdWrite { bool on = false; String id, child, key; double v = 0; uint32_t tIn = 0, tSig = 0; };

/// MAIN: toàn bộ LOGIC của một lệnh cloud — kiểm chữ ký, chống phát lại, tín hiệu hệ thống (claimed, lock, ota_allow, reboot, live…),
/// quyền điều khiển, giới hạn tần suất. Lệnh ghi hợp lệ → trả ra w (thread cloud thực hiện), không ghi ở đây.
void cmdLogic(String raw, uint32_t tIn, CmdWrite& w) {
  if (raw.indexOf("\"sys\":\"live\"") < 0) { logf("Cloud→GW %s", raw.c_str());   // nhật ký lệnh như gateway C# (bỏ nhịp "đang xem" cho đỡ rối)
  }
  bool trusted = false;
  if (g_cfg.cmdKey.length()) {
    String plain;
    if (!verifyCmd(raw, g_cfg.mqttId, g_cfg.cmdKey, plain)) {
      JsonDocument d; deserializeJson(d, raw);
      logf("Từ chối lệnh cloud: thiếu/sai chữ ký của server");
      reject(d["id"].is<const char*>() ? String(d["id"].as<const char*>()) : String(""), "bad_sig");
      return;
    }
    raw = std::move(plain); trusted = true;
  }
  const uint32_t tSig = micros();
  JsonDocument d;
  if (deserializeJson(d, raw) || !d.is<JsonObject>()) { reject("", "bad_json"); return; }
  const JsonObjectConst r = d.as<JsonObjectConst>();
  String id = r["id"].is<const char*>() ? String(r["id"].as<const char*>()) : r["id"].isNull() ? String("") : r["id"].as<String>();
  const String rep = checkReplay(r, id);
  if (rep.length()) { reject(id, rep); return; }
  if (r["sys"].is<const char*>()) {   // tín hiệu hệ thống từ server, không phải lệnh PLC
    const String sys = r["sys"].as<const char*>();
    if (sys == "claimed" || sys == "unclaimed") {
      const bool on = sys == "claimed";
      { const Lock l; g_raw["Config"]["CloudSendData"] = on; } storeSave(); storeApply();
      logf(on ? "Server báo tem đã có user — bắt đầu gửi data lên cloud" : "Server báo tem không còn user — ngừng gửi data, chỉ đồng bộ setting");
    } else if (sys == "lock" || sys == "unlock") {
      if (!trusted) { logf("Bỏ lệnh %s không có chữ ký server", sys.c_str()); return; }   // chỉ server (khoá ký) mới khoá/mở được
      setLocked(sys == "lock", r["reason"] | "server");
    } else if (sys == "ota_allow") {
      // chủ trạm bấm "Cho phép cập nhật" trên webapp (đã qua Face ID/TOTP ở server) — chỉ nhận khi có chữ ký server
      if (!trusted) { logf("Bỏ ota_allow không có chữ ký server"); return; }
      otaAllow(r["ttl"] | kOtaWindowSec, String(r["by"] | ""));
    } else if (sys == "reboot") {
      // chủ trạm bấm "Khởi động lại" trên webapp (Face ID/TOTP ở server). Chữ ký server + ts/id (checkReplay) chặn phát lại.
      if (!trusted || !id.length()) { logf("Bỏ lệnh reboot không có chữ ký server / id"); return; }
      sendAck(ack(id, true));
      otaRemoteReboot(String(r["by"] | ""));
    } else if (sys == "setup_end") {
      // chủ trạm bấm "Kết thúc cài đặt" trên webapp: đã nhấn BOOT nhưng không cài nữa → đóng cửa sổ, huỷ phiên KTV, tắt Wi-Fi cài đặt
      if (!trusted || !id.length()) { logf("Bỏ lệnh setup_end không có chữ ký server / id"); return; }
      sendAck(ack(id, true));
      mobileEndSetup("chủ trạm " + String(r["by"] | "") + " trên webapp");
      s_republish = true;
    } else if (sys == "live") {
      const int ttl = constrain(static_cast<int>(r["ttl"] | kLiveTtlDefSec), kLiveTtlMinSec, kLiveTtlMaxSec);
      if (!live()) { logf("Có người xem webapp — gửi dữ liệu nhanh"); }
      s_liveUntil = millis() + static_cast<uint32_t>(ttl) * 1000UL;
    }
    return;
  }
  s_expediteUntil = millis() + kExpediteMs;   // trạng thái PLC sau lệnh phải lên webapp ngay
  s_lastCmdAt = millis(); if (!s_lastCmdAt) { s_lastCmdAt = 1; }
  if (!r["key"].is<const char*>()) { reject(id, "use_key_command"); return; }   // board đọc theo field (Pack), không nhận lệnh thanh ghi thô
  if (!trusted) { reject(id, "otp_required"); return; }                          // không có khoá server: board không có cách mở khoá cục bộ → không nhận điều khiển
  if (!g_cfg.remoteControl()) { reject(id, "remote_disabled"); return; }
  if (!takeToken()) { reject(id, "rate_limited"); return; }
  if (!r["v"].is<double>()) { sendAck(ack(id, false, "bad_value")); return; }
  w.on = true; w.id = std::move(id); w.child = String(r["child"] | ""); w.key = String(r["key"].as<const char*>()); w.v = r["v"].as<double>(); w.tIn = tIn; w.tSig = tSig;
}

/// THREAD CLOUD: một gói đã nhận. Phần logic đẩy vào hàng đợi main; ở đây chỉ còn I/O (ghi firmware nhận qua MQTT, giao dịch RS485 của lệnh,
/// gửi trả lời).
void handleMsg(const char* topic, const uint8_t* payload, unsigned int len) {
  const uint32_t tIn = micros();
  const String b = base();
  if (String(topic) == b + "/fw") {   // chỉ server (ctl) ghi được — ACL. Giờ (có chữ ký) hoặc firmware (chữ ký nhà phát triển kiểm ở otaStart)
    if (len == 0) { return; }
    String raw(reinterpret_cast<const char*>(payload), len);
    if (len < 1024 && raw.indexOf("\"sys\":\"time\"") >= 0) { actRun("giờ từ server", [&] { onServerTime(raw); });
    } else { otaOnFw(payload, len);   // ghi flash: I/O, ở thread này
    }
    return;
  }
  if (String(topic) == b + "/rpc") { if (len > 0 && len <= kRpcMaxBytes) { onRpc(String(reinterpret_cast<const char*>(payload), len)); } return; }
  if (String(topic) != b + "/cmd" || len == 0) { return; }
  if (len > kCmdMaxBytes) { logf("Cloud→GW: bỏ lệnh quá dài (%u byte)", len); return; }
  String raw(reinterpret_cast<const char*>(payload), len);
  CmdWrite w;
  if (!actRun("lệnh cloud", [&] { cmdLogic(raw, tIn, w); })) { logf("Lệnh cloud: main bận — bỏ (server gửi lại / người dùng bấm lại)"); return; }
  if (!w.on) { return; }
  const uint32_t tW0 = micros();
  const String e = engineWrite(w.child, w.key, w.v, true);   // kiểm + cập nhật trạng thái trên main; RS485 chờ ở thread này
  const uint32_t tW1 = micros();
  JsonDocument a; deserializeJson(a, ack(w.id, e.length() == 0, e));
  const JsonArray t = a["t"].to<JsonArray>();   // chẩn đoán độ trễ (ms): kiểm chữ ký, ghi đầu ra, lượt dài nhất của thread cloud ~10 s gần đây
  t.add((w.tSig - w.tIn) / 1000); t.add((tW1 - tW0) / 1000); t.add(max(s_loopMax, s_loopMaxPrev));
  String s; serializeJson(a, s);
  sendAck(s);
}

/// Callback PubSubClient (đang giữ khoá MQTT): chỉ chép vào hàng. Hàng đầy (server dồn dập / task cloud chậm) → bỏ gói mới, ghi log.
void onMessage(char* topic, uint8_t* payload, unsigned int len) {   // NOLINT(misc-const-correctness): chữ ký do PubSubClient quy định
  if (s_inbox.size() >= kInboxMax || s_inboxBytes + len > kInboxBytesMax) { logErr("Cloud→GW: hàng gói đến đầy — bỏ gói %s (%u byte)", topic, len); return; }
  s_inbox.push_back({String(topic), std::string(reinterpret_cast<const char*>(payload), len)});
  s_inboxBytes += len;
}

/// Xử lý các gói đã nhận (task cloud, KHÔNG giữ khoá MQTT).
void drainInbox() {
  std::vector<InMsg> in;
  { const MqLock l; in.swap(s_inbox); s_inboxBytes = 0; }
  for (auto& m : in) { handleMsg(m.topic.c_str(), reinterpret_cast<const uint8_t*>(m.payload.data()), static_cast<unsigned>(m.payload.size())); wdtFeedSelf(); }
}

// ---------------------------------------------------------------- HTTPS tới server (chứng chỉ kiểm bằng bộ CA của ESP-IDF)
struct HttpBuf { String body, date; };
esp_err_t httpEvent(esp_http_client_event_t* e) {   // NOLINT(misc-const-correctness): chữ ký do esp_http_client quy định
  if (!e) { return ESP_OK; }
  auto* b = static_cast<HttpBuf*>(e->user_data);
  if (!b) { return ESP_OK; }
  if (e->event_id == HTTP_EVENT_ON_DATA && b->body.length() < kHttpBodyMax) { b->body.concat(reinterpret_cast<const char*>(e->data), e->data_len > 0 ? static_cast<unsigned>(e->data_len) : 0u); }
  if (e->event_id == HTTP_EVENT_ON_HEADER && strcasecmp(e->header_key, "Date") == 0) { b->date = e->header_value; }
  return ESP_OK;
}

/// Lấy giờ từ header Date của server khi chưa có NTP (đủ chính xác cho chữ ký ±5 phút và lệnh ±10 giây sau khi NTP chạy).
constexpr const char* kMonths = "JanFebMarAprMayJunJulAugSepOctNovDec";   // header Date (RFC 7231)
void timeFromDate(const String& date) {
  if (timeSynced() || date.length() < 25) { return; }
  // "Sun, 29 Nov 2026 07:05:09 GMT" — vị trí cố định theo RFC 7231 (IMF-fixdate)
  const auto num = [&](unsigned at, unsigned n, int& out) -> bool {
    if (at + n > date.length()) { return false; }
    int v = 0;
    for (unsigned i = 0; i < n; i++) { const char ch = date[at + i]; if (ch < '0' || ch > '9') { return false; } v = v * 10 + (ch - '0'); }
    out = v; return true;
  };
  int day = 0, year = 0, hh = 0, mm = 0, ss = 0;
  if (!num(5, 2, day) || !num(12, 4, year) || !num(17, 2, hh) || !num(20, 2, mm) || !num(23, 2, ss)) { return; }
  const String mon = date.substring(8, 11);
  const char* p = strstr(kMonths, mon.c_str());
  if (p == nullptr || mon.length() != 3) { return; }
  const int month = static_cast<int>((p - kMonths) / 3) + 1;
  if (day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 60 || year < 2024) { return; }
  const int64_t epoch = daysFromCivil(year, month, day) * 86400 + static_cast<int64_t>(hh) * 3600 + static_cast<int64_t>(mm) * 60 + ss;
  actRun("giờ theo header Date", [&] {   // đặt giờ hệ thống trên main (không đua với logic hẹn giờ / chữ ký lệnh)
    if (timeSynced()) { return; }
    struct timeval tv{}; tv.tv_sec = static_cast<decltype(tv.tv_sec)>(epoch);
    settimeofday(&tv, nullptr);
    rtcNoteNetTime();   // RTC chưa có giờ hợp lệ (nên mới tới đây) → ghi giờ server xuống RTC
    logf("Đặt giờ theo server: %s", date.c_str());
  });
}

/// HTTPS (chứng chỉ CA của ESP-IDF) tới VPS, hoặc http:// tới server cài trên PC trong LAN (trường hợp offline, không có CA công khai).
String s_httpsErr;   // lỗi HTTPS gần nhất (để nhật ký sự kiện nói rõ vì sao, không chỉ "HTTP -1")

// MỘT yêu cầu HTTPS mỗi lúc (task lan + cloud cùng dùng): bắt tay TLS cần ~17 KB RAM trong liền — hai cái song song dễ hỏng cả hai.
SemaphoreHandle_t s_httpMx = xSemaphoreCreateRecursiveMutex();

String hostOf(const String& url) {
  String h = url; const int s = h.indexOf("://"); if (s >= 0) { h = strFrom(h, s + 3); }
  int e = h.indexOf('/'); if (e >= 0) { h = strRange(h, 0, e); }
  e = h.lastIndexOf(':'); if (e >= 0) { h = strRange(h, 0, e); }
  return h;
}

int httpsJson(const String& url, const String& body, const String& bearer, String& resp, bool get = false) {
  HttpBuf b;
  const uint32_t w0 = millis();
  bool got = false;
  for (;;) {
    got = xSemaphoreTakeRecursive(s_httpMx, pdMS_TO_TICKS(500)) == pdTRUE;
    if (got || millis() - w0 >= kHttpWaitMs) { break; }
    wdtFeedSelf();
  }
  if (!got) { s_httpsErr = "busy"; logf("HTTPS %s: đang bận yêu cầu khác quá %u ms — bỏ qua", url.c_str(), static_cast<unsigned>(kHttpWaitMs)); return -1; }
  struct Rel { Rel() = default; ~Rel() { xSemaphoreGiveRecursive(s_httpMx); } Rel(const Rel&) = delete; Rel& operator=(const Rel&) = delete; Rel(Rel&&) = delete; Rel& operator=(Rel&&) = delete; };
  const Rel rel;
  wdtFeedSelf();
  s_httpsErr = "";
  { IPAddress ip; String de; if (!netResolve(hostOf(url), ip, kHttpDnsMs, &de)) { s_httpsErr = de; logf("HTTPS %s lỗi: %s", url.c_str(), de.c_str()); return -1; } }
  wdtFeedSelf();
  esp_http_client_config_t c = {};
  c.url = url.c_str(); c.method = get ? HTTP_METHOD_GET : HTTP_METHOD_POST; c.timeout_ms = kHttpTimeoutMs;
  c.crt_bundle_attach = esp_crt_bundle_attach; c.event_handler = httpEvent; c.user_data = &b;
  esp_http_client_handle_t h = esp_http_client_init(&c);
  if (!h) { s_httpsErr = "init_failed"; return -1; }
  esp_http_client_set_header(h, "Content-Type", "application/json");
  esp_http_client_set_header(h, "X-Gateway-Version", FW_VERSION);
  esp_http_client_set_header(h, "X-Gateway-Kind", "mcu");
  const String auth = "Bearer " + bearer;
  if (bearer.length()) { esp_http_client_set_header(h, "Authorization", auth.c_str()); }
  if (!get) { esp_http_client_set_post_field(h, body.c_str(), static_cast<int>(body.length())); }
  const esp_err_t e = esp_http_client_perform(h);
  const int st = e == ESP_OK ? esp_http_client_get_status_code(h) : -1;
  esp_http_client_cleanup(h);
  wdtFeedSelf();
  timeFromDate(b.date);
  resp = b.body;
  if (e != ESP_OK) { s_httpsErr = esp_err_to_name(e); logf("HTTPS %s lỗi: %s", url.c_str(), s_httpsErr.c_str()); }
  return st;
}

String apiBase(const String& api) { String a = api.length() ? api : g_cfg.apiUrl; a.trim(); while (a.endsWith("/")) { a.remove(a.length() - 1); } return a.length() ? a : String(SERVER_API_URL); }

String errorOf(const String& resp, int st) {
  JsonDocument d; deserializeJson(d, resp);
  return d["error"].is<const char*>() ? String(d["error"].as<const char*>()) : "HTTP " + String(st);
}

/// site/device trong QR (base64url JSON hoặc link …?claim=…) — GatewayIdentity.SiteDeviceOfQr.
bool siteDeviceOfQr(const String& qr, String& site, String& device) {
  String raw = qr; raw.trim();
  const int i = raw.indexOf("claim=");
  if (i >= 0) {
    raw = strFrom(raw, i + 6); const int amp = raw.indexOf('&'); if (amp >= 0) { raw = strRange(raw, 0, amp); }
    String dec; for (size_t k = 0; k < raw.length(); k++) {
      if (raw[k] == '%' && k + 2 < raw.length()) { dec += static_cast<char>(strtol(raw.substring(static_cast<unsigned>(k + 1), static_cast<unsigned>(k + 3)).c_str(), nullptr, 16)); k += 2; } else { dec += raw[k]; }
    }
    raw = std::move(dec);
  }
  String json = raw;
  if (!raw.startsWith("{")) { auto b = fromB64u(raw); json = String(reinterpret_cast<const char*>(b.data()), b.size()); }
  JsonDocument d;
  if (deserializeJson(d, json)) { return false; }
  site = d["site"] | ""; device = d["device"] | "";
  return site.length() && device.length();
}

// Ghim chứng chỉ MQTTS: firmware này KHÔNG dùng (chỉ WSS) nhưng vẫn LƯU như bản cũ — quay về bản ≤ mcu-0.4.x (OTA tự quay về)
// thì bản cũ còn cấu hình MQTTS hợp lệ để nối cloud.
/// Một dấu vân tay SHA-256: bỏ ":"/khoảng trắng, chữ thường; không đúng 64 hex → rỗng.
static String normPin(String p) {
  p.replace(":", ""); p.replace(" ", ""); p.trim(); p.toLowerCase();
  if (p.length() != 64) { return ""; }
  for (size_t i = 0; i < p.length(); i++) { if (!isxdigit(static_cast<unsigned char>(p[i]))) { return ""; } }
  return p;
}

/// Danh sách chứng chỉ broker được ghim từ kit (CloudPins.FromKit của C#): "pins" (đang dùng + dự phòng), server cũ chỉ có "pinSha256".
/// Trả chuỗi "a,b" (lưu CloudPinSha256); rỗng nếu không có pin hợp lệ.
static String pinsOfKit(JsonObjectConst m) {
  String out;
  for (const JsonVariantConst v : m["pins"].as<JsonArrayConst>()) {
    const String p = normPin(v | "");
    if (p.length() && out.indexOf(p) < 0) { out += (out.length() ? "," : "") + p; }
  }
  if (!out.length()) { out = normPin(m["pinSha256"] | ""); }
  return out;
}

/// Địa chỉ broker WebSocket của kit ("wss://host[:port]/path") → host, cổng (mặc định 443), đường dẫn. Chỉ nhận wss:// (firmware chỉ nối WSS).
static bool parseWss(const String& url, String& host, int& port, String& path) {
  if (!url.startsWith("wss://")) { return false; }
  const String rest = strFrom(url, 6);
  const int slash = rest.indexOf('/');
  const String hp = slash < 0 ? rest : strRange(rest, 0, slash);
  path = slash < 0 ? String("/") : strFrom(rest, slash);
  const int colon = hp.lastIndexOf(':');
  host = colon < 0 ? hp : strRange(hp, 0, colon);
  port = colon < 0 ? 443 : strFrom(hp, colon + 1).toInt();
  return host.length() > 0U && port > 0 && port <= 65535;
}

/// Áp kit server trả (ApplyKitAsync của GatewayApp): site/device, id MQTT, tài khoản MQTT, ghim chứng chỉ, khoá ký lệnh, gói cloud.
bool applyKitMain(JsonObjectConst kit, const String& qr, const String& api, String& msg);
/// Áp kit: chạy trên MAIN (sửa + lưu + áp dụng cấu hình liền một khối, không xen với nguồn khác).
bool applyKit(JsonObjectConst kit, const String& qr, const String& api, String& msg) {
  bool ok = false;
  if (!actRun("áp kit server", [&] { ok = applyKitMain(kit, qr, api, msg); })) { msg = "Board đang bận — thử lại."; return false; }
  return ok;
}
bool applyKitMain(JsonObjectConst kit, const String& qr, const String& api, String& msg) {
  String mqttId = kit["mqttId"] | "";
  if (!mqttId.length()) { const String tb = kit["topicBase"] | ""; if (tb.startsWith("gw/")) { mqttId = tb.substring(3); } }
  if (!mqttIdOk(mqttId)) { msg = "server không cấp id MQTT hợp lệ"; return false; }
  int nPack = 0; bool kept = false;
  {
    const Lock l;
    const JsonObject c = g_raw["Config"];
    c["GatewayQr"] = qr; c["CloudApiUrl"] = apiBase(api);
    const char* ck = kit["cmdKey"] | static_cast<const char*>(nullptr);
    if (ck != nullptr && ck[0] != '\0') { c["CloudCmdKey"] = String(ck); }
    c["CloudSendData"] = kit["claimed"].isNull() ? true : kit["claimed"].as<bool>();
    if (kit["site"].is<const char*>()) { c["Site"] = String(kit["site"].as<const char*>()); }
    if (kit["device"].is<const char*>()) { c["Device"] = String(kit["device"].as<const char*>()); }
    c["MqttId"] = mqttId;
    if (kit["solution"].is<const char*>()) { c["Solution"] = String(kit["solution"].as<const char*>()); }
    if (kit["storeEveryMs"].is<int>() && kit["storeEveryMs"].as<int>() >= 0) { c["CloudIdleTelemetryMs"] = kit["storeEveryMs"].as<int>(); }
    if (kit["retentionDays"].is<int>() && kit["retentionDays"].as<int>() >= 0) { c["CloudRetentionDays"] = kit["retentionDays"].as<int>(); }
    if (kit["telemetryMinMs"].is<int>() && kit["telemetryMinMs"].as<int>() > 0) { c["CloudTelemetryMinMs"] = kit["telemetryMinMs"].as<int>(); c["CloudTelemetryFastMs"] = kit["telemetryMinMs"].as<int>(); }
    const JsonObjectConst m = kit["mqtt"];
    if (!m.isNull()) {
      if (m["username"].is<const char*>()) { c["CloudUser"] = String(m["username"].as<const char*>()); }
      if (m["password"].is<const char*>()) { setCloudPassword(m["password"].as<const char*>()); }
      // Board CHỈ nối WSS (ô CloudWs*). Ô MQTTS + ghim vẫn ghi như bản cũ: OTA quay về bản ≤ mcu-0.4.x thì bản đó nối lại được.
      const String pins = pinsOfKit(m); if (pins.length()) { c["CloudPinSha256"] = pins; }
      String u = m["mqtts"] | "";   // mqtts://host:port
      const int s = u.indexOf("://"); if (s >= 0) { u = strFrom(u, s + 3); }
      const int colon = u.lastIndexOf(':');
      if (colon > 0) { c["CloudHost"] = strRange(u, 0, colon); c["CloudPort"] = strFrom(u, colon + 1).toInt(); c["CloudTransport"] = "mqtts"; }
      String wh, wp; int wport = 0;
      if (parseWss(m["wss"] | "", wh, wport, wp)) { c["CloudWsHost"] = wh; c["CloudWsPort"] = wport; c["CloudWsPath"] = wp; }
    }
    c["Mobile"] = "Control";
    // Pack: đã tự khai báo đủ (thanh ghi + giao thức) trước khi đăng ký → giữ nguyên; chưa thì lấy danh sách field từ tem (để admin khai báo sau)
    const JsonArray pack = c["Pack"];
    bool allDeclared = pack.size() > 0;
    for (const JsonObject p : pack) { if (static_cast<int>(p["Address"] | -1) < 0) { allDeclared = false; } }
    if (allDeclared) { kept = true; nPack = static_cast<int>(pack.size()); }
    else {
      const JsonArray np = c["Pack"].to<JsonArray>();
      for (const JsonObjectConst ch : kit["pack"].as<JsonArrayConst>()) {
        for (const JsonVariantConst f : ch["fields"].as<JsonArrayConst>()) {
          const JsonObject p = np.add<JsonObject>();
          const String fname = f.as<String>();
          p["Child"] = String(ch["id"] | ""); p["Field"] = fname; p["Address"] = -1; p["Scale"] = 0;
          const JsonObjectConst lim = ch["limits"][fname];
          if (!lim.isNull()) { p["Min"] = lim["min"]; p["Max"] = lim["max"]; }
          nPack++;
        }
      }
    }
  }
  storeSave(); storeApply(); engineRestart(); s_restart = true; g_rev++;
  msg = kept ? "Đã đăng ký " + g_cfg.site + "/" + g_cfg.device + "; giữ nguyên " + String(nPack) + " field đã khai báo."
             : "Enroll xong: " + g_cfg.site + "/" + g_cfg.device + ", " + String(nPack) + " field. Khai báo giao thức/thanh ghi ở trang Thiết bị.";
  logf("%s", msg.c_str());
  return true;
}

bool doRegister(const String& api, const String& loginJson, String& msg) {
  JsonDocument l;
  if (deserializeJson(l, loginJson)) { msg = "phiên đăng nhập không hợp lệ"; return false; }
  // LoginResult của C# (Token, User, Uid); chấp nhận cả tên viết thường
  const auto pick = [&](const char* a, const char* b) { return l[a].isNull() ? l[b] : l[a]; };
  const String token = pick("Token", "token") | ""; const int64_t uid = pick("Uid", "uid") | INT64_C(0); const String user = pick("User", "user") | "";
  if (!token.length()) { msg = "phiên đăng nhập không hợp lệ"; return false; }
  if (!timeSynced()) { String dummy; httpsJson(apiBase(api) + "/api/v1/gateway/login/start", "{}", "", dummy); }   // lấy giờ từ header Date
  const int64_t ts = nowMs();
  JsonDocument body;
  body["fp"] = fingerprint(); body["pubkey"] = idPublicKey(); body["ts"] = ts;
  body["sig"] = idSign("register|" + String(uid) + "|" + String(ts));
  body["solution"] = g_cfg.solution;
  JsonDocument cfgMsg; deserializeJson(cfgMsg, configMessage()); body["config"] = cfgMsg;
  String req, resp; serializeJson(body, req);
  const int st = httpsJson(apiBase(api) + "/api/v1/gateway/register", req, token, resp);
  if (st < 200 || st >= 300) {
    const String e = st < 0 ? "không nối được server" : errorOf(resp, st);
    if (e == "device_blocked") { actRun("khoá thiết bị", [] { setLocked(true, "server"); }); msg = "Thiết bị đã bị khoá (báo mất) — liên hệ nhà cung cấp."; return false; }
    msg = e == "too_many_gateways" ? "Tài khoản đã đạt số gateway tối đa." : e == "invalid_proof" ? "Đồng hồ board lệch quá 5 phút so với server." :
          e == "unauthorized" || e == "session_revoked" ? "Phiên đăng nhập hết hạn — đăng nhập lại." : "Kết nối lỗi: " + e;
    return false;
  }
  JsonDocument r; deserializeJson(r, resp);
  if (r["approved"] == true && r["kit"].is<JsonObject>() && r["qr"].is<const char*>()) {
    logf("Đã đăng ký: %s/%s, tài khoản %s, ID máy %s", reinterpret_cast<const char*>(r["site"] | ""), reinterpret_cast<const char*>(r["device"] | ""), user.c_str(), idHw().c_str());
    return applyKit(r["kit"], r["qr"].as<const char*>(), api, msg);
  }
  const String status = r["status"] | "";
  if (status == "transfer_pending") { msg = "Gateway đang thuộc tài khoản khác. Đã gửi yêu cầu chuyển sang \"" + user + "\" — chủ cũ duyệt trên webapp thì chuyển ngay."; return true; }
  if (status == "transfer_done") { msg = "Đã chuyển gateway sang tài khoản \"" + user + "\"."; return true; }
  msg = "Server chưa cấp gateway cho tài khoản này.";
  return false;
}

bool doEnroll(const String& api, const String& qr, String& msg) {
  String site, device;
  if (!siteDeviceOfQr(qr, site, device)) { msg = "Mã QR không đúng định dạng."; return false; }
  if (!timeSynced()) { String dummy; httpsJson(apiBase(api) + "/api/v1/gateway/login/start", "{}", "", dummy); }
  const int64_t ts = nowMs();
  JsonDocument body;
  body["qr"] = qr; body["hw"] = idHw(); body["ts"] = ts; body["rotateMqtt"] = false;
  body["sig"] = idSign("enroll|" + site + "|" + device + "|" + String(ts));
  String req, resp; serializeJson(body, req);
  const int st = httpsJson(apiBase(api) + "/api/v1/gateway/enroll", req, "", resp);
  if (st < 200 || st >= 300) {
    if (st > 0 && errorOf(resp, st) == "device_blocked") { actRun("khoá thiết bị", [] { setLocked(true, "server"); }); msg = "Thiết bị đã bị khoá (báo mất) — liên hệ nhà cung cấp."; return false; }
    msg = "Enroll lỗi: " + (st < 0 ? String("không nối được server") : errorOf(resp, st)); return false;
  }
  JsonDocument kit; deserializeJson(kit, resp);
  return applyKit(kit.as<JsonObjectConst>(), qr, api, msg);
}

void refreshApply(JsonDocument& k);
/// PollClaimed của GatewayApp: hỏi lại server (có chữ ký) — tem đã có user chưa, khoá ký lệnh mới, gói cloud đổi.
void refreshConfig() {
  String qr, mid, site0, dev0; { const Lock l; qr = g_cfg.qr; mid = g_cfg.mqttId; site0 = g_cfg.site; dev0 = g_cfg.device; }
  if (!qr.length() || !mid.length()) { return; }
  String site, device;
  if (!siteDeviceOfQr(qr, site, device)) { site = std::move(site0); device = std::move(dev0); }
  const int64_t ts = nowMs();
  JsonDocument body;
  body["qr"] = qr; body["hw"] = idHw(); body["ts"] = ts; body["includeCredentials"] = false;
  body["sig"] = idSign("config|" + site + "|" + device + "|" + String(ts));
  String req, resp; serializeJson(body, req);
  const int st = httpsJson(apiBase("") + "/api/v1/gateway/config", req, "", resp);
  if (st < 200 || st >= 300) {
    if (st > 0 && errorOf(resp, st) == "device_blocked") { actRun("khoá thiết bị", [] { setLocked(true, "server"); });   // admin khoá theo mã phần cứng
    }
    if (st > 0) { logf("Hỏi cấu hình server lỗi: %s", errorOf(resp, st).c_str()); }
    return;
  }
  JsonDocument k; if (deserializeJson(k, resp)) { return; }
  actRun("cấu hình từ server", [&] { refreshApply(k); });
}

/// MAIN: áp trả lời của server (hỏi lại cấu hình) — sửa + lưu + áp dụng liền một khối.
void refreshApply(JsonDocument& k) {
  if (g_locked) { setLocked(false, "");   // server không còn chặn máy này → mở khoá
  }
  bool changed = false, endpoint = false;
  {
    const Lock l;
    JsonObject c = g_raw["Config"];
    // chuỗi: CHÉP (String) — gán const char* chỉ lưu con trỏ vào tài liệu tạm k, lần lưu sau sẽ ghi rác (lỗi đã gặp ở applyKit)
    const auto setIf = [&](const char* key, JsonVariantConst v) {
      if (v.isNull() || c[key] == v) { return; }
      if (v.is<const char*>()) { c[key] = String(v.as<const char*>()); } else { c[key] = v; }
      changed = true;
    };
    const char* ck = k["cmdKey"] | static_cast<const char*>(nullptr);
    if (ck != nullptr && ck[0] != '\0') { setIf("CloudCmdKey", k["cmdKey"]); }
    if (k["storeEveryMs"].is<int>() && k["storeEveryMs"].as<int>() >= 0) { setIf("CloudIdleTelemetryMs", k["storeEveryMs"]); }
    if (k["retentionDays"].is<int>() && k["retentionDays"].as<int>() >= 0) { setIf("CloudRetentionDays", k["retentionDays"]); }
    if (k["claimed"].is<bool>()) { setIf("CloudSendData", k["claimed"]); }
    if (k["solution"].is<const char*>()) { setIf("Solution", k["solution"]); }
    // Địa chỉ broker WSS (board lên bản chỉ-WSS từ bản MQTTS cũ, hoặc server đổi tên miền / nhóm broker). Chỉ nhận qua https (đã kiểm CA).
    const JsonObjectConst m = k["mqtt"];
    String wh, wp; int wport = 0;
    if (!m.isNull() && apiBase("").startsWith("https://") && parseWss(m["wss"] | "", wh, wport, wp)) {
      if (String(c["CloudWsHost"] | "") != wh || (c["CloudWsPort"] | 0) != wport || String(c["CloudWsPath"] | "") != wp) {
        c["CloudWsHost"] = wh; c["CloudWsPort"] = wport; c["CloudWsPath"] = wp;
        endpoint = true; changed = true;
      }
    }
    // ghim chứng chỉ MQTTS: chỉ giữ cho bản cũ khi quay về (như bản ≤ mcu-0.4.x: chỉ khi đang ghim)
    const String cur = c["CloudPinSha256"] | "";
    if (!m.isNull() && cur.length() && apiBase("").startsWith("https://")) {
      const String pins = pinsOfKit(m);
      if (pins.length() && pins != cur) { c["CloudPinSha256"] = pins; changed = true; }
    }
  }
  if (changed) { storeSave(); storeApply(); g_rev++; logf("Cấu hình từ server đã đổi (gói / khoá ký / user%s)", endpoint ? " / địa chỉ broker WSS" : ""); }
  if (endpoint) { cloudRestart(); }
}

// ---------------------------------------------------------------- MQTT qua WebSocket (wss://, CHỈ kênh này)
/// Nối MQTT qua WSS. TLS kiểm CA (bộ chứng chỉ gốc của ESP-IDF) + tên miền — không ghim chứng chỉ (Cloudflare đổi chứng chỉ định kỳ).
/// Mỗi bước có hạn và báo sống giữa các bước: DNS ≤ 4 s · TCP ≤ 5 s · bắt tay TLS ≤ 8 s · bắt tay WebSocket ≤ 5 s ·
/// mỗi lần gửi/nhận ≤ 5 s (SO_SNDTIMEO/RCVTIMEO = hạn nối) — không bước nào chạm hạn watchdog 15 s của task cloud.
/// Cấu hình còn của bản MQTTS cũ (chưa có địa chỉ WSS) → hỏi server qua HTTPS trước (refreshApply ghi địa chỉ WSS).
bool connectMqtt() {
  bool wss = false;
  { const Lock lk; wss = g_cfg.cloudWsHost.length() && g_cfg.cloudWsPort > 0; }
  if (!wss) {
    logf("Cloud: chưa có địa chỉ broker WSS — hỏi server");
    refreshConfig();
    { const Lock lk; wss = g_cfg.cloudWsHost.length() && g_cfg.cloudWsPort > 0; }
    if (!wss) { logf("Cloud: server chưa cấp địa chỉ WSS — thử lại sau"); return false; }
    s_restart = false;   // vừa nhận địa chỉ mới: nối luôn lượt này
  }
  // bản sao cấu hình (dưới g_lock): task lan có thể thay g_cfg bất cứ lúc nào — không đọc String của g_cfg khi đang nối
  String host, path, user, site, device, b; int port = 0;
  { const Lock lk; host = g_cfg.cloudWsHost; port = g_cfg.cloudWsPort; path = g_cfg.cloudWsPath; user = g_cfg.cloudUser; site = g_cfg.site; device = g_cfg.device; b = "gw/" + g_cfg.mqttId; }
  const String pass = cloudPassword();
  { IPAddress ip; String de; if (!netResolve(host, ip, kMqttResolveMs, &de)) { logf("Cloud: %s (%s)", de.c_str(), host.c_str()); return false; } }
  wdtFeedSelf();
  const String cfgMsg = configMessage();   // lấy g_lock TRƯỚC khoá MQTT: khoá MQTT luôn là khoá trong cùng (không vòng khoá)
  const String st0 = engineStatus() == "plc_fault" ? "plc_fault" : "online";
  const String key = connKey();
  const MqLock l;
  s_ws.stop();
  s_tls.setHandshakeTimeout(kMqttHandshakeSec);
  // Thời gian chờ nối TCP: mặc định của thư viện 30 s → mất internet thì MỖI lần thử nối chặn task 30 s. Hạn này cũng là
  // SO_SNDTIMEO/RCVTIMEO của socket (mỗi lần gửi/nhận sau đó ≤ 5 s).
  String werr;
  if (!s_ws.open(host, static_cast<uint16_t>(port), path, static_cast<int32_t>(kMqttConnectMs), werr)) {
    logf("Cloud: wss://%s%s — %s", host.c_str(), path.c_str(), werr.c_str()); return false;
  }
  wdtFeedSelf();
  const String id = "scada-" + site + "-" + device + "-" + String(static_cast<uint32_t>(ESP.getEfuseMac()), HEX);
  const String will = b + "/status";
  // PubSubClient chỉ giữ CON TRỎ tới tên host: dùng bản sao tĩnh, không trỏ vào g_cfg (bị thay khi cấu hình đổi)
  s_mqttHost = host;   // PubSubClient chỉ giữ CON TRỎ tới tên host → biến sống suốt chương trình (thread cloud)
  s_mqtt.setServer(s_mqttHost.c_str(), static_cast<uint16_t>(port));
  if (!s_mqtt.connect(id.c_str(), user.c_str(), pass.c_str(), will.c_str(), 1, true, "offline", true)) {
    logf("Cloud từ chối: mã %d", s_mqtt.state()); s_ws.stop(); return false;
  }
  wdtFeedSelf();
  s_mqtt.subscribe((b + "/cmd").c_str(), 0);
  s_mqtt.subscribe((b + "/rpc").c_str(), 1);   // cài đặt từ xa (GatewayAdmin): chương trình logic, xem trạng thái/nhật ký
  s_mqtt.subscribe((b + "/fw").c_str(), 0);    // firmware qua MQTT khi HTTPS hỏng (board hỏi lại khi mất gói)
  s_connKey = key;
  logf("Đã nối cloud wss://%s%s (TLS, kiểm CA + tên miền)", host.c_str(), path.c_str());
  // đồng bộ lại trạng thái hiện tại lên cloud (các bản tin retain)
  s_lastStatus = st0;
  s_link = true;
  publish("status", s_lastStatus, true);
  wdtFeedSelf();
  publish("config", cfgMsg, true);
  s_telePending = true;
  return true;
}
}  // namespace

/// MAIN (engine chốt một vòng đọc): cảnh báo ngưỡng + hàng đợi gửi bù + đánh dấu cần gửi telemetry.
void cloudOnNewData() {
  const String tele = engineTelemetry();
  if (!tele.length()) { return; }
  s_telePending = true;
  backfillRecord(engineTelemetryParts(), s_link);
  std::vector<String> fired; alertEvaluate(tele, fired);
  for (const auto& a : fired) { logf("Cảnh báo: %s", a.c_str()); publish("alert", a, false); }   // cảnh báo tính tại gateway, server chỉ chuyển tiếp
}

void cloudSetTask(TaskHandle_t t) { s_cloudTask = t; }

/// THREAD CLOUD: NGỦ tới khi có việc — CPU nghỉ thay vì quét. Đã nối: select() trên socket MQTT tối đa kCloudWaitMs (gói đến → dậy ngay;
/// dữ liệu đã giải mã còn trong bộ đệm TLS → không ngủ). Chưa nối / tắt: chờ thông báo (main xếp gói gửi, yêu cầu báo khởi động lại)
/// tối đa kCloudIdleMs.
void cloudWait() {
  bool pending = false;
  xSemaphoreTakeRecursive(s_outMx, portMAX_DELAY); pending = !s_outbox.empty(); xSemaphoreGiveRecursive(s_outMx);
  if (pending || s_goDownReq || s_restart || s_republish) { return; }
#ifndef GW_SIM
  if (s_link) {
    int fd = -1;
    { MqLock l; if (s_ws.available() > 0) return; fd = s_tls.fd(); }
    if (fd >= 0) {
      fd_set r; FD_ZERO(&r); FD_SET(fd, &r);
      timeval tv = {0, static_cast<int32_t>(kCloudWaitMs) * 1000};
      lwip_select(fd + 1, &r, nullptr, nullptr, &tv);
      ulTaskNotifyTake(pdTRUE, 0);   // xoá thông báo đã đến trong lúc ngủ (việc của nó làm ở lượt này)
      return;
    }
  }
#endif
  ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(s_link ? kCloudWaitMs : kCloudIdleMs));
}

void cloudRequestGoingDown(const char* st) {
  s_goDownSt = st; s_goDownDone = false; s_goDownReq = true;
  if (!s_link) { s_goDownDone = true;
  } else if (s_cloudTask) { xTaskNotifyGive(s_cloudTask); }
}
bool cloudGoingDownDone() { return s_goDownDone; }

bool timeSynced() { return time(nullptr) > 1700000000; }
int64_t nowMs() { struct timeval tv{}; gettimeofday(&tv, nullptr); return static_cast<int64_t>(tv.tv_sec) * 1000 + tv.tv_usec / 1000; }

String cloudStateName() {
  switch (s_state) { case St::Connected: return "Connected"; case St::Connecting: return "Connecting"; case St::Disconnected: return "Disconnected"; default: return "Disabled"; }
}

void cloudBegin() {
  s_tls.useBuiltinCACertBundle();             // wss: kiểm chứng chỉ theo bộ CA gốc của ESP-IDF + tên miền (không setInsecure)
  // Cả khu vực có điện lại → mọi board khởi động cùng lúc: lần nối đầu cũng chờ ngẫu nhiên
  s_nextTry = millis() + jitterMs(kMqttBootJitterMaxMs);
  s_mqtt.setBufferSize(kMqttBufferBytes);    // bản tin config tối đa 16 KB (max_packet_size của broker)
  s_mqtt.setKeepAlive(kMqttKeepAliveSec);
  s_mqtt.setSocketTimeout(kMqttSocketSec);           // chờ phần còn lại của một gói ≤ 5 s (gói dở dang không giữ task cloud lâu)
  s_mqtt.setCallback(onMessage);
}

/// Cấu hình đổi: CHỈ nối lại khi thông số kết nối cloud đổi (như gateway C# không ngắt cloud khi tạm dừng thiết bị) —
/// đổi khác (thiết bị, nhãn, chu kỳ…) chỉ gửi lại bản tin config, webapp không thấy gateway "offline" chớp nhoáng.
bool cloudWanted() { return s_wanted; }
bool cloudLinkOk() { return s_link; }   // MQTT đang nối = đường mạng hiện tại ra được Internet (cờ — đọc được từ mọi task)
bool cloudPublishFwq(const String& json) { return publish("fwq", json, false); }
void cloudRestart() {
  const String k = connKey();
  if (k != s_connKey) { s_restart = true; } else { s_republish = true; }
}

bool cloudAction(const String& action, const String& api, const String& value, String& msg) {
  if (!netUp()) { msg = "Board chưa có mạng."; return false; }
  if (action == "register") { return doRegister(api, value, msg); }
  if (action == "enroll") { return doEnroll(api, value, msg); }
  msg = action == "password" ? "Gateway Waveshare không dùng mật khẩu: PC admin được ghép bằng nút BOOT (hoặc đăng nhập webapp), sau đó vào tự động."
      : action == "migrate" ? "Board không chuyển được sang máy khác — đăng ký lại board mới." : "việc cloud không hợp lệ";
  return false;
}

bool cloudOwnsBoard(const String& webToken, String& why) {
  if (!mqttIdOk(g_cfg.mqttId)) { why = "board_not_registered"; return false; }   // chưa đăng ký server nào: chỉ ghép được bằng nút BOOT
  if (!netUp()) { why = "server_unreachable"; return false; }
  String resp;
  const int st = httpsJson(apiBase("") + "/api/v1/gateway/mine", "", webToken, resp, true);
  if (st < 0) { why = "server_unreachable"; return false; }
  if (st != 200) { why = errorOf(resp, st); return false; }
  JsonDocument d;
  if (deserializeJson(d, resp)) { why = "bad_response"; return false; }
  for (const JsonObjectConst g : d["gateways"].as<JsonArrayConst>()) {
    if (g_cfg.site == (g["site"] | "") && g_cfg.device == (g["device"] | "")) { return true; }
  }
  why = "not_owner";
  return false;
}

void cloudLoop() {
#ifdef FW_TEST_BREAK_CLOUD
  return;   // CHỈ bản thử quay về firmware cũ (build dev): giả lập firmware mới làm mất kết nối cloud
#endif
  s_cloudThread = selfThread();
  cloudRunPendingGet();
  noteLoopGap();
  const bool hasIp = netUplink();   // hotspot cài đặt (192.168.4.1) không phải đường ra Internet: nối thử chỉ sinh lỗi DNS
  // không dùng NTP bên thứ ba: giờ lấy từ server (askServerTime / header Date HTTPS tới plc.dieukhientudong.net)

  // nhờ thread này báo trạng thái + ngắt MQTT gọn trước khi khởi động lại (main yêu cầu — cloudRequestGoingDown)
  if (s_goDownReq) { s_goDownReq = false; cloudGoingDown(s_goDownSt); s_goDownDone = true; }

  if (s_link) {   // cảnh báo bảo mật (ghép PC lạ, nạp firmware chưa duyệt, quay về bản cũ…) → server đẩy thông báo đỏ cho chủ trạm
    String a;
    if (evNextAlert(a) && publish("alert", a, false)) { evAlertSent(); }
  }

  bool cloudOn = false, want = false;
  { const Lock l; cloudOn = g_cfg.cloudOn(); want = cloudOn && mqttIdOk(g_cfg.mqttId) && g_cfg.cloudHost.length() && !leaseActive(); }   // chế độ gateway: PC là đường báo duy nhất
  s_wanted = want;
  want = want && hasIp;
  if (s_restart) {
    s_restart = false;
    const MqLock l;
    if (s_mqtt.connected()) { publish("status", "offline", true); s_mqtt.disconnect(); }
    s_ws.stop(); s_nextTry = 0; s_backoff = kMqttBackoffMinMs; s_link = false;
    s_state = St::Disconnected;   // tự ngắt có chủ đích (đổi cấu hình / đổi đường mạng): nối lại NGAY, không chờ ngẫu nhiên như khi rớt
  }
  if (s_republish) { s_republish = false; if (s_link) { publish("config", configMessage(), true); s_telePending = true; } }
  if (!want) {
    { const MqLock l; if (s_mqtt.connected()) { if (leaseActive()) { publish("status", "offline", true); } s_mqtt.disconnect(); } s_link = false; }
    if (leaseActive()) { s_lastStatus = "";   // hết lease: nối lại sẽ báo trạng thái lại
    }
    s_state = leaseActive() || !cloudOn ? St::Disabled : St::Disconnected; return;
  }

  bool up = false;
  { const MqLock l; up = s_mqtt.connected(); if (!up) { s_link = false; } }
  if (!up) {
    // Mất kết nối giữa chừng (VPS khởi động lại, Cloudflare/nhà mạng chập chờn): hàng nghìn board rớt CÙNG LÚC → chờ ngẫu nhiên
    // trước lần nối đầu để không dồn bắt tay TLS vào cùng một giây (bão nối lại).
    if (s_state == St::Connected) { const uint32_t w = jitterMs(kMqttRejoinMaxMs); logf("Mất kết nối cloud — nối lại sau %u ms", static_cast<unsigned>(w)); s_nextTry = millis() + w; }
    s_state = St::Disconnected;
    if (static_cast<int32_t>(millis() - s_nextTry) < 0) { return; }
    s_state = St::Connecting;
    if (connectMqtt()) { s_state = St::Connected; s_backoff = kMqttBackoffMinMs; s_nextRefresh = millis() + kFirstRefreshMs; wdtFeedSelf(); cmdMacWarmup(g_cfg.mqttId, g_cfg.cmdKey); }   // khoá HMAC lệnh tính sẵn: lệnh đầu cũng nhanh
    else {   // lùi dần (gấp đôi, tối đa 30 s) + ngẫu nhiên ±50%: các board cùng rớt không thử lại đồng loạt
      s_state = St::Disconnected; s_link = false;
      s_nextTry = millis() + s_backoff / 2U + jitterMs(s_backoff);
      s_backoff = min<uint32_t>(s_backoff * 2, kMqttBackoffMaxMs);
    }
    return;
  }
  { const MqLock l; s_mqtt.loop(); s_link = s_mqtt.connected(); }
  drainInbox();
  flushOutbox();

  // giờ từ server: chưa có giờ → hỏi mỗi 15 s; đã có → chỉnh lại mỗi 6 giờ
  if (s_link && g_cfg.cmdKey.length()) {
    const uint32_t now = millis();
    const bool due = !timeSynced() ? (!s_timeAskAt || now - s_timeAskAt >= kTimeAskMs)
                             : (!s_timeOkAt || now - s_timeOkAt >= kTimeResyncMs) && (!s_timeAskAt || now - s_timeAskAt >= kTimeAskMinMs);
    if (due) { askServerTime(); }
  }

  // status đổi (online ↔ plc_fault ↔ updating): đang tải/cài firmware → "updating" (webapp hiện "Đang cập nhật firmware")
  const String st = otaBusy() ? "updating" : engineStatus() == "plc_fault" ? "plc_fault" : "online";
  if (st != s_lastStatus) { s_lastStatus = st; publish("status", st, true); }

  // địa chỉ LAN (DHCP đổi, cắm/rút dây) hoặc bật/tắt cài đặt hiện trường đổi → gửi lại config cho webapp biết
  {
    if (millis() - s_lanAt >= kLanCheckMs) {
      s_lanAt = millis();
      String w, e; netLan(w, e);
      const String k = w + "|" + e + "|" + (mobileEnabled() ? "1" : "0") + (mobileApWanted() ? "1" : "0");
      if (s_lan.length() && k != s_lan) { s_republish = true; }
      s_lan = k;
    }
  }

  // telemetry theo TelemetryGate; chưa có user → chỉ setting, không data
  if (s_telePending && g_cfg.sendData && !g_locked && millis() - s_lastTele >= gapMs()) {
    // MỘT gói chung cho cả gateway; vượt giới hạn bản tin (4096) thì tách theo thiết bị con (part/parts) — gửi liền nhau, cùng một nhịp
    const auto parts = engineTelemetryParts();
    for (const auto& p : parts) { publish("telemetry", p, true); }
    if (!parts.empty()) { s_lastTele = millis(); }
    s_telePending = false;
  }

  // gửi bù dữ liệu lúc offline: ~10 bản tin/giây, cũ nhất trước
  if (g_cfg.sendData && !g_locked && static_cast<int32_t>(millis() - s_nextBackfill) >= 0) {
    String p;
    bool has = false; actRun("gửi bù: lấy gói", [&] { has = backfillNext(p); });   // tệp hàng đợi gửi bù: main ghi, ở đây đọc → qua main
    if (has) {
      if (publish("telemetry", p, false)) { actRun("gửi bù: xong gói", [] { backfillAck(); }); }
      s_nextBackfill = millis() + kBackfillGapMs;
    } else { s_nextBackfill = millis() + kBackfillIdleMs; }
  }

  // hỏi lại server: chưa có user thì dày (60 s), đã có thì thưa (5 phút)
  // refreshConfig = HTTPS + ký (chặn loop() 1–3 s: đo 2026-11-28 loop dài nhất 2,9 s → lệnh bấm lúc đó chờ 2 s). Đang có người xem webapp
  // hoặc vừa có lệnh: HOÃN (mỗi lần 60 s, tối đa 30 phút) để lệnh điều khiển không phải chờ; quá 30 phút thì vẫn chạy.
  if (static_cast<int32_t>(millis() - s_nextRefresh) >= 0) {
    const uint32_t now = millis();
    if (!s_refreshDueAt) { s_refreshDueAt = now ? now : 1; }
    const bool busy = live() || (s_lastCmdAt && now - s_lastCmdAt < kRefreshBusyMs);
    if (busy && now - s_refreshDueAt < kRefreshDeferMaxMs) { s_nextRefresh = now + kRefreshDeferMs;
    } else { s_refreshDueAt = 0; s_nextRefresh = now + (g_cfg.sendData ? kRefreshClaimedMs : kRefreshUnclaimedMs); refreshConfig(); }
  }
}

/// GET HTTPS cho ota.cpp (thông tin bản firmware mới trên server).
/// Sắp khởi động lại (cài firmware xong, lệnh khởi động lại từ xa, đổi mạng, quay về bản cũ): báo status (giữ lại trên broker) rồi NGẮT
/// MQTT GỌN — broker không phát di chúc "offline", webapp hiện "Đang khởi động lại", server không cảnh báo mất kết nối oan
/// (server vẫn cảnh báo nếu board không trở lại sau vài phút — pushAlerts.js).
/// Gọi được từ MỌI task (loop() điều phối khởi động lại, OTA…): chờ khoá MQTT tối đa 2 s — task cloud đang kẹt (nối/bắt tay) thì bỏ qua,
/// khởi động lại vẫn tiếp tục (broker phát di chúc "offline" thay vì "rebooting" — chấp nhận được).
void cloudGoingDown(const char* st) {
  const MqLock l(kMqttGoingDownLockMs);
  if (!l.ok) { logf("Báo cloud \"%s\": kết nối cloud đang bận — bỏ qua", st); return; }
  if (!s_mqtt.connected()) { return; }
  publish("status", st, true);
  for (int i = 0; i < 5; i++) { s_mqtt.loop(); delay(20); }
  s_mqtt.disconnect();
  s_link = false;
  s_lastStatus = st;
  logf("Báo cloud: %s", st);
}

int httpsGet(const String& url, String& resp) { return httpsJson(url, "", "", resp, true); }

// GET HTTPS do task CLOUD (core 1) chạy thay người gọi: bắt tay TLS ~3 s làm đứng cả core 0 (task di bị watchdog giết), nên lệnh từ
// task lan (trang /m tải thư viện mẫu) không tự gọi httpsGet mà nhờ đây. Một việc mỗi lúc (api giữ s_apiMx). 0 rảnh · 1 xếp hàng · 3 đang chạy · 2 xong.
namespace {
struct CloudGet { String url; String resp; int st = -1; volatile int state = 0; } s_cg;
}
int httpsGetOnCloud(const String& url, String& resp) {
  if (selfThread() == s_cloudThread) { return httpsGet(url, resp); }
  if (s_cg.state != 0) { s_httpsErr = "busy"; return -1; }
  s_cg.url = url; s_cg.resp = ""; s_cg.st = -1; s_cg.state = 1;
  if (s_cloudTask) { xTaskNotifyGive(s_cloudTask); }
  const uint32_t t0 = millis();
  for (;;) {
    wdtFeedSelf();
    if (s_cg.state == 2) { break; }
    // state 3 (đang chạy): chờ tới khi xong — httpsJson tự có hạn kHttpTimeoutMs, không bỏ giữa chừng (để state không kẹt)
    if (s_cg.state == 1 && millis() - t0 > kHttpWaitMs) { s_cg.state = 0; s_httpsErr = "busy"; return -1; }   // cloud chưa kịp nhận → bỏ
    delay(25);
  }
  resp = s_cg.resp; const int st = s_cg.st; s_cg.state = 0;
  return st;
}
/// Gọi đầu cloudLoop (thread cloud).
void cloudRunPendingGet() {
  if (s_cg.state != 1) { return; }
  s_cg.state = 3;
  s_cg.st = httpsJson(s_cg.url, "", "", s_cg.resp, true);
  s_cg.state = 2;
}
int httpsPost(const String& path, const String& body, String& resp) { return httpsJson(apiBase("") + path, body, "", resp); }   // POST JSON tới server cloud (đường dẫn /api/…)
String httpsLastError() { return s_httpsErr; }
