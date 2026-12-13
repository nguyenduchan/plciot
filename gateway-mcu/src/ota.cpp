// CẬP NHẬT FIRMWARE CÓ DUYỆT + TỰ QUAY LẠI BẢN CŨ + NHẬT KÝ SỰ KIỆN (trạm không người trông).
//
// Chìa khoá 2 lớp:
//   1. CHỮ KÝ của nhà phát triển: chỉ cài bản có chữ ký `fw1|<sha256>|<phiên bản>` khớp khoá công khai gắn cứng (fwkey.h).
//   2. CHỦ TRẠM DUYỆT: board đã gắn tài khoản (có khoá ký của server) chỉ nhận cập nhật trong 15 phút sau khi chủ bấm
//      "Cho phép cập nhật" trên webapp (server gửi {sys:"ota_allow"} có chữ ký). Hết cửa sổ / cài xong → đóng lại.
//      Board chưa gắn tài khoản (chưa có chủ): PC quản trị đã ghép (LAN) nạp được như trước — vẫn phải đúng chữ ký.
// Hai đường cài: board tự tải từ server (/api/v1/mcu-firmware) khi vừa được duyệt, hoặc GatewayApp nạp qua LAN (POST /api/ota).
// Trước khi khởi động lại: enterSafeState() — TẮT mọi DO, lưu bộ đếm DI.
// Sau khi cài: bản mới ở trạng thái "chờ xác nhận" (bootloader ESP-IDF, CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE). Bản mới chỉ được
// XÁC NHẬN khi qua đủ KIỂM TRA SỨC KHOẺ trong 5 phút (kOtaGiveUpMs), không thì TỰ QUAY VỀ bản cũ (lý do lưu NVS "why", ghi nhật ký):
//   up      chạy liên tục ≥ 60 s (treo / crash / watchdog trước đó → bootloader tự quay về)
//   net     MẠNG như trước khi cập nhật: trước đó cloud đang nối → phải nối lại cloud; trước đó chỉ có LAN → phải có IP.
//           Trước đó đã mất mạng sẵn → không đòi (không quay về oan vì sự cố mạng có sẵn).
//   ota     còn CẬP NHẬT ĐƯỢC: có phân vùng OTA kế tiếp, cổng HTTPS LAN đã mở (GatewayApp nạp qua LAN), và — khi trước đó cloud
//           đang nối — tải được thông tin firmware từ server qua HTTPS (đường board tự tải bản mới). Bản mới làm hỏng đường cập nhật
//           sẽ bị bỏ, vì nếu xác nhận nó thì không còn cách nào nạp bản sửa từ xa.
//   io      I/O trên board trả lời (TCA9554 — DO) và vòng đọc thiết bị chạy (engineLoops tăng — kể cả board chưa cấu hình thiết bị).
// Bản đã quay về đọc NVS "why" để báo lý do (cảnh báo về điện thoại chủ trạm).
// QUAY VỀ LÀM TRONG ỨNG DỤNG, không phụ thuộc bootloader (bootloader dựng sẵn của Arduino không chắc bật rollback — thử trên board
// thật: ảnh mới ở trạng thái NEW chứ không phải PENDING_VERIFY): bản mới nhận ra mình qua NVS "try"; đếm số lần khởi động khi chưa
// xác nhận ("boots") — lần thứ kOtaMaxBoots mà vẫn chưa xác nhận (crash / watchdog / mất điện liên tục) → trỏ boot về phân vùng cũ.
// Nhật ký /events.log (LittleFS, vòng ~24 KB): cập nhật, duyệt, quay lại bản cũ, ghép/đăng nhập PC, từ chối… Sự kiện bảo mật
// đồng thời gửi cảnh báo `gw/<id>/alert` k="sec.*" → server đẩy thông báo đỏ về điện thoại chủ trạm.
#include "gw.h"
#include <array>
#include "fwkey.h"
#include <LittleFS.h>
#include <Preferences.h>
#include <Update.h>
#include <mbedtls/sha256.h>
#include <esp_http_client.h>
#include <time.h>
#include <esp_crt_bundle.h>
#include <esp_random.h>
#include <mbedtls/base64.h>
#include <vector>
#ifndef GW_SIM
#include <esp_ota_ops.h>
#include <esp_heap_caps.h>
#include <Network.h>
#include <NetworkClient.h>
#endif

/// Arduino-ESP32: không tự xác nhận bản đang chạy lúc khởi động — otaLoop() xác nhận khi đã "khoẻ".
bool verifyRollbackLater();   // NOLINT(misc-use-internal-linkage): hàm yếu của Arduino-ESP32 (ghi đè) — phải liên kết ngoài
bool verifyRollbackLater() { return true; }   // NOLINT(misc-use-internal-linkage): ghi đè hàm yếu của framework — phải liên kết ngoài

