// MODEM 4G USR-DR502 trên cổng RS485 của board — cấu hình, đọc thông tin SIM, hỏi số dư bằng SMS, giữ modem ở 4G. docs/MODEM-4G.md.
//
// Chỉ dùng lệnh CÓ TRONG TÀI LIỆU HÃNG (USR "4G CAT1 AT Command Manual" V1.0.0 — áp dụng DR502; sổ tay USR-DR502-E V1.0.5):
//   - vào lệnh AT trên đường nối tiếp: im lặng, "+++" → modem trả "a" → gửi "a" trong 3 s → "+ok"; thoát: AT+ENTM; lưu + khởi động lại: AT+S
//   - KHÔNG có lệnh USSD và KHÔNG có lệnh gửi SMS riêng → hỏi số dư bằng "chế độ SMS": AT+WKMOD=SMS + AT+DSTNUM=<tổng đài> → khởi động lại
//     → dữ liệu ghi vào cổng nối tiếp thành tin nhắn, tin đến được đẩy ra cổng nối tiếp → đọc xong đặt lại AT+WKMOD=NET.
//   - KHÔNG có lệnh khoá chế độ mạng (LTE only). Firmware không đổi gì liên quan chế độ mạng, theo dõi AT+SYSINFO và khởi động lại modem
//     (AT+Z) khi nó không ở LTE. Viettel đã tắt sóng 2G nên SIM Viettel chỉ còn đường 4G.
// MODEM CÓ SẴN CÀI ĐẶT BẤT KỲ: board dò modem ở mọi tốc độ × parity của AT+UART, tự đăng nhập khi modem khoá cấu hình (AT+SAFEATEN, mật
// khẩu mặc định), modem lạ (IMEI khác modem board đã nhận) thì KHÔI PHỤC GỐC (AT+CLEAR) rồi ghi đủ CẤU HÌNH CHUẨN — khôi phục gốc xoá cả
// những cài đặt chỉ phần mềm của hãng đặt được (MQTT, SSL, IPv6, DNS…: không có lệnh AT trong tài liệu).
// MODEM CHIẾM RIÊNG cổng RS485: mọi byte trên dây đi vào modem (ở chế độ SMS là thành tin nhắn) → không chung dây với thiết bị Modbus RTU.
// Luồng: task "modem" làm mọi việc chờ lâu (mỗi lần chờ ngắn + báo watchdog); API chạy trên main chỉ đọc trạng thái / xếp một việc.
#include "gw.h"
#include "consts.h"
#include "modem_profile.h"
#include <LittleFS.h>
#include <NetworkClient.h>
#include <NetworkServer.h>
#include <array>
#include <cstdlib>
#include <esp_random.h>
#include <utility>
#include <vector>

