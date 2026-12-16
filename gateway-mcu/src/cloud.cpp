// Cầu nối cloud — chạy ĐỘC LẬP trên board, cùng logic với gateway C#:
//   CloudBridge.cs  : MQTT qua WSS (ws.cpp; TLS kiểm CA + tên miền — board chỉ dùng kênh này, bản ≤ mcu-0.4.x dùng MQTTS ghim chứng chỉ), LWT "offline" retain, đồng bộ lại status/config khi nối,
//                     telemetry theo TelemetryGate (có người xem / không ai xem / vừa có lệnh), chưa có user thì không gửi data.
//   ScadaHost.cs    : lệnh cloud phải có chữ ký server (CloudCmdKey), chống phát lại (ts ± CmdMaxAgeSec, id đã thấy),
//                     sys:claimed/unclaimed/live, lệnh theo khoá {id,child,key,v}, giới hạn RemoteCmdPerSec, ack lên <base>/ack.
//   MainForm.cs     : đăng ký (register, bằng phiên webapp admin chuyển xuống) / enroll (QR), áp kit, hỏi lại cấu hình server định kỳ.
#include "gw.h"
#include <ETH.h>
#ifndef GW_SIM
#include <WiFi.h>
#endif
#include <NetworkClientSecure.h>
#include <PubSubClient.h>
#include "ws.h"
#include <esp_http_client.h>
#include <esp_crt_bundle.h>
#include <mbedtls/base64.h>
#include <esp_random.h>
#include <sys/time.h>
#include <time.h>
#include <algorithm>
#include <array>
#include <deque>
#ifndef GW_SIM
#include <lwip/sockets.h>
#endif

namespace {
NetworkClientSecure s_tls;
WsClient s_ws(s_tls);            // MQTT qua WebSocket (wss://, Cloudflare); qua 4G ưu tiên MQTTS thẳng tới VPS (openDirect)
NetworkClientSecure s_tlsDirect;  // phiên TLS riêng của đường thẳng (ghim chứng chỉ tự ký) — không đụng cấu hình CA của s_tls
int s_directFails = 0;            // đường thẳng hỏng liên tiếp
uint32_t s_directOffUntil = 0;    // 0 = được thử; khác 0 = dùng Cloudflare tới mốc này
uint32_t s_directUpAt = 0;        // millis() lúc phiên thẳng hiện tại nối xong (0 = phiên hiện tại không phải đường thẳng)
void noteDirectFail() {
  if (++s_directFails < kDirectFails) { return; }
  s_directFails = 0;
  s_directOffUntil = millis() + kDirectRetryMs; if (s_directOffUntil == 0U) { s_directOffUntil = 1; }
  if (cloudVia4g()) { modemForceCloudflare(true); }   // socket A đang tắt (tiết kiệm data nền) → bật lại cho đường dự phòng
  logf("Cloud: đường thẳng tới VPS hỏng %d lần — dùng Cloudflare %u phút rồi thử lại", kDirectFails, static_cast<unsigned>(kDirectRetryMs / 60000U));
}
/// Wi-Fi / dây có cấu hình đường thẳng (địa chỉ + cổng + dấu vân tay chứng chỉ) không.
bool lanDirectWanted() {
  const Lock lk;
  return kDirectOnLan && g_cfg.cloudDirect && g_cfg.cloudHost.length() && g_cfg.cloudPort > 0 && g_cfg.cloudPin.length();
}
/// Server cho phép đường thẳng không (cờ do admin đặt).
bool lanDirectAllowed() { const Lock lk; return g_cfg.cloudDirect; }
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
  MqLock() : ok(true) { lockTake(s_mqMx, "mqtt", kMqLockMaxMs); }   // thread cloud: chờ có hạn dài (đang nối TLS qua 4G giữ khoá tới ~17 s)
  explicit MqLock(uint32_t ms) : ok(xSemaphoreTakeRecursive(s_mqMx, pdMS_TO_TICKS(ms)) == pdTRUE) {}   // task khác: chờ ngắn, không được thì bỏ qua
  ~MqLock() { if (ok) { xSemaphoreGiveRecursive(s_mqMx); } }
  MqLock(const MqLock&) = delete; MqLock& operator=(const MqLock&) = delete; MqLock(MqLock&&) = delete; MqLock& operator=(MqLock&&) = delete;
};
// Gói đến: callback của PubSubClient chỉ CHÉP vào hàng (đang giữ khoá MQTT); xử lý (kiểm chữ ký, ghi PLC, cài đặt từ xa, OTA) chạy sau
// khi nhả khoá → xử lý lâu không chặn publish của task khác, và không có vòng khoá MQTT <-> khoá API.
struct InMsg { String topic; std::string payload; uint32_t at = 0; };   // at = millis() lúc nhận từ broker
// BA hàng đợi nhận độc lập: điều khiển (cmd) · giám sát (giờ) · cập nhật (rpc, đoạn firmware). Mỗi hàng giới hạn riêng.
struct InQueue { const char* name = ""; size_t maxCount = 0, maxBytes = 0; std::deque<InMsg> q; size_t bytes = 0; };
InQueue s_inControl{"điều khiển", kInboxMax, kInControlBytes, {}, 0};
InQueue s_inMonitor{"giám sát", kInMonitorMax, kInControlBytes, {}, 0};
InQueue s_inUpdate{"cập nhật", kInboxMax, kInboxBytesMax, {}, 0};
volatile bool s_wanted = false;   // cloud cần nối (chưa xét có mạng hay không) — wifi.cpp đọc
uint32_t s_nextTry = 0, s_backoff = kMqttBackoffMinMs;
int s_connFails = 0;   // số lần nối hỏng liền nhau
uint32_t s_lastTele = 0, s_expediteUntil = 0, s_liveUntil = 0;
bool s_pinIdleTele = false;   // dev.pintele: bỏ qua storeEveryMs của server (thang tải)
uint32_t s_teleSent = 0, s_teleGapMax = 0, s_teleLate = 0, s_teleGapLast = 0;   // đo nhịp gói giám sát: số gói, khoảng cách giữa hai gói (lớn nhất / gần nhất), số lần cách > kTeleLateMs
volatile bool s_telePending = false;
bool s_teleNewBatch = false;   // gói giám sát vừa xếp chưa ghi phần đầu tiên (chỉ thread cloud)
String s_lastStatus;
uint32_t s_nextRefresh = 0, s_nextBackfill = 0;
volatile uint8_t s_refreshQuiet = 0;           // số lần hỏi cấu hình liền nhau không có gì đổi: giãn chu kỳ (mỗi lần hỏi = một phiên TLS, tạm ngốn ~58 KB RAM trong)
volatile bool s_refreshChanged = false;        // refreshApply báo có thay đổi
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
/// Server trả lời là đang bận: chờ lùi dần (tôn trọng Retry-After) rồi mới thử lại. `until` 0 = không bận.
struct Busy {
  volatile uint32_t until = 0;
  volatile int level = 0;
  uint32_t note(uint32_t retryAfterSec) {
    uint32_t b = min<uint32_t>(kBusyMinMs << static_cast<unsigned>(min<int>(static_cast<int>(level), 4)), kBusyMaxMs);
    b = max<uint32_t>(b, min<uint32_t>(retryAfterSec, kBusyMaxMs / 1000U) * 1000U);
    level = level + 1;
    const uint32_t w = b + jitterMs(b / 2U);
    until = millis() + w; if (until == 0U) { until = 1; }
    return w;
  }
  bool active() { if (until != 0U && static_cast<int32_t>(millis() - until) >= 0) { until = 0; } return until != 0U; }
  void clear() { until = 0; level = 0; }
};
Busy s_mqttBusy, s_httpBusy;   // kênh MQTT (thread cloud) · API HTTPS (đồng bộ cấu hình nền)
bool s_busyAnswer = false;     // lần nối vừa rồi bị server từ chối vì bận
uint32_t s_retryAfter = 0;
volatile int s_devBusy = 0;    // bản dev: số lần nối kế tiếp giả lập "server bận"
volatile uint32_t s_devRetryAfter = 0;
/// Mã trả lời nghĩa là "để lát nữa": quá hạn mức, quá tải, broker phía sau chưa nhận, lỗi cổng của Cloudflare.
bool busyStatus(int st) { return st == 429 || st == 502 || st == 503 || st == 504 || (st >= 520 && st <= 524); }
String base() { const Lock l; return "gw/" + g_cfg.mqttId; }   // dưới g_lock: g_cfg bị thay từ task khác (KHÔNG gọi khi đang giữ khoá MQTT)
}  // namespace
/// Logic tại biên vừa đổi đầu ra: gửi telemetry sớm (không chờ chu kỳ gửi chậm khi không ai xem webapp; vẫn cách gói trước ≥ 1 s).
void cloudExpedite() { s_expediteUntil = millis() + kExpediteMs; }
namespace {
// thông số kết nối cloud lúc nối gần nhất: cấu hình đổi mà các thông số này giữ nguyên thì KHÔNG nối lại (xem cloudRestart)
String s_connKey;
volatile bool s_republish = false;
String connKey() {
  const String pw = cloudPassword();
  return g_cfg.mobile + "|" + String(g_cfg.cloudDirect ? 1 : 0) + "|" + g_cfg.cloudWsHost + "|" + String(g_cfg.cloudWsPort) + "|" + g_cfg.cloudWsPath + "|" + g_cfg.cloudUser + "|" + g_cfg.mqttId + "|" + sha256Hex(reinterpret_cast<const uint8_t*>(pw.c_str()), pw.length());
}
bool live() { return static_cast<int32_t>(s_liveUntil - millis()) > 0; }

bool mqttIdOk(const String& s) {
  if (s.length() != 16) { return false; }
  for (const char c : s) { if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) { return false; } }
  return true;
}

TaskHandle_t s_cloudTask = nullptr;
// Hàng đợi gửi: main (và thread khác ngoài cloud) không chờ khoá MQTT — xếp hàng, thread cloud gửi.
SemaphoreHandle_t s_outMx = xSemaphoreCreateRecursiveMutex();
[[maybe_unused]] Cap s_outCap;   // s_outMx cho Clang Thread Safety Analysis
struct GW_SCOPED_CAPABILITY OutLock {   // khoá hàng gửi (giữ ngắn; thứ tự: khoá MQTT → OutLock)
  OutLock() GW_ACQUIRE(s_outCap) { lockTake(s_outMx, "txq"); }
  ~OutLock() GW_RELEASE() { xSemaphoreGiveRecursive(s_outMx); }
  OutLock(const OutLock&) = delete; OutLock& operator=(const OutLock&) = delete; OutLock(OutLock&&) = delete; OutLock& operator=(OutLock&&) = delete;
};
volatile void* s_cloudThread = nullptr;
void* selfThread() {
#ifdef GW_SIM
  return reinterpret_cast<void*>(static_cast<uintptr_t>(GetCurrentThreadId()));   // NOLINT(performance-no-int-to-ptr): chỉ bản giả lập — id thread dùng làm khoá so sánh
#else
  return reinterpret_cast<void*>(xTaskGetCurrentTaskHandle());
#endif
}

// ---------------------------------------------------------------- CÁC HÀNG ĐỢI GỬI (board → server) + CHỐNG MẤT GÓI
// BA hàng đợi ĐỘC LẬP, mỗi hàng giới hạn riêng (đầy chỉ bỏ tin của chính nó — cập nhật không chiếm chỗ của điều khiển). Gửi theo thứ tự
// ưu tiên, hàng trên hết mới tới hàng dưới:
//   ĐIỀU KHIỂN  ack, cảnh báo
//   GIÁM SÁT    status, link, telemetry, config, hỏi giờ
//   CẬP NHẬT    trả lời cài đặt từ xa / logic, yêu cầu đoạn firmware, dữ liệu gửi bù
// ack / cảnh báo / rpcr / gửi bù đi MQTT QoS 1: giữ trong hàng tới khi broker trả PUBACK; đứt kết nối (4G chập chờn, mất byte trên RS485
// → đóng phiên TLS) thì phát lại sau khi nối lại. PubSubClient chỉ gửi được QoS 0 nên gói QoS 1 dựng ở đây, PUBACK do WsClient bắt.
// Bản tin còn lại là "giá trị mới nhất": QoS 0, nối lại thì bỏ bản cũ (board gửi lại toàn bộ).
struct TxMsg { String kind, payload; uint16_t id = 0; uint32_t at = 0, first = 0; bool retain = false, reliable = false, sent = false, dup = false, backfill = false; };
struct TxQueue {
  const char* name = "";
  size_t maxCount = 0, maxBytes = 0;
  size_t inflight = 0;          // số tin QoS 1 được chờ PUBACK cùng lúc
  size_t perPass = 0;           // số gói tối đa gửi mỗi lượt
  std::deque<TxMsg> q;
  size_t bytes = 0;
  void erase(const std::deque<TxMsg>::iterator& it) { bytes -= it->payload.length(); q.erase(it); }
};
TxQueue s_qControl GW_GUARDED_BY(s_outCap){"điều khiển", kTxControlMax, kTxControlBytes, kRelInflight, kTxControlMax, {}, 0};
TxQueue s_qMonitor GW_GUARDED_BY(s_outCap){"giám sát", kTxMonitorMax, kTxMonitorBytes, kRelInflight, kTxMonitorMax, {}, 0};
TxQueue s_qBulk GW_GUARDED_BY(s_outCap){"cập nhật", kTxBulkMax, kTxBulkBytes, kRelBulkInflight, 1, {}, 0};   // mỗi lượt MỘT gói: điều khiển luôn chen được vào giữa
const std::array<TxQueue*, 3> s_txQueues = {&s_qControl, &s_qMonitor, &s_qBulk};   // đúng thứ tự ưu tiên
uint16_t s_txId GW_GUARDED_BY(s_outCap) = kRelIdFirst;
bool s_backfillWait GW_GUARDED_BY(s_outCap) = false;   // một gói gửi bù đang chờ PUBACK (txPush của task khác cũng xoá cờ này)