namespace {
const char* kEv = "/events.log";
const char* kEvOld = "/events.old";

uint32_t s_until = 0;            // millis hết cửa sổ duyệt (0 = đóng)
String s_by;                     // người duyệt
String s_want;               // bản chủ trạm đã chọn (ota_allow.ver); rỗng = bản mới nhất
bool s_pullTried = false;        // đã thử tải từ server trong cửa sổ này (thành công / đã là bản mới nhất / board từ chối)
uint32_t s_pullAt = 0;           // lần thử gần nhất — lỗi mạng thì thử lại mỗi phút trong cửa sổ cho phép
bool s_pending = false;          // bản đang chạy chờ xác nhận
String s_from, s_byPrev;         // bản trước / người duyệt (đọc từ NVS sau khi khởi động)
// kiểm tra sức khoẻ của bản đang chờ xác nhận
int s_netBefore = -1;            // trước khi cập nhật: 2 = cloud đang nối, 1 = chỉ có IP (LAN), 0 = mất mạng, -1 = không rõ (bản cũ không ghi)
bool s_chkNet = false, s_chkOta = false, s_chkIo = false, s_srvOk = false;
uint32_t s_seq0 = 0, s_srvTry = 0;
String s_chkWhy;
uint32_t s_restartAt = 0;
uint32_t s_lastChk = 0;   // kiểm tra sức khoẻ bản mới (chỉ thread cloud)
const char* s_restartWhy = "cập nhật firmware";

// ---- ghi đang chạy
struct Job { bool on = false; size_t total = 0, got = 0; String ver, sha, sig, src; mbedtls_sha256_context ctx{}; uint32_t at = 0; } s_job;
// Hai task có thể cài firmware: "lan" (PC đẩy qua LAN) và "cloud" (tải từ server / MQTT). Khoá cho từng thao tác + chặn bản thứ hai khi một
// bản đang chạy dở (còn dữ liệu trong 30 s gần đây) — trước đây bản sau âm thầm huỷ bản trước rồi hai nguồn ghi xen vào cùng phân vùng.
SemaphoreHandle_t s_jobMx = xSemaphoreCreateRecursiveMutex();
struct JobLock { JobLock() { lockTake(s_jobMx, "ota", kOtaLockMaxMs); } ~JobLock() { xSemaphoreGiveRecursive(s_jobMx); }  JobLock(const JobLock&) = delete; JobLock& operator=(const JobLock&) = delete; JobLock(JobLock&&) = delete; JobLock& operator=(JobLock&&) = delete; };

std::vector<String> s_alerts;    // cảnh báo bảo mật chờ gửi lên cloud
SemaphoreHandle_t s_evMx = xSemaphoreCreateRecursiveMutex();
struct EvLock { EvLock() { lockTake(s_evMx, "otaev"); } ~EvLock() { xSemaphoreGiveRecursive(s_evMx); }  EvLock(const EvLock&) = delete; EvLock& operator=(const EvLock&) = delete; EvLock(EvLock&&) = delete; EvLock& operator=(EvLock&&) = delete; };

bool windowOpen() { return s_until && static_cast<int32_t>(s_until - millis()) > 0; }
bool enrolled() { return g_cfg.cmdKey.length() > 0; }   // đã gắn tài khoản cloud → phải có chủ duyệt

String hexOf(const uint8_t* d, size_t n) { return hexStr(d, n); }

// NVS "ota": mở lần đầu trong otaBegin (setup, một luồng); sau đó NVS của ESP-IDF tự khoá từng lệnh (an toàn đa luồng)
Preferences s_otaNvs; bool s_otaNvsOpen = false;
Preferences& nvs() { if (!s_otaNvsOpen) { s_otaNvs.begin("ota", false); s_otaNvsOpen = true; } return s_otaNvs; }
String nvsGet(const char* k) { return nvs().isKey(k) ? nvs().getString(k, "") : String(); }
}  // namespace

// ------------------------------------------------------------------ nhật ký sự kiện
void evLog(const char* type, const String& text, bool alertOwner) {
  logf("SỰ KIỆN [%s] %s", type, text.c_str());
  diagEvent(type, text.c_str());
  const EvLock l;
  JsonDocument d;
  const time_t t = time(nullptr);
  d["t"] = t > 1700000000 ? static_cast<int64_t>(t) : 0; d["up"] = millis() / 1000; d["k"] = type; d["x"] = text;
  if (File f = LittleFS.open(kEv, "a")) { serializeJson(d, f); f.print('\n'); const size_t sz = f.size(); f.close();
    if (sz > kEventLogMax) { LittleFS.remove(kEvOld); LittleFS.rename(kEv, kEvOld); } }
  if (alertOwner && s_alerts.size() < 16) {
    JsonDocument a;
    a["schema"] = 1; a["k"] = String("sec.") + type; a["lv"] = "high"; a["v"] = 0; a["txt"] = text; a["ts"] = nowMs();
    String s; serializeJson(a, s); s_alerts.push_back(s);
  }
}

bool evNextAlert(String& out) { const EvLock l; if (s_alerts.empty()) { return false; } out = s_alerts.front(); return true; }
void evAlertSent() { const EvLock l; if (!s_alerts.empty()) { s_alerts.erase(s_alerts.begin()); } }

/// n sự kiện mới nhất (cũ → mới) dạng JSON array.
String evRecent(int n) {
  const EvLock l;
  std::vector<String> lines;
  for (const char* p : {kEvOld, kEv}) {
    File f = LittleFS.open(p, "r"); if (!f) { continue; }
    // analyze-ok(R3): đọc tệp trên flash — kích thước có hạn, không chờ ngoại vi
    while (f.available()) { String s = f.readStringUntil('\n'); s.trim(); if (s.length()) { lines.push_back(s); if (static_cast<int>(lines.size()) > n) { lines.erase(lines.begin()); } } }
    f.close();
  }
  String out = "[";
  for (size_t i = 0; i < lines.size(); i++) { if (i) { out += ','; } out += lines[i]; }
  return out + "]";
}

// ------------------------------------------------------------------ trạng thái an toàn
void enterSafeState(const char* why) {
  logf("Vào trạng thái an toàn trước khi khởi động lại: %s", why);
  errLogFlush();                                        // lỗi nghiêm trọng còn trong RAM → flash trước khi mất
  diagFlush();                                          // lỗi / lần rớt chưa gửi được: giữ qua khởi động lại
  ioDoForce(0);                                          // TẮT mọi đầu ra (không chờ thời gian tối thiểu bật/tắt — an toàn trước)
  Preferences p; p.begin("gw", false);
  String c; for (int i = 0; i < 8; i++) { if (i) { c += ','; } c += String(ioDiCount(i)); }
  for (int i = 0; i < 8; i++) { c += ','; c += String(ioDiStats(i).falls); }
  p.putString("dicnt", c);                        // khởi động lại có chủ đích: giữ bộ đếm xung DI (ioBegin đọc lại)
  p.end();
}

// ------------------------------------------------------------------ duyệt
void otaAllow(uint32_t ttlSec, const String& by, const String& want) {
  s_want = want;
  for (const char ch : want) { if (isalnum(static_cast<unsigned char>(ch)) == 0 && ch != '.' && ch != '-' && ch != '_') { s_want = ""; break; } }   // đưa vào URL: chỉ ký tự phiên bản
  ttlSec = ttlSec ? min<uint32_t>(ttlSec, kOtaWindowSec) : kOtaWindowSec;
  s_until = millis() + ttlSec * 1000UL; if (!s_until) { s_until = 1; }
  s_by = by.length() ? by : String("chủ trạm"); s_pullTried = false; s_pullAt = 0;
  evLog("ota_allow", "Chủ trạm (" + s_by + ") cho phép cập nhật trong " + String(ttlSec / 60) + " phút");
}

// ------------------------------------------------------------------ duyệt QUA GATEWAY PC (board là slave, không tự lên cloud)
// Board giữ lease của gateway PC thì tạm dừng MQTTS: không nhận được ota_allow từ server. Gateway PC (đã ghép, xác thực HTTPS) chuyển tiếp:
//   1. GET /api/ota/nonce → mã dùng một lần (sống 2 phút) — thay cho kiểm giờ (board slave có thể không có internet/NTP)
//   2. gateway PC hỏi server: chủ trạm đã cho phép chưa → server KÝ {sys:"ota_allow", ttl, by, nonce} bằng khoá lệnh (miền cmd1, gắn mqttId board)
//   3. POST /api/ota/allow {Packet} → board kiểm chữ ký server + nonce → mở cửa sổ như nhận qua MQTT.
// Gateway PC không tự tạo được lệnh cho phép (không có khoá server); firmware vẫn phải có chữ ký nhà phát triển.
namespace {
String s_nonce; uint32_t s_nonceAt = 0;
}