namespace {
const char* const kPath = "/modem.json";

struct Settings {
  bool enabled = false;
  int baud = kModemDefaultBaud;
  String apn = kModemDefaultApn, user, pass;
  int auth = 0, checkHours = 0;
  int data = 0;             // dẫn xuất từ route: 0 không dùng 4G · 1 4G cùng các đường khác · 2 chỉ 4G (code cũ chỉ cần biết có dùng đường dữ liệu 4G không)
  String route = "dw";      // thứ tự ưu tiên đường nối cloud do người cài đặt chọn: d = dây, w = Wi-Fi, g = 4G ("g" = chỉ 4G; "dwg" = dây → Wi-Fi → 4G)
};
struct Info {
  String imei, iccid, number, version, ip, netName, sysinfo, simSwitch, apn, workMode, time;
  int csq = -1, netNo = -1;
  uint32_t at = 0;          // millis lần đọc gần nhất (0 = chưa đọc được)
};
struct Reply { String text, err; uint32_t at = 0; };
struct State {
  Settings cfg;
  Info info;
  std::array<Reply, kModemQueries.size()> replies;
  String raw;               // bản dev: loạt lệnh AT dò thử gửi qua cáp USB (mỗi dòng một lệnh)
  String step, err, op;     // việc đang làm (câu tiếng Việt), lỗi gần nhất
  int pending = -1;         // việc chờ task lấy (Op), -1 = không có
  bool busy = false;
  int nonLte = 0, restarts = 0, clears = 0;   // clears: số lần board khôi phục gốc modem từ lúc khởi động
  String smsTo, smsText;    // SMS theo yêu cầu từ xa (modem_sms)
  String atId, atResult;    // loạt lệnh AT chỉ đọc từ xa: mã lệnh + kết quả chờ gửi lên server
  std::vector<String> atCmds;
};

enum Op : uint8_t { OpApply = 0, OpInfo = 1, OpRestart = 2, OpAuto = 3, OpRaw = 4, OpAtRemote = 5, OpSmsRemote = 6, OpReset = 7, OpQuery = 10 };   // OpQuery + i = hỏi kModemQueries[i]
/// Vào chế độ lệnh: None = chỉ tốc độ đã đặt · Quick = thêm các tốc độ chọn được (8-N-1) · Full = mọi tốc độ × parity của AT+UART (modem lạ).
enum class Scan : uint8_t { None, Quick, Full };

// Modem board đã đưa về cấu hình chuẩn — /modemstd.json {Imei, V, Pw}: IMEI của modem đó (IMEI khác = modem lạ → khôi phục gốc trước),
// phiên bản cấu hình chuẩn, mật khẩu lệnh AT+CMDPW riêng của board (không gửi đi đâu, không hiện ra giao diện).
const char* const kStdPath = "/modemstd.json";
struct Std { String imei, pw; int v = 0; int baud = 0; };   // baud: tốc độ modem đang trả lời (0 = chưa cài đặt lần nào)

SemaphoreHandle_t s_mx = xSemaphoreCreateRecursiveMutex();   // khoá LÁ: chỉ giữ khi chép trạng thái, không giữ khi chờ modem
[[maybe_unused]] Cap s_mCap;   // s_mx cho Clang Thread Safety Analysis
struct GW_SCOPED_CAPABILITY MLock {
  MLock() GW_ACQUIRE(s_mCap) { lockTake(s_mx, "modem"); }
  ~MLock() GW_RELEASE() { xSemaphoreGiveRecursive(s_mx); }
  MLock(const MLock&) = delete; MLock& operator=(const MLock&) = delete; MLock(MLock&&) = delete; MLock& operator=(MLock&&) = delete;
};
State s_st;
Std s_std;                               // giữ bằng MLock (modemForget chạy trên main)
volatile bool s_enabled = false;
volatile bool s_userApply = false;       // lần đưa cấu hình tới do người bấm: được dò mọi tốc độ × parity ngay
// chỉ task modem
bool s_applied = false;                  // cấu hình đã đưa xuống modem thành công từ lần khởi động / lần đổi cài đặt
bool s_loginBad = false;                 // modem khoá cấu hình (AT+SAFEATEN) bằng mật khẩu khác mặc định
bool s_offFormat = false;                // lần vào chế độ lệnh gần nhất: modem trả lời ở tốc độ / parity khác cài đặt
bool s_fullScanned = false;
int s_foundBaud = 0;                     // tốc độ của lần vào chế độ lệnh thành công gần nhất
uint32_t s_lastFullScan = 0;
volatile bool s_probeOnly = false;       // bản dev: chỉ mượn cổng để dò lệnh AT — không tự cấu hình / kiểm tra
uint32_t s_nextCheck = 0, s_nextRestartOk = 0, s_restartGap = kModemRestartGapMs;
String s_appliedTarget;                  // "host,port" đã đặt vào socket của modem
// đường dữ liệu: thread cloud đặt yêu cầu / báo kết quả, task modem làm cầu
volatile bool s_linkWanted = false, s_linkReady = false;
volatile uint32_t s_linkEpoch = 0;   // tăng mỗi lần đường dữ liệu 4G vừa sẵn sàng (modem mới khởi động lại / nối lại): cloud dùng để làm mới trạng thái "đường thẳng hỏng"
volatile int s_linkFails = 0;
volatile uint32_t s_skipped = 0, s_resent = 0;
volatile uint32_t s_txBytes = 0, s_rxBytes = 0, s_badFrames = 0;   // dữ liệu (chưa kể TCP/IP) qua modem từ lúc board khởi động
// Chẩn đoán cầu 4G: vài chục sự kiện khung gần nhất — chỉ task modem ghi và in (không cần khoá); task khác chỉ đặt cờ xin in.
//   T phát khung · r phát lại · R nhận khung dữ liệu · E modem báo lỗi (n = mã) · S byte lạc ngoài khung · B khung hỏng
struct TraceEv { uint32_t ms = 0; uint16_t n = 0; uint8_t sock = 0; char kind = 0; };
std::array<TraceEv, kModemTraceN> s_trace{};
size_t s_traceAt = 0;
volatile uint32_t s_txFrames = 0, s_rxFrames = 0, s_errFrames = 0;
// Thời gian từ lúc thread cloud ghi vào phiên TLS tới lúc cầu phát lên modem (chặng nằm HẲN trong board).
volatile uint32_t s_upAt = 0, s_upN = 0, s_upSlow = 0, s_upMaxMs = 0;
volatile uint32_t s_txAtA = 0;
volatile bool s_traceWanted = false;
void trace(char kind, uint8_t sock, size_t n) {
  s_trace.at(s_traceAt) = TraceEv{millis(), static_cast<uint16_t>(n < UINT16_MAX ? n : UINT16_MAX), sock, kind};
  s_traceAt = (s_traceAt + 1U) % s_trace.size();
}
/// In sổ (cũ → mới), 8 sự kiện một dòng: "-1234 T a 87" = 1234 ms trước, phát khung socket A 87 byte.
void printTrace() {
  const uint32_t now = millis();
  logf("Modem: nhật ký cầu — phát %u khung, nhận %u, modem báo lỗi %u, lạc %u B, hỏng %u, phát lại %u", static_cast<unsigned>(s_txFrames),
       static_cast<unsigned>(s_rxFrames), static_cast<unsigned>(s_errFrames), static_cast<unsigned>(s_skipped), static_cast<unsigned>(s_badFrames), static_cast<unsigned>(s_resent));
  String line;
  int k = 0;
  for (size_t i = 0; i < s_trace.size(); i++) {
    const TraceEv& e = s_trace.at((s_traceAt + i) % s_trace.size());
    if (e.kind == 0) { continue; }
    line += String(" | -") + String(now - e.ms) + " " + String(e.kind) + (e.sock == kModemSockA ? " a " : e.sock == kModemSockB ? " b " : e.sock == kModemSockC ? " c " : " - ") + String(static_cast<unsigned>(e.n));
    if (++k == 8) { logf("Modem: cầu%s", line.c_str()); line = ""; k = 0; }
  }
  if (k > 0) { logf("Modem: cầu%s", line.c_str()); }
}

// ---------------------------------------------------------------- tập lệnh theo MÃ modem (dữ liệu: modem_profile.h + hồ sơ server gửi)
JsonDocument s_cmds;   // khoá MLock khi đổi / khi thread khác đọc
String cmdNoLock(const char* key) { return s_cmds[key] | ""; }
String word(const char* key) { const MLock l; return cmdNoLock(key); }
std::vector<String> cmdList(const char* key) {
  std::vector<String> v;
  const MLock l;
  for (const JsonVariantConst c : s_cmds[key].as<JsonArrayConst>()) { v.emplace_back(c | ""); }
  return v;
}

// ---------------------------------------------------------------- tiện ích
void setStep(const String& s) { { const MLock l; s_st.step = s; } if (s.length()) { logf("Modem: %s", s.c_str()); } }
void setErr(const String& s) { { const MLock l; s_st.err = s; } if (s.length()) { logf("Modem: lỗi — %s", s.c_str()); } }
Settings settings() { const MLock l; return s_st.cfg; }

void nap(uint32_t ms) {
  const uint32_t t0 = millis();
  while (millis() - t0 < ms) { wdtFeed(WD_MODEM); delay(kModemPollMs); }
}
void drain() {
  std::array<uint8_t, 64> b{};
  // CÓ HẠN: trước đây báo sống watchdog NGAY trong vòng — modem phát liên tục thì task modem quay mãi mà watchdog không bao giờ bắt
  const uint32_t t0 = millis();
  while (millis() - t0 < kModemDrainMaxMs && rs485ModemRead(b) > 0) { wdtFeed(WD_MODEM); }
  if (millis() - t0 >= kModemDrainMaxMs) { logf("Modem: phát liên tục quá %u ms — thôi xả (dây / tốc độ / modem lỗi?)", static_cast<unsigned>(kModemDrainMaxMs)); }
}
bool send(const String& s) { return rs485ModemWrite(Span<const uint8_t>(reinterpret_cast<const uint8_t*>(s.c_str()), s.length())); }

/// Đọc cho tới khi chuỗi nhận được chứa một trong hai dấu kết thúc (b có thể rỗng) hoặc hết giờ.
bool readUntil(String& got, const char* a, const char* b, uint32_t ms) {
  const uint32_t t0 = millis();
  std::array<uint8_t, 64> buf{};
  while (millis() - t0 < ms) {
    const size_t n = rs485ModemRead(buf);
    for (size_t i = 0; i < n; i++) { if (buf[i] != 0 && got.length() < kModemRxMax) { got += static_cast<char>(buf[i]); } }
    if (got.indexOf(a) >= 0 || (b != nullptr && got.indexOf(b) >= 0)) { return true; }
    wdtFeed(WD_MODEM);
    if (n == 0) { delay(kModemPollMs); }
  }
  return false;
}

/// Bỏ byte cũ rồi chờ dây im: RS485 hai chiều chung một cặp dây — gửi khi modem còn đang phát ("\n" sau "OK\r") là hỏng cả lệnh.
void drainQuiet() {
  std::array<uint8_t, 64> b{};
  const uint32_t t0 = millis(); uint32_t last = millis();
  while (millis() - last < kModemTurnMs && millis() - t0 < kModemAtReplyMs) {
    if (rs485ModemRead(b) > 0) { last = millis(); } else { delay(1); }
    wdtFeed(WD_MODEM);
  }
}

bool atOnce(const String& cmd, String& resp) {
  drainQuiet();
  resp = "";
  if (!send(cmd + "\r\n")) { return false; }
  readUntil(resp, "OK\r", "ERROR", kModemAtReplyMs);
  return resp.indexOf("OK\r") >= 0 && resp.indexOf("ERROR") < 0;
}
/// "+CME ERROR: 73" = chưa đăng nhập / sai mật khẩu (modem bật AT+SAFEATEN).
bool needLogin(const String& r) { return r.indexOf("ERROR") >= 0 && (r.indexOf(": 73") >= 0 || r.indexOf(":73") >= 0); }

/// Một lệnh AT (đang ở chế độ lệnh). true = modem trả OK; resp = toàn bộ trả lời (kể cả echo). Modem đòi đăng nhập thì đăng nhập
/// bằng mật khẩu mặc định của hãng rồi gửi lại (modem tự thoát chế độ lệnh nếu 30 s không đăng nhập — lệnh đầu tiên luôn tới trước đó).
bool at(const String& cmd, String& resp) {
  if (atOnce(cmd, resp)) { return true; }
  const String login = word("login");
  if (!needLogin(resp) || login.length() == 0U || cmd == login) { return false; }
  String r;
  if (!atOnce(login, r)) { s_loginBad = true; logf("Modem: khoá cấu hình bằng mật khẩu khác mặc định — không đăng nhập được"); return false; }
  logf("Modem: đang khoá cấu hình (AT+SAFEATEN) — đã đăng nhập bằng mật khẩu mặc định");
  return atOnce(cmd, resp);
}
bool atOk(const String& cmd) { String r; return at(cmd, r); }

/// Giá trị sau "+TAG:" tới hết dòng ("" = không có).
String tagValue(const String& resp, const char* tag) {
  const String t = String("+") + tag + ":";
  const int i = resp.indexOf(t);
  if (i < 0) { return ""; }
  String v = strFrom(resp, i + static_cast<int>(t.length()));
  int e = v.indexOf('\r'); if (e < 0) { e = v.indexOf('\n'); }
  if (e >= 0) { v = strRange(v, 0, e); }
  v.trim();
  return v;
}
String query(const char* tag) {
  String r;
  return at(String("AT+") + tag + "?", r) ? tagValue(r, tag) : String("");
}

// ---------------------------------------------------------------- phiên lệnh AT
bool tryEnter() {
  drain();
  nap(kModemGuardMs);          // không được có dữ liệu trong một khoảng đóng gói trước "+++"
  if (!send(word("enter"))) { return false; }
  String got;
  const String ack = word("ack"), ready = word("ready");
  String readyUp = ready; readyUp.toUpperCase();
  if (readUntil(got, ack.c_str(), nullptr, kModemEnterAckMs)) {
    send(ack);
    got = "";
    if (readUntil(got, ready.c_str(), readyUp.c_str(), kModemEnterOkMs)) { return true; }
  }
  // đang sẵn ở chế độ lệnh (board khởi động lại giữa phiên, hoặc work mode CMD): "+++" chỉ là rác trong dòng lệnh
  String r;
  send("\r\n");
  nap(kModemGuardMs);
  return at(word("probe"), r);
}
const char* frameName(uint32_t mode) { return mode == SERIAL_8E1 ? "8-E-1" : mode == SERIAL_8O1 ? "8-O-1" : "8-N-1"; }
bool quickBaud(int b) { for (const int q : kModemBauds) { if (q == b) { return true; } } return false; }

/// Thử một tốc độ + khung; modem trả lời ở khung khác cài đặt → ghi nhận (cần đưa AT+UART chuẩn xuống lại).
bool tryFormat(int baud, uint32_t mode, int want) {
  if (!rs485ModemOpen(baud, mode) || !tryEnter()) { return false; }
  s_offFormat = baud != want || mode != SERIAL_8N1;
  if (s_offFormat) { logf("Modem: trả lời ở %d baud %s (đang đặt %d 8-N-1)", baud, frameName(mode), want); }
  s_foundBaud = baud;
  return true;
}
Std stdGet() { const MLock l; return s_std; }
/// Board đã cài đặt modem này (hoặc modem trước) ít nhất một lần: từ đó dùng tốc độ đã lưu, không tự dò nữa.
bool installed(const Std& s) { return s.baud > 0 || s.imei.length() > 0; }
/// Vào chế độ lệnh (xem Scan). Full: hết các tốc độ ở 8-N-1 rồi tới 8-E-1, 8-O-1 — modem lạ có thể đặt khung bất kỳ AT+UART cho phép
/// (1200–921600, 8 bit, parity NONE/ODD/EVEN; 2 bit stop vẫn đọc được bằng 1 bit stop).
bool enterAt(Scan scan) {
  const int want = settings().baud;
  const Std st = stdGet();
  const int first = st.baud > 0 ? st.baud : want;   // tốc độ đã lưu trước, rồi tới ô cài đặt (người dùng vừa đổi)
  s_offFormat = false;
  if (tryFormat(first, SERIAL_8N1, want)) { return true; }
  if (first != want && tryFormat(want, SERIAL_8N1, want)) { return true; }
  if (scan == Scan::None) { return false; }
  if (scan == Scan::Quick && installed(st)) {   // đã cài đặt: chỉ thử thêm mặc định của hãng (modem vừa khôi phục gốc / mới lắp)
    if (first != kModemFactoryBaud && want != kModemFactoryBaud && tryFormat(kModemFactoryBaud, SERIAL_8N1, want)) { return true; }
  } else {
    for (const int b : kModemBauds) {
      if (b != want && b != first && tryFormat(b, SERIAL_8N1, want)) { return true; }
    }
  }
  if (scan == Scan::Full) {
    s_fullScanned = true; s_lastFullScan = millis();
    setStep("đang dò tốc độ và parity cổng nối tiếp của modem (1–3 phút)…");
    for (const uint32_t mode : {static_cast<uint32_t>(SERIAL_8N1), static_cast<uint32_t>(SERIAL_8E1), static_cast<uint32_t>(SERIAL_8O1)}) {
      for (const int b : kModemScanBauds) {
        if (mode == SERIAL_8N1 && (b == want || quickBaud(b))) { continue; }   // đã thử ở trên
        if (tryFormat(b, mode, want)) { return true; }
      }
    }
  }
  if (!rs485ModemOpen(want)) { logf("Modem: không đặt lại được UART (modem vừa bị tắt)"); }
  return false;
}
void exitAt() { atOk(word("exit")); }
bool saveCfg() { return atOk(word("save")); }
/// Chạy một chuỗi lệnh của hồ sơ; {to} = số nhận SMS. Trả false ngay khi modem từ chối một lệnh.
bool runList(const char* key, const String& to = String()) {
  for (String c : cmdList(key)) { c.replace("{to}", to); if (!atOk(c)) { return false; } }
  return true;
}

/// Sau AT+S / AT+Z / AT+CLEAR: modem khởi động lại → chờ tới khi vào lại được chế độ lệnh (và ĐỂ NGUYÊN trong chế độ lệnh).
bool waitBack(Scan scan = Scan::None) {
  nap(kModemRebootMinMs);
  const uint32_t t0 = millis();
  while (millis() - t0 < kModemRebootMaxMs) {
    if (enterAt(scan)) { return true; }
    nap(kModemRetryMs);
  }
  return false;
}

const char* const kNoReply = "Modem không trả lời — kiểm tra: nguồn 9–36 V (đèn POWER sáng, WORK nháy), dây A↔A / B↔B, tốc độ baud. Vừa thay modem khác: bấm Lưu và cấu hình modem để dò lại tốc độ.";
const char* const kLoginBad = "Modem đang khoá cấu hình bằng mật khẩu riêng (không phải mặc định của hãng) — giữ nút Reload trên modem 3–15 giây "
                              "khi đang cấp điện để khôi phục gốc, rồi bấm Lưu và cấu hình modem.";

// ---------------------------------------------------------------- modem board đã đưa về cấu hình chuẩn
void stdLoad() {
  File f = LittleFS.open(kStdPath, "r");
  if (!f) { return; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  if (!ok) { return; }
  const MLock l;
  s_std.imei = d["Imei"] | ""; s_std.pw = d["Pw"] | ""; s_std.v = d["V"] | 0; s_std.baud = d["Baud"] | 0;
}
bool stdSave(const Std& s) {
  JsonDocument d;
  d["Imei"] = s.imei; d["Pw"] = s.pw; d["V"] = s.v; d["Baud"] = s.baud;
  File f = LittleFS.open("/modemstd.tmp", "w");
  if (!f) { return false; }
  const size_t n = serializeJson(d, f); f.close();
  if (n == 0 || !LittleFS.rename("/modemstd.tmp", kStdPath)) { return false; }
  const MLock l; s_std = s;
  return true;
}
/// Mật khẩu lệnh AT (AT+CMDPW) riêng của board: mặc định hãng "usr.cn#" là công khai — ai biết số SIM nhắn tin đổi được cấu hình modem.
String newCmdPw() {
  std::array<uint8_t, kModemCmdPwLen / 2> r{};
  esp_fill_random(r.data(), r.size());
  return hexStr(r.data(), r.size());
}

// ---------------------------------------------------------------- đọc thông tin (đang ở chế độ lệnh)
void readSignal(Info& n) {
  const String csq = query(word("csq").c_str());
  n.csq = csq.length() ? static_cast<int>(std::strtol(csq.c_str(), nullptr, 10)) : -1;
  const String si = query(word("sysinfo").c_str());                // tài liệu: "<n>,<tên mạng>" vd "4,LTE"; modem có thể chỉ trả tên mạng
  n.sysinfo = si;
  const bool numbered = si.length() > 0 && isdigit(static_cast<unsigned char>(si[0])) != 0;
  n.netNo = numbered ? static_cast<int>(std::strtol(si.c_str(), nullptr, 10)) : -1;   // -1 = không có số
  n.netName = strFrom(si, si.indexOf(',') + 1);
  n.netName.trim();
}
bool isLte(const Info& n) { return n.netName.indexOf("LTE") >= 0 && n.netNo != 0; }

String quotedNumber(const String& cnum) {            // +CNUM: "","15112341234",129
  const int a = cnum.indexOf(",\"");
  if (a < 0) { return ""; }
  return strRange(cnum, a + 2, cnum.indexOf('"', static_cast<unsigned>(a + 2)));
}

void readAll() {
  Info n;
  n.imei = query(word("imei").c_str()); n.iccid = query(word("iccid").c_str()); n.number = quotedNumber(query(word("cnum").c_str())); n.version = query(word("ver").c_str());
  n.apn = query("APN"); n.workMode = query("WKMOD"); n.ip = query(word("cip").c_str()); n.time = query(word("cclk").c_str());
  n.simSwitch = query("SIMSWITCH");                 // chỉ ĐỌC: loại có thẻ gắn sẵn (tài liệu DR154) — modem không có lệnh → rỗng
  readSignal(n);
  logf("Modem: ICCID=%s SIMSWITCH=%s SYSINFO=%s CSQ=%d IP=%s", n.iccid.c_str(), n.simSwitch.c_str(), n.sysinfo.c_str(), n.csq, n.ip.c_str());
  { const int c = n.apn.indexOf(','); if (c >= 0) { n.apn = strRange(n.apn, 0, c); } }   // không giữ mật khẩu APN trong trạng thái
  // Modem bị thay (IMEI khác modem đã đưa về chuẩn) / bị khôi phục gốc bằng nút Reload hay đặt lại ngoài board (mật khẩu lệnh AT+CMDPW
  // không còn là mật khẩu board đặt — chỉ so sánh, không ghi ra đâu) / bị đổi chế độ, khung UART → đưa cấu hình chuẩn xuống lại ngay
  const Std st = stdGet();
  String pwNow = query("CMDPW");
  bool swapped = st.imei.length() && n.imei.length() && n.imei != st.imei;
  bool wiped = st.pw.length() && pwNow.length() && pwNow != st.pw;
  bool otherMode = n.workMode.length() && n.workMode != "NET";
  if (s_applied && (swapped || wiped || otherMode)) {
    // Một lần đọc AT lỗi (UART nhiễu lúc tải nặng: đo 2026-12-14 có BadFrames / UartErr) giống hệt "modem bị khôi phục gốc": cấu hình lại làm modem
    // khởi động lại, phiên cloud 4G rớt tới vài phút. Chỉ tin khi đọc lại lần nữa vẫn thế.
    delay(kModemAtRepeatMs);
    n.imei = query(word("imei").c_str()); pwNow = query("CMDPW"); n.workMode = query("WKMOD");
    swapped = st.imei.length() && n.imei.length() && n.imei != st.imei;
    wiped = st.pw.length() && pwNow.length() && pwNow != st.pw;
    otherMode = n.workMode.length() && n.workMode != "NET";
  }
  if (s_applied && (swapped || wiped || otherMode || s_offFormat)) {
    s_applied = false; s_nextCheck = millis();
    const String what = wiped ? String("khôi phục gốc / đặt lại bằng phần mềm khác") : otherMode ? "chế độ " + n.workMode : String("khung cổng nối tiếp");
    const String ev = swapped ? "Modem 4G khác (IMEI " + n.imei + ") — board khôi phục gốc và cấu hình lại modem"
                              : "Modem 4G bị đổi cài đặt ngoài board (" + what + ") — board cấu hình lại";
    if (!actPost("sim", [ev] { evLog("modem_std", ev, false); })) { logf("Nhật ký: hàng đợi main đầy — bỏ sự kiện modem_std"); }
  }
  n.at = millis(); if (!n.at) { n.at = 1; }
  const MLock l;
  s_st.info = std::move(n);
}

// ---------------------------------------------------------------- đưa cấu hình xuống modem (đang ở chế độ lệnh)
/// So giá trị đang có, chỉ ghi khi khác (đỡ ghi flash / khởi động lại modem). Trả false = modem từ chối.
bool ensure(const char* tag, const String& want, bool& changed, String& rejected) {
  if (query(tag) == want) { return true; }
  if (!atOk(String("AT+") + tag + "=" + want)) { rejected += String(rejected.length() ? ", " : "") + "AT+" + tag; return false; }
  changed = true;
  return true;
}
/// Như ensure, cho lệnh không phải bản firmware modem nào cũng có (tài liệu CAT1 và DR502-E khác nhau): modem không biết lệnh thì bỏ qua.
void ensureOpt(const char* tag, const String& want, bool& changed) {
  String r;
  if (!at(String("AT+") + tag + "?", r)) { logf("Modem: không có AT+%s — bỏ qua", tag); return; }
  if (tagValue(r, tag) == want) { return; }
  if (atOk(String("AT+") + tag + "=" + want)) { changed = true; } else { logf("Modem: không đặt được AT+%s", tag); }
}

/// Khôi phục gốc (AT+CLEAR, sổ tay DR502-E mục 6.12): xoá mọi cài đặt, kể cả những mục chỉ phần mềm của hãng đặt được. Sau đó modem ở mặc
/// định hãng (115200 8-N-1, NET, socket A tới test.usr.cn, nhịp tim bật…) và vẫn ở chế độ lệnh. Tài liệu không nói modem có tự khởi động
/// lại không: còn trả lời "AT" thì đi tiếp (AT+S cuối cùng lưu tất cả), không thì chờ modem khởi động lại. false = modem không trở lại.
bool factoryReset(bool& cleared) {
  setStep("khôi phục cài đặt gốc của modem…");
  cleared = atOk(word("factory"));
  if (!cleared) { logf("Modem: không nhận AT+CLEAR — chỉ đặt các mục có lệnh AT"); return true; }
  { const MLock l; s_st.clears++; }
  logf("Modem: đã khôi phục gốc (AT+CLEAR)");
  nap(kModemClearWaitMs);
  String r;
  return at(word("probe"), r) || waitBack(Scan::Quick);
}

/// Tên máy của máy chủ API (HTTPS) — socket B. Chỉ https:443.
String apiHost() {
  String u;
  { const Lock l; u = g_cfg.apiUrl.length() ? g_cfg.apiUrl : String(SERVER_API_URL); }
  if (!u.startsWith("https://")) { u = SERVER_API_URL; }
  String h = strFrom(u, 8);
  int e = h.indexOf('/'); if (e >= 0) { h = strRange(h, 0, e); }
  e = h.indexOf(':'); if (e >= 0) { h = strRange(h, 0, e); }
  return h;
}
/// "host,port" của broker WSS; board chưa được cấp (chưa đăng ký) thì tạm trỏ về máy chủ API.
String brokerTarget() {
  { const Lock l; if (g_cfg.cloudWsHost.length() && g_cfg.cloudWsPort > 0) { return g_cfg.cloudWsHost + "," + String(g_cfg.cloudWsPort); } }
  return apiHost() + ",443";
}
/// "host,port" của đường thẳng (MQTTS ghim chứng chỉ); rỗng = server chưa cấp.
String directTarget() {
  const Lock l;
  if (!g_cfg.cloudHost.length() || g_cfg.cloudPort <= 0 || !g_cfg.cloudPin.length()) { return String(); }
  return g_cfg.cloudHost + "," + String(g_cfg.cloudPort);
}
volatile bool s_hasDirect = false;   // modem đã nhận cấu hình socket C
volatile bool s_forceCf = false;     // cloud cần Cloudflare (đường thẳng hỏng) → bật socket A
volatile bool s_cfOn = true;         // socket A đang bật ở modem
/// Socket A (Cloudflare) chỉ bật khi không có đường thẳng, hoặc đường thẳng đang hỏng: Cloudflare đóng kết nối rảnh sau 15 s nên socket
/// rảnh tự nối lại mãi, tốn data nền (docs/NET-USAGE.md).
bool wantCf() { return s_forceCf || directTarget().length() == 0U; }
String linkTarget() { return brokerTarget() + "|" + apiHost() + "|" + directTarget() + (wantCf() ? "|A" : "|-"); }

/// Socket A / B = hai ống TCP trong suốt: TLS + WebSocket + MQTT / HTTPS vẫn chạy trên board (modem không đọc được nội dung). Giao thức
/// phân phối socket (AT+SDPEN) gắn đầu gói để hai đường dùng chung cổng nối tiếp. Mọi thứ modem tự chèn vào luồng (gói đăng ký, nhịp tim,
/// bộ đệm cũ) đều tắt ở doApply, không thì TLS hỏng.
void ensureLink(bool& changed, String& rejected) {
  ensure("SOCKA", "TCP," + brokerTarget(), changed, rejected);
  ensure("SOCKB", "TCP," + apiHost() + ",443", changed, rejected);
  ensure("SOCKBEN", "ON", changed, rejected);
  ensure("SOCKASL", "LONG", changed, rejected);
  ensure("SOCKRSTIM", String(kModemSockRetrySec), changed, rejected);
  ensure("SDPEN", "ON", changed, rejected);
  const String d = directTarget();
  String bad;
  if (d.length()) { ensure("SOCKC", "TCP," + d, changed, bad); ensure("SOCKCEN", "ON", changed, bad); }
  else { ensure("SOCKCEN", "OFF", changed, rejected); }
  s_hasDirect = d.length() > 0U && bad.length() == 0U;
  const bool cf = wantCf() || !s_hasDirect;   // socket C không mở được thì Cloudflare là đường duy nhất
  ensure("SOCKAEN", cf ? "ON" : "OFF", changed, rejected);
  s_cfOn = cf;
  if (bad.length()) { logf("Modem: không mở được socket C cho đường thẳng (%s) — chỉ đi Cloudflare", bad.c_str()); }
}

/// AT+UART theo tốc độ đã đặt, GIỮ trường cuối của modem (DR502-E: "RS485" — ghi đè thành giá trị khác có thể mất điều khiển chiều dây).
String uartWanted(int baud) {
  const String now = query("UART");
  const int c = now.lastIndexOf(',');
  return String(baud) + ",8,1,NONE," + (c >= 0 ? strFrom(now, c + 1) : String("RS485"));
}

// ---- cấu hình theo mã phần cứng (dữ liệu): mặc định trong modem_profile.h, server gửi bản khác qua debug "modem.profile"
const char* const kProfilePath = "/hw_modem.json";
uint32_t s_trialSince = 0;
/// Lệnh tự nhiên của modem mà hồ sơ KHÔNG được đặt: đường dữ liệu, mật khẩu, lưu / khởi động / xoá do firmware lo.
bool profileTagOk(const String& t) {
  if (t.length() < 2U || t.length() > 12U) { return false; }
  for (const char c : t) { if (!isupper(static_cast<unsigned char>(c)) && !isdigit(static_cast<unsigned char>(c))) { return false; } }
  for (const char* k : {"CLEAR", "S", "Z", "ENTM", "CMDPW", "UART", "WKMOD", "APN", "SOCKA", "SOCKB", "SOCKC", "SIGNINAT", "RELD", "SMSEND"}) { if (t == k) { return false; } }
  return true;
}
bool cmdTextOk(const String& s) {
  if (s.length() > kModemRemoteAtMax * 2U) { return false; }
  for (const char c : s) { if (!isalnum(static_cast<unsigned char>(c)) && (c == 0 || strchr("+=?,.{}_ -\"#*", c) == nullptr)) { return false; } }
  return true;
}
bool profileOk(JsonObjectConst p) {
  const JsonArrayConst set = p["set"].as<JsonArrayConst>();
  if (set.isNull() || set.size() > kModemProfileMax) { return false; }
  for (const JsonObjectConst e : set) {
    const String v = e["v"] | "";
    if (!profileTagOk(String(e["at"] | "")) || v.length() > 32U) { return false; }
    for (const char c : v) { if (!isalnum(static_cast<unsigned char>(c)) && c != ',' && c != '.') { return false; } }
  }
  return true;
}
/// Bản đang dùng: file ở flash (hợp lệ) hoặc mặc định. Trả true = lấy từ file.
bool profileLoad(JsonDocument& d) {
  File f = LittleFS.open(kProfilePath, "r");
  if (f) {
    const bool bad = static_cast<bool>(deserializeJson(d, f));
    f.close();
    if (!bad && profileOk(d.as<JsonObjectConst>())) { return true; }
  }
  d.clear(); deserializeJson(d, kModemProfileDefault);
  return false;
}
bool profileSave(const JsonDocument& d) {
  File f = LittleFS.open(kProfilePath, "w");
  return f && serializeJson(d, f) > 0U;
}
/// Tập lệnh đang dùng = mặc định, rồi đè từng khoá của hồ sơ đã nhận.
void cmdsLoad() {
  JsonDocument base, cur;
  deserializeJson(base, kModemProfileDefault);
  if (profileLoad(cur)) { for (const JsonPairConst kv : cur["cmd"].as<JsonObjectConst>()) { base["cmd"][kv.key()] = kv.value(); } }
  const MLock l;
  s_cmds.set(base["cmd"]);
}
void applyProfile(bool& changed, String& rejected) {
  JsonDocument d; profileLoad(d);
  for (const JsonObjectConst e : d["set"].as<JsonArrayConst>()) {
    const String tag = e["at"] | "", v = e["v"] | "";
    if (e["opt"] | false) { ensureOpt(tag.c_str(), v, changed); } else { ensure(tag.c_str(), v, changed, rejected); }
  }
}
bool linkShouldRun();
/// Hồ sơ mới nhận từ xa đang "dùng thử": nối được cloud thì giữ, quá hạn mà không nối được thì bỏ (không để board mất liên lạc).
void profileTrial() {
  if (s_trialSince == 0U) { return; }
  JsonDocument d;
  const bool fromFile = profileLoad(d);
  if (fromFile && s_linkReady) { d.remove("trial"); profileSave(d); s_trialSince = 0; logf("Modem: hồ sơ mới nối được cloud — giữ"); return; }
  if (fromFile && s_applied && !linkShouldRun()) { d.remove("trial"); profileSave(d); s_trialSince = 0; logf("Modem: hồ sơ mới được modem nhận (đường dữ liệu không đi 4G) — giữ"); return; }
  if (millis() - s_trialSince < kModemProfileTrialMs) { return; }
  s_trialSince = 0;
  if (fromFile) { LittleFS.remove(kProfilePath); cmdsLoad(); s_applied = false; s_nextCheck = millis(); logf("Modem: hồ sơ mới không nối được cloud — quay về mặc định"); }
}

/// Đưa modem về CẤU HÌNH CHUẨN (docs/MODEM-4G.md). Modem lạ (IMEI khác modem board đã nhận, hoặc forceClear) → khôi phục gốc trước.
bool doApply(bool forceClear) {
  setStep("đang vào chế độ lệnh AT…");
  s_loginBad = false;
  const bool user = s_userApply || forceClear;
  s_userApply = false;
  const bool booting = !user && millis() < kModemBootGraceMs;   // modem có thể còn đang khởi động
  // dò mọi tốc độ × parity: chỉ khi người bấm Lưu / Khôi phục gốc, hoặc board chưa cài đặt modem lần nào
  const bool full = !booting && (user || (!installed(stdGet()) && (!s_fullScanned || millis() - s_lastFullScan >= kModemFullScanGapMs)));
  if (!enterAt(booting ? Scan::None : full ? Scan::Full : Scan::Quick)) {
    s_nextCheck = millis() + (booting ? kModemBootRetryMs : kModemNoReplyRetryMs);
    if (!booting) { setErr(kNoReply); }
    return false;
  }
  Std st = stdGet();
  const String imei = query(word("imei").c_str());
  // modem vừa bật có thể chưa đọc được IMEI: đừng coi là modem lạ rồi khôi phục gốc
  if (booting && !s_loginBad && imei.length() == 0) { s_nextCheck = millis() + kModemBootRetryMs; exitAt(); return false; }
  if (s_loginBad) { setErr(kLoginBad); exitAt(); return false; }
  const bool known = !forceClear && imei.length() > 0 && imei == st.imei && st.v == kModemStdVersion;
  bool cleared = false;
  if (!known && !factoryReset(cleared)) { setErr("Modem không trả lời lại sau khi khôi phục gốc."); return false; }
  if (!st.pw.length()) { st.pw = newCmdPw(); }
  const Settings c = settings();
  setStep("đang đưa cấu hình chuẩn xuống modem…");
  bool changed = false; String rejected;
  // Modem có thẻ gắn sẵn (AT+SIMSWITCH, tài liệu DR154: <ctrl>,<simID>): khoá vào SIM trong khe (0 = khoá một thẻ, 0 = thẻ ngoài)
  const String sw = query("SIMSWITCH");
  if (sw.length() && sw[0] != '0') {
    const bool ok = atOk("AT+SIMSWITCH=0,0");
    logf("Modem: SIMSWITCH đang \"%s\", đặt 0,0 (SIM trong khe): %s", sw.c_str(), ok ? "OK" : "modem từ chối");
    if (ok) { changed = true; } else { rejected += "AT+SIMSWITCH"; }
  }
  ensure("WKMOD", "NET", changed, rejected);
  ensure("APN", c.apn + "," + c.user + "," + c.pass + "," + String(c.auth), changed, rejected);
  const String target = c.data ? linkTarget() : String("");
  if (c.data) { ensureLink(changed, rejected); }
  else { s_hasDirect = false; for (const char* t : {"SOCKAEN", "SOCKBEN", "SOCKCEN", "SDPEN"}) { ensure(t, "OFF", changed, rejected); } }
  applyProfile(changed, rejected);   // các mục còn lại là dữ liệu theo mã modem (tắt máy chủ thử, không chèn byte vào luồng, đóng gói…)
  ensure("UART", uartWanted(c.baud), changed, rejected);
  if (changed) {
    setStep("lưu cấu hình, chờ modem khởi động lại…");
    if (!saveCfg()) { setErr("Modem không lưu được cấu hình (AT+S)."); exitAt(); return false; }
    if (!waitBack()) { setErr("Modem không trả lời lại sau khi lưu cấu hình."); return false; }
  }
  if (rejected.length() == 0) {   // đã ở cấu hình chuẩn: nhớ modem này (lần sau không khôi phục gốc); không có AT+CLEAR thì không nhận là chuẩn
    st.imei = (known || cleared) ? imei : String(""); st.v = kModemStdVersion;
  }
  st.baud = s_foundBaud;          // lưu xuống flash: mất điện vẫn dùng đúng tốc độ này
  const Std old = stdGet();
  if ((st.baud != old.baud || st.imei != old.imei || st.pw != old.pw || st.v != old.v) && !stdSave(st)) { logf("Modem: không lưu được %s", kStdPath); }
  {   // Mật khẩu CMDPW chỉ dùng để PHÁT HIỆN "modem bị khôi phục gốc". Modem không giữ đúng mật khẩu này (chưa đặt xuống modem / firmware modem không có lệnh)
      // thì không có gì để so: bỏ đi, nếu không readAll coi MỌI lần đọc là "bị đổi ngoài board" và cấu hình lại modem (khởi động lại, cloud 4G rớt) mỗi 5 phút
      // — đo 2026-12-15: 61 sự kiện modem_std liên tiếp, CMDPW trên modem vẫn là mặc định hãng.
    const String pwHave = query("CMDPW");
    if (st.pw.length() && pwHave.length() && pwHave != st.pw) {
      st.pw = "";
      if (!stdSave(st)) { logf("Modem: không lưu được %s", kStdPath); }
      logf("Modem: mật khẩu lệnh AT riêng chưa đặt được trên modem — bỏ kiểm tra khôi phục gốc theo mật khẩu");
    }
  }
  setStep("đang đọc thông tin SIM…");
  readAll();
  exitAt();
  if (rejected.length()) { setErr("Modem từ chối: " + rejected + " (phiên bản firmware modem khác tài liệu?)"); return false; }
  s_appliedTarget = target;
  setErr("");
  return true;
}

bool doInfo() {
  setStep("đang đọc thông tin SIM…");
  s_loginBad = false;
  if (!enterAt(Scan::Quick)) { setErr(kNoReply); { const MLock l; s_st.info.at = 0; } return false; }
  readAll();
  exitAt();
  if (s_loginBad) { s_applied = false; setErr(kLoginBad); return false; }   // bị khoá bằng mật khẩu riêng sau khi đã chuẩn
  setErr("");
  return true;
}

bool doRestart(const char* why) {
  setStep(String("khởi động lại modem (") + why + ")…");
  if (!enterAt(Scan::Quick)) { setErr(kNoReply); return false; }
  if (!atOk(word("restart"))) { setErr("Modem không nhận lệnh khởi động lại."); exitAt(); return false; }
  { const MLock l; s_st.restarts++; }
  if (!waitBack()) { setErr("Modem không trả lời lại sau khi khởi động lại."); return false; }
  readAll();
  exitAt();
  setErr("");
  return true;
}

// ---------------------------------------------------------------- dò lệnh AT qua cáp USB (chỉ bản dev)
/// Chạy loạt lệnh, in nguyên văn trả lời ra log USB. AT+S / AT+Z: chờ modem khởi động lại rồi chạy tiếp.
void doRaw() {
  String list; { const MLock l; list = s_st.raw; s_st.raw = ""; }
  if (!enterAt(Scan::Quick)) { logf("Modem: AT xong — không vào được chế độ lệnh"); return; }
  int from = 0;
  while (from < static_cast<int>(list.length())) {
    int to = list.indexOf('\n', static_cast<unsigned>(from)); if (to < 0) { to = static_cast<int>(list.length()); }
    const String cmd = strRange(list, from, to); from = to + 1;
    String r; at(cmd, r);
    r.replace("\r", ""); r.replace("\n", " | "); r.trim();
    logf("Modem: AT> %s => %s", cmd.c_str(), r.c_str());
    if ((cmd == "AT+S" || cmd == "AT+Z") && !waitBack()) { logf("Modem: AT xong — modem không trả lời lại"); return; }
    wdtFeed(WD_MODEM);
  }
  exitAt();
  logf("Modem: AT xong");
}

// ---------------------------------------------------------------- hỏi tổng đài bằng SMS
/// Giữ lại ký tự in được + UTF-8 hợp lệ (tin trả lời là dữ liệu ngoài, đưa thẳng vào JSON / nhật ký).
String cleanText(const String& in) {
  String out;
  const unsigned n = in.length();
  for (unsigned i = 0; i < n;) {
    const uint8_t c = static_cast<uint8_t>(in[i]);
    if (c < 0x80) { out += (c >= 0x20 && c != 0x7F) || c == '\n' ? static_cast<char>(c) : ' '; i++; continue; }
    const unsigned len = (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 0;
    bool ok = len > 0 && i + len <= n;
    for (unsigned k = 1; ok && k < len; k++) { ok = (static_cast<uint8_t>(in[i + k]) & 0xC0) == 0x80; }
    if (!ok) { out += '?'; i++; continue; }
    for (unsigned k = 0; k < len; k++) { out += in[i + k]; }
    i += len;
  }
  out.trim();
  return out;
}

/// Tin SMS trả về dạng UTF-16 (modem cho ký tự có dấu thành 2 byte; chữ ASCII là 00 xx hoặc xx 00): đổi sang UTF-8. Không phải UTF-16 thì trả nguyên.
String utf16ToUtf8IfNeeded(const String& raw) {
  const unsigned n = raw.length();
  unsigned evenZero = 0, oddZero = 0;
  for (unsigned i = 0; i < n; i++) { if (raw[i] == 0) { (i % 2U == 0U ? evenZero : oddZero)++; } }
  const bool be = evenZero * 4U >= n && evenZero > oddZero, le = oddZero * 4U >= n && oddZero > evenZero;
  if (!be && !le) { return raw; }
  String out;
  for (unsigned i = 0; i + 1U < n; i += 2U) {
    const uint8_t a = static_cast<uint8_t>(raw[i]), b = static_cast<uint8_t>(raw[i + 1U]);
    uint32_t cp = be ? (static_cast<uint32_t>(a) << 8U) | b : (static_cast<uint32_t>(b) << 8U) | a;
    if (cp >= 0xD800U && cp < 0xDC00U && i + 3U < n) {   // cặp thay thế (ký tự ngoài BMP)
      const uint8_t c = static_cast<uint8_t>(raw[i + 2U]), d = static_cast<uint8_t>(raw[i + 3U]);
      const uint32_t lo = be ? (static_cast<uint32_t>(c) << 8U) | d : (static_cast<uint32_t>(d) << 8U) | c;
      if (lo >= 0xDC00U && lo < 0xE000U) { cp = 0x10000U + ((cp - 0xD800U) << 10U) + (lo - 0xDC00U); i += 2U; }
    }
    if (cp < 0x80U) { out += static_cast<char>(cp); }
    else if (cp < 0x800U) { out += static_cast<char>(0xC0U | (cp >> 6U)); out += static_cast<char>(0x80U | (cp & 0x3FU)); }
    else if (cp < 0x10000U) { out += static_cast<char>(0xE0U | (cp >> 12U)); out += static_cast<char>(0x80U | ((cp >> 6U) & 0x3FU)); out += static_cast<char>(0x80U | (cp & 0x3FU)); }
    else { out += static_cast<char>(0xF0U | (cp >> 18U)); out += static_cast<char>(0x80U | ((cp >> 12U) & 0x3FU)); out += static_cast<char>(0x80U | ((cp >> 6U) & 0x3FU)); out += static_cast<char>(0x80U | (cp & 0x3FU)); }
  }
  return out;
}

/// UTF-8 hợp lệ hết chưa (byte ≥ 0x80 đi đúng thành chuỗi UTF-8)?
bool validUtf8(const String& s) {
  const unsigned n = s.length();
  for (unsigned i = 0; i < n;) {
    const uint8_t c = static_cast<uint8_t>(s[i]);
    if (c < 0x80) { i++; continue; }
    const unsigned len = (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 0;
    if (len == 0 || i + len > n) { return false; }
    for (unsigned k = 1; k < len; k++) { if ((static_cast<uint8_t>(s[i + k]) & 0xC0) != 0x80) { return false; } }
    i += len;
  }
  return true;
}
/// Modem (hãng Trung Quốc) đổi tin SMS sang GBK: chữ Việt có trong GB2312 (à á è é ê ì í ò ó ù ú ü — hàng pinyin 0xA8A1–0xA8BA) về lại được;
/// chữ không có trong GBK (ạ ả ă â đ ư ơ ...) đã mất ngay trong modem → "?" (không khôi phục được).
String gbkToUtf8(const String& raw) {
  static const char* const kPinyin[] = {"ā", "á", "ǎ", "à", "ē", "é", "ě", "è", "ī", "í", "ǐ", "ì", "ō", "ó", "ǒ", "ò", "ū", "ú", "ǔ", "ù", "ǖ", "ǘ", "ǚ", "ǜ", "ü", "ê"};
  String out;
  const unsigned n = raw.length();
  for (unsigned i = 0; i < n;) {
    const uint8_t c = static_cast<uint8_t>(raw[i]);
    if (c < 0x80) {
      if (c == 0x25 && i + 1U < n && static_cast<uint8_t>(raw[i + 1U]) >= 0xA1) { out += '?'; i += 2U; continue; }   // "%" + byte cao: chữ thay thế modem tạo ra
      out += static_cast<char>(c); i++; continue;
    }
    if (i + 1U >= n) { out += '?'; break; }
    const uint8_t d = static_cast<uint8_t>(raw[i + 1U]);
    if (c == 0xA8 && d >= 0xA1 && d <= 0xBA) { out += kPinyin[d - 0xA1]; } else { out += '?'; }
    i += 2U;
  }
  return out;
}

/// Đang ở chế độ lệnh (chế độ SMS): chờ modem vào được 4G rồi mới gửi tin.
bool waitLte() {
  const uint32_t t0 = millis();
  while (millis() - t0 < kModemRegisterMs) {
    Info n; readSignal(n);
    if (isLte(n)) { return true; }
    nap(kModemRetryMs);
  }
  return false;
}

/// Gửi text tới tổng đài và gom tin trả lời. Gọi khi modem đang ở chế độ lệnh; khi trở về modem ở chế độ nào cũng được (người gọi đặt lại NET).
String smsExchange(const char* to, const char* text, String& reply) {
  if (!runList("smsMode", to)) { return "Modem không nhận cài đặt chế độ SMS."; }
  for (const String& c : cmdList("smsModeOpt")) { atOk(c); }   // modem không có lệnh thì bỏ qua
  setStep("chuyển modem sang chế độ SMS, chờ khởi động lại…");
  if (!saveCfg() || !waitBack()) { return "Modem không trả lời sau khi chuyển sang chế độ SMS."; }
  setStep("chờ modem đăng ký mạng 4G…");
  if (!waitLte()) { return "Modem chưa vào được mạng 4G (SIM, anten, sóng) nên không gửi được tin."; }
  exitAt();
  nap(kModemSmsSettleMs);
  drain();
  setStep(String("gửi \"") + text + "\" tới " + to + ", chờ trả lời…");
  if (!send(text)) { return "Không ghi được ra cổng RS485."; }
  String got;
  const uint32_t t0 = millis(); uint32_t last = 0;
  std::array<uint8_t, 64> buf{};
  while (millis() - t0 < kModemSmsReplyMs) {
    const size_t n = rs485ModemRead(buf);
    for (size_t i = 0; i < n; i++) { if (got.length() < kModemRxMax) { got += static_cast<char>(buf[i]); } }   // giữ cả byte 0: tin UTF-16 cần
    if (n > 0) { last = millis(); }
    else if (got.length() && millis() - last >= kModemSmsQuietMs) { break; }   // đủ im lặng: hết tin (tin dài có thể tới thành nhiều phần)
    wdtFeed(WD_MODEM);
    if (n == 0) { delay(kModemPollMs); }
  }
  // flawfinder: ignore — h[4] chỉ ghi qua snprintf(…, sizeof(h)), mỗi lần đúng 3 ký tự + kết thúc
  { String hex; for (unsigned i = 0; i < got.length() && i < 48U; i++) { char h[4]; (void)snprintf(h, sizeof(h), "%02X ", static_cast<uint8_t>(got[i])); hex += h; }
    logf("Modem: tin trả lời %u byte, đầu: %s", static_cast<unsigned>(got.length()), hex.c_str()); }
  String txt = utf16ToUtf8IfNeeded(got);
  String noNul;   // không phải UTF-16: bỏ byte 0 lẻ loi như trước
  for (unsigned i = 0; i < txt.length(); i++) { if (txt[i] != 0) { noNul += txt[i]; } }
  if (!validUtf8(noNul)) { noNul = gbkToUtf8(noNul); }   // modem trả GBK
  reply = cleanText(noNul);
  return reply.length() ? String("") : String("Không nhận được tin trả lời (kiểm tra SIM còn hạn, modem gửi được SMS trên 4G).");
}

void doQuery(int i) {
  if (i < 0 || static_cast<size_t>(i) >= kModemQueries.size()) { return; }
  const ModemQuery& q = idx(kModemQueries, i);
  setStep(String("hỏi ") + q.title + "…");
  if (!enterAt(Scan::Quick)) { setErr(kNoReply); const MLock l; Reply& r = idx(s_st.replies, i); r.err = kNoReply; r.text = ""; r.at = millis(); return; }
  String reply; const String to = word("smsNumber"), text = word(q.id);
  const String err = smsExchange(to.c_str(), text.c_str(), reply);
  // LUÔN đặt lại chế độ mạng, kể cả khi hỏi hỏng — ở chế độ SMS mọi byte trên dây là một tin nhắn
  setStep("đặt modem lại chế độ mạng 4G…");
  const bool back = enterAt(Scan::Quick) && runList("netMode") && saveCfg() && waitBack();
  if (back) { readAll(); exitAt(); } else { s_applied = false; }   // chưa chắc đã về NET: lần kiểm tra sau đưa lại cấu hình
  const String all = err.length() ? err : back ? String("") : String("Chưa đặt lại được chế độ mạng — board sẽ thử lại.");
  setErr(all);
  { const MLock l; Reply& r = idx(s_st.replies, i); r.text = reply; r.err = err; r.at = millis(); }
  if (reply.length()) {
    const String ev = String(q.title) + " (SIM): " + reply;
    if (!actPost("sim", [ev] { evLog("sim", ev, false); })) { logf("Nhật ký: hàng đợi main đầy — bỏ sự kiện sim"); }
  }
}

/// Bộ đếm + thông tin SIM đính vào mọi gói q:"sim" gửi server.
void addMeter(JsonDocument& d) {
  netMeterDays4g(d["days"].to<JsonArray>());   // trước MLock: netmeter có khoá riêng
  d["ip"] = 1;                                 // "days" đã gồm tiêu đề gói (webapp không cộng thêm)
  d["tx"] = static_cast<uint32_t>(s_txBytes); d["rx"] = static_cast<uint32_t>(s_rxBytes); d["boot"] = millis() / 1000;
  const MLock l;
  const Info& n = s_st.info;
  if (n.at) {
    const JsonObject i = d["info"].to<JsonObject>();
    i["csq"] = n.csq; i["net"] = n.netName; i["iccid"] = n.iccid; i["num"] = n.number; i["apn"] = n.apn; i["ip"] = n.ip;
  }
}

// ---------------------------------------------------------------- lệnh AT chỉ đọc từ xa
/// Chạy loạt lệnh đã được kiểm (modemAtRemote) rồi để kết quả chờ gửi lên server. Modem phải ra khỏi chế độ truyền suốt nên đường dữ liệu 4G
/// đứt vài chục giây (nối lại tự động) — kết quả đi sau khi nối lại. Ý nghĩa từng lệnh / cách đọc kết quả do server + webapp quyết định.
void doAtRemote() {
  String id; std::vector<String> cmds;
  { const MLock l; id = s_st.atId; cmds = std::move(s_st.atCmds); s_st.atCmds.clear(); }
  setStep("đọc modem theo yêu cầu từ xa…");
  JsonDocument d;
  d["q"] = "sim"; d["id"] = id;
  const JsonArray r = d["r"].to<JsonArray>();
  if (!enterAt(Scan::Quick)) { setErr(kNoReply); d["err"] = "no_reply"; }
  else {
    for (const String& c : cmds) {
      String resp; at(c, resp);
      resp.replace("\r", " "); resp.replace("\n", " ");
      String t = cleanText(resp);
      if (t.length() > kModemRemoteReplyMax) { t = strRange(t, 0, static_cast<int>(kModemRemoteReplyMax)); }
      const JsonArray o = r.add<JsonArray>(); o.add(c); o.add(t);
      wdtFeed(WD_MODEM);
    }
    exitAt();    // KHÔNG đọc lại toàn bộ thông tin SIM ở đây: mỗi nút webapp = một lệnh, chờ càng ngắn càng tốt
    setErr("");
  }
  addMeter(d);
  String out; serializeJson(d, out);
  const MLock l; s_st.atResult = std::move(out);
}

/// SMS tới đầu số nhà mạng theo yêu cầu từ xa (nội dung do server quyết định theo từng nhiệm vụ: hỏi số dư, dung lượng, …).
/// Luồng như doQuery: LUÔN đặt modem lại chế độ mạng. Đường 4G đứt 1–3 phút; kết quả (tin trả lời) đi sau khi nối lại.
void doSmsRemote() {
  String id, to, text;
  { const MLock l; id = s_st.atId; to = s_st.smsTo; text = s_st.smsText; }
  setStep(String("gửi SMS \"") + text + "\" tới " + to + " theo yêu cầu từ xa…");
  JsonDocument d;
  d["q"] = "sim"; d["id"] = id;
  String reply, err;
  if (!enterAt(Scan::Quick)) { err = kNoReply; }
  else { err = smsExchange(to.c_str(), text.c_str(), reply); }
  setStep("đặt modem lại chế độ mạng 4G…");
  const bool back = enterAt(Scan::Quick) && runList("netMode") && saveCfg() && waitBack();
  if (back) { readAll(); exitAt(); } else { s_applied = false; }
  setErr(err.length() ? err : back ? String("") : String("Chưa đặt lại được chế độ mạng — board sẽ thử lại."));
  const JsonObject o = d["sms"].to<JsonObject>();
  o["to"] = to; o["text"] = text; o["reply"] = reply; if (err.length()) { o["err"] = err; }
  addMeter(d);
  String out; serializeJson(d, out);
  const MLock l; s_st.atResult = std::move(out);
}

// ---------------------------------------------------------------- giữ modem ở 4G
void checkLte() {
  Info n; { const MLock l; n = s_st.info; }
  if (!n.at) { return; }
  if (isLte(n)) { { const MLock l; s_st.nonLte = 0; } s_restartGap = kModemRestartGapMs; s_nextRestartOk = 0; return; }
  int bad = 0; { const MLock l; bad = ++s_st.nonLte; }
  if (bad < kModemNonLteMax) { s_nextCheck = millis() + kModemRecheckMs; return; }
  if (s_nextRestartOk && static_cast<int32_t>(millis() - s_nextRestartOk) < 0) { return; }
  const String what = n.netName.length() ? n.netName : String("không rõ");
  const String ev = "Modem không ở mạng 4G (" + what + ") qua " + String(bad) + " lần kiểm tra — khởi động lại modem";
  if (!actPost("sim", [ev] { evLog("modem_not_lte", ev, false); })) { logf("Nhật ký: hàng đợi main đầy — bỏ sự kiện modem_not_lte"); }
  doRestart("không ở 4G");
  { const MLock l; s_st.nonLte = 0; }
  s_nextRestartOk = millis() + s_restartGap; if (!s_nextRestartOk) { s_nextRestartOk = 1; }
  s_restartGap = min(s_restartGap * 2, kModemRestartGapMaxMs);   // mất sóng kéo dài: giãn dần, không khởi động lại liên tục
}

// ---------------------------------------------------------------- đường dữ liệu: cầu 127.0.0.1:kModemBridgePort ↔ RS485 ↔ socket A
bool linkShouldRun() {
  if (!s_linkWanted || g_locked || s_probeOnly || !s_applied) { return false; }
  const MLock l;
  if (!s_st.cfg.enabled || !s_st.cfg.data || s_st.pending >= 0) { return false; }
  return true;   // không còn lịch tự kiểm tra qua SMS chen vào đường dữ liệu
}

/// Mở cầu: chỉ đọc sóng + loại mạng (đổi theo phiên). IMEI, ICCID, IP… giữ lần đọc đầy đủ gần nhất (readAll sau khi cấu hình, khởi động
/// lại modem, bấm Đọc thông tin, lệnh AT từ xa, kiểm tra định kỳ lúc không mở cầu).
void readLinkSignal() {
  Info n; readSignal(n);
  const MLock l;
  Info& i = s_st.info;
  i.csq = n.csq; i.sysinfo = n.sysinfo; i.netNo = n.netNo; i.netName = n.netName;
  i.at = millis(); if (!i.at) { i.at = 1; }
}

/// Hỏi modem (chế độ lệnh) socket A đã nối tới server chưa, rồi trả modem về chế độ truyền trong suốt.
bool linkConnected() {
  setStep("chờ modem nối tới máy chủ qua 4G…");
  if (!enterAt(Scan::Quick)) { setErr(kNoReply); return false; }
  if (s_offFormat) { s_applied = false; s_nextCheck = millis(); exitAt(); return false; }   // modem ở khung UART khác: đặt lại cấu hình chuẩn trước
  const uint32_t t0 = millis();
  bool up = false;
  while (!up && millis() - t0 < kModemLinkWaitMs && s_linkWanted) {
    up = query(s_cfOn ? "SOCKALK" : "SOCKCLK") == "Connected";   // socket A tắt (đi đường thẳng) → hỏi socket C
    if (!up) { nap(kModemRetryMs); }
  }
  readLinkSignal();
  exitAt();
  setErr(up ? String("") : String("Modem chưa nối được tới máy chủ qua 4G (SIM còn data? sóng? APN?)."));
  return up;
}

// Giao thức phân phối socket (tài liệu USR "Socket Distribution"):
//   board → modem: 55 FD AA | dài (2, = n + 2) | socket (0x61 A, 0x62 B) | 00 | n byte | tổng (từ byte socket) & 0xFF
//   modem → board: AA FD 55 | dài | socket | cờ (bit 7 = modem báo lỗi, dữ liệu là mã lỗi) | n byte | tổng
struct Chan {
  NetworkServer srv;
  NetworkClient cli;
  uint8_t id = 0;
};
using Chans = std::array<Chan, 3>;   // A: MQTT qua Cloudflare · B: HTTPS · C: MQTTS thẳng tới VPS
/// Đọc khung theo dòng: modem gói được cả phản hồi vài kB vào MỘT khung, nên dữ liệu chuyển đi ngay, tổng kiểm đối chiếu ở cuối.
struct Parser {
  size_t pos = 0;      // 0–2 đầu gói · 3–4 độ dài · 5 socket · 6 cờ · 7 dữ liệu · 8 tổng
  size_t left = 0;     // byte dữ liệu còn lại của khung
  uint8_t sock = 0, flag = 0, sum = 0, code = 0;
  size_t total = 0;    // số byte dữ liệu của khung đang nhận (cho sổ chẩn đoán)
  std::array<uint8_t, kModemBridgeChunk> out{};
  size_t n = 0;
  size_t skip = 0;     // byte lạc ngoài khung (mất đầu gói)
};
/// Khung vừa phát: modem từ chối (đầu gói / độ dài / tổng kiểm hỏng trên dây — CHƯA gửi gì lên mạng) thì phát lại đúng khung đó.
struct Tx {
  std::array<uint8_t, kModemBridgeChunk + kModemFrameOverhead> f{};
  size_t len = 0;
  uint32_t at = 0;
  int tries = 0;
  bool again = false;
};
Tx s_tx;
volatile int s_lossTx = 0, s_lossRx = 0;   // bản dev: % khung cố ý làm mất / hỏng để thử chống mất gói (0 = tắt)
volatile uint32_t s_lossN = 0;
uint32_t s_restartedAt = 0;   // server ngừng lâu: không khởi động lại modem liên tục
volatile bool s_localFault = false;        // phiên bị đóng vì mất byte TRÊN BOARD (RS485), không phải do server / mạng
String s_faultWhy GW_GUARDED_BY(s_mCap);   // lý do phía modem của lần đứt gần nhất (cloud lấy khi phát hiện mất kết nối, gửi lên server) — dưới MLock
/// Ghi lý do đứt phía modem: giữ lý do ĐẦU TIÊN (gốc), cloud đọc rồi xoá.
void noteFault(const String& why) { const MLock l; if (!s_faultWhy.length()) { s_faultWhy = why; } }
bool lossHit(int pct) { return pct > 0 && static_cast<int>(esp_random() % 100U) < pct; }

void closeChan(Chan& c) { c.cli.stop(); }
/// Ghi khung xuống modem hỏng (modem vừa bị tắt / UART đổi chủ): luồng TLS đã thủng → phiên phải đóng để nối lại (lỗi tại chỗ).
void txLost() { s_localFault = true; noteFault("RS485: ghi khung xuống modem lỗi"); }
bool txFrame() { return rs485ModemWrite(Span<const uint8_t>(s_tx.f.data(), s_tx.len)); }
void badFrame(Chans& ch, Parser& p, const char* why) {
  logf("Modem: khung dữ liệu hỏng (%s: bước %u, socket %02X, còn %u B) — đóng phiên để nối lại", why, static_cast<unsigned>(p.pos), p.sock, static_cast<unsigned>(p.left));
  s_badFrames = s_badFrames + 1; trace('B', p.sock, p.pos); p.pos = 0; p.n = 0; s_localFault = true;
  noteFault(String("RS485: khung hỏng (") + why + ")");
  for (Chan& c : ch) { closeChan(c); }   // mất byte giữa luồng TLS: đóng để nối lại
}

void flushData(Chans& ch, Parser& p) {
  for (Chan& c : ch) {
    if (c.id != p.sock || p.n == 0) { continue; }
    s_rxBytes = s_rxBytes + static_cast<uint32_t>(p.n);
    netMeterModem(0, static_cast<uint32_t>(p.n));
    if (c.cli && c.cli.write(p.out.data(), p.n) != p.n) { closeChan(c); }
  }
  p.n = 0;
}

/// Hết khung: modem báo lỗi (chưa gửi được lên server) → đóng phiên để board nối lại. Cờ bit 7 = khung của modem, dữ liệu là mã lỗi.
void endFrame(Chans& ch, Parser& p) {
  if ((p.flag & 0x80U) == 0U) { s_rxFrames = s_rxFrames + 1; trace('R', p.sock, p.total); flushData(ch, p); netMeterModem(kNet4gAckBytes, kNet4gHeaderBytes); return; }
  s_errFrames = s_errFrames + 1; trace('E', p.sock, p.code);
  logf("Modem: chưa gửi được qua 4G (socket %02X, mã %02X, %u ms sau lần phát)", p.sock, p.code, static_cast<unsigned>(millis() - s_tx.at));
  if (p.code != kModemErrSend && s_tx.len > 0 && s_tx.tries < kModemResendMax) { s_tx.again = true; return; }
  s_localFault = true;
  noteFault("modem không gửi được qua 4G (mã " + String(static_cast<unsigned>(p.code), HEX) + ")");
  const uint8_t sock = p.sock != 0 ? p.sock : s_tx.f.at(5);   // modem không ghi socket: là của khung vừa phát (không đụng kênh kia)
  for (Chan& c : ch) { if (sock == c.id) { closeChan(c); } }
}

void parseByte(Chans& ch, Parser& p, uint8_t b) {
  constexpr std::array<uint8_t, 3> kHead = {0xAA, 0xFD, 0x55};
  switch (p.pos) {
    case 0: case 1: case 2:
      if (b == kHead.at(p.pos)) {
        p.pos++;
        if (p.pos == kHead.size() && p.skip > 0) {   // có byte lạc trước khung này: luồng đã thủng
          logf("Modem: mất %u byte ngoài khung (%u ms sau lần phát)", static_cast<unsigned>(p.skip), static_cast<unsigned>(millis() - s_tx.at));
          noteFault("RS485: mất " + String(static_cast<unsigned>(p.skip)) + " byte ngoài khung");
          trace('S', 0, p.skip); s_skipped = s_skipped + static_cast<uint32_t>(p.skip); p.skip = 0; s_localFault = true;
          for (Chan& c : ch) { closeChan(c); }
        }
      } else { p.skip += p.pos + 1U; p.pos = b == kHead.at(0) ? 1U : 0U; if (p.pos == 1) { p.skip--; } }
      return;
    case 3: p.left = static_cast<size_t>(b) << 8U; p.pos++; return;
    case 4:
      p.left |= b; p.pos++;
      if (p.left < 2) { badFrame(ch, p, "độ dài"); }
      return;
    case 5:
      p.sock = b; p.sum = b; p.pos++;
      if (b != 0 && b != kModemSockA && b != kModemSockB && b != kModemSockC) { badFrame(ch, p, "socket lạ"); }
      return;
    case 6: p.flag = b; p.sum = static_cast<uint8_t>(p.sum + b); p.left -= 2; p.total = p.left; p.n = 0; p.code = 0; p.pos = p.left > 0 ? 7U : 8U; return;
    case 7:
      p.sum = static_cast<uint8_t>(p.sum + b);
      if ((p.flag & 0x80U) != 0U) { p.code = b; }
      else { p.out.at(p.n++) = b; if (p.n == p.out.size()) { flushData(ch, p); } }
      if (--p.left == 0) { p.pos = 8; }
      return;
    default:
      if ((p.flag & 0x80U) == 0U && lossHit(s_lossRx)) { s_lossN = s_lossN + 1; badFrame(ch, p, "THỬ: giả mất dữ liệu chiều về"); return; }
      if (b != p.sum) { badFrame(ch, p, "sai tổng kiểm"); return; }
      endFrame(ch, p); p.pos = 0;
  }
}

/// Gói dữ liệu của một phiên cục bộ thành khung gửi xuống modem. true = đã gửi.
bool sendFrom(Chan& c) {
  if (!c.cli || c.cli.available() <= 0) { return false; }
  std::array<uint8_t, kModemBridgeChunk + kModemFrameOverhead>& f = s_tx.f;
  const int r = c.cli.read(&f.at(7), kModemBridgeChunk);
  if (r <= 0) { return false; }
  const size_t n = static_cast<size_t>(r), len = n + 2;
  f.at(0) = 0x55; f.at(1) = 0xFD; f.at(2) = 0xAA;
  f.at(3) = static_cast<uint8_t>(len >> 8U); f.at(4) = static_cast<uint8_t>(len & 0xFFU);
  f.at(5) = c.id; f.at(6) = 0;
  uint8_t sum = 0;
  for (size_t i = 5; i < 7 + n; i++) { sum = static_cast<uint8_t>(sum + f.at(i)); }
  f.at(7 + n) = sum;
  s_tx.len = n + kModemFrameOverhead; s_tx.tries = 0; s_tx.again = false;
  if (lossHit(s_lossTx)) {
    s_lossN = s_lossN + 1;
    if ((esp_random() & 1U) != 0U) { logf("Modem: THỬ — bỏ không phát một khung %u B", static_cast<unsigned>(n)); }
    else {   // hỏng tổng kiểm: modem từ chối, board phát lại khung gốc
      logf("Modem: THỬ — làm hỏng tổng kiểm một khung %u B", static_cast<unsigned>(n));
      f.at(7 + n) = static_cast<uint8_t>(sum + 1U); const bool sent = txFrame(); f.at(7 + n) = sum;
      if (!sent) { txLost(); closeChan(c); return false; }
    }
  } else if (!txFrame()) { txLost(); closeChan(c); return false; }
  s_tx.at = millis();
  s_txFrames = s_txFrames + 1; trace('T', c.id, n);
  if (c.id != kModemSockB) { s_txAtA = millis(); }
  if (c.id != kModemSockB && s_upAt != 0U) {
    const uint32_t d = millis() - s_upAt; s_upAt = 0; s_upN = s_upN + 1;
    if (d > s_upMaxMs) { s_upMaxMs = d; }
    if (d > 1000U) { s_upSlow = s_upSlow + 1; logf("Modem: dữ liệu chờ trong board %u ms mới lên modem", static_cast<unsigned>(d)); }
  }
  s_txBytes = s_txBytes + static_cast<uint32_t>(n);
  netMeterModem(static_cast<uint32_t>(n) + kNet4gHeaderBytes, kNet4gAckBytes);
  return true;
}

/// Một lượt chuyển hai chiều. true = có việc. Chỉ phát khi dây đã im (RS485 chung cặp dây) và khung trước đã được modem đóng gói xong.
bool pump(Chans& ch, Parser& p, uint32_t& lastRx, uint32_t& lastTx, size_t& turn) {
  std::array<uint8_t, kModemBridgeChunk> buf{};
  const size_t n = rs485ModemRead(buf);
  if (p.pos > 2 && n == 0 && millis() - lastRx > kModemFrameStallMs) { badFrame(ch, p, "đứt giữa khung"); }   // khung dở dang: mất byte
  if (n > 0) {
    lastRx = millis();
    for (size_t i = 0; i < n; i++) { parseByte(ch, p, buf.at(i)); }
    return true;
  }
  if (p.pos != 0 || millis() - lastRx < kModemBridgeQuietMs || millis() - lastTx < kModemFrameGapMs) { return false; }   // đang nhận dở: không phát chen
  // đường thẳng: phản hồi của VPS về sau ~0,1 s — phát khung kế đúng lúc đó là đụng nhau trên RS485. Chờ phản hồi về (hoặc hết hạn chờ).
  if (s_tx.len > 0 && s_tx.f.at(5) == kModemSockC && static_cast<int32_t>(lastRx - lastTx) <= 0 && millis() - lastTx < kModemDirectReplyMs) { return false; }
  if (s_tx.again) {
    s_tx.again = false; s_tx.tries++; s_resent = s_resent + 1; trace('r', s_tx.f.at(5), s_tx.len);
    if (!txFrame()) { txLost(); for (Chan& c : ch) { closeChan(c); } }
    s_tx.at = millis(); lastTx = s_tx.at;
    return true;
  }
  for (size_t k = 0; k < ch.size(); k++) {
    turn = (turn + 1) % ch.size();
    if (sendFrom(ch.at(turn))) { lastTx = millis(); return true; }
  }
  return false;
}

/// Nhận phiên mới vào kênh (phiên cũ của kênh bị đóng).
void acceptOn(Chan& c) {
  NetworkClient next = c.srv.accept();
  if (next) { c.cli.stop(); c.cli = std::move(next); c.cli.setNoDelay(true); netMeterModem(kNet4gOpenTx, kNet4gOpenRx); }
  else if (c.cli && !c.cli.connected() && c.cli.available() <= 0) { c.cli.stop(); }
}

// cầu modem: chỉ task modem dùng. CHỈ loopback: máy trong LAN không mượn được đường 4G
Chans s_chan = {{{NetworkServer(IPAddress(127, 0, 0, 1), kModemBridgePort), NetworkClient(), kModemSockA},
                           {NetworkServer(IPAddress(127, 0, 0, 1), kModemApiPort), NetworkClient(), kModemSockB},
                           {NetworkServer(IPAddress(127, 0, 0, 1), kModemDirectPort), NetworkClient(), kModemSockC}}};
Parser s_parser;
bool s_listening = false;

/// Giữ cầu tới khi cần cổng cho việc khác hoặc không còn muốn dùng 4G.
void runBridge() {
  if (!linkConnected()) {
    { const MLock l; s_st.step = ""; }
    checkLte();
    nap(kModemRetryMs);
    return;
  }
  if (!s_listening) { for (Chan& c : s_chan) { c.srv.begin(); } s_listening = true; }
  { const MLock l; s_st.step = ""; }
  logf("Modem: đường dữ liệu 4G sẵn sàng");
  s_parser.pos = 0; s_parser.n = 0; s_parser.skip = 0; s_tx.len = 0; s_tx.again = false;
  s_linkReady = true; s_linkEpoch = s_linkEpoch + 1U;
  uint32_t lastRx = 0, lastTx = 0;
  size_t turn = 0;
  uint32_t checkedAt = millis();
  uint32_t uartSeen = rs485ModemErrors();
  for (;;) {
    // linkTarget() lấy khoá cấu hình chung: luồng khác giữ lâu (ghi flash) thì cầu đứng, mất nhịp đọc RS485 → chỉ xem thưa, khi không nhận dở
    if (s_parser.pos == 0 && millis() - checkedAt >= kModemCfgCheckMs) {
      checkedAt = millis();
      if (linkTarget() != s_appliedTarget) { break; }
    }
    if (!linkShouldRun()) { break; }
    wdtFeed(WD_MODEM);
    const uint32_t t0 = millis();
    if (const uint32_t e = rs485ModemErrors(); e != uartSeen) { uartSeen = e; logf("RS485: lỗi UART %d (tổng %u)", rs485ModemLastError(), static_cast<unsigned>(e)); }
    for (Chan& c : s_chan) { acceptOn(c); }
    const uint32_t t1 = millis();
    const bool busy = pump(s_chan, s_parser, lastRx, lastTx, turn);
    if (millis() - t0 >= kModemSlowMs) { logf("Modem: cầu 4G bị chậm (nhận phiên %u ms, chuyển byte %u ms)", static_cast<unsigned>(t1 - t0), static_cast<unsigned>(millis() - t1)); }
    if (s_traceWanted && s_parser.pos == 0) { s_traceWanted = false; printTrace(); }   // không in khi đang nhận dở khung
    if (!busy) { delay(kModemBridgeIdleMs); }
  }
  s_linkReady = false;
  for (Chan& c : s_chan) { closeChan(c); }
  const bool moved = linkTarget() != s_appliedTarget;
  if (s_linkWanted) {   // cloud vẫn cần đường mà cầu phải đóng: chính đây là lý do đứt (cloud thôi cần thì không phải)
    String op; { const MLock l; op = s_st.op; }
    noteFault(moved ? String("4G: đóng đường dữ liệu để đặt địa chỉ server mới") : op.length() ? "4G: đóng đường dữ liệu cho việc modem: " + op : String("4G: đóng đường dữ liệu (modem tắt / bị khoá)"));
  }
  if (moved) {   // server cấp địa chỉ khác: đặt lại socket NGAY (không đợi kModemCheckMs = 5 phút — đo 2026-12-15: cloud 4G mất ~5 phút sau mỗi lần đổi địa chỉ)
    logf("Modem: địa chỉ đích đổi: %s → %s", s_appliedTarget.c_str(), linkTarget().c_str());
    s_applied = false; s_nextCheck = millis();
  }
  logf("Modem: tạm đóng đường dữ liệu 4G");
}

// ---------------------------------------------------------------- task
void runOp(int op) {
  if (op == OpApply || op == OpReset) { s_applied = doApply(op == OpReset); }
  else if (op == OpInfo) { doInfo(); }
  else if (op == OpRestart) { doRestart("theo yêu cầu"); }
  else if (op == OpRaw) { doRaw(); }
  else if (op == OpAtRemote) { doAtRemote(); }
  else if (op == OpSmsRemote) { doSmsRemote(); }
  else if (op == OpAuto) { for (int i = 0; i < kModemAutoQueries; i++) { doQuery(i); } }
  else if (op >= OpQuery) { doQuery(op - OpQuery); }
}

/// Việc kế tiếp: yêu cầu của người dùng trước, rồi hỏi số dư theo lịch, rồi kiểm tra định kỳ. Đánh dấu bận trong CÙNG một lần khoá
/// (modemPut không chen được vào giữa). -1 = chưa có việc.
int takeOp() {
  const MLock l;
  if (!s_st.cfg.enabled || g_locked) { s_st.pending = -1; return -1; }
  if (s_probeOnly && s_st.pending != OpRaw) { return -1; }
  const uint32_t now = millis();
  int op = s_st.pending; s_st.pending = -1;
  // Không tự hỏi nhà mạng qua SMS (quyết định 2026-12-09): SMS làm đứt 4G 1–2 phút, có thể trúng lúc có sự kiện quan trọng. Chỉ khi người dùng yêu cầu (modem_sms).
  if (op < 0 && static_cast<int32_t>(now - s_nextCheck) >= 0) { op = s_applied ? OpInfo : OpApply; }
  if (op >= 0) { s_st.busy = true; }
  return op;
}

void modemTick() {
  const int op = takeOp();
  if (op < 0) { return; }
  s_nextCheck = millis() + kModemCheckMs;
  runOp(op);
  if (op == OpInfo) { checkLte(); }
  const MLock l;
  s_st.busy = false; s_st.step = ""; s_st.op = "";
}

void modemTask(void*) {
  wdtArm(WD_MODEM, kMaxBlockMs);
  cmdsLoad();
  { JsonDocument d; if (profileLoad(d) && (d["trial"] | false)) { s_trialSince = millis() | 1U; } }   // khởi động lại giữa lúc dùng thử
  for (;;) {
    wdtFeed(WD_MODEM);
    simHangPoint("modem");
    profileTrial();
    modemTick();
    if (linkShouldRun()) { runBridge(); }
    delay(kModemIdleMs);
  }
}

// ---------------------------------------------------------------- cấu hình
bool charsOk(const String& s, size_t maxLen, const char* extra) {
  if (s.length() > maxLen) { return false; }
  for (const char c : s) { if (!isalnum(static_cast<unsigned char>(c)) && (c == 0 || strchr(extra, c) == nullptr)) { return false; } }
  return true;
}
bool routeOk(const String& r) {
  if (r.length() < 1U || r.length() > 3U) { return false; }
  for (size_t i = 0; i < r.length(); i++) {
    const char ch = r[i];
    if (ch != 'd' && ch != 'w' && ch != 'g') { return false; }
    if (r.indexOf(ch, static_cast<unsigned>(i + 1U)) >= 0) { return false; }   // mỗi đường một lần
  }
  return true;
}
int dataOfRoute(const String& r) { return r.indexOf('g') < 0 ? 0 : (r == "g" ? 2 : 1); }
String routeOfData(int d) { return d == 2 ? String("g") : d == 1 ? String("dwg") : String("dw"); }   // cài đặt cũ (trước khi có thứ tự ưu tiên)
/// Giá trị đi thẳng vào dòng lệnh AT: cấm dấu phẩy, khoảng trắng, xuống dòng (chèn lệnh khác).
String validate(const Settings& c) {
  bool bok = false; for (const int b : kModemBauds) { bok = bok || b == c.baud; }
  if (!bok) { return "Tốc độ baud modem không hợp lệ."; }
  if (!c.apn.length() || !charsOk(c.apn, kModemApnMax, ".-_")) { return "APN chỉ gồm chữ, số, '.', '-', '_' (tối đa 50 ký tự)."; }
  if (!charsOk(c.user, kModemApnMax, ".-_@#!$%&*") || !charsOk(c.pass, kModemApnMax, ".-_@#!$%&*")) { return "Tài khoản / mật khẩu APN không được có dấu phẩy hay khoảng trắng (tối đa 50 ký tự)."; }
  if (c.auth < 0 || c.auth > 2) { return "Kiểu xác thực APN phải là 0, 1 hoặc 2."; }
  if (!routeOk(c.route)) { return "Thứ tự đường mạng chỉ gồm d (dây), w (Wi-Fi), g (4G), mỗi đường một lần."; }
  if (c.checkHours != 0 && (c.checkHours < kModemCheckHoursMin || c.checkHours > kModemCheckHoursMax)) { return "Tự kiểm tra số dư: 0 (tắt) hoặc từ 6 đến 720 giờ."; }
  return "";
}
Settings fromJson(JsonObjectConst j, const Settings& def) {
  Settings c = def;
  c.enabled = j["Enabled"] | def.enabled; c.baud = j["Baud"] | def.baud; c.auth = j["Auth"] | def.auth; c.checkHours = j["CheckHours"] | def.checkHours;
  if (j["Route"].is<const char*>()) { c.route = j["Route"].as<const char*>(); c.route.toLowerCase(); }
  else if (j["Data"].is<int>()) { c.route = routeOfData(j["Data"].as<int>()); }   // client cũ chỉ gửi Data 0/1/2
  else if (!def.route.length()) { c.route = routeOfData(def.data); }
  c.data = dataOfRoute(c.route);
  if (j["Apn"].is<const char*>()) { c.apn = j["Apn"].as<const char*>(); c.apn.trim(); }
  if (j["User"].is<const char*>()) { c.user = j["User"].as<const char*>(); c.user.trim(); }
  if (j["Pass"].is<const char*>()) { c.pass = j["Pass"].as<const char*>(); }   // không gửi = giữ mật khẩu đang có
  return c;
}
bool save(const Settings& c) {
  JsonDocument d;
  d["Enabled"] = c.enabled; d["Baud"] = c.baud; d["Apn"] = c.apn; d["User"] = c.user; d["Auth"] = c.auth; d["CheckHours"] = c.checkHours; d["Data"] = c.data; d["Route"] = c.route;
  String sealed;
  if (c.pass.length() && boxSealing() && boxSeal("apn", c.pass, sealed)) { d["PassS"] = sealed; } else { d["Pass"] = c.pass; }
  File f = LittleFS.open("/modem.tmp", "w");
  if (!f) { return false; }
  const size_t n = serializeJson(d, f); f.close();
  return n > 0 && LittleFS.rename("/modem.tmp", kPath);
}
}  // namespace

void modemBegin() {
  stdLoad();
  File f = LittleFS.open(kPath, "r");
  if (!f) { return; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  if (!ok) { return; }
  if (d["PassS"].is<const char*>()) {
    String pw;
    if (boxOpen("apn", d["PassS"].as<const char*>(), pw)) { d["Pass"] = pw; } else { logErr("Không giải mã được mật khẩu APN — nhập lại ở tab 4G"); }
  }
  const Settings c = fromJson(d.as<JsonObjectConst>(), Settings());
  if (validate(c).length()) { logf("modem.json không hợp lệ — bỏ qua"); return; }
  { const MLock l; s_st.cfg = c; }
  s_enabled = c.enabled;
}

void modemStart() {
  s_nextCheck = millis() + kModemStartMs;
  xTaskCreatePinnedToCore(modemTask, "modem", kStackModem, nullptr, 1, nullptr, 0);
}

bool modemSealPass() {
  File f = LittleFS.open(kPath, "r");
  if (!f) { return false; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  const String pw = ok ? String(d["Pass"] | "") : String("");
  String sealed;
  if (!pw.length() || !boxSeal("apn", pw, sealed)) { return false; }
  d.remove("Pass"); d["PassS"] = sealed;
  File t = LittleFS.open("/modem.tmp", "w");
  if (!t) { return false; }
  const size_t n = serializeJson(d, t); t.close();
  return n > 0 && LittleFS.rename("/modem.tmp", kPath);
}

void modemForget() {
  LittleFS.remove(kPath);
  LittleFS.remove(kStdPath);
  s_enabled = false;
  const MLock l;
  s_st.cfg = Settings(); s_st.info = Info(); s_st.replies = {}; s_st.pending = -1; s_st.err = ""; s_std = Std();
}

bool modemEnabled() { return s_enabled; }
int modemBaud() { return settings().baud; }

int modemDataMode() {
  if (!s_enabled || s_probeOnly) { return 0; }
  return settings().data;
}
String modemRoute() {
  String r = settings().route;
  if (!s_enabled || s_probeOnly) { r.replace("g", ""); }   // không có modem thì bỏ 4G khỏi thứ tự
  return r;
}
void modemLinkWant(bool on) { s_linkWanted = on; }
bool modemLinkReady() { return s_linkReady; }
uint32_t modemLinkEpoch() { return s_linkEpoch; }
uint16_t modemLinkPort() { return kModemBridgePort; }
uint16_t modemApiPort() { return kModemApiPort; }
uint16_t modemDirectPort() { return kModemDirectPort; }
bool modemHasDirect() { return s_hasDirect; }
int modemCsqNow() { const MLock l; return s_st.info.csq; }   // CSQ gần nhất (-1 = chưa có): cloudSignal báo dBm khi đang đi 4G
void modemForceCloudflare(bool on) { s_forceCf = on; }
bool modemCloudflareOn() { return s_cfOn; }
bool modemTakeLocalFault() { const bool f = s_localFault; s_localFault = false; return f; }
String modemTakeFault() { const MLock l; String w = s_faultWhy; s_faultWhy = ""; return w; }
uint32_t modemSockATxAt() { return s_txAtA; }
void modemUpNote() { if (s_linkReady && s_upAt == 0U) { const uint32_t t = millis(); s_upAt = t != 0U ? t : 1U; } }
namespace { uint32_t s_dumpAt = 0; }   // chỉ thread cloud
void modemTraceDump() {
  if (s_dumpAt != 0U && millis() - s_dumpAt < kModemTraceGapMs) { return; }
  s_dumpAt = millis() != 0U ? millis() : 1U;
  s_traceWanted = true;
}
void modemDevLoss(int txPct, int rxPct) { s_lossTx = constrain(txPct, 0, 50); s_lossRx = constrain(rxPct, 0, 50); }
String modemApiHost() { return apiHost(); }
void modemLinkResult(bool ok) {
  if (ok) { s_linkFails = 0; return; }
  s_linkFails = s_linkFails + 1;
  if (s_linkFails < kModemLinkFailMax) { return; }
  s_linkFails = 0;
  if (s_restartedAt != 0 && millis() - s_restartedAt < kModemRestartGapMs) { return; }
  s_restartedAt = millis(); if (s_restartedAt == 0) { s_restartedAt = 1; }
  const MLock l;   // nối hỏng liên tiếp dù modem báo đã nối: khởi động lại modem để có phiên TCP mới
  if (s_st.cfg.enabled && !s_st.busy && s_st.pending < 0) { s_st.pending = OpRestart; s_st.op = "khởi động lại modem"; }
}

String modemPut(JsonObjectConst in) {
  Settings c;
  { const MLock l; if (s_st.busy || s_st.pending >= 0) { return "Modem đang bận — chờ xong việc hiện tại rồi lưu."; } c = fromJson(in, s_st.cfg); }
  String e = validate(c);
  if (e.length()) { return e; }
  if (c.enabled) {
    const Lock l;
    for (const auto& f : g_cfg.pack) {
      if (f.proto == Proto::ModbusRtu && f.unit != 0) { return "Cổng RS485 đang có thiết bị Modbus \"" + f.child + "\" — modem cần cổng RS485 riêng: xoá thiết bị RS485 trước."; }
    }
  }
  if (!save(c)) { return "Không lưu được cài đặt modem (bộ nhớ board)."; }
  {
    const MLock l;
    s_probeOnly = false;
    s_st.cfg = c; s_st.err = ""; s_st.nonLte = 0; s_st.info = Info();
    s_st.pending = c.enabled ? static_cast<int>(OpApply) : -1;
    s_st.op = c.enabled ? "cấu hình modem" : "";
  }
  s_userApply = c.enabled;
  s_enabled = c.enabled;
  engineRestart();     // thread "poll" đặt lại UART (modbusReconfigure) giữa hai giao dịch
  return "";
}

bool modemRaw(const String& list) {
  String up = list; up.toUpperCase();
  if (up.indexOf("CLEAR") >= 0 || up.indexOf("FOTA") >= 0 || up.indexOf("UPD") >= 0) { return false; }   // không xoá / nạp lại modem
  // Dò modem khi CHƯA bật: mượn cổng RS485 (không lưu cài đặt, không đưa cấu hình xuống modem) tới lần khởi động lại board
  bool borrow = false;
  { const MLock l; borrow = !s_st.cfg.enabled; }
  if (borrow) {
    { const Lock l; for (const auto& f : g_cfg.pack) { if (f.proto == Proto::ModbusRtu && f.unit != 0) { return false; } } }
    { const MLock l; s_st.cfg.enabled = true; }
    s_enabled = true;
    s_probeOnly = true;
    engineRestart();
  }
  const MLock l;
  if (s_st.busy || s_st.pending >= 0) { return false; }
  s_st.raw = list; s_st.pending = OpRaw; s_st.op = "dò lệnh AT";
  return true;
}

bool modemProfile(JsonObjectConst q, JsonDocument& o) {
  if (q["Reset"] | false) { LittleFS.remove(kProfilePath); s_trialSince = 0; cmdsLoad(); modemRun("apply"); }
  else if (q["Profile"].is<JsonObjectConst>()) {
    const JsonObjectConst p = q["Profile"].as<JsonObjectConst>();
    if (!profileOk(p)) { return false; }
    JsonDocument d; d.set(p); d["trial"] = true;
    if (!profileSave(d)) { return false; }
    s_trialSince = millis() | 1U;
    modemRun("apply");
  }
  JsonDocument cur;
  o["Custom"] = profileLoad(cur); o["Profile"] = cur.as<JsonObjectConst>();
  return true;
}

String modemRun(const String& op) {
  const MLock l;
  if (!s_st.cfg.enabled) { return "Chưa bật modem 4G (lưu cài đặt modem trước)."; }
  if (s_st.busy || s_st.pending >= 0) { return "Modem đang bận — chờ xong việc hiện tại."; }
  int code = op == "apply" ? OpApply : op == "reset" ? OpReset : op == "info" ? OpInfo : op == "restart" ? OpRestart : -1;
  String title = op == "apply" ? "cấu hình modem" : op == "reset" ? "khôi phục gốc và cấu hình lại modem" : op == "info" ? "đọc thông tin" : "khởi động lại modem";
  for (size_t i = 0; i < kModemQueries.size(); i++) {
    const ModemQuery& q = idx(kModemQueries, static_cast<int>(i));
    if (op == q.id) { code = OpQuery + static_cast<int>(i); title = q.title; }
  }
  if (code < 0) { return "Việc không hợp lệ."; }
  if (code == OpApply || code == OpReset) { s_userApply = true; }
  s_st.pending = code; s_st.op = std::move(title);
  return "";
}

/// Một lệnh AT chỉ-đọc cho phép gửi từ xa: AT+<TAG> hoặc AT+<TAG>? với TAG trong kModemReadTags (không dấu '=', không lệnh hành động).
namespace {
bool remoteAtOk(const String& cmd) {
  String t = cmd; t.trim(); t.toUpperCase();
  if (t.length() > kModemRemoteAtMax || !t.startsWith("AT+")) { return false; }
  if (t.endsWith("?")) { t.remove(t.length() - 1); }
  for (const char* k : kModemReadTags) { if (t == String("AT+") + k) { return true; } }
  return false;
}
}  // namespace

bool modemAtRemote(const String& id, JsonArrayConst cmds, String& err) {
  if (!s_enabled || s_probeOnly) { err = "modem_off"; return false; }
  if (cmds.isNull() || cmds.size() == 0 || cmds.size() > kModemRemoteAtN) { err = "bad_cmds"; return false; }
  std::vector<String> v;
  for (const JsonVariantConst c : cmds) {
    const char* p = c | "";
    if (!remoteAtOk(String(p))) { err = "not_allowed"; return false; }
    v.emplace_back(p);
  }
  const MLock l;
  if (s_st.busy || s_st.pending >= 0) { err = "busy"; return false; }
  s_st.atId = id; s_st.atCmds = std::move(v); s_st.atResult = ""; s_st.pending = OpAtRemote; s_st.op = "đọc modem từ xa";
  return true;
}
/// SMS từ xa: chỉ tới ĐẦU SỐ nhà mạng 3 chữ số (vd. 191), nội dung ngắn chỉ chữ + số + khoảng trắng — không gửi được tới số thường hay đầu số tính phí 4 chữ số trở lên.
bool modemSmsRemote(const String& id, const String& to, const String& text, String& err) {
  if (!s_enabled || s_probeOnly) { err = "modem_off"; return false; }
  bool ok = to.length() == kModemSmsToLen && text.length() > 0 && text.length() <= kModemSmsTextMax;
  for (const char c : to) { ok = ok && isdigit(static_cast<unsigned char>(c)) != 0; }
  for (const char c : text) { ok = ok && (isalnum(static_cast<unsigned char>(c)) != 0 || c == ' '); }
  if (!ok) { err = "not_allowed"; return false; }
  const MLock l;
  if (s_st.busy || s_st.pending >= 0) { err = "busy"; return false; }
  s_st.atId = id; s_st.smsTo = to; s_st.smsText = text; s_st.atResult = ""; s_st.pending = OpSmsRemote; s_st.op = "gửi SMS từ xa";
  return true;
}
String modemSimReport() {
  if (!s_enabled || s_probeOnly) { return ""; }
  JsonDocument d;
  d["q"] = "sim"; d["auto"] = 1;
  addMeter(d);
  String out; serializeJson(d, out);
  return out;
}
bool modemTakeAtResult(String& out) { const MLock l; if (s_st.atResult.length() == 0) { return false; } out = s_st.atResult; return true; }
void modemAtResultSent() { const MLock l; s_st.atResult = ""; }

void modemStatus(JsonObject out) {
  const MLock l;
  const Settings& c = s_st.cfg;
  const uint32_t now = millis();
  out["Enabled"] = c.enabled; out["Baud"] = c.baud; out["Apn"] = c.apn; out["User"] = c.user; out["HasPass"] = c.pass.length() > 0;
  out["Auth"] = c.auth; out["CheckHours"] = c.checkHours; out["SmsNumber"] = cmdNoLock("smsNumber");
  out["Data"] = c.data; out["Route"] = c.route; out["Linked"] = static_cast<bool>(s_linkReady);
  out["TxBytes"] = static_cast<uint32_t>(s_txBytes); out["RxBytes"] = static_cast<uint32_t>(s_rxBytes); out["BadFrames"] = static_cast<uint32_t>(s_badFrames);
  out["Injected"] = static_cast<uint32_t>(s_lossN); out["Skipped"] = static_cast<uint32_t>(s_skipped); out["Resent"] = static_cast<uint32_t>(s_resent); out["UartErr"] = rs485ModemErrors();
  out["Busy"] = s_st.busy || s_st.pending >= 0; out["Op"] = s_st.op; out["Step"] = s_st.step; out["Err"] = s_st.err;
  out["NonLte"] = s_st.nonLte; out["Restarts"] = s_st.restarts; out["Clears"] = s_st.clears;
  out["TxFrames"] = static_cast<uint32_t>(s_txFrames); out["RxFrames"] = static_cast<uint32_t>(s_rxFrames); out["ErrFrames"] = static_cast<uint32_t>(s_errFrames);
  cloudAckStats(out["Ack"].to<JsonObject>());
  out["UpN"] = static_cast<uint32_t>(s_upN); out["UpSlow"] = static_cast<uint32_t>(s_upSlow); out["UpMaxMs"] = static_cast<uint32_t>(s_upMaxMs);
  const Info& n = s_st.info;
  if (n.at) {
    const JsonObject i = out["Info"].to<JsonObject>();
    i["AgeSec"] = (now - n.at) / 1000; i["Lte"] = isLte(n); i["Net"] = n.netName; i["SysInfo"] = n.sysinfo; i["SimSwitch"] = n.simSwitch; i["Csq"] = n.csq;
    if (n.csq >= 0 && n.csq <= 31) { i["Dbm"] = n.csq * 2 - 113; }
    i["Number"] = n.number; i["Iccid"] = n.iccid; i["Imei"] = n.imei; i["Ip"] = n.ip; i["Apn"] = n.apn; i["Mode"] = n.workMode; i["Version"] = n.version; i["Time"] = n.time;
    i["Std"] = n.imei.length() > 0 && n.imei == s_std.imei;   // modem này đã được board khôi phục gốc + đặt cấu hình chuẩn
  }
  const JsonArray qs = out["Queries"].to<JsonArray>();
  for (size_t k = 0; k < kModemQueries.size(); k++) {
    const ModemQuery& q = idx(kModemQueries, static_cast<int>(k));
    const Reply& r = idx(s_st.replies, static_cast<int>(k));
    const JsonObject o = qs.add<JsonObject>();
    o["Id"] = q.id; o["Title"] = q.title; o["Sms"] = cmdNoLock(q.id);
    if (r.at) { o["AgeSec"] = (now - r.at) / 1000; o["Text"] = r.text; o["Err"] = r.err; }
  }
}