TxQueue& queueFor(const TxMsg& m) GW_REQUIRES(s_outCap) {
  if (m.kind == "ack" || m.kind == "alert") { return s_qControl; }
  if (m.backfill || m.kind == "rpcr" || (m.kind == "config" && m.reliable) || (m.kind == "fwq" && m.payload.indexOf("\"time\"") < 0)) { return s_qBulk; }
  return s_qMonitor;
}

/// Hàng đợi giám sát còn gói telemetry chưa gửi đi? (gói mới chỉ được lấy dữ liệu + xếp vào khi gói trước đã gửi xong)
bool teleQueued() {
  const OutLock ol;
  return std::any_of(s_qMonitor.q.begin(), s_qMonitor.q.end(), [](const TxMsg& m) { return m.kind == "telemetry"; });
}

/// Mọi task.
void txPush(TxMsg m) {
  const OutLock ol;
  TxQueue& t = queueFor(m);
  if (m.kind == "status" || m.kind == "link") {   // chỉ bản mới nhất có nghĩa
    for (auto it = t.q.begin(); it != t.q.end();) { if (it->kind == m.kind) { t.bytes -= it->payload.length(); it = t.q.erase(it); } else { ++it; } }
  }
  while (!t.q.empty() && (t.q.size() >= t.maxCount || t.bytes + m.payload.length() > t.maxBytes)) {
    logErr("Hàng đợi %s đầy — bỏ gói %s cũ nhất", t.name, t.q.front().kind.c_str());
    if (t.q.front().backfill) { s_backfillWait = false; }
    t.erase(t.q.begin());
  }
  if (m.reliable) { m.id = s_txId; s_txId = s_txId == UINT16_MAX ? kRelIdFirst : static_cast<uint16_t>(s_txId + 1U); }
  t.bytes += m.payload.length();
  t.q.push_back(std::move(m));
}

// Chẩn đoán đường truyền: thời gian từ lần phát ĐẦU tới khi broker trả PUBACK (chỉ thread cloud ghi).
volatile uint32_t s_ackN = 0, s_ackLe1 = 0, s_ackLe3 = 0, s_ackLe10 = 0, s_ackGt10 = 0, s_ackMaxMs = 0, s_ackResent = 0;
void noteAckWait(uint32_t ms) {
  s_ackN = s_ackN + 1;
  if (ms <= 1000U) { s_ackLe1 = s_ackLe1 + 1; } else if (ms <= 3000U) { s_ackLe3 = s_ackLe3 + 1; } else if (ms <= 10000U) { s_ackLe10 = s_ackLe10 + 1; } else { s_ackGt10 = s_ackGt10 + 1; }
  if (ms > s_ackMaxMs) { s_ackMaxMs = ms; }
  if (ms > kLateAckMs) { logf("Chẩn đoán: PUBACK về sau %u ms", static_cast<unsigned>(ms)); }
}

/// Dựng và gửi một gói PUBLISH (đang giữ khoá MQTT).
bool txWrite(const String& topic, const TxMsg& m) {
  if (!m.reliable) {
    const bool ok = s_mqtt.publish(topic.c_str(), reinterpret_cast<const uint8_t*>(m.payload.c_str()), m.payload.length(), m.retain);
    if (!ok) { logf("Gửi %s lỗi (%u byte)", topic.c_str(), m.payload.length()); }
    return ok;
  }
  const size_t body = 2U + topic.length() + 2U + m.payload.length();
  std::vector<uint8_t> p;
  p.reserve(body + 5U);
  p.push_back(static_cast<uint8_t>(0x32U | (m.dup ? 0x08U : 0U)));
  size_t left = body;
  do { uint8_t b = static_cast<uint8_t>(left % 128U); left /= 128U; if (left > 0U) { b = static_cast<uint8_t>(b | 0x80U); } p.push_back(b); } while (left > 0U);
  p.push_back(static_cast<uint8_t>(topic.length() >> 8U)); p.push_back(static_cast<uint8_t>(topic.length() & 0xFFU));
  p.insert(p.end(), topic.c_str(), topic.c_str() + topic.length());
  p.push_back(static_cast<uint8_t>(m.id >> 8U)); p.push_back(static_cast<uint8_t>(m.id & 0xFFU));
  p.insert(p.end(), m.payload.c_str(), m.payload.c_str() + m.payload.length());
  return s_ws.write(p.data(), p.size()) == p.size();
}

/// THREAD CLOUD, khi một gói telemetry vừa được ghi thành công: đo nhịp + đặt mốc nhịp tối thiểu. Mốc = lúc BẮT ĐẦU ghi phần đầu
/// của gói, nên nhịp = max(thời gian đọc, thời gian gửi, teleMinMs) chứ không cộng thời gian gửi vào khoảng chờ.
void teleSentOk(uint32_t now) {
  if (!s_teleNewBatch) { return; }   // các phần sau của cùng một gói
  s_teleNewBatch = false;
  if (s_lastTele != 0U) { s_teleGapLast = now - s_lastTele; if (s_teleGapLast > s_teleGapMax) { s_teleGapMax = s_teleGapLast; } if (s_teleGapLast > kTeleLateMs) { s_teleLate++; } }
  s_teleSent++; s_lastTele = now != 0U ? now : 1U;
}

/// Một hàng đợi (đang giữ cả hai khoá). false = không gửi được (đứt) → dừng, không để hàng dưới chen lên.
bool txSend(const String& b, TxQueue& t, uint32_t passStart) {
  size_t flying = 0, sent = 0;
  for (auto it = t.q.begin(); it != t.q.end() && sent < t.perPass;) {
    if (!s_mqtt.connected()) { return false; }
    if (millis() - passStart >= kTxPassMaxMs) { return true; }   // hết ngân sách thời gian: nhường lượt (còn lại gửi ở lượt sau, loop() gửi PINGREQ)
    if (it->reliable && it->sent && millis() - it->at < kRelAckMs) { flying++; ++it; continue; }
    if (it->reliable && flying >= t.inflight) { return true; }
    if (it->sent) { it->dup = true; s_ackResent = s_ackResent + 1; modemTraceDump(); logf("Chưa được xác nhận sau %u s — gửi lại %s", static_cast<unsigned>(kRelAckMs / 1000), it->kind.c_str()); }
    if (!it->reliable && it->payload.length() + b.length() + it->kind.length() + 16U > kMqttBufferBytes) {   // quá bộ đệm MQTT / max_packet_size của broker: gửi lại mãi cũng không được (đo 2026-12-15: config 21 KB → vòng lặp hàng trăm lần mỗi giây, nghẽn log + CPU, kẹt cổng USB)
      logErr("Bỏ gói %s: %u byte vượt giới hạn %u byte của bản tin MQTT", it->kind.c_str(), static_cast<unsigned>(it->payload.length()), static_cast<unsigned>(kMqttBufferBytes));
      t.bytes -= it->payload.length(); it = t.q.erase(it); continue;
    }
    const uint32_t wrStart = millis();
    if (!txWrite(b + "/" + it->kind, *it)) { return false; }
    sent++;
    if (it->reliable) { it->sent = true; it->at = millis(); if (it->first == 0U) { it->first = it->at != 0U ? it->at : 1U; } flying++; ++it; }
    else {
      if (it->kind == "telemetry") { teleSentOk(wrStart); }   // gói giám sát đã đi khỏi board: mốc cho nhịp tối thiểu
      t.bytes -= it->payload.length(); it = t.q.erase(it);
    }
  }
  return true;
}

/// THREAD CLOUD: nhận PUBACK, rồi gửi theo thứ tự ưu tiên.
void txService() {
  if (s_cloudThread != selfThread()) { return; }
  const String b = base();   // trước khi lấy khoá MQTT (base() lấy g_lock)
  bool backfillDone = false;
  {
    const MqLock l(kMqttLockMs);
    if (!l.ok) { return; }
    const OutLock ol;
    uint16_t id = 0;
    while (s_ws.takeAck(id)) {
      for (TxQueue* t : s_txQueues) {
        const auto it = std::find_if(t->q.begin(), t->q.end(), [id](const TxMsg& m) { return m.reliable && m.sent && m.id == id; });
        if (it == t->q.end()) { continue; }
        if (it->backfill) { backfillDone = true; s_backfillWait = false; }
        noteAckWait(millis() - it->first);
        t->erase(it);
        break;
      }
    }
    const uint32_t passStart = millis();
    for (TxQueue* t : s_txQueues) { if (!txSend(b, *t, passStart)) { break; } }
  }
  if (backfillDone && !actRun("gửi bù: xong gói", [] { backfillAck(); })) { logf("Gửi bù: main bận — gói vừa được xác nhận sẽ gửi lại (server bỏ bản trùng)"); }
}

/// Vừa nối lại: bỏ bản tin "giá trị mới nhất" còn kẹt; tin QoS 1 chưa có PUBACK phát lại (đánh dấu DUP).
void txReconnected() {
  size_t again = 0, all = 0;
  {
  const OutLock ol;
  for (TxQueue* t : s_txQueues) {
    for (auto it = t->q.begin(); it != t->q.end();) {
      if (!it->reliable) { t->bytes -= it->payload.length(); it = t->q.erase(it); continue; }
      if (it->sent) { it->sent = false; it->dup = true; again++; }
      all++; ++it;
    }
  }
  }
  if (all > 0U) { logf("Nối lại: gửi %u tin đang chờ (%u tin phát lại vì chưa được xác nhận)", static_cast<unsigned>(all), static_cast<unsigned>(again)); }
}

void txWake() {
  if (s_cloudThread == selfThread()) { txService();   // gửi ngay, không chờ lượt sau (độ trễ lệnh)
  } else if (s_cloudTask) { xTaskNotifyGive(s_cloudTask); }
}

/// Xếp một bản tin vào hàng đợi theo loại. false = bản tin QoS 0 mà đang không có kết nối (người gọi tự gửi lại sau).
bool publish(const char* kind, const String& payload, bool retain) {
  TxMsg m; m.kind = kind; m.payload = payload; m.retain = retain;
  m.reliable = m.kind == "ack" || m.kind == "alert" || m.kind == "rpcr" || (m.kind == "config" && payload.startsWith("{\"cfg\":"));   // phần của cấu hình lớn (publishConfig)
  if (!m.reliable && !s_link) { return false; }
  txPush(std::move(m));
  txWake();
  return true;
}

String ack(const String& id, bool ok, const String& err = "") {
  JsonDocument d;
  if (id.length()) { d["id"] = id; } else { d["id"] = nullptr; }
  d["ok"] = ok;
  if (err.length()) { d["err"] = err; }
  String s; serializeJson(d, s); return s;
}
void sendAck(const String& json) { logf("GW→Cloud ack %s", json.c_str()); publish("ack", json, false); }
// CHỐNG MẤT GÓI chiều server → board: server phát lại đúng gói đã ký khi chưa thấy trả lời. Lệnh đã làm rồi thì KHÔNG làm lại, chỉ trả
// lại ack cũ. (Chỉ thread cloud ghi; cmdLogic trên main đọc khi thread cloud đang đứng chờ.)
std::deque<std::pair<String, String>> s_doneCmds;   // id → ack đã gửi
void rememberAck(const String& id, const String& json) {
  if (!id.length()) { return; }
  s_doneCmds.emplace_back(id, json);
  if (s_doneCmds.size() > kDoneCmdMax) { s_doneCmds.pop_front(); }
}
const String* doneAck(const String& id) {
  for (const auto& d : s_doneCmds) { if (d.first == id) { return &d.second; } }
  return nullptr;
}
void reject(const String& id, const String& err) { logf("Từ chối lệnh từ cloud: %s", err.c_str()); sendAck(ack(id, false, err)); }