String otaNonce() {
  uint8_t r[12]; esp_fill_random(r, sizeof r);
  s_nonce = hexOf(r, sizeof r); s_nonceAt = millis();
  return s_nonce;
}

bool otaAllowRelay(const String& packet, const String& via, String& err) {
  if (!enrolled()) { err = "not_enrolled"; return false; }   // board chưa gắn cloud: không cần duyệt (otaApproved cho qua)
  if (!s_nonce.length() || millis() - s_nonceAt > kOtaNonceMs) { s_nonce = ""; err = "nonce_expired"; return false; }
  String plain;
  if (!verifyCmd(packet, g_cfg.mqttId, g_cfg.cmdKey, plain)) {
    evLog("ota_denied", "Lệnh cho phép cập nhật chuyển qua " + via + " SAI CHỮ KÝ server — bị từ chối", true);
    err = "bad_sig"; return false;
  }
  JsonDocument d;
  if (deserializeJson(d, plain)) { err = "bad_json"; return false; }
  if (String(d["sys"] | "") != "ota_allow" || String(d["nonce"] | "") != s_nonce) { err = "nonce_mismatch"; return false; }
  s_nonce = "";   // dùng một lần: gói đã ký không phát lại được
  otaAllow(d["ttl"] | kOtaWindowSec, String(d["by"] | "") + " · qua " + via, String(d["ver"] | ""));
  return true;
}

bool otaApproved(String& why) {
  if (!enrolled()) { return true; }
  if (windowOpen()) { return true; }
  why = "ota_not_approved";
  return false;
}

String otaStatusJson() {
  JsonDocument d;
  d["Version"] = FW_VERSION; d["Approved"] = windowOpen(); d["ApprovedBy"] = windowOpen() ? s_by : String("");
  d["RemainSec"] = windowOpen() ? (s_until - millis()) / 1000 : 0; d["PendingVerify"] = s_pending; d["Enrolled"] = enrolled();
  d["CloudId"] = g_cfg.mqttId; d["Channel"] = FW_CHANNEL;   // gateway PC hỏi server đúng board + đúng kênh phát hành (dev / chính thức)
  d["Lease"] = leaseActive();
#ifndef GW_SIM
  if (const esp_partition_t* run = esp_ota_get_running_partition()) {
    esp_ota_img_states_t stt; d["Partition"] = run->label;
    if (esp_ota_get_state_partition(run, &stt) == ESP_OK) d["ImgState"] = static_cast<int>(stt);   // 0 NEW, 1 PENDING_VERIFY, 2 VALID, 3 INVALID, 4 ABORTED, -1 UNDEFINED
  }
#endif
  if (s_pending) {
    const JsonObject h = d["Health"].to<JsonObject>();
    h["UpSec"] = millis() / 1000; h["GiveUpSec"] = kOtaGiveUpMs / 1000; h["NetBefore"] = s_netBefore;
    h["Net"] = s_chkNet; h["Ota"] = s_chkOta; h["Io"] = s_chkIo; h["Why"] = s_chkWhy;
  }
  String s; serializeJson(d, s); return s;
}

// ------------------------------------------------------------------ ghi firmware (dùng chung LAN + server)
bool otaStart(size_t total, const String& ver, const String& shaHex, const String& sig, const String& src, String& err) {
  const JobLock jl;
  String why;
  if (!otaApproved(why)) {
    evLog("ota_denied", "Từ chối nạp firmware " + ver + " (" + src + "): chưa được chủ trạm duyệt", true);
    err = std::move(why); return false;
  }
  if (!ver.length() || !sig.length() || shaHex.length() != 64) { evLog("ota_denied", "Từ chối nạp firmware (" + src + "): thiếu chữ ký / phiên bản", true); err = "ota_unsigned"; return false; }
  // kiểm chữ ký TRƯỚC khi xoá phân vùng: sha256 khai báo phải được nhà phát triển ký; ghi xong còn đối chiếu sha256 thật
  String sh = shaHex; sh.toLowerCase();
  const String signedMsg = "fw1|" + sh + "|" + ver;
  const bool sigOk = verifySig(FW_SIGN_PUBKEY, signedMsg, sig)
#ifdef FW_DEV_PUBKEY
      || verifySig(FW_DEV_PUBKEY, signedMsg, sig)    // bản build dev: tin thêm khoá dev
#endif
#ifdef FW_DEV_PUBKEY2
      || verifySig(FW_DEV_PUBKEY2, signedMsg, sig)   // khoá dev nằm trên VPS (ký qua SSH)
#endif
      ;
  if (!sigOk) {
    evLog("ota_badsig", "Từ chối firmware " + ver + " (" + src + "): CHỮ KÝ KHÔNG HỢP LỆ", true);
    err = "ota_bad_signature"; return false;
  }
  if (s_job.on && millis() - s_job.at < kOtaBusyMs) { err = "ota_busy"; logf("OTA: đang cài bản %s (%s) — từ chối bản thứ hai", s_job.ver.c_str(), s_job.src.c_str()); return false; }
  if (s_job.on) { Update.abort(); mbedtls_sha256_free(&s_job.ctx); s_job.on = false; }   // bản trước bỏ dở (> 30 s không dữ liệu)
  if (!Update.begin(total, U_FLASH)) { err = String("ota_begin: ") + Update.errorString(); return false; }
  s_job.on = true; s_job.at = millis(); s_job.total = total; s_job.got = 0; s_job.ver = ver; s_job.sha = std::move(sh); s_job.sig = sig; s_job.src = src;
  mbedtls_sha256_init(&s_job.ctx); mbedtls_sha256_starts(&s_job.ctx, 0);
  logf("OTA: nhận firmware %s (%u byte) từ %s", ver.c_str(), static_cast<unsigned>(total), src.c_str());
  return true;
}

bool otaWrite(const uint8_t* p, size_t n, String& err) {
  const JobLock jl;
  if (!s_job.on) { err = "ota_not_started"; return false; }
  s_job.at = millis();
  mbedtls_sha256_update(&s_job.ctx, p, n);
  if (Update.write(const_cast<uint8_t*>(p), n)   /* NOLINT(cppcoreguidelines-pro-type-const-cast) */   /* API Update.write nhận con trỏ không const nhưng không ghi vào bộ đệm */ != n) { err = String("ota_write: ") + Update.errorString(); otaAbort(); return false; }
  s_job.got += n;
  return true;
}

void otaAbort() { const JobLock jl; if (s_job.on) { Update.abort(); mbedtls_sha256_free(&s_job.ctx); s_job.on = false; } }

bool otaFinish(String& err) {
  const JobLock jl;
  if (!s_job.on) { err = "ota_not_started"; return false; }
  uint8_t dig[32]; mbedtls_sha256_finish(&s_job.ctx, dig); mbedtls_sha256_free(&s_job.ctx);
  s_job.on = false;
  if (s_job.got != s_job.total) { Update.abort(); err = "ota_incomplete"; logf("OTA: đứt giữa chừng (%u/%u)", static_cast<unsigned>(s_job.got), static_cast<unsigned>(s_job.total)); return false; }
  if (hexOf(dig, 32) != s_job.sha) { Update.abort(); err = "ota_bad_sha256"; evLog("ota_badsig", "Firmware " + s_job.ver + " (" + s_job.src + ") sai SHA-256 so với bản đã ký — huỷ", true); return false; }
  if (!Update.end(true)) { err = String("ota_end: ") + Update.errorString(); return false; }
  // ghi lại để bản mới biết mình vừa được cài (xác nhận / phát hiện quay lại bản cũ)
  nvs().putString("try", s_job.ver); nvs().putString("from", FW_VERSION); nvs().putString("by", enrolled() ? s_by : String("PC quản trị (LAN)"));
  nvs().putString("net", cloudLinkOk() ? "2" : netUp() ? "1" : "0");   // bản mới phải lấy lại đúng mức mạng này
  nvs().remove("why");
  evLog("ota_install", "Đã nạp firmware " + s_job.ver + " (từ " + String(FW_VERSION) + ", nguồn " + s_job.src + ") — khởi động lại");
  s_until = 0;                                     // cài xong: đóng cửa sổ duyệt
  s_restartAt = millis() + kRestartReplyMs; if (!s_restartAt) { s_restartAt = 1; }
  return true;
}

// ------------------------------------------------------------------ chẩn đoán HTTPS lỗi
/// Lỗi HTTPS (esp_http_client chỉ báo ESP_ERR_HTTP_CONNECT): tách DNS / TCP 443 / bắt tay TLS để biết sửa ở đâu mà không cần cổng USB.
String netDiag(const String& url) {
#ifndef GW_SIM
  String host = url; int s = host.indexOf("://"); if (s >= 0) host = strFrom(host, s + 3);
  int e = host.indexOf('/'); if (e >= 0) host = strRange(host, 0, e);
  e = host.indexOf(':'); if (e >= 0) host = strRange(host, 0, e);
  IPAddress ip; String de;
  if (!netResolve(host, ip, kOtaDiagDnsMs, &de)) return "DNS lỗi (" + de + "): không phân giải được " + host;
  wdtFeedSelf();
  NetworkClient c;
  bool tcp = c.connect(ip, 443, kOtaDiagTcpMs); c.stop();
  wdtFeedSelf();
  if (!tcp) return "DNS ok (" + ip.toString() + "), TCP 443 KHÔNG nối được";
  return "DNS ok (" + ip.toString() + "), TCP 443 nối được → lỗi ở bắt tay TLS";
#else
  (void)url;
  return "";
#endif
}

// ------------------------------------------------------------------ tải firmware QUA MQTT (dự phòng khi HTTPS hỏng)
// Board → gw/<id>/fwq: {q:"info",ch} | {q:"get",ch,ver,off,n}. Server → gw/<id>/fw: {t:"info",version,size,sha256,sig} | {t:"data",ver,off,z(base64)}
// | {t:"err",e}. Mỗi lần một đoạn (board hỏi đoạn kế khi đã ghi xong đoạn trước), hỏi lại khi quá 15 s. Kết nối MQTT TLS mở sẵn → không cần
// bắt tay TLS mới (đường HTTPS hỏng vì RAM trong phân mảnh / DNS vẫn tải được). An toàn như HTTPS: chữ ký nhà phát triển kiểm trước khi
// xoá phân vùng (otaStart), SHA-256 thật đối chiếu sau khi ghi (otaFinish). Gói "fw" chỉ server (user ctl) ghi được (ACL).
namespace {
int s_mqFails = 0;   // tải nền qua MQTT hỏng liên tiếp → lần sau dùng HTTPS (đứng chờ ~20 s, không điều khiển được)
struct Mq { bool on = false, info = false, health = false, dry = false; String sha; mbedtls_sha256_context hash{}; uint32_t t0 = 0; String ver; size_t off = 0, size = 0; uint32_t at = 0; int tries = 0; int pct = 0; bool lost = false; uint32_t due = 0; } s_mq;

void mqSend() {
  JsonDocument d;
  d["q"] = s_mq.info ? "get" : "info"; d["ch"] = FW_CHANNEL;
  if (s_mq.info) { d["ver"] = s_mq.ver; d["off"] = static_cast<uint32_t>(s_mq.off); d["n"] = static_cast<uint32_t>(cloudVia4g() ? kOtaMqChunk4g : kOtaMqChunk); }
  String s; serializeJson(d, s);
  s_mq.at = millis(); if (!s_mq.at) { s_mq.at = 1; }
  s_mq.due = 0;
  if (!cloudPublishFwq(s)) { logf("OTA MQTT: chưa gửi được yêu cầu (MQTT chưa nối)"); }
}
bool mqInJob() { return s_mq.info && !s_mq.dry && !s_mq.health; }
/// Chờ trả lời trước khi hỏi lại. Đang tải dở: gấp đôi mỗi lần liền không có trả lời (tối đa kOtaMqBackoffMaxMs), ±25% để nhiều board không dồn cùng lúc.
uint32_t mqWaitMs() {
  const uint32_t base = cloudVia4g() ? kOtaMqWait4gMs : kOtaMqWaitMs;
  if (!mqInJob()) { return base; }
  const uint32_t w = std::min<uint32_t>(base << std::min(s_mq.tries, 4), kOtaMqBackoffMaxMs);
  return w - w / 4U + (millis() % (w / 2U + 1U));
}
/// health = chỉ hỏi thông tin (kiểm tra sức khoẻ bản mới: còn lấy được thông tin firmware từ server không).
void mqStart(bool health) { s_mq = Mq(); s_mq.on = true; s_mq.health = health; mqSend(); }
void mqFail(const String& why) {
  const bool job = s_mq.info;
  s_mq.on = false;
  if (job) { otaAbort(); }
  if (!s_mq.health) { s_mqFails++; s_pullTried = false; evLog("ota_fail", "Tải firmware qua MQTT lỗi: " + why + " — thử lại sau 1 phút"); }
}
}  // namespace