/// TelemetryGate.GapMs: vừa có lệnh hoặc có người xem → minMs; không ai xem → max(idleMs, minMs); idleMs ≤ 0 → minMs.
/// minMs ≥ kTeleFloorMs (store.cpp): không trường hợp nào gửi giám sát dày hơn 1 giây.
uint32_t gapMs() {
  // nhịp TỐI THIỂU giữa hai gói (không gửi nhanh hơn); tải nặng / đường chậm thì gói đến chậm hơn — cho phép
  const bool expedite = static_cast<int32_t>(s_expediteUntil - millis()) > 0;   // vừa đổi đầu ra: bỏ nhịp chậm khi không ai xem
  if (expedite || g_cfg.idleMs <= 0 || live()) { return static_cast<uint32_t>(max(0, g_cfg.teleMinMs)); }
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
/// Server báo thiết bị đã bị khoá (báo mất / admin khoá theo mã phần cứng): khoá trên main. Main bận thì ghi lỗi — lần hỏi server sau
/// (định kỳ) lại nhận device_blocked và khoá lại.
void lockByServer() {
  if (!actRun("khoá thiết bị", [] { setLocked(true, "server"); })) { logErr("Server báo thiết bị bị khoá nhưng main bận — khoá ở lần hỏi sau"); }
}

/// Bản tin <base>/config. Vừa một bản tin: gửi nguyên (retain) như cũ. Lớn hơn (≳ 150 field, broker nhận tối đa 16 KB): chia phần
/// {"cfg":<mã>,"i","n","z":<base64 của một đoạn>} gửi QoS 1, server ghép lại (gatewayConfig.js). Server cũ không hiểu phần thì bỏ qua,
/// cấu hình nó đang giữ còn nguyên (không có "devices"). Bản tin retain cũ phải xoá: để lại thì server đọc lại là áp cấu hình CŨ.
void publishConfig(const String& cfg) {
  if (!s_link) { return; }
  {   // bộ phần của lần trước chưa gửi xong: bỏ, chỉ cấu hình mới nhất có nghĩa
    const OutLock ol;
    for (TxQueue* t : s_txQueues) {
      for (auto it = t->q.begin(); it != t->q.end();) { if (it->kind == "config") { t->bytes -= it->payload.length(); it = t->q.erase(it); } else { ++it; } }
    }
  }
  if (cfg.length() <= kConfigPlainMax) { publish("config", cfg, true); return; }
  publish("config", "", true);
  const String id = sha256Hex(reinterpret_cast<const uint8_t*>(cfg.c_str()), cfg.length()).substring(0, 16);
  const unsigned n = (cfg.length() + kConfigPartBytes - 1U) / kConfigPartBytes;
  for (unsigned i = 0; i < n; i++) {
    const String z = b64enc(cfg.substring(i * kConfigPartBytes, min<unsigned>(cfg.length(), (i + 1U) * kConfigPartBytes)));
    String s;
    s.reserve(z.length() + 80U);
    s += "{\"cfg\":\""; s += id; s += "\",\"i\":"; s += i; s += ",\"n\":"; s += n; s += ",\"z\":\""; s += z; s += "\"}";
    publish("config", s, false);
  }
  logf("Cấu hình %u byte: gửi lên cloud thành %u phần", static_cast<unsigned>(cfg.length()), n);
}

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

String s_lastRpcRid, s_lastRpcBody; int s_lastRpcSt = 0;   // trả lời gần nhất: server phát lại yêu cầu thì gửi lại, không làm lại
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
  const bool checked = actRun("rpc: chống phát lại", [&] {   // s_seenIds dùng chung với lệnh cloud (main)
    const uint32_t now = millis();
    for (auto it = s_seenIds.begin(); it != s_seenIds.end();) { if (now - it->second > kSeenIdTtlMs) { it = s_seenIds.erase(it); } else { ++it; } }
    const String seenKey = "rpc:" + rid;
    if (s_seenIds.count(seenKey)) { dup = true; } else { s_seenIds[seenKey] = now; }
  });
  // chưa kiểm được chống phát lại (main bận) thì KHÔNG làm — trước đây yêu cầu vẫn chạy mà không được ghi nhận, phát lại lọt qua
  if (!checked) { rpcReply(rid, 503, "{\"Ok\":false,\"Err\":\"busy\"}"); return; }
  if (dup) {   // phát lại: KHÔNG làm lại; đúng yêu cầu vừa làm (trả lời có thể đã mất) thì gửi lại trả lời, còn lại im lặng
    if (rid == s_lastRpcRid) { logf("Cài đặt từ xa: nhận lại yêu cầu đã làm — gửi lại trả lời"); rpcReply(rid, s_lastRpcSt, s_lastRpcBody); }
    return;
  }
  const String b = d["b"] | ""; const String enc = d["enc"] | ""; String body;
  if (b.length() && (enc != "b64" || !b64dec(b, body))) { rpcReply(rid, 415, "{\"Ok\":false,\"Err\":\"bad_body_encoding\"}"); return; }
  const String m = d["m"] | ""; const String p = d["p"] | ""; const String adm = d["adm"] | ""; const String appr = d["appr"] | ""; String resp;
  const int st = apiRpc(m, p, body, adm, appr, resp);
  logf("Cài đặt từ xa (%s): %s %s → %d", adm.c_str(), m.c_str(), p.c_str(), st);
  s_lastRpcRid = rid; s_lastRpcSt = st; s_lastRpcBody = resp;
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
uint32_t s_rxAt = 0;                         // lệnh đang xử lý: millis() lúc nhận từ broker
String s_latId; uint32_t s_latAt = 0;        // phản hồi vừa tạo, chờ lên modem để báo thời gian (cmdTrace.js của server)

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
  if (trusted && id.length()) {
    if (const String* done = doneAck(id)) { logf("Lệnh %s đã làm rồi — gửi lại phản hồi", id.c_str()); sendAck(*done); return; }
  }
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
      otaAllow(r["ttl"] | kOtaWindowSec, String(r["by"] | ""), String(r["ver"] | ""));
      if (id.length()) { const String a = ack(id, true); rememberAck(id, a); sendAck(a); }   // server ngừng phát lại
    } else if (sys == "ota_cancel") {
      // chủ trạm bấm "Hủy" khi đang tải firmware: dừng tải, đóng cửa sổ cho phép (chỉ THU HẸP quyền; vẫn cần chữ ký server)
      if (!trusted) { logf("Bỏ ota_cancel không có chữ ký server"); return; }
      otaCancel(String(r["by"] | ""));
      if (id.length()) { const String a = ack(id, true); rememberAck(id, a); sendAck(a); }
    } else if (sys == "modem_at") {
      // webapp (Quản lý 4G) hỏi modem: loạt lệnh AT CHỈ ĐỌC. Chỉ nhận có chữ ký server; modem tự kiểm danh sách lệnh cho phép.
      if (!trusted || !id.length()) { logf("Bỏ modem_at không có chữ ký server / id"); return; }
      String e; const bool ok = modemAtRemote(id, r["cmds"].as<JsonArrayConst>(), e);
      const String a = ack(id, ok, e); rememberAck(id, a); sendAck(a);
    } else if (sys == "modem_sms") {
      // webapp (Quản lý 4G) hỏi nhà mạng bằng SMS (số dư, dung lượng…): chỉ nhận có chữ ký server; modem tự kiểm đầu số + nội dung
      if (!trusted || !id.length()) { logf("Bỏ modem_sms không có chữ ký server / id"); return; }
      String e; const bool ok = modemSmsRemote(id, String(r["to"] | ""), String(r["text"] | ""), e);
      const String a = ack(id, ok, e); rememberAck(id, a); sendAck(a);
    } else if (sys == "reboot") {
      // chủ trạm bấm "Khởi động lại" trên webapp (Face ID/TOTP ở server). Chữ ký server + ts/id (checkReplay) chặn phát lại.
      if (!trusted || !id.length()) { logf("Bỏ lệnh reboot không có chữ ký server / id"); return; }
      sendAck(ack(id, true));
      otaRemoteReboot(String(r["by"] | ""));
    } else if (sys == "setup_begin") {
      // chủ trạm bấm "Mở cài đặt tại chỗ" trên webapp: thợ cài đặt không phải mở tủ nhấn BOOT. Phiên này không ghép PC / đổi tài khoản được.
      if (!trusted || !id.length()) { logf("Bỏ lệnh setup_begin không có chữ ký server / id"); return; }
      const bool ok = mobileEnabled() && apiOpenWindowRemote(SETUP_WINDOW_MS);
      const String a = ack(id, ok, ok ? String("") : String("mobile_off")); rememberAck(id, a); sendAck(a);
      if (ok) { ioBeep(80); evLog("setup_begin", "Chủ trạm " + String(r["by"] | "") + " mở cài đặt tại chỗ từ webapp", true); }
      s_republish = true;
    } else if (sys == "setup_end") {
      // chủ trạm bấm "Kết thúc cài đặt" trên webapp: đã nhấn BOOT nhưng không cài nữa → đóng cửa sổ, huỷ phiên KTV, tắt Wi-Fi cài đặt
      if (!trusted || !id.length()) { logf("Bỏ lệnh setup_end không có chữ ký server / id"); return; }
      const String a = ack(id, true); rememberAck(id, a); sendAck(a);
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
    if (len < 1024 && raw.indexOf("\"sys\":\"time\"") >= 0) {
      if (!actRun("giờ từ server", [&] { onServerTime(raw); })) { logf("Giờ từ server: main bận — bỏ, lần hỏi sau đặt lại"); }
    } else { otaOnFw(payload, len);   // ghi flash: I/O, ở thread này
    }
    return;
  }
  if (String(topic) == b + "/rpc") { if (len > 0 && len <= kRpcMaxBytes) { onRpc(String(reinterpret_cast<const char*>(payload), len)); } return; }
  if (String(topic) != b + "/cmd" || len == 0) { return; }
  if (len > kCmdMaxBytes) { logf("Cloud→GW: bỏ lệnh quá dài (%u byte)", len); return; }
  String raw(reinterpret_cast<const char*>(payload), len);
  const uint32_t rxAt = s_rxAt;
  CmdWrite w;
  if (!actRun("lệnh cloud", [&] { cmdLogic(raw, tIn, w); })) { logf("Lệnh cloud: main bận — bỏ (server gửi lại / người dùng bấm lại)"); return; }
  if (!w.on) { return; }
  const uint32_t tW0 = micros();
  const String e = engineWrite(w.child, w.key, w.v, true);   // kiểm + cập nhật trạng thái trên main; RS485 chờ ở thread này
  const uint32_t tW1 = micros();
  JsonDocument a; deserializeJson(a, ack(w.id, e.length() == 0, e));
  const JsonArray t = a["t"].to<JsonArray>();   // chẩn đoán độ trễ (ms): kiểm chữ ký, ghi đầu ra, lượt dài nhất của thread cloud ~10 s gần đây
  t.add((w.tSig - w.tIn) / 1000); t.add((tW1 - tW0) / 1000); t.add(max(s_loopMax, s_loopMaxPrev));
  const uint32_t madeAt = millis();
  const JsonArray m = a["m"].to<JsonArray>();   // mốc millis() của board: nhận lệnh, tạo phản hồi — server tính thời gian từng chiều
  m.add(rxAt); m.add(madeAt);
  String s; serializeJson(a, s);
  rememberAck(w.id, s);
  s_latId = w.id; s_latAt = madeAt;
  sendAck(s);
}

/// Callback PubSubClient (đang giữ khoá MQTT): chỉ chép vào đúng hàng. Hàng đầy (server dồn dập / task cloud chậm) → bỏ gói mới, ghi log.
void onMessage(char* topic, uint8_t* payload, unsigned int len) {   // NOLINT(misc-const-correctness): chữ ký do PubSubClient quy định
  InMsg m{String(topic), std::string(reinterpret_cast<const char*>(payload), len)};
  InQueue& t = m.topic.endsWith("/cmd") ? s_inControl
             : m.topic.endsWith("/fw") && len < 1024U && m.payload.find("\"sys\":\"time\"") != std::string::npos ? s_inMonitor : s_inUpdate;
  if (t.q.size() >= t.maxCount || t.bytes + len > t.maxBytes) { logErr("Cloud→GW: hàng đợi %s đầy — bỏ gói %s (%u byte)", t.name, topic, len); return; }
  t.bytes += len;
  m.at = millis();
  t.q.push_back(std::move(m));
}

/// Lấy một gói khỏi hàng đợi nhận rồi xử lý (KHÔNG giữ khoá MQTT khi xử lý). false = hàng rỗng.
bool handleNext(InQueue& t) {
  InMsg m;
  {
    const MqLock l;
    if (t.q.empty()) { return false; }
    m = std::move(t.q.front()); t.q.pop_front(); t.bytes -= m.payload.size();
  }
  s_rxAt = m.at;
  handleMsg(m.topic.c_str(), reinterpret_cast<const uint8_t*>(m.payload.data()), static_cast<unsigned>(m.payload.size()));
  wdtFeedSelf();
  return true;
}

/// Task cloud: hết điều khiển, rồi hết giám sát, rồi MỘT gói cập nhật — lệnh mới đọc được xen giữa hai gói cập nhật.
void drainInbox() {
  while (handleNext(s_inControl)) {}
  while (handleNext(s_inMonitor)) {}
  handleNext(s_inUpdate);
}