void otaOnFw(const uint8_t* p, size_t n) {
  if (!s_mq.on) { return; }
  JsonDocument d;
  if (deserializeJson(d, reinterpret_cast<const char*>(p), n)) { return; }
  const String t = d["t"] | "";
  if (t == "err") { mqFail(String("server báo ") + (d["e"] | "?")); return; }
  if (t == "info" && !s_mq.info) {
    const String ver = d["version"] | ""; const String sha = d["sha256"] | ""; const String sig = d["sig"] | ""; const size_t size = d["size"] | static_cast<size_t>(0);
    if (s_mq.health) { s_mq.on = false; s_srvOk = ver.length() > 0; logf("Kiểm tra sau cập nhật: lấy được thông tin firmware qua MQTT (%s)", ver.c_str()); return; }
    String err;
    if (!s_mq.dry && s_want.length() && ver != s_want) { s_mq.on = false; evLog("ota_fail", "Server đưa bản " + ver + " khác bản đã chọn " + s_want + " — không cài"); return; }
    if (s_mq.dry) { mbedtls_sha256_init(&s_mq.hash); mbedtls_sha256_starts(&s_mq.hash, 0); s_mq.sha = sha; s_mq.t0 = millis(); }
    else {
      if (ver == FW_VERSION) { s_mq.on = false; evLog("ota_info", "Đã là bản mới nhất (" + ver + ", hỏi qua MQTT)"); return; }
      if (!otaStart(size, ver, sha, sig, "server qua MQTT", err)) { s_mq.on = false; return; }   // otaStart đã ghi sự kiện (chưa duyệt / sai chữ ký)
    }
    s_mq.info = true; s_mq.ver = ver; s_mq.size = size; s_mq.off = 0; s_mq.tries = 0;
    evLog("ota_info", "Tải nền firmware " + ver + " (" + String(static_cast<unsigned>(size / 1024)) + " KB) qua MQTT" + (cloudVia4g() ? " (4G)" : "") + " — vẫn giám sát, điều khiển");
    mqSend();
    return;
  }
  if (t == "data" && s_mq.info) {
    if (String(d["ver"] | "") != s_mq.ver || static_cast<size_t>(d["off"] | 0) != s_mq.off) { return;   // gói cũ / trùng (đã hỏi lại): bỏ
    }
    const char* z = d["z"] | "";
    // flawfinder: ignore — chuỗi hằng / chuỗi ArduinoJson luôn kết thúc \0
    const size_t zl = strlen(z); size_t m = 0;
    std::vector<uint8_t> buf(zl * 3 / 4 + 4);
    if (!zl || mbedtls_base64_decode(buf.data(), buf.size(), &m, reinterpret_cast<const uint8_t*>(z), zl) || !m || s_mq.off + m > s_mq.size) { return;   // hỏng: chờ hỏi lại
    }
    wdtFeedSelf();
    String err;
    if (s_mq.dry) { mbedtls_sha256_update(&s_mq.hash, buf.data(), m); }
    else if (!otaWrite(buf.data(), m, err)) { s_mq.on = false; s_pullTried = false; evLog("ota_fail", "Ghi firmware " + s_mq.ver + " (MQTT) lỗi: " + err + " — thử lại sau 1 phút"); return; }
    s_mq.off += m; s_mq.tries = 0;
    const int pct = static_cast<int>(s_mq.off * 100 / s_mq.size);
    if (pct / 25 != s_mq.pct / 25) { logf("OTA MQTT: %d%% (%u/%u)", pct, static_cast<unsigned>(s_mq.off), static_cast<unsigned>(s_mq.size)); }
    s_mq.pct = pct;
    if (s_mq.off >= s_mq.size) {
      s_mq.on = false;
      if (s_mq.dry) {
        std::array<uint8_t, 32> h{}; mbedtls_sha256_finish(&s_mq.hash, h.data()); mbedtls_sha256_free(&s_mq.hash);
        String hex; for (const uint8_t v : h) { if (v < 16) { hex += '0'; } hex += String(v, HEX); }
        logf("Thử tải firmware %s qua MQTT: %u B trong %u s, SHA-256 %s", s_mq.ver.c_str(), static_cast<unsigned>(s_mq.size), static_cast<unsigned>((millis() - s_mq.t0) / 1000), hex == s_mq.sha ? "KHỚP" : "SAI");
        return;
      }
      if (!otaFinish(err)) { s_pullTried = false; evLog("ota_fail", "Cài firmware " + s_mq.ver + " (MQTT) lỗi: " + err + " — thử lại sau 1 phút"); }
      return;
    }
    s_mq.due = millis(); if (!s_mq.due) { s_mq.due = 1; }   // otaLoop hỏi đoạn kế: giãn nhịp và nhường điều khiển
  }
}

void otaDryRun() {
  if (s_mq.on) { return; }
  s_mq = Mq(); s_mq.on = true; s_mq.dry = true; mqSend();
}

void otaCancel(const String& by) {
  const bool was = s_mq.on || s_job.on;
  if (s_mq.on) { s_mq.on = false; otaAbort(); }
  s_until = 0; s_pullTried = true;   // không tự tải lại tới khi chủ trạm cho phép lần nữa (otaAllow đặt lại cờ)
  if (was) { evLog("ota_cancel", "Chủ trạm (" + (by.length() ? by : String("?")) + ") hủy cập nhật firmware giữa chừng — dừng tải, bản đang chạy giữ nguyên"); }
}

void otaRemoteReboot(const String& by) {
  evLog("reboot_remote", "Chủ trạm (" + (by.length() ? by : String("?")) + ") khởi động lại board từ xa — TẮT đầu ra, khởi động lại", true);
  if (s_mq.on) { s_mq.on = false; otaAbort(); }
  s_restartWhy = "chủ trạm khởi động lại từ xa";
  s_restartAt = millis() + kRemoteRebootMs; if (!s_restartAt) { s_restartAt = 1;   // 3 s: kịp gửi cảnh báo + ack lên cloud
  }
}