// ---------------------------------------------------------------- HTTPS tới server (chứng chỉ kiểm bằng bộ CA của ESP-IDF)
struct HttpBuf { String body, date; uint32_t retryAfter = 0; };
esp_err_t httpEvent(esp_http_client_event_t* e) {   // NOLINT(misc-const-correctness): chữ ký do esp_http_client quy định
  if (!e) { return ESP_OK; }
  auto* b = static_cast<HttpBuf*>(e->user_data);
  if (!b) { return ESP_OK; }
  if (e->event_id == HTTP_EVENT_ON_DATA && b->body.length() < kHttpBodyMax) { b->body.concat(reinterpret_cast<const char*>(e->data), e->data_len > 0 ? static_cast<unsigned>(e->data_len) : 0u); }
  if (e->event_id == HTTP_EVENT_ON_HEADER && strcasecmp(e->header_key, "Date") == 0) { b->date = e->header_value; }
  if (e->event_id == HTTP_EVENT_ON_HEADER && strcasecmp(e->header_key, "Retry-After") == 0) { b->retryAfter = static_cast<uint32_t>(String(e->header_value).toInt()); }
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
  const bool set = actRun("giờ theo header Date", [&] {   // đặt giờ hệ thống trên main (không đua với logic hẹn giờ / chữ ký lệnh)
    if (timeSynced()) { return; }
    struct timeval tv{}; tv.tv_sec = static_cast<decltype(tv.tv_sec)>(epoch);
    settimeofday(&tv, nullptr);
    rtcNoteNetTime();   // RTC chưa có giờ hợp lệ (nên mới tới đây) → ghi giờ server xuống RTC
    logf("Đặt giờ theo server: %s", date.c_str());
  });
  if (!set) { logf("Giờ theo header Date: main bận — bỏ, lần gọi HTTPS sau đặt lại"); }
}

/// HTTPS (chứng chỉ CA của ESP-IDF) tới VPS, hoặc http:// tới server cài trên PC trong LAN (trường hợp offline, không có CA công khai).
volatile bool s_via4g = false;   // đường đang dùng: modem 4G (cầu trên RS485) hay Wi-Fi/dây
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
#ifndef GW_SIM
  // TLS KHÔNG chạy ở lõi 0 (cùng lõi task di / modem / dns / lan): HTTPS gọi từ lõi 0 (trang /m, ghép tài khoản) do task cloud (lõi 1) chạy thay.
  // Đo 2026-12-13: cùng một lần bắt tay ~3 s ở lõi 1 (tls.probe) không làm trễ task nào quá 18 ms, còn ở lõi 0 task di quá hạn watchdog.
  if (xPortGetCoreID() == 0 && s_cloudTask != nullptr && selfThread() != s_cloudThread) { return httpsViaCloud(url, body, bearer, get, resp); }
#endif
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
  // Đường 4G: TCP tới cầu nội bộ (socket B của modem), TLS vẫn gửi SNI + kiểm chứng chỉ theo tên máy chủ API; modem tự phân giải tên
  const bool via = s_via4g && url.startsWith("https://");
  const String host = hostOf(url);
  String target = url;
  if (via) {
    if (host != modemApiHost()) { s_httpsErr = "host_not_via_4g"; logf("HTTPS %s lỗi: đường 4G chỉ tới được %s", url.c_str(), modemApiHost().c_str()); return -1; }
    const int slash = url.indexOf('/', 8);
    target = "https://127.0.0.1:" + String(modemApiPort()) + (slash >= 0 ? strFrom(url, slash) : String("/"));
    for (const uint32_t t0 = millis(); !modemLinkReady() && millis() - t0 < kModemHttpWaitMs;) { wdtFeedSelf(); delay(200); }
    if (!modemLinkReady()) { s_httpsErr = "modem_link_down"; logf("HTTPS %s lỗi: đường 4G chưa mở", url.c_str()); return -1; }
  } else {
    IPAddress ip; String de;
    if (!netResolve(host, ip, kHttpDnsMs, &de)) { s_httpsErr = de; logf("HTTPS %s lỗi: %s", url.c_str(), de.c_str()); return -1; }
  }
  wdtFeedSelf();
  esp_http_client_config_t c = {};
  if (via) { c.common_name = host.c_str(); }
  c.url = target.c_str(); c.method = get ? HTTP_METHOD_GET : HTTP_METHOD_POST; c.timeout_ms = kHttpTimeoutMs;
  // Máy chủ LAN (docs/LAN-ONLY.md): có CA nội bộ (CloudApiCa, chỉ đặt tại chỗ) → CHỈ tin CA đó, không tin bộ CA công cộng; không có → như cũ.
  String apiCa; { const Lock lk; apiCa = g_cfg.apiCa; }
  if (apiCa.length()) { c.cert_pem = apiCa.c_str(); } else { c.crt_bundle_attach = esp_crt_bundle_attach; }
  c.event_handler = httpEvent; c.user_data = &b;
  esp_http_client_handle_t h = esp_http_client_init(&c);
  if (!h) { s_httpsErr = "init_failed"; return -1; }
  if (via) {
    esp_http_client_set_header(h, "Host", host.c_str());
    esp_http_client_set_header(h, "Connection", "close");   // socket B của modem là MỘT phiên TCP: server phải đóng để lần sau bắt tay trên phiên mới
  }
  esp_http_client_set_header(h, "Content-Type", "application/json");
  esp_http_client_set_header(h, "X-Gateway-Version", FW_VERSION);
  esp_http_client_set_header(h, "X-Gateway-Kind", "mcu");
  const String auth = "Bearer " + bearer;
  if (bearer.length()) { esp_http_client_set_header(h, "Authorization", auth.c_str()); }
  if (!get) { esp_http_client_set_post_field(h, body.c_str(), static_cast<int>(body.length())); }
  const uint32_t perfT0 = millis();
  esp_err_t e = ESP_OK;
  { const BlockScope bs("https"); e = esp_http_client_perform(h); }
  if (e != ESP_OK) { logf("HTTPS perform lỗi sau %u ms: %s · errno %d · POST %u B · RAM trống %u B, khối liền %u B", static_cast<unsigned>(millis() - perfT0), esp_err_to_name(e), esp_http_client_get_errno(h), static_cast<unsigned>(get ? 0U : body.length()), static_cast<unsigned>(ESP.getFreeHeap()), static_cast<unsigned>(ESP.getMaxAllocHeap())); }
  // 4G: phiên TCP của socket B có thể vừa bị server đóng, modem đang nối lại → lỗi NỐI (yêu cầu chưa đi) thì thử lại
  for (int k = 1; via && e == ESP_ERR_HTTP_CONNECT && k < kModemHttpTries; k++) {
    for (const uint32_t t0 = millis(); millis() - t0 < kModemHttpRetryMs;) { wdtFeedSelf(); delay(200); }
    e = esp_http_client_perform(h);
    wdtFeedSelf();
  }
  const int st = e == ESP_OK ? esp_http_client_get_status_code(h) : -1;
  esp_http_client_cleanup(h);
  wdtFeedSelf();
  timeFromDate(b.date);
  resp = b.body;
  if (e != ESP_OK) { s_httpsErr = esp_err_to_name(e); logf("HTTPS %s lỗi: %s", url.c_str(), s_httpsErr.c_str()); }
  if (busyStatus(st)) { const uint32_t w = s_httpBusy.note(b.retryAfter); logf("HTTPS %s: server bận (HTTP %d) — việc nền chờ %u s", url.c_str(), st, static_cast<unsigned>(w / 1000U)); }
  else if (st > 0 && st < 500) { s_httpBusy.clear(); }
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
    if (!s_pinIdleTele && kit["storeEveryMs"].is<int>() && kit["storeEveryMs"].as<int>() >= 0) { c["CloudIdleTelemetryMs"] = kit["storeEveryMs"].as<int>(); }
    if (kit["retentionDays"].is<int>() && kit["retentionDays"].as<int>() >= 0) { c["CloudRetentionDays"] = kit["retentionDays"].as<int>(); }
    if (kit["telemetryMinMs"].is<int>() && kit["telemetryMinMs"].as<int>() > 0) { c["CloudTelemetryMinMs"] = kit["telemetryMinMs"].as<int>(); c["CloudTelemetryFastMs"] = kit["telemetryMinMs"].as<int>(); }
    const JsonObjectConst m = kit["mqtt"];
    if (!m.isNull()) {
      if (m["username"].is<const char*>()) { c["CloudUser"] = String(m["username"].as<const char*>()); }
      if (m["password"].is<const char*>()) { setCloudPassword(m["password"].as<const char*>()); }
      // Board CHỈ nối WSS (ô CloudWs*). Ô MQTTS + ghim vẫn ghi như bản cũ: OTA quay về bản ≤ mcu-0.4.x thì bản đó nối lại được.
      const String pins = pinsOfKit(m); if (pins.length()) { c["CloudPinSha256"] = pins; }
      if (m["direct"].is<bool>()) { c["CloudDirect"] = m["direct"].as<bool>(); }   // admin có thể tắt đường thẳng (bị tấn công)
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
  const uint32_t t0 = millis();
#ifndef GW_SIM
  const auto stage = [&](const char* w) { logf("Đăng ký [%s] +%u ms · RAM trống %u B, khối liền %u B", w, static_cast<unsigned>(millis() - t0), static_cast<unsigned>(ESP.getFreeHeap()), static_cast<unsigned>(ESP.getMaxAllocHeap())); };
#else
  const auto stage = [&](const char*) {};
#endif
  stage("bắt đầu");
  if (!timeSynced()) { String dummy; httpsJson(apiBase(api) + "/api/v1/gateway/login/start", "{}", "", dummy); stage("đã lấy giờ"); }   // lấy giờ từ header Date
  const int64_t ts = nowMs();
  JsonDocument body;
  body["fp"] = fingerprint(); body["pubkey"] = idPublicKey(); body["ts"] = ts;
  body["sig"] = idSign("register|" + String(uid) + "|" + String(ts));
  body["solution"] = g_cfg.solution;
  // đăng ký qua HTTPS: server chỉ nhận bản khai nhỏ — cấu hình lớn khai rỗng, gửi đủ theo phần sau khi nối MQTT (publishConfig)
  String cm = configMessage();
  if (cm.length() > kConfigPlainMax) { cm = "{\"devices\":[]}"; }
  JsonDocument cfgMsg; deserializeJson(cfgMsg, cm); body["config"] = cfgMsg;
  String req, resp; serializeJson(body, req);
  stage("đã dựng yêu cầu");
  logf("Đăng ký: yêu cầu %u B tới %s", static_cast<unsigned>(req.length()), apiBase(api).c_str());
  const int st = httpsJson(apiBase(api) + "/api/v1/gateway/register", req, token, resp);
  stage(st < 0 ? "HTTPS lỗi" : "HTTPS xong");
  logf("Đăng ký: HTTP %d, phản hồi %u B", st, static_cast<unsigned>(resp.length()));
  if (st < 200 || st >= 300) {
    const String e = st < 0 ? "không nối được server" : errorOf(resp, st);
    if (e == "device_blocked") { lockByServer(); msg = "Thiết bị đã bị khoá (báo mất) — liên hệ nhà cung cấp."; return false; }
    msg = e == "too_many_gateways" ? "Tài khoản đã đạt số gateway tối đa." : e == "invalid_proof" ? "Đồng hồ board lệch quá 5 phút so với server." :
          e == "already_owned" ? "Board đang thuộc tài khoản khác — nhấn BOOT rồi gắn bằng mã ghép của chủ mới." :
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
    if (st > 0 && errorOf(resp, st) == "device_blocked") { lockByServer(); msg = "Thiết bị đã bị khoá (báo mất) — liên hệ nhà cung cấp."; return false; }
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
  String url; { const Lock l; url = apiBase("") + "/api/v1/gateway/config"; }   // chạy trên task sync: g_cfg có thể đang được thay
  const int st = httpsJson(url, req, "", resp);
  if (st < 200 || st >= 300) {
    if (st > 0 && errorOf(resp, st) == "device_blocked") { lockByServer();   // admin khoá theo mã phần cứng
    }
    if (st > 0) { logf("Hỏi cấu hình server lỗi: %s", errorOf(resp, st).c_str()); }
    return;
  }
  JsonDocument k; if (deserializeJson(k, resp)) { return; }
  s_refreshChanged = false;
  if (!actRun("cấu hình từ server", [&] { refreshApply(k); })) { logf("Cấu hình từ server: main bận — áp dụng ở lần hỏi sau"); return; }
  s_refreshQuiet = s_refreshChanged ? uint8_t{0} : static_cast<uint8_t>(min<unsigned>(s_refreshQuiet + 1U, kRefreshQuietMax));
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
    if (!s_pinIdleTele && k["storeEveryMs"].is<int>() && k["storeEveryMs"].as<int>() >= 0) { setIf("CloudIdleTelemetryMs", k["storeEveryMs"]); }
    if (k["telemetryMinMs"].is<int>() && k["telemetryMinMs"].as<int>() > 0) { setIf("CloudTelemetryMinMs", k["telemetryMinMs"]); setIf("CloudTelemetryFastMs", k["telemetryMinMs"]); }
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
    // đường thẳng tới VPS (MQTTS ghim chứng chỉ): địa chỉ + dấu vân tay do server cấp, chỉ nhận qua https (đã kiểm CA)
    // cờ đường thẳng đến từ server qua cả HTTPS lẫn gói cấu hình đẩy (rpc có chữ ký): đổi thì nối lại ngay
    if (m["direct"].is<bool>() && (c["CloudDirect"] | true) != m["direct"].as<bool>()) { c["CloudDirect"] = m["direct"].as<bool>(); endpoint = true; changed = true; }
    if (!m.isNull() && apiBase("").startsWith("https://")) {
      const String pins = pinsOfKit(m);
      if (pins.length() && pins != String(c["CloudPinSha256"] | "")) { c["CloudPinSha256"] = pins; changed = true; }
      String u = m["mqtts"] | "";   // mqtts://host:port
      const int s = u.indexOf("://"); if (s >= 0) { u = strFrom(u, s + 3); }
      const int colon = u.lastIndexOf(':');
      if (pins.length() && colon > 0 && (String(c["CloudHost"] | "") != strRange(u, 0, colon) || (c["CloudPort"] | 0) != strFrom(u, colon + 1).toInt())) {
        c["CloudHost"] = strRange(u, 0, colon); c["CloudPort"] = strFrom(u, colon + 1).toInt(); c["CloudTransport"] = "mqtts";
        endpoint = true; changed = true;
      }
    }
  }
  if (changed) { storeSave(); storeApply(); g_rev++; logf("Cấu hình từ server đã đổi (gói / khoá ký / user%s)", endpoint ? " / địa chỉ broker WSS" : ""); }
  s_refreshChanged = changed || endpoint;
  if (endpoint) { cloudRestart(); }
}

/// Task "sync": hỏi lại cấu hình server định kỳ. HTTPS + ký chặn 1–3 s — làm trên task cloud thì lệnh điều khiển phải chờ.
TaskHandle_t s_syncTask = nullptr;
volatile bool s_syncReq = false;
void syncTask(void*) {
  wdtArm(WD_SYNC, kMaxBlockMs);
  for (;;) {
    wdtFeed(WD_SYNC);
    simHangPoint("sync");
    if (s_syncReq) { s_syncReq = false; refreshConfig(); }
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(kSyncIdleMs));
  }
}

/// Một phiên TLS được BẮT TAY mỗi lúc (cần RAM trong liền): nối MQTT giữ chung khoá với HTTPS.
struct HttpsHold {
  HttpsHold() {
    const uint32_t t0 = millis();
    while (millis() - t0 < kHttpsHoldMaxMs) {   // báo sống CÓ HẠN; quá hạn thì lockTake: kẹt thật sẽ bị bắt
      if (xSemaphoreTakeRecursive(s_httpMx, pdMS_TO_TICKS(500)) == pdTRUE) { return; }
      wdtFeedSelf();
    }
    lockTake(s_httpMx, "https");
  }
  ~HttpsHold() { xSemaphoreGiveRecursive(s_httpMx); }
  HttpsHold(const HttpsHold&) = delete; HttpsHold& operator=(const HttpsHold&) = delete; HttpsHold(HttpsHold&&) = delete; HttpsHold& operator=(HttpsHold&&) = delete;
};

// ---------------------------------------------------------------- MQTT qua WebSocket (wss://, CHỈ kênh này)
/// Nối MQTT qua WSS. TLS kiểm CA (bộ chứng chỉ gốc của ESP-IDF) + tên miền — không ghim chứng chỉ (Cloudflare đổi chứng chỉ định kỳ).
/// Mỗi bước có hạn và báo sống giữa các bước: DNS ≤ 4 s · TCP ≤ 5 s · bắt tay TLS ≤ 8 s · bắt tay WebSocket ≤ 5 s ·
/// mỗi lần gửi/nhận ≤ 5 s (SO_SNDTIMEO/RCVTIMEO = hạn nối) — không bước nào chạm hạn watchdog 15 s của task cloud.
/// Cấu hình còn của bản MQTTS cũ (chưa có địa chỉ WSS) → hỏi server qua HTTPS trước (refreshApply ghi địa chỉ WSS).
// ĐƯỜNG NỐI CLOUD theo THỨ TỰ ƯU TIÊN do người cài đặt chọn (modemRoute: d dây · w Wi-Fi · g 4G; "g" = chỉ 4G, "w" = chỉ Wi-Fi, "dwg" = dây → Wi-Fi → 4G).
// Đi đường đầu tiên trong thứ tự đang có mạng và chưa hỏng; nối cloud hỏng kRouteFailMax lần liên tiếp thì tạm bỏ đường đó kRouteRetryMs
// (rồi thử lại đúng MỘT lần) và sang đường kế — board luôn online khi còn một đường trong danh sách có Internet. Chỉ một đường thì không bỏ.
// Đường dây / Wi-Fi vừa lên phải ổn định kRouteStableMs mới được chuyển sang (tránh chập chờn).
char s_ch = 0;                          // đường đang dùng: 'd' · 'w' · 'g'
int s_chFails[3] = {0, 0, 0};
uint32_t s_chRetryAt[3] = {0, 0, 0}, s_chUpAt[3] = {0, 0, 0};
int chIdx(char c) { return c == 'd' ? 0 : c == 'w' ? 1 : 2; }
bool chUp(char c) { return c == 'd' ? netEthUp() : c == 'w' ? netWifiUp() : true; }   // 4G: có modem là coi như sẵn sàng (nối được hay không do lần nối cloud quyết định)

char pickChannel() {
  String r = modemRoute();
  if (r.length() == 0U) { r = "dw"; }
  const uint32_t now = millis();
  for (size_t i = 0; i < r.length(); i++) {   // theo dõi thời điểm dây / Wi-Fi vừa lên
    const int k = chIdx(r[i]);
    if (!chUp(r[i])) { s_chUpAt[k] = 0; } else if (s_chUpAt[k] == 0U) { s_chUpAt[k] = now != 0U ? now : 1U; }
  }
  char fallback = 0;
  for (size_t i = 0; i < r.length(); i++) {
    const char c = r[i]; const int k = chIdx(c);
    if (!chUp(c)) { continue; }
    if (fallback == 0) { fallback = c; }
    if (c != s_ch && c != 'g' && now - s_chUpAt[k] < kRouteStableMs) { continue; }
    if (s_chFails[k] >= kRouteFailMax) {
      if (static_cast<int32_t>(now - s_chRetryAt[k]) < 0) { continue; }
      s_chFails[k] = kRouteFailMax - 1;   // hết hạn chờ: thử lại MỘT lần, hỏng nữa thì bỏ tiếp
    }
    return c;
  }
  return fallback != 0 ? fallback : r[0];   // đường nào cũng hỏng / chưa lên: ở lại đường đầu danh sách (đường nào hết hỏng thì lên lại)
}
/// Có đi đường 4G không (kèm đặt đường mặc định của hệ điều hành cho dây / Wi-Fi).
bool want4g() {
  const char c = pickChannel();
  if (c != s_ch) { logf("Cloud: đường nối %s → %s", s_ch ? (s_ch == 'd' ? "dây" : s_ch == 'w' ? "Wi-Fi" : "4G") : "—", c == 'd' ? "dây" : c == 'w' ? "Wi-Fi" : "4G"); s_ch = c; }
  if (c != 'g') { netPreferChannel(c); }
  return c == 'g';
}
void noteConnect(bool ok) {
  if (s_via4g) { modemLinkResult(ok); }
  const int k = chIdx(s_ch);
  if (ok) { s_chFails[k] = 0; return; }
  if (++s_chFails[k] >= kRouteFailMax) { s_chRetryAt[k] = millis() + kRouteRetryMs; if (s_chRetryAt[k] == 0U) { s_chRetryAt[k] = 1U; } }
}

/// KÊNH board đang dùng để gửi dữ liệu: bản tin riêng <base>/link ("4g" | "wifi" | "eth", retain). Chỉ vài chục byte, gửi khi vừa nối và
/// khi đổi kênh — KHÔNG kèm vào telemetry / config (tốn data 4G). Wi-Fi đứng trước dây theo mức ưu tiên định tuyến của ESP-IDF.
String s_linkKind;
uint32_t s_simAt = 0;   // lần báo hằng ngày gần nhất (0 = chưa báo từ khi khởi động)
uint32_t s_netAt = 0, s_netDay = 0;   // lần báo bộ đếm đường mạng gần nhất (netmeter.cpp)
void publishLinkKind(bool always) {
  String w, e; netLan(w, e);
  const String k = s_via4g ? "4g" : w.length() ? "wifi" : "eth";
  if (!always && k == s_linkKind) { return; }
  if (publish("link", k, true)) { s_linkKind = k; }
}

// LÝ DO RỚT KẾT NỐI (docs/KEEPALIVE.md): ghi lúc phát hiện vào hộp thư chẩn đoán (diag.cpp) — giữ kèm giờ cho tới khi gửi được
// bằng fwq {q:"dc"} (server lưu gateway_drops, admin xem ở thẻ gateway). Lần nối đầu sau khởi động = bản "boot" (mở ở cloudBegin).
uint32_t s_connAt = 0;
String s_connErr;   // vì sao lần nối gần nhất hỏng (connectMqtt)

void noteDrop(const char* code, const String& text) {
  const uint32_t now = millis();
  uint32_t rx = 0, tx = 0;
  { const MqLock l; rx = s_ws.rxAt(); tx = s_ws.txAt(); }
  const uint32_t up = s_connAt != 0U ? (now - s_connAt) / 1000U : 0U;
  const uint32_t rxIdle = (now - rx) / 1000U;
  diagDropBegin(code, text.c_str(), s_linkKind.c_str(), up, rxIdle, (now - tx) / 1000U);
  healthNoteDrop();
  logf("Mất kết nối cloud: %s — %s (đã nối %u s, lần nhận cuối %u s trước)", code, text.c_str(), static_cast<unsigned>(up), static_cast<unsigned>(rxIdle));
}

/// Vừa thấy mất kết nối giữa chừng: tìm lý do GỐC. Đường 4G: lỗi phía modem có trước (TLS/TCP đóng chỉ là hệ quả).
void noteLost() {
  const String mf = modemTakeFault();
  struct Why { int st = 0; const char* code = ""; String text; };
  const Why w = [] { const MqLock l; return Why{s_mqtt.state(), s_ws.whyCode(), s_ws.whyText()}; }();   // chép dưới khoá MQTT
  if (s_directUpAt != 0U) {   // phiên thẳng đứt: đứt sớm = đường thẳng không ổn, đủ lâu = tính lại từ đầu
    if (millis() - s_directUpAt < kDirectStableMs) { noteDirectFail(); } else { s_directFails = 0; }
    s_directUpAt = 0;
  }
  if (s_via4g && mf.length()) { noteDrop("modem", mf); }
  else if (w.st == MQTT_CONNECTION_TIMEOUT) { noteDrop("ping", "không có PINGRESP sau " + String(kMqttPingSec) + " s"); }
  else if (w.code[0] != 0) { noteDrop(w.code, w.text); }
  else { noteDrop("lost", "PubSubClient mã " + String(w.st)); }
}