// ------------------------------------------------------------------ tải từ server
namespace {
String hostOfUrl(const String& url) {
  String h = url; const int s = h.indexOf("://"); if (s >= 0) { h = strFrom(h, s + 3); }
  int e = h.indexOf('/'); if (e >= 0) { h = strRange(h, 0, e); }
  e = h.lastIndexOf(':'); if (e >= 0) { h = strRange(h, 0, e); }
  return h;
}
/// Kênh phát hành: "" = chính thức (releases/mcu), "dev" = bản thử (releases/mcu-dev) — chỉ bản build dev.
// flawfinder: ignore — chuỗi hằng / chuỗi ArduinoJson luôn kết thúc \0
String chq() {
  String q = strlen(FW_CHANNEL) ? String("?ch=") + FW_CHANNEL : String("");   // flawfinder: ignore — chuỗi hằng
  if (s_want.length()) { q += (q.length() ? "&v=" : "?v=") + s_want; }
  return q;
}
struct Dl { String err; bool started = false; };
esp_err_t dlEvent(esp_http_client_event_t* e) {   // NOLINT(misc-const-correctness): chữ ký do esp_http_client quy định
  if (!e) { return ESP_OK; }
  auto* d = static_cast<Dl*>(e->user_data);
  if (!d) { return ESP_OK; }
  if (e->event_id == HTTP_EVENT_ON_DATA && d->err.length() == 0) {
    wdtFeedSelf();   // có dữ liệu = có tiến triển; đứng im quá timeout_ms (8 s) thì esp_http_client tự bỏ
    if (!otaWrite(reinterpret_cast<const uint8_t*>(e->data), e->data_len > 0 ? static_cast<size_t>(e->data_len) : 0u, d->err)) { return ESP_FAIL; }
  }
  return ESP_OK;
}

String heapText() {
#ifndef GW_SIM
  // mbedTLS của framework cấp phát CHỈ trong RAM trong (CONFIG_MBEDTLS_INTERNAL_MEM_ALLOC): bắt tay TLS mới cần khối liền ~17 KB.
  // Khối lớn nhất 8BIT gồm cả PSRAM (8 MB) nên không nói lên gì — báo riêng RAM trong.
  return ", RAM trong trống " + String(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) / 1024) + " KB, khối liền lớn nhất " +
         String(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) / 1024) + " KB";
#else
  return "";
#endif
}

void pullFromServer() {
  String base = g_cfg.apiUrl.length() ? g_cfg.apiUrl : String(SERVER_API_URL);
  while (base.endsWith("/")) { base.remove(base.length() - 1); }
  String resp;
  // MQTT đang nối thì hỏi và tải QUA MQTT, không mở phiên TLS HTTPS (tạm ngốn ~58 KB RAM trong — đo bằng debug "mem"; từng làm OTA lỗi vì thiếu RAM).
  if (cloudLinkOk()) { evLog("ota_info", "Đã duyệt — hỏi thông tin bản mới qua MQTT (không dùng HTTPS)"); mqStart(false); return; }
  const int st = httpsGet(base + "/api/v1/mcu-firmware" + chq(), resp);
  JsonDocument m;
  if (st != 200 || deserializeJson(m, resp)) {
    // HTTPS hỏng: ghi rõ lỗi (DNS / TCP / TLS) + RAM trong để chẩn đoán không cần cổng USB, rồi tải QUA MQTT nếu MQTT đang nối.
    // MQTT cũng không có: otaLoop thử lại HTTPS sau 1 phút (s_pullTried = false).
    const String diag = st < 0 && !cloudVia4g() ? netDiag(base) : String("");
    const bool viaMqtt = cloudLinkOk();
    evLog("ota_info", "Đã duyệt nhưng chưa lấy được thông tin bản mới từ server qua HTTPS (HTTP " + String(st) + (httpsLastError().length() ? " " + httpsLastError() : String("")) +
          (diag.length() ? "; " + diag : String("")) + heapText() + ")" + (viaMqtt ? " — chuyển sang tải qua MQTT" : " — thử lại sau 1 phút"));
    if (viaMqtt) { mqStart(false); } else { s_pullTried = false; }
    return;
  }
  const String ver = m["version"] | ""; const String sha = m["sha256"] | ""; const String sig = m["sig"] | ""; const size_t size = m["size"] | static_cast<size_t>(0);
  if (ver == FW_VERSION) { evLog("ota_info", "Đã là bản mới nhất (" + ver + ")"); return; }
  if (s_want.length() && ver != s_want) { evLog("ota_fail", "Server đưa bản " + ver + " khác bản đã chọn " + s_want + " — không cài"); return; }
  // Đường chính trên MỌI kênh: tải TỪNG ĐOẠN qua MQTT, board vẫn giám sát / điều khiển (HTTPS đứng chờ cả lần tải nên không làm được).
  // 4G còn bắt buộc: RS485 không có điều khiển luồng, đang ghi flash thì byte tải liên tục bị mất.
  if (cloudVia4g() || s_mqFails < kOtaMqFailMax) {
    if (cloudLinkOk()) { logf("OTA: tải firmware %s qua MQTT", ver.c_str()); mqStart(false); } else { s_pullTried = false; }
    return;
  }
  String err;
  if (!otaStart(size, ver, sha, sig, "server", err)) { return; }
  cloudNoteUpdating();   // HTTPS: task cloud đứng chờ tới khi tải xong — webapp phải biết là tạm không điều khiển được
  Dl d;
  esp_http_client_config_t c = {};
  const String url = base + "/api/v1/mcu-firmware/download" + chq();
  // 8 s cho mỗi bước (nối, bắt tay, mỗi lần đọc) — trước đây 60 s: mạng đứng giữa chừng là task treo 60 s (quá hạn watchdog 15 s)
  { IPAddress ip; String de; if (!netResolve(hostOfUrl(base), ip, kHttpDnsMs, &de)) { otaAbort(); evLog("ota_fail", "Tải firmware " + ver + ": " + de + " — thử lại sau 1 phút"); s_pullTried = false; return; } }
  c.url = url.c_str(); c.method = HTTP_METHOD_GET; c.timeout_ms = kOtaDlTimeoutMs; c.event_handler = dlEvent; c.user_data = &d;
  c.crt_bundle_attach = esp_crt_bundle_attach;
#ifndef GW_SIM
  c.buffer_size = kOtaDlBufBytes;
#endif
  esp_http_client_handle_t h = esp_http_client_init(&c);
  const esp_err_t e = h ? esp_http_client_perform(h) : ESP_FAIL;
  const int code = h ? esp_http_client_get_status_code(h) : -1;
  if (h) { esp_http_client_cleanup(h); }
  if (e != ESP_OK || code != 200 || d.err.length()) {
    otaAbort();
    // lỗi ghi flash (d.err): thử lại sau 1 phút. Lỗi mạng giữa chừng: chuyển sang MQTT nếu đang nối, không thì thử lại sau 1 phút.
    const bool viaMqtt = !d.err.length() && cloudLinkOk();
    evLog("ota_fail", "Tải firmware " + ver + " qua HTTPS lỗi: " + (d.err.length() ? d.err : "HTTP " + String(code) + (e != ESP_OK ? String(" ") + esp_err_to_name(e) : String(""))) + heapText() +
          (viaMqtt ? " — chuyển sang tải qua MQTT" : " — thử lại sau 1 phút"));
    if (viaMqtt) { mqStart(false); } else { s_pullTried = false; }
    return;
  }
  if (!otaFinish(err)) { evLog("ota_fail", "Cài firmware " + ver + " lỗi: " + err); }
}
}  // namespace