/// MQTT: đăng nhập + đăng ký topic trên phiên TLS đã mở sẵn (WSS hoặc thẳng).
bool connectMqtt() {
  const BlockScope bs("mqtt-conn");
  bool wss = false;
  { const Lock lk; wss = g_cfg.cloudWsHost.length() && g_cfg.cloudWsPort > 0; }
  if (!wss) {
    logf("Cloud: chưa có địa chỉ broker WSS — hỏi server");
    refreshConfig();
    { const Lock lk; wss = g_cfg.cloudWsHost.length() && g_cfg.cloudWsPort > 0; }
    if (!wss) { logf("Cloud: server chưa cấp địa chỉ WSS — thử lại sau"); s_connErr = "server chưa cấp địa chỉ WSS"; return false; }
    s_restart = false;   // vừa nhận địa chỉ mới: nối luôn lượt này
  }
  const HttpsHold tls;
  // bản sao cấu hình (dưới g_lock): task lan có thể thay g_cfg bất cứ lúc nào — không đọc String của g_cfg khi đang nối
  String host, path, user, site, device, b, dHost, dPins; int port = 0, dPort = 0; bool dAllow = true;
  { const Lock lk; dHost = g_cfg.cloudHost; dPort = g_cfg.cloudPort; dPins = g_cfg.cloudPin; dAllow = g_cfg.cloudDirect; host = g_cfg.cloudWsHost; port = g_cfg.cloudWsPort; path = g_cfg.cloudWsPath; user = g_cfg.cloudUser; site = g_cfg.site; device = g_cfg.device; b = "gw/" + g_cfg.mqttId; }
  const String pass = cloudPassword();
  // Luôn có HAI đường tới server: thẳng (MQTTS tới IP VPS, không cần DNS) và Cloudflare (WSS, cần DNS). Mất một đường không được làm mất đường kia.
  const bool directEligible = dAllow && dHost.length() && dPort > 0 && dPins.length() && (s_via4g ? modemHasDirect() : kDirectOnLan);
  bool wssDnsOk = true; String wssDnsErr;
  wdtWhere("dns");
  if (!s_via4g) {   // đường 4G: modem tự phân giải tên
    IPAddress ip; String de;
    if (!netResolve(host, ip, kMqttResolveMs, &de)) {
      logf("Cloud: %s (%s)", de.c_str(), host.c_str()); wssDnsOk = false; wssDnsErr = "DNS: " + de;
      if (!directEligible) { s_connErr = wssDnsErr; return false; }   // còn đường thẳng (IP) thì vẫn thử: DNS hỏng không được cắt cả hai đường
    }
  }
  wdtFeedSelf();
  wdtWhere("configMessage");
  const String cfgMsg = configMessage();   // lấy g_lock TRƯỚC khoá MQTT: khoá MQTT luôn là khoá trong cùng (không vòng khoá)
  const String st0 = engineStatus() == "plc_fault" ? "plc_fault" : "online";
  const String key = connKey();
  const MqLock l;
  s_ws.stop();
  s_directUpAt = 0;
  s_busyAnswer = false; s_retryAfter = 0;
  if (s_devBusy > 0) { s_devBusy = s_devBusy - 1; s_busyAnswer = true; s_retryAfter = s_devRetryAfter; s_connErr = "giả lập: server bận (503)"; return false; }
  const String id = "scada-" + site + "-" + device + "-" + String(static_cast<uint32_t>(ESP.getEfuseMac()), HEX);
  const String will = b + "/status";
  // phiên MQTT trên đường vừa mở (WSS hoặc thẳng): đăng nhập, LWT = offline
  const auto signIn = [&](const String& toHost, uint16_t toPort) {
    s_mqttHost = toHost;   // PubSubClient chỉ giữ CON TRỎ tới tên host → biến sống suốt chương trình (thread cloud)
    s_mqtt.setServer(s_mqttHost.c_str(), toPort);
    s_mqtt.setKeepAlive(kMqttKeepAliveSec);   // giá trị BÁO broker trong CONNECT (broker ngắt sau 1,5×)
    if (s_mqtt.connect(id.c_str(), user.c_str(), pass.c_str(), will.c_str(), 1, true, "offline", true)) { return true; }
    logf("Cloud từ chối: mã %d", s_mqtt.state()); s_connErr = "broker từ chối, mã " + String(s_mqtt.state());
    if (s_mqtt.state() == MQTT_CONNECT_UNAVAILABLE) { s_busyAnswer = true; }   // CONNACK 3: broker báo tạm không phục vụ
    s_ws.stop(); return false;
  };
  bool up = false;
  {   // Modem vừa khởi động lại / nối lại 4G = đường mới, IP mới: các lần "đường thẳng hỏng" trước đó (thường do chính lần khởi động lại, hoặc do tải nặng
      // khiến cầu modem mất byte) không nói gì về đường mới. Không làm mới thì board kẹt 30 phút ở Cloudflare — qua 4G đường này chậm, hay hỏng TLS
      // (đo 2026-12-14: khởi động lại modem → mất cloud 160 s, đường thẳng thì nối lại trong vài giây).
    static uint32_t s_epochSeen = 0;
    const uint32_t ep = modemLinkEpoch();
    if (ep != s_epochSeen) {
      s_epochSeen = ep;
      if (s_via4g && (s_directFails != 0 || s_directOffUntil != 0U)) { s_directFails = 0; s_directOffUntil = 0; logf("Cloud: modem vừa nối lại 4G — thử lại đường thẳng tới VPS"); }
    }
  }
  if (s_directOffUntil != 0U && static_cast<int32_t>(millis() - s_directOffUntil) >= 0) { s_directOffUntil = 0; }
  // ĐƯỜNG THẲNG: chỉ qua 4G (đi qua Cloudflare từ nhà mạng di động bị mất gói / treo). Không được thì nối Cloudflare ngay trong lượt này.
  // MỘT hàm cho đường thẳng, dùng ở hai chỗ (đường chính và đường cuối cùng khi Cloudflare hỏng). Trả: 0 = không nối được, 1 = đã nối + đăng nhập,
  // 2 = broker báo bận (dừng: sang Cloudflare cũng cùng broker, chỉ thêm tải). count=false (đường cuối cùng) không tính vào số lần hỏng → không kéo dài thời gian hoãn.
  const auto tryDirect = [&](bool count) -> int {
    String derr; bool ok = false;
    wdtFeedSelf();   // mỗi bước chặn bên dưới (DNS tới 7 s, nối TCP 5 s + bắt tay TLS) tính hạn 15 s từ đây — hai lượt liền không được cộng dồn (wdt:cloud lặp mỗi ~30 s khi DNS hỏng, đo 2026-12-16)
    if (s_via4g) {
      s_tlsDirect.setHandshakeTimeout(kMqttHandshake4gSec);
      // Modem giữ sẵn kết nối TCP của socket C. Nếu nó còn mang phiên TLS cũ (board vừa khởi động / nối lại), lượt bắt tay đầu hỏng,
      // broker đóng socket và modem mở socket mới ngay → thử lại đúng một lần.
      for (int attempt = 0; attempt < (s_connFails == 0 ? 2 : 1) && !ok; attempt++) {   // đang hỏng liên tục (server bận / mạng): không nhân đôi lượt bắt tay
        if (attempt != 0) { delay(kDirectReopenMs); wdtFeedSelf(); }
        ok = s_ws.openDirect(s_tlsDirect, dHost, dPins, static_cast<int32_t>(kMqttConnectMs), derr, modemDirectPort());
        wdtFeedSelf();
      }
    } else {   // Wi-Fi / dây: MQTTS tới IP VPS (ghim chứng chỉ), không Cloudflare — nhanh hơn và không bị hạn đóng đường im của Cloudflare
      IPAddress dip;
      if (!netResolve(dHost, dip, kMqttResolveMs, &derr)) { wdtFeedSelf(); logf("Cloud: đường thẳng — %s (%s)", derr.c_str(), dHost.c_str()); if (count) { noteDirectFail(); } return 0; }
      s_tlsDirect.setHandshakeTimeout(kMqttHandshakeSec);
      ok = s_ws.openDirect(s_tlsDirect, dHost, dPins, static_cast<int32_t>(kMqttConnectMs), derr, 0, dip, static_cast<uint16_t>(dPort));
      wdtFeedSelf();
    }
    if (ok) { ok = signIn(dHost, static_cast<uint16_t>(dPort)); if (!ok && s_busyAnswer) { return 2; } } else { logf("Cloud: đường thẳng %s:%d — %s", dHost.c_str(), dPort, derr.c_str()); }
    wdtFeedSelf();
    if (ok) { s_directUpAt = millis(); if (s_directUpAt == 0U) { s_directUpAt = 1; } return 1; }
    if (count) { noteDirectFail(); }
    return 0;
  };
  // ĐƯỜNG THẲNG (ưu tiên): hỏng kDirectFails lần liền → Cloudflare kDirectRetryMs rồi thử lại. 4G: Cloudflare từ nhà mạng di động hay mất gói / treo.
  // Không được thì nối Cloudflare ngay trong lượt này.
  bool directTried = false;
  if (directEligible && s_directOffUntil == 0U) {
    directTried = true;
    const int r = tryDirect(true);
    if (r == 2) { return false; }
    up = (r == 1);
  }
  if (!up && s_via4g && !dAllow) { modemForceCloudflare(true); }   // admin tắt đường thẳng: bật lại socket Cloudflare của modem
  if (!up && s_via4g && !modemCloudflareOn()) {   // socket A đang tắt: chờ đường thẳng thử lại, hoặc modem bật A sau vài lần hỏng
    s_connErr = "đường Cloudflare đang tắt (đi đường thẳng)";
    return false;
  }
  if (!up) {
    bool wsUp = false;
    if (!wssDnsOk) {
      s_connErr = wssDnsErr;   // không phân giải được tên Cloudflare: lượt này không có đường Cloudflare (đã ghi log ở trên)
    } else {
      s_tls.setHandshakeTimeout(s_via4g ? kMqttHandshake4gSec : kMqttHandshakeSec);   // 4G: chuỗi chứng chỉ đi qua RS485 + modem — 8 s thường chưa đủ (log: hỏng -1 đúng ~8 s)
      // Thời gian chờ nối TCP: mặc định của thư viện 30 s → mất internet thì MỖI lần thử nối chặn task 30 s. Hạn này cũng là
      // SO_SNDTIMEO/RCVTIMEO của socket (mỗi lần gửi/nhận sau đó ≤ 5 s).
      String werr;
      wdtWhere("ws.open");
      wsUp = s_ws.open(host, static_cast<uint16_t>(port), path, static_cast<int32_t>(kMqttConnectMs), werr, s_via4g ? modemLinkPort() : uint16_t{0});
      if (!wsUp) {
        logf("Cloud: wss://%s%s — %s", host.c_str(), path.c_str(), werr.c_str()); s_connErr = std::move(werr);
        if (busyStatus(s_ws.rejectStatus())) { s_busyAnswer = true; s_retryAfter = s_ws.retryAfterSec(); }
      }
    }
    if (wsUp) {
      wdtFeedSelf();
      if (!signIn(host, static_cast<uint16_t>(port))) { return false; }
    } else if (!s_busyAnswer && directEligible && !directTried && s_directOffUntil != 0U) {
      // Cloudflare cũng không nối được (DNS / Cloudflare / mạng) mà đường thẳng đang bị hoãn: vẫn thử đường thẳng MỘT lần — luôn còn hai đường.
      // Không tính vào số lần hỏng (không kéo dài thời gian hoãn); nối được thì bỏ hoãn.
      logf("Cloud: Cloudflare không nối được — thử đường thẳng tới VPS dù đang hoãn");
      s_ws.stop();
      const int r = tryDirect(false);
      if (r != 1) { return false; }
      s_directOffUntil = 0; s_directFails = 0;
    } else {
      return false;
    }
  }
  s_mqtt.setKeepAlive(kMqttPingSec);        // nhịp board tự ping (ngắn hơn: giữ Cloudflare / NAT nhà mạng không đóng đường im)
  wdtFeedSelf();
  s_mqtt.subscribe((b + "/cmd").c_str(), 0);
  s_mqtt.subscribe((b + "/rpc").c_str(), 1);   // cài đặt từ xa (GatewayAdmin): chương trình logic, xem trạng thái/nhật ký
  s_mqtt.subscribe((b + "/fw").c_str(), 0);    // firmware qua MQTT khi HTTPS hỏng (board hỏi lại khi mất gói)
  s_connKey = key;
  if (s_ws.direct()) { logf("Đã nối cloud THẲNG %s:%d qua 4G (TLS, ghim chứng chỉ)", dHost.c_str(), dPort); }
  else { logf("Đã nối cloud wss://%s%s qua %s (TLS, kiểm CA + tên miền)", host.c_str(), path.c_str(), s_via4g ? "4G" : "Wi-Fi/dây"); }
  // đồng bộ lại trạng thái hiện tại lên cloud (các bản tin retain)
  s_lastStatus = st0;
  s_link = true;
  txReconnected();
  publish("status", s_lastStatus, true);
  publishLinkKind(true);
  wdtFeedSelf();
  publishConfig(cfgMsg);
  s_telePending = true;
  return true;
}
}  // namespace

/// MAIN (engine chốt một vòng đọc): cảnh báo ngưỡng + hàng đợi gửi bù + đánh dấu cần gửi telemetry.
void cloudOnNewData() {
  if (!engineHasValues()) { return; }
  s_telePending = true;   // telemetry dựng ở thread cloud lúc gửi (đường MQTT) — main không dựng JSON mỗi chu kỳ
  if (backfillDue(s_link)) { backfillRecord(engineTelemetryParts(), s_link); }   // offline + tới mốc lưu (mỗi LocalHistoryIntervalSec): đường sự kiện
  std::vector<String> fired; alertEvaluate(fired);
  for (const auto& a : fired) { logf("Cảnh báo: %s", a.c_str()); publish("alert", a, false); }   // cảnh báo tính tại gateway, server chỉ chuyển tiếp
}

void cloudSetTask(TaskHandle_t t) { s_cloudTask = t; }