// ------------------------------------------------------------------ khởi động / vòng lặp
namespace {
/// Hạn kiểm tra sức khoẻ bản mới (quá hạn chưa đạt → quay về). Bản giả lập: SIM_OTA_GIVEUP_MS rút ngắn cho sanity test (stability_test.py rollback).
uint32_t otaGiveUpMs() {
#ifdef GW_SIM
  // flawfinder: ignore — CHỈ bản giả lập (GW_SIM) — cấu hình thử nghiệm, không có trên board
  const char* e = getenv("SIM_OTA_GIVEUP_MS");   // NOLINT(concurrency-mt-unsafe): chỉ bản giả lập (GW_SIM), không biên dịch vào board
  const int32_t v = e != nullptr ? static_cast<int32_t>(String(e).toInt()) : 0;
  if (v > 0) { return static_cast<uint32_t>(v); }
#endif
  return kOtaGiveUpMs;
}
/// Quay về bản cũ NGAY: tắt đầu ra, trỏ boot về phân vùng OTA còn lại (bản trước) rồi khởi động lại. Trả về = không có bản cũ hợp lệ.
void rollbackNow() {
  enterSafeState("quay về firmware cũ");
  delay(300);
#ifndef GW_SIM
  esp_ota_mark_app_invalid_rollback_and_reboot();   // có bootloader hỗ trợ: nó làm hết (không trả về)
  // bootloader không hỗ trợ rollback: tự trỏ boot về phân vùng kia nếu ở đó có ảnh hợp lệ
  const esp_partition_t* run = esp_ota_get_running_partition();
  const esp_partition_t* prev = esp_ota_get_next_update_partition(run);
  esp_app_desc_t desc;
  if (prev && prev != run && esp_ota_get_partition_description(prev, &desc) == ESP_OK && esp_ota_set_boot_partition(prev) == ESP_OK) {
    logf("Trỏ boot về %s (%s) — khởi động lại", prev->label, desc.version);
    cloudGoingDown("rebooting");
    delay(200);
    esp_restart();
  }
#endif
}
}  // namespace

bool otaImagePending() {
  Preferences p;   // handle riêng, đóng ngay: secretsBoot() có thể xoá cả phân vùng NVS sau lời gọi này (không dùng nvs() giữ mở)
  const bool opened = p.begin("ota", false);
  const String tried = opened && p.isKey("try") ? p.getString("try", "") : String("");
  p.end();
  if (tried.length() && tried == FW_VERSION) { return true; }
#ifndef GW_SIM
  esp_ota_img_states_t stt;
  const esp_partition_t* run = esp_ota_get_running_partition();
  if (run && esp_ota_get_state_partition(run, &stt) == ESP_OK && stt == ESP_OTA_IMG_PENDING_VERIFY) { return true; }
#endif
  return false;
}

void otaBegin() {
  const String br = bootReason();
  if (br != "power_on" && br != "sw" && br != "sim") { evLog("reboot", "Khởi động lại bất thường: " + br); }
  if (safeMode()) { evLog("safe_mode", "Khởi động lại bất thường " + String(safetyBootFails()) + " lần liền (" + br + ") — CHẾ ĐỘ AN TOÀN: DO giữ tắt 30 phút", true); }
  const String tried = nvsGet("try"); const String from = nvsGet("from"); String by = nvsGet("by"); const String why = nvsGet("why"); const String net = nvsGet("net");
  // bản mới = vừa được bản cũ cài (NVS "try" = chính phiên bản này) và chưa xác nhận. Không dựa riêng vào trạng thái ảnh của bootloader.
  s_pending = tried.length() && tried == FW_VERSION;
#ifndef GW_SIM
  esp_ota_img_states_t stt;
  const esp_partition_t* run = esp_ota_get_running_partition();
  if (run && esp_ota_get_state_partition(run, &stt) == ESP_OK && stt == ESP_OTA_IMG_PENDING_VERIFY) s_pending = true;
#endif
  if (s_pending) {
    const int boots = nvsGet("boots").toInt() + 1;
    nvs().putString("boots", String(boots));
    if (boots >= kOtaMaxBoots) {   // khởi động lại liên tục mà chưa qua kiểm tra: quay về ngay, không chờ 5 phút
      nvs().putString("why", "khởi động lại " + String(boots) + " lần liền chưa chạy ổn (" + bootReason() + ")");
      logf("Firmware %s khởi động lại %d lần chưa xác nhận — quay về bản cũ", FW_VERSION, boots);
      rollbackNow();
    }
  }
  if (tried.length() && tried != FW_VERSION) {
    // vừa cài bản `tried` nhưng đang chạy bản khác → bootloader đã quay về bản cũ (bản mới treo/crash/không khoẻ)
    evLog("ota_rollback", "Firmware " + tried + " lỗi khi chạy (" + (why.length() ? why : String("treo / khởi động lại")) + ") — đã TỰ QUAY VỀ bản " + String(FW_VERSION), true);
    nvs().remove("try"); nvs().remove("from"); nvs().remove("by"); nvs().remove("why"); nvs().remove("net"); nvs().remove("boots");
  } else if (s_pending) {
    s_from = from; s_byPrev = std::move(by); s_netBefore = net.length() ? net.toInt() : -1; s_seq0 = engineLoops();
    logf("Firmware %s mới cài (từ %s) — kiểm tra sức khoẻ (mạng như trước: %d, còn cập nhật được, I/O) trong %u s, không đạt thì quay về bản cũ",
         FW_VERSION, from.c_str(), s_netBefore, static_cast<unsigned>(otaGiveUpMs() / 1000));
  } else if (tried.length()) {
    nvs().remove("try"); nvs().remove("from"); nvs().remove("by"); nvs().remove("why"); nvs().remove("net"); nvs().remove("boots");
  }
}

namespace {
/// Một lượt kiểm tra sức khoẻ của bản đang chờ xác nhận. Cập nhật s_chk*; s_chkWhy = điều đầu tiên chưa đạt.
void healthCheck() {
  const uint32_t up = millis();
  const bool cloudExpected = g_cfg.cloudOn() && g_cfg.cloudHost.length() && g_cfg.mqttId.length();
  // mạng: lấy lại đúng mức trước khi cập nhật (không rõ — bản cũ không ghi: như trước đây, đòi cloud nếu có cài)
  int need = s_netBefore >= 0 ? s_netBefore : (cloudExpected ? 2 : 0);
  if (need == 2 && !cloudExpected) { need = 1;   // cấu hình cloud vừa bị tắt: chỉ cần IP
  }
  s_chkNet = need == 2 ? cloudLinkOk() : need == 1 ? netUp() : true;
  // còn cập nhật được
#ifndef GW_SIM
  const bool part = esp_ota_get_next_update_partition(nullptr) != nullptr;
#else
  const bool part = true;   // bản giả lập: không có phân vùng OTA
#endif
  if (need == 2 && !s_srvOk && cloudLinkOk() && (!s_srvTry || up - s_srvTry >= kOtaSrvCheckMs)) {
    s_srvTry = up;
    String base = g_cfg.apiUrl.length() ? g_cfg.apiUrl : String(SERVER_API_URL);
    while (base.endsWith("/")) { base.remove(base.length() - 1); }
    String resp; JsonDocument m;
    const int st = cloudLinkOk() ? -2 : httpsGet(base + "/api/v1/mcu-firmware" + chq(), resp);   // MQTT đang nối: hỏi qua MQTT, không mở TLS HTTPS
    s_srvOk = (st == 200 || st == 404) && (st == 404 || (!deserializeJson(m, resp) && m["version"].is<const char*>()));   // 404 = server chưa phát bản nào: vẫn là HTTPS tới server được
    // HTTPS hỏng nhưng MQTT nối: đường cập nhật qua MQTT vẫn còn → hỏi thông tin qua MQTT (trả lời đặt s_srvOk). Không quay về oan vì HTTPS.
    if (!s_srvOk) { logf("Kiểm tra sau cập nhật: hỏi thông tin firmware qua MQTT (HTTPS: %d)", st); if (!s_mq.on) { mqStart(true); } }
  }
  s_chkOta = part && (apiStarted() || !netUp()) && (need != 2 || s_srvOk);   // cppcheck-suppress knownConditionTrueFalse ; part luôn đúng ở bản giả lập (không có phân vùng OTA), thật thì kiểm
  // I/O + vòng đọc
  s_chkIo = ioDoOk() && (!g_running || g_locked || engineLoops() - s_seq0 >= 3);
  s_chkWhy = !s_chkNet ? (need == 2 ? "không nối lại được cloud" : "không có mạng (IP)")
           : !s_chkOta ? (!part ? "không có phân vùng OTA để cập nhật tiếp" : !(apiStarted() || !netUp()) ? "cổng cài đặt LAN (HTTPS) không mở" : "không tải được thông tin firmware từ server (HTTPS)")
           : !s_chkIo ? (!ioDoOk() ? "I/O trên board (DO) không trả lời" : "vòng đọc thiết bị không chạy")
           : "";
}
}  // namespace

void otaLoop() {
  if (s_restartAt && static_cast<int32_t>(millis() - s_restartAt) >= 0) {
    s_restartAt = 0;
    sysReboot(s_restartWhy, 0);   // loop() điều phối: báo cloud "rebooting" → TẮT DO → restart
  }
  if (s_pending && (!s_lastChk || millis() - s_lastChk >= 1000)) {
    s_lastChk = millis();
    const uint32_t up = millis();
    healthCheck();
    if (up >= kOtaHealthyMs && s_chkWhy.length() == 0) {
      s_pending = false;
#ifndef GW_SIM
      esp_ota_mark_app_valid_cancel_rollback();
#endif
      evLog("ota_ok", "Cập nhật thành công " + s_from + " → " + String(FW_VERSION) + " (duyệt: " + s_byPrev + "; mạng, đường cập nhật, I/O đều đạt)");
      nvs().remove("try"); nvs().remove("from"); nvs().remove("by"); nvs().remove("why"); nvs().remove("net"); nvs().remove("boots");
      if (secretsAwaitingSeal()) { sysReboot("mã hoá thông tin nhạy cảm sau cập nhật", kSecretSealRebootMs); }
    } else if (up >= otaGiveUpMs()) {
      s_pending = false;
      nvs().putString("why", s_chkWhy);   // bản cũ đọc lại để báo lý do
      evLog("ota_rollback", "Firmware " + String(FW_VERSION) + " không đạt kiểm tra sau " + String(otaGiveUpMs() / 1000) + " giây: " + s_chkWhy + " — quay về bản " + s_from, true);
      rollbackNow();
      logf("Không có bản cũ để quay về — giữ bản đang chạy");
    }
  }
  // tải qua MQTT: chờ trả lời quá 15 s → hỏi lại; quá kOtaMqTries lần / hết cửa sổ cho phép → bỏ (thử lại sau 1 phút); mất MQTT giữa chừng → tải tiếp
  if (s_mq.on) {
    if (!s_mq.health && !s_mq.dry && s_mq.info && !windowOpen()) { mqFail("hết thời gian cho phép giữa chừng");
    } else if (!cloudLinkOk()) {
      if (!s_mq.info) { mqFail("mất kết nối MQTT"); }   // đang tải dở: chờ nối lại rồi hỏi tiếp ĐÚNG vị trí (cửa sổ cho phép vẫn là hạn chót)
      s_mq.lost = true;
    } else if (s_mq.lost) {
      s_mq.lost = false; s_mq.tries = 0; logf("OTA MQTT: nối lại — hỏi tiếp từ byte %u", static_cast<unsigned>(s_mq.off)); mqSend();
    } else if (s_mq.due != 0U) {
      const uint32_t waited = millis() - s_mq.due;
      if (waited >= kOtaReqGapMs && (!cloudControlBusy() || waited >= kOtaYieldMaxMs)) { mqSend(); }
    } else if (millis() - s_mq.at >= mqWaitMs()) {
      // đang tải dở: KHÔNG bỏ (bỏ là phải tải lại từ byte 0 sau 1 phút) — hỏi lại đúng vị trí, giãn dần; hết cửa sổ cho phép mới dừng (nhánh trên)
      if (mqInJob()) { if (s_mq.tries < kOtaMqTries) { s_mq.tries++; } if (s_mq.tries == kOtaMqTries / 2) { logf("OTA MQTT: server chưa trả lời đoạn %u — hỏi lại giãn dần", static_cast<unsigned>(s_mq.off)); } mqSend();
      } else if (++s_mq.tries > kOtaMqTries) { mqFail("server không trả lời (" + String(s_mq.info ? "đoạn " + String(static_cast<unsigned>(s_mq.off)) : String("thông tin")) + ")");
      } else { mqSend(); }
    }
  }
  if (windowOpen() && !s_pullTried && !s_mq.on && enrolled() && cloudLinkOk() && (!s_pullAt || millis() - s_pullAt >= kOtaPullRetryMs)) { s_pullTried = true; s_pullAt = millis(); if (!s_pullAt) { s_pullAt = 1; } pullFromServer(); }
  if (s_until && !windowOpen()) { s_until = 0; logf("Hết thời gian cho phép cập nhật"); }
}