/// THREAD CLOUD: NGỦ tới khi có việc — CPU nghỉ thay vì quét. Đã nối: select() trên socket MQTT tối đa kCloudWaitMs (gói đến → dậy ngay;
/// dữ liệu đã giải mã còn trong bộ đệm TLS → không ngủ). Chưa nối / tắt: chờ thông báo (main xếp gói gửi, yêu cầu báo khởi động lại)
/// tối đa kCloudIdleMs.
void cloudWait() {
  bool pending = false;
  { const OutLock ol; for (const TxQueue* t : s_txQueues) { for (const auto& m : t->q) { pending = pending || (s_link && !m.sent); } } }
  pending = pending || !s_inUpdate.q.empty();
  if (pending || s_goDownReq || s_restart || s_republish) { return; }
#ifndef GW_SIM
  if (s_link) {
    int fd = -1;
    { MqLock l; if (s_ws.available() > 0) return; fd = s_ws.fd(); }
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

/// Đường đang dùng + sóng (dBm). Wi-Fi: RSSI; 4G: CSQ → dBm; dây: không đo (false). Chạy ở thread cloud.
bool cloudSignal(int& dbm, char* kind, size_t cap) {
  String w, e; netLan(w, e);
  const bool g4 = s_via4g;
  const char* k = g4 ? "4g" : w.length() ? "wifi" : "eth";
  if (kind != nullptr && cap > 0U) { snprintf(kind, cap, "%s", k); }
  if (g4) { const int c = modemCsqNow(); if (c < 0 || c > 31) { return false; } dbm = c * 2 - 113; return true; }
#ifndef GW_SIM
  if (w.length() != 0U && WiFi.status() == WL_CONNECTED) { dbm = WiFi.RSSI(); return true; }
#endif
  return false;
}

/// Hàng đợi gửi (điều khiển / giám sát / cập nhật) đầy nhất, % theo số tin hoặc số byte: đầy là mất dữ liệu.
uint32_t cloudBacklogPct() {
  uint32_t worst = 0;
  const OutLock ol;
  for (const TxQueue* t : s_txQueues) {
    const uint32_t byCount = t->maxCount != 0U ? static_cast<uint32_t>((t->q.size() * 100U) / t->maxCount) : 0U;
    const uint32_t byBytes = t->maxBytes != 0U ? static_cast<uint32_t>((t->bytes * 100U) / t->maxBytes) : 0U;
    worst = max(worst, max(byCount, byBytes));
  }
  return worst;
}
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
  s_mqtt.setSocketTimeout(kMqttSocketSec);           // chờ phần còn lại của một gói (gói dở dang không giữ task cloud lâu; ws.cpp đóng trước khi hết hạn)
  s_mqtt.setCallback(onMessage);
  diagDropBegin("boot", bootReason().c_str(), "", 0, 0, 0);
  xTaskCreatePinnedToCore(syncTask, "sync", kStackSync, nullptr, 1, &s_syncTask, 1);
}

/// Cấu hình đổi: CHỈ nối lại khi thông số kết nối cloud đổi (như gateway C# không ngắt cloud khi tạm dừng thiết bị) —
/// đổi khác (thiết bị, nhãn, chu kỳ…) chỉ gửi lại bản tin config, webapp không thấy gateway "offline" chớp nhoáng.
bool cloudWanted() { return s_wanted; }
bool cloudVia4g() { return s_via4g; }
void cloudNoteUpdating() { s_lastStatus = "updating"; publish("status", s_lastStatus, true); }
bool cloudControlBusy() { return s_lastCmdAt != 0U && millis() - s_lastCmdAt < kOtaYieldAfterCmdMs; }
bool cloudLinkOk() { return s_link; }   // MQTT đang nối = đường mạng hiện tại ra được Internet (cờ — đọc được từ mọi task)
void cloudPinIdleTele(bool on) { s_pinIdleTele = on; }
bool cloudPublishFwq(const String& json) { return publish("fwq", json, false); }
void cloudRestart() {
  const String k = connKey();
  if (k != s_connKey) { s_restart = true; } else { s_republish = true; }
}

bool cloudAction(const String& action, const String& api, const String& value, String& msg) {
  if (!netUp() && !s_via4g) { msg = "Board chưa có mạng."; return false; }
  if (action == "register") { return doRegister(api, value, msg); }
  if (action == "enroll") { return doEnroll(api, value, msg); }
  msg = action == "password" ? "Gateway Waveshare không dùng mật khẩu: PC admin được ghép bằng nút BOOT (hoặc đăng nhập webapp), sau đó vào tự động."
      : action == "migrate" ? "Board không chuyển được sang máy khác — đăng ký lại board mới." : "việc cloud không hợp lệ";
  return false;
}

bool cloudOwnsBoard(const String& webToken, String& why) {
  if (!mqttIdOk(g_cfg.mqttId)) { why = "board_not_registered"; return false; }   // chưa đăng ký server nào: chỉ ghép được bằng nút BOOT
  if (!netUp() && !s_via4g) { why = "server_unreachable"; return false; }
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

void cloudAckStats(JsonObject out) {
  out["N"] = static_cast<uint32_t>(s_ackN); out["Le1s"] = static_cast<uint32_t>(s_ackLe1); out["Le3s"] = static_cast<uint32_t>(s_ackLe3);
  out["Le10s"] = static_cast<uint32_t>(s_ackLe10); out["Gt10s"] = static_cast<uint32_t>(s_ackGt10); out["MaxMs"] = static_cast<uint32_t>(s_ackMaxMs);
  out["Resent"] = static_cast<uint32_t>(s_ackResent);
}
namespace {
volatile int s_probeLeft = 0, s_probeGapMs = 0;
uint32_t s_probeAt = 0;   // chỉ thread cloud
}  // namespace
void cloudDevBusy(int n, int retryAfterSec) { s_devRetryAfter = static_cast<uint32_t>(constrain(retryAfterSec, 0, 600)); s_devBusy = constrain(n, 0, 20); s_restart = true; }
void cloudDevProbe(int n, int gapMs) { s_probeGapMs = constrain(gapMs, 500, 60000); s_probeLeft = constrain(n, 0, 200); }

void cloudLoop() {
#ifdef FW_TEST_BREAK_CLOUD
  return;   // CHỈ bản thử quay về firmware cũ (build dev): giả lập firmware mới làm mất kết nối cloud
#endif
  s_cloudThread = selfThread();
  wdtWhere("pendingGet");
  cloudRunPendingGet();
  wdtWhere("claim");
  claimTick();
  noteLoopGap();
  sockSample();
  netMeterLoop();
  wdtWhere("diag/health");
  diagService(s_link, cloudPublishFwq);
  healthService(s_link, cloudPublishFwq);
  wdtWhere("chọn đường");
  const bool via = want4g();
  if (via != s_via4g) {
    s_via4g = via; s_restart = true;
    logf("Cloud: chuyển sang đường %s", via ? "4G (modem)" : "Wi-Fi/dây");
  }
  // không dùng NTP bên thứ ba: giờ lấy từ server (askServerTime / header Date HTTPS tới plc.dieukhientudong.net)

  // nhờ thread này báo trạng thái + ngắt MQTT gọn trước khi khởi động lại (main yêu cầu — cloudRequestGoingDown)
  if (s_goDownReq) { s_goDownReq = false; cloudGoingDown(s_goDownSt); s_goDownDone = true; }

  if (s_link) {   // cảnh báo bảo mật (ghép PC lạ, nạp firmware chưa duyệt, quay về bản cũ…) → server đẩy thông báo đỏ cho chủ trạm
    String a;
    if (evNextAlert(a) && publish("alert", a, false)) { evAlertSent(); }
  }

  bool cloudOn = false, want = false;
  { const Lock l; cloudOn = g_cfg.cloudOn(); want = cloudOn && mqttIdOk(g_cfg.mqttId) && g_cfg.cloudHost.length() && !leaseActive(); }   // chế độ gateway: PC là đường báo duy nhất
  const bool cfgWant = want;
  s_wanted = want;
  // Mở đường 4G đúng lúc sắp nối: modem nối socket tới server ngay khi đường mở, mà board còn chờ ngẫu nhiên (chống bão nối lại) tới 30 s —
  // socket rảnh quá ~10 s bị phía server / nhà mạng đóng → gói đầu (ClientHello) báo "mã 10", bắt tay TLS hỏng, rớt thêm một vòng nữa.
  const bool joinSoon = modemLinkReady() || s_state == St::Connected || static_cast<int32_t>(s_nextTry - millis()) <= static_cast<int32_t>(kModemLinkLeadMs);
  wdtWhere("modemLinkWant");
  modemLinkWant(s_via4g && cloudOn && !leaseActive() && joinSoon);
  wdtWhere("restart/ngắt");   // kể cả board chưa đăng ký: đăng ký / gắn tài khoản qua HTTPS cũng đi 4G
  // hotspot cài đặt (192.168.4.1) không phải đường ra Internet: nối thử chỉ sinh lỗi DNS
  want = want && (s_via4g ? modemLinkReady() : chUp(s_ch));   // đường đã chọn (dây / Wi-Fi) phải đang có mạng; "chỉ Wi-Fi" mà Wi-Fi mất thì không đi đường dây
  if (s_restart) {
    s_restart = false;
    const MqLock l;
    if (s_state == St::Connected) { noteDrop("restart", "board tự nối lại (đổi cấu hình / đường mạng)"); }
    if (s_mqtt.connected()) { publish("status", "offline", true); s_mqtt.disconnect(); }
    s_ws.stop(); s_nextTry = 0; s_backoff = kMqttBackoffMinMs; s_connFails = 0; s_mqttBusy.clear(); s_link = false;
    s_state = St::Disconnected;   // tự ngắt có chủ đích (đổi cấu hình / đổi đường mạng): nối lại NGAY, không chờ ngẫu nhiên như khi rớt
  }
  if (s_republish) { s_republish = false; if (s_link) { publishConfig(configMessage()); s_telePending = true; } }
  if (!want) {
    if (s_state == St::Connected) {   // đang nối thì phải thôi: ghi vì sao
      const String mf = modemTakeFault();
      if (leaseActive()) { noteDrop("lease", "gateway PC giữ board (lease)"); }
      else if (!cloudOn) { noteDrop("off", "kết nối cloud bị tắt"); }
      else if (!cfgWant) { noteDrop("cfg", "thiếu mqttId / địa chỉ server"); }
      else if (s_via4g) { noteDrop("modem", mf.length() ? mf : String("4G: đường dữ liệu không còn sẵn sàng")); }
      else { noteDrop("net", "mạng dây / Wi-Fi mất"); }
    }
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
    if (s_state == St::Connected) { noteLost(); const bool local = modemTakeLocalFault() && s_via4g;   // lỗi chỉ của board này: không có bão nối lại
      uint32_t w = jitterMs(local ? kMqttLocalRejoinMs : kMqttRejoinMaxMs);
      if (!local && millis() - s_connAt < kMqttStableMs) { w += s_backoff; s_backoff = min<uint32_t>(s_backoff * 2U, kMqttBackoffMaxMs); }   // phiên đứt sớm (server đang quá tải?): chờ lùi dần, không nối lại dồn dập
      logf("Mất kết nối cloud — nối lại sau %u ms", static_cast<unsigned>(w)); s_nextTry = millis() + w; }
    s_state = St::Disconnected;
    if (static_cast<int32_t>(millis() - s_nextTry) < 0) { return; }
    s_state = St::Connecting;
    wdtWhere("connectMqtt");
    const bool joined = connectMqtt();
    wdtWhere("sau connectMqtt");
    if (!s_busyAnswer) { noteConnect(joined); }   // server bận không phải lỗi đường mạng: không đổi đường / không khởi động lại modem
    if (joined) { s_state = St::Connected; s_connFails = 0; s_refreshQuiet = 0; s_nextRefresh = millis() + kFirstRefreshMs; s_nextBackfill = millis() + jitterMs(kBackfillJoinJitterMs); wdtFeedSelf(); cmdMacWarmup(g_cfg.mqttId, g_cfg.cmdKey);   // khoá HMAC lệnh tính sẵn: lệnh đầu cũng nhanh
      publish("fwq", String("{\"q\":\"ver\",\"v\":\"") + FW_VERSION + "\"}", false);   // báo phiên bản ngay: webapp biết bản mới đã chạy
      s_connAt = millis(); (void)modemTakeFault();   // lỗi modem trong lúc nối (bắt tay hỏng…) không phải lý do của lần rớt sau
      diagDropEnd(); }
    else {   // lùi dần (gấp đôi, tối đa 30 s) + ngẫu nhiên ±50%: các board cùng rớt không thử lại đồng loạt
      s_state = St::Disconnected; s_link = false;
      diagDropRetry(s_connErr.c_str());
      if (s_via4g) { modemTraceDump(); }   // chẩn đoán: bắt tay qua 4G hỏng — khung nào đi / về
      s_connFails++;
      if (s_busyAnswer) {
        s_directFails = 0; s_directOffUntil = 0;   // lỗi của server, không phải của đường thẳng
        const uint32_t w = s_mqttBusy.note(s_retryAfter);
        logf("Cloud: server bận — chờ %u s rồi thử lại (lần %d)", static_cast<unsigned>(w / 1000U), s_connFails);
        s_nextTry = millis() + w;
      } else {
        s_nextTry = millis() + s_backoff / 2U + jitterMs(s_backoff);
        s_backoff = min<uint32_t>(s_backoff * 2U, s_connFails >= kMqttSlowAfter ? kMqttBackoffSlowMs : kMqttBackoffMaxMs);
      }
    }
    return;
  }
  wdtWhere("mqtt.loop");
  { const MqLock l; s_mqtt.loop(); s_link = s_mqtt.connected(); }
  wdtWhere("sau mqtt.loop");
  if (s_link && s_connAt != 0U && millis() - s_connAt >= kMqttStableMs && (s_backoff != kMqttBackoffMinMs || s_mqttBusy.level != 0)) { s_backoff = kMqttBackoffMinMs; s_mqttBusy.clear(); }   // phiên đã ổn
  // đang đi đường dự phòng (Cloudflare) qua 4G đủ lâu → ngắt một nhịp để thử lại đường thẳng
  if (s_link && !s_ws.direct() && (s_via4g ? (modemHasDirect() && lanDirectAllowed()) : lanDirectWanted()) && s_connAt != 0U
      && millis() - s_connAt >= (s_directOffUntil != 0U ? kDirectSwitchBackMs : kDirectQuickBackMs)) {
    logf("Cloud: thử quay lại đường thẳng tới VPS");
    if (s_directOffUntil != 0U) { s_directOffUntil = 0; s_directFails = 0; }
    s_restart = true;
  }
  if (s_link && s_directUpAt != 0U && millis() - s_directUpAt >= kDirectStableMs) {   // phiên thẳng đã ổn
    s_directFails = 0;
    if (s_via4g && s_ws.direct() && s_directOffUntil == 0U) { modemForceCloudflare(false); }   // tắt socket A: Cloudflare đóng kết nối rảnh mỗi 15 s → tốn data nền
  }
  drainInbox();
  wdtWhere("txService");
  txService();
  wdtWhere("sau txService");
  if (s_latId.length()) {   // đường 4G: phản hồi lệnh đã lên modem → báo nó đã chờ trong board bao lâu
    const uint32_t tx = modemSockATxAt();
    if (s_via4g && s_link && tx != 0U && static_cast<int32_t>(tx - s_latAt) >= 0) {
      JsonDocument d; d["q"] = "lat"; d["id"] = s_latId; d["tx"] = tx - s_latAt;
      String j; serializeJson(d, j); s_latId = ""; publish("fwq", j, false);
    } else if (!s_via4g || millis() - s_latAt > kLatReportMs) { s_latId = ""; }
  }
  // bản dev: gói thử QoS 1 đo đường truyền — ack mang id lạ, server và webapp bỏ qua
  if (s_probeLeft > 0 && s_link && millis() - s_probeAt >= static_cast<uint32_t>(s_probeGapMs)) {
    s_probeAt = millis(); s_probeLeft = s_probeLeft - 1;
    publish("ack", String("{\"id\":\"probe-") + String(s_probeAt) + "\",\"ok\":true}", false);
    logf("MQTT probe-%u gửi", static_cast<unsigned>(s_probeAt));
  }

  // giờ từ server: chưa có giờ → hỏi mỗi 15 s; đã có → chỉnh lại mỗi 6 giờ
  if (s_link && g_cfg.cmdKey.length()) {
    const uint32_t now = millis();
    const bool due = !timeSynced() ? (!s_timeAskAt || now - s_timeAskAt >= kTimeAskMs)
                             : (!s_timeOkAt || now - s_timeOkAt >= kTimeResyncMs) && (!s_timeAskAt || now - s_timeAskAt >= kTimeAskMinMs);
    if (due) { askServerTime(); }
  }

  // status đổi (online ↔ plc_fault ↔ updating): đang tải/cài firmware → "updating" (webapp hiện "Đang cập nhật firmware")
  const String st = engineStatus() == "plc_fault" ? "plc_fault" : "online";   // tải firmware nền không đổi trạng thái: điều khiển bình thường
  if (st != s_lastStatus) { s_lastStatus = st; publish("status", st, true); }

  // mỗi 15 phút: byte đã qua Ethernet / Wi-Fi / 4G theo ngày (chưa có giờ thì thử lại ở vòng sau)
  if (s_link && timeSynced() && (!s_netAt || millis() - s_netAt >= kNetReportMs)) {
    uint32_t day = s_netDay;
    const String j = netMeterReport(day);
    if (j.length() > 0 && publish("fwq", j, false)) { s_netDay = day; s_netAt = millis() != 0 ? millis() : 1; }
  }

  // báo hằng ngày: bộ đếm byte qua modem 4G + thông tin SIM (lần đầu sau khi nối, rồi mỗi 24 giờ)
  if (s_link && modemEnabled() && (!s_simAt || millis() - s_simAt >= kSimReportMs)) {
    const String j = modemSimReport();
    s_simAt = millis() != 0 ? millis() : 1;
    if (j.length() > 0) { publish("fwq", j, false); }
  }
  // kết quả lệnh AT chỉ đọc gửi từ xa (Quản lý 4G trên webapp) — chờ tới khi MQTT nối lại (đọc modem làm đứt đường 4G vài chục giây)
  if (s_link && modemEnabled()) {
    String j;
    if (modemTakeAtResult(j) && publish("fwq", j, false)) { modemAtResultSent(); }
  }

  // địa chỉ LAN (DHCP đổi, cắm/rút dây) hoặc bật/tắt cài đặt hiện trường đổi → gửi lại config cho webapp biết
  {
    if (millis() - s_lanAt >= kLanCheckMs) {
      s_lanAt = millis();
      String w, e; netLan(w, e);
      const String k = w + "|" + e + "|" + (mobileEnabled() ? "1" : "0") + (mobileApWanted() ? "1" : "0");
      if (s_lan.length() && k != s_lan) { s_republish = true; }
      s_lan = k;
      if (s_link) { publishLinkKind(false); }
    }
  }

  // Đọc (thread poll) và gửi (thread cloud) chạy song song. Chỉ lấy dữ liệu + xếp vào khi gói trước ĐÃ GỬI XONG và cách lúc BẮT ĐẦU gửi
  // gói trước ≥ gapMs (không nhanh hơn teleMinMs ≥ 1 s; đọc hoặc gửi lâu hơn thì nhịp = cái lâu hơn). Cờ s_telePending chốt "có số liệu mới" — dữ liệu lấy lúc xếp, luôn mới nhất.
  if (s_telePending && g_cfg.sendData && !g_locked && millis() - s_lastTele >= gapMs() && !teleQueued()) {
    // MỘT gói chung cho cả gateway; vượt giới hạn bản tin (4096) thì tách theo thiết bị con (part/parts) — xếp liền nhau, cùng một nhịp
    auto parts = engineTelemetryParts();
    if (!parts.empty()) { healthAttach(parts.front()); }   // số đo hệ thống đi kèm mỗi lần gửi (phần đầu)
    s_teleNewBatch = true;
    for (const auto& p : parts) { publish("telemetry", p, true); }
    s_telePending = false;
  }

  // gửi bù dữ liệu lúc offline: ~10 bản tin/giây, cũ nhất trước
  bool bfWait = false; { const OutLock ol; bfWait = s_backfillWait; }   // cờ dùng chung với txPush (task khác): đọc dưới khoá
  if (g_cfg.sendData && !g_locked && !bfWait && static_cast<int32_t>(millis() - s_nextBackfill) >= 0) {
    String p;
    bool has = false;
    const bool asked = actRun("gửi bù: lấy gói", [&] { has = backfillNext(p); });   // tệp hàng đợi gửi bù: main ghi, ở đây đọc → qua main
    if (asked && has) {
      { const OutLock ol; s_backfillWait = true; } { TxMsg m; m.kind = "telemetry"; m.payload = std::move(p); m.reliable = true; m.backfill = true; txPush(std::move(m)); } txService();   // chỉ bỏ khỏi hàng đợi flash khi broker xác nhận đã nhận
      s_nextBackfill = millis() + kBackfillGapMs;
    } else { s_nextBackfill = millis() + kBackfillIdleMs; }
  }

  // hỏi lại server: chưa có user thì dày (60 s), đã có thì thưa (5 phút)
  // refreshConfig = HTTPS + ký, 1–3 s: chạy trên task "sync" để lệnh điều khiển không chờ. Đang có người xem webapp hoặc vừa có lệnh vẫn HOÃN
  // (HTTPS dùng chung đường truyền hẹp 4G) (mỗi lần 60 s, tối đa 30 phút) để lệnh điều khiển không phải chờ; quá 30 phút thì vẫn chạy.
  if (static_cast<int32_t>(millis() - s_nextRefresh) >= 0) {
    const uint32_t now = millis();
    if (!s_refreshDueAt) { s_refreshDueAt = now ? now : 1; }
    const bool busy = live() || (s_lastCmdAt && now - s_lastCmdAt < kRefreshBusyMs);
    if (busy && now - s_refreshDueAt < kRefreshDeferMaxMs) { s_nextRefresh = now + kRefreshDeferMs;
    } else if (s_httpBusy.active()) { s_nextRefresh = s_httpBusy.until;   // server vừa trả lời bận: hỏi lại sau hạn chờ, không dồn thêm
    } else { s_refreshDueAt = 0;   // máy ĐÃ CÓ CHỦ không hỏi bằng HTTPS: server đẩy cấu hình qua MQTT (cfgPushApply)
      const uint32_t every = g_cfg.sendData ? (kRefreshClaimedMs << s_refreshQuiet) : kRefreshUnclaimedMs; s_nextRefresh = now + every + jitterMs(every / 10U); if (!g_cfg.sendData && (netUplink() || s_via4g)) { s_syncReq = true; if (s_syncTask) { xTaskNotifyGive(s_syncTask); } } }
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
  for (int i = 0; i < 5; i++) { s_mqtt.loop(); txService(); delay(20); }
  s_mqtt.disconnect();
  s_link = false;
  s_lastStatus = st;
  logf("Báo cloud: %s", st);
}

int httpsGet(const String& url, String& resp) { return httpsJson(url, "", "", resp, true); }

/// Server ĐẨY cấu hình qua MQTT (rpc có chữ ký server, mã duyệt "cfg") — thay cho hỏi định kỳ bằng HTTPS: mỗi phiên TLS tạm ngốn ~58 KB RAM
/// trong (đo bằng debug "mem"). Cùng nội dung với trả lời /api/v1/gateway/config; {"blocked":true} = thiết bị bị khoá (báo mất).
int cfgPushApply(const String& body, String& resp) {
  JsonDocument k;
  if (deserializeJson(k, body)) { resp = "{\"Ok\":false,\"Err\":\"bad_json\"}"; return 400; }
  if (k["blocked"] | false) { lockByServer(); resp = "{\"Ok\":true,\"Blocked\":true}"; return 200; }
  s_refreshChanged = false;
  if (!actRun("cấu hình từ server (đẩy)", [&] { refreshApply(k); })) { resp = "{\"Ok\":false,\"Err\":\"busy\"}"; return 503; }
  resp = s_refreshChanged ? "{\"Ok\":true,\"Changed\":true}" : "{\"Ok\":true,\"Changed\":false}";
  return 200;
}

// GET HTTPS do task CLOUD (core 1) chạy thay người gọi: bắt tay TLS ~3 s làm đứng cả core 0 (task di bị watchdog giết), nên lệnh từ
// task lan (trang /m tải thư viện mẫu, gắn tài khoản) không tự gọi HTTPS mà nhờ đây. Một việc mỗi lúc (api giữ s_apiMx). 0 rảnh · 1 xếp hàng · 3 đang chạy · 2 xong.
namespace {
struct CloudGet { String url; String body; String bearer; String resp; bool get = true; int st = -1; volatile int state = 0; } s_cg;
}
namespace {
int onCloud(const String& url, const String& body, const String& bearer, bool get, String& resp) {
  if (selfThread() == s_cloudThread) { return httpsJson(url, body, bearer, resp, get); }
  // Task cloud có thể đang nối MQTT/WSS (mỗi bước ≤ 8 s) nên chưa kịp nhận: chờ tối đa kHttpWaitMs mỗi lượt, tối đa kOnCloudTries lượt (báo sống giữa chừng).
  for (int k = 0; k < kOnCloudTries; k++) {
    if (s_cg.state != 0) { s_httpsErr = "busy"; return -1; }
    s_cg.url = url; s_cg.body = body; s_cg.bearer = bearer; s_cg.get = get; s_cg.resp = ""; s_cg.st = -1; s_cg.state = 1;
    if (s_cloudTask) { xTaskNotifyGive(s_cloudTask); }
    const uint32_t t0 = millis();
    for (;;) {
      wdtFeedSelf();
      if (s_cg.state == 2) {
        resp = s_cg.resp; const int st = s_cg.st; s_cg.state = 0;
        s_cg.bearer = ""; s_cg.body = ""; s_cg.resp = ""; s_cg.url = "";   // không để token / nội dung yêu cầu nằm lại trong RAM
        return st;
      }
      // state 3 (đang chạy): chờ tới khi xong — httpsJson tự có hạn kHttpTimeoutMs, không bỏ giữa chừng (để state không kẹt)
      if (s_cg.state == 1 && millis() - t0 > kHttpWaitMs) { s_cg.state = 0; break; }   // cloud chưa kịp nhận → thử lại lượt sau
      delay(25);
    }
  }
  s_cg.bearer = ""; s_cg.body = "";
  s_httpsErr = "busy";
  return -1;
}
}  // namespace
int httpsViaCloud(const String& url, const String& body, const String& bearer, bool get, String& resp) { return onCloud(url, body, bearer, get, resp); }
int httpsGetOnCloud(const String& url, String& resp) { return onCloud(url, "", "", true, resp); }
int httpsPostOnCloud(const String& path, const String& body, String& resp) { return onCloud(apiBase("") + path, body, "", false, resp); }
/// Gọi đầu cloudLoop (thread cloud).
void cloudRunPendingGet() {
  if (s_cg.state != 1) { return; }
  s_cg.state = 3;
  s_cg.st = httpsJson(s_cg.url, s_cg.body, s_cg.bearer, s_cg.resp, s_cg.get);
  s_cg.state = 2;
}
int httpsPost(const String& path, const String& body, String& resp) { return httpsJson(apiBase("") + path, body, "", resp); }   // POST JSON tới server cloud (đường dẫn /api/…)
String httpsLastError() { return s_httpsErr; }

void cloudDiag(JsonObject out) { out["Sent"] = s_teleSent; out["GapLastMs"] = s_teleGapLast; out["GapMaxMs"] = s_teleGapMax; out["Late"] = s_teleLate; out["MinMs"] = g_cfg.teleMinMs; out["IdleMs"] = g_cfg.idleMs; }
