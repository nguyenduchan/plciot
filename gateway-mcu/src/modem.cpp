// MODEM 4G USR-DR502 trên cổng RS485 của board — cấu hình, đọc thông tin SIM, hỏi số dư bằng SMS, giữ modem ở 4G. docs/MODEM-4G.md.
//
// Chỉ dùng lệnh CÓ TRONG TÀI LIỆU HÃNG (USR "4G CAT1 AT Command Manual" V1.0.0 — áp dụng DR502; sổ tay USR-DR502-E V1.0.5):
//   - vào lệnh AT trên đường nối tiếp: im lặng, "+++" → modem trả "a" → gửi "a" trong 3 s → "+ok"; thoát: AT+ENTM; lưu + khởi động lại: AT+S
//   - KHÔNG có lệnh USSD và KHÔNG có lệnh gửi SMS riêng → hỏi số dư bằng "chế độ SMS": AT+WKMOD=SMS + AT+DSTNUM=<tổng đài> → khởi động lại
//     → dữ liệu ghi vào cổng nối tiếp thành tin nhắn, tin đến được đẩy ra cổng nối tiếp → đọc xong đặt lại AT+WKMOD=NET.
//   - KHÔNG có lệnh khoá chế độ mạng (LTE only). Firmware không đổi gì liên quan chế độ mạng, theo dõi AT+SYSINFO và khởi động lại modem
//     (AT+Z) khi nó không ở LTE. Viettel đã tắt sóng 2G nên SIM Viettel chỉ còn đường 4G.
// MODEM CHIẾM RIÊNG cổng RS485: mọi byte trên dây đi vào modem (ở chế độ SMS là thành tin nhắn) → không chung dây với thiết bị Modbus RTU.
// Luồng: task "modem" làm mọi việc chờ lâu (mỗi lần chờ ngắn + báo watchdog); API chạy trên main chỉ đọc trạng thái / xếp một việc.
#include "gw.h"
#include "consts.h"
#include <LittleFS.h>
#include <array>
#include <cstdlib>
#include <utility>

namespace {
const char* const kPath = "/modem.json";

struct Settings {
  bool enabled = false;
  int baud = kModemDefaultBaud;
  String apn = kModemDefaultApn, user, pass;
  int auth = 0, checkHours = 0;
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
  int nonLte = 0, restarts = 0;
};

enum Op : uint8_t { OpApply = 0, OpInfo = 1, OpRestart = 2, OpAuto = 3, OpRaw = 4, OpQuery = 10 };   // OpQuery + i = hỏi kModemQueries[i]

SemaphoreHandle_t s_mx = xSemaphoreCreateRecursiveMutex();   // khoá LÁ: chỉ giữ khi chép trạng thái, không giữ khi chờ modem
struct MLock {
  MLock() { xSemaphoreTakeRecursive(s_mx, portMAX_DELAY); }
  ~MLock() { xSemaphoreGiveRecursive(s_mx); }
  MLock(const MLock&) = delete; MLock& operator=(const MLock&) = delete; MLock(MLock&&) = delete; MLock& operator=(MLock&&) = delete;
};
State s_st;
volatile bool s_enabled = false;
// chỉ task modem
bool s_applied = false;                  // cấu hình đã đưa xuống modem thành công từ lần khởi động / lần đổi cài đặt
uint32_t s_nextCheck = 0, s_nextAuto = 0, s_nextRestartOk = 0, s_restartGap = kModemRestartGapMs;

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
  while (rs485ModemRead(b.data(), b.size()) > 0) { wdtFeed(WD_MODEM); }
}
bool send(const String& s) { return rs485ModemWrite(reinterpret_cast<const uint8_t*>(s.c_str()), s.length()); }

/// Đọc cho tới khi chuỗi nhận được chứa một trong hai dấu kết thúc (b có thể rỗng) hoặc hết giờ.
bool readUntil(String& got, const char* a, const char* b, uint32_t ms) {
  const uint32_t t0 = millis();
  std::array<uint8_t, 64> buf{};
  while (millis() - t0 < ms) {
    const size_t n = rs485ModemRead(buf.data(), buf.size());
    for (size_t i = 0; i < n; i++) { if (buf[i] != 0 && got.length() < kModemRxMax) { got += static_cast<char>(buf[i]); } }
    if (got.indexOf(a) >= 0 || (b != nullptr && got.indexOf(b) >= 0)) { return true; }
    wdtFeed(WD_MODEM);
    if (n == 0) { delay(kModemPollMs); }
  }
  return false;
}

/// Một lệnh AT (đang ở chế độ lệnh). true = modem trả OK; resp = toàn bộ trả lời (kể cả echo).
bool at(const String& cmd, String& resp) {
  drain();
  resp = "";
  if (!send(cmd + "\r\n")) { return false; }
  readUntil(resp, "OK\r", "ERROR", kModemAtReplyMs);
  return resp.indexOf("OK\r") >= 0 && resp.indexOf("ERROR") < 0;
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
  if (!send("+++")) { return false; }
  String got;
  if (readUntil(got, "a", nullptr, kModemEnterAckMs)) {
    send("a");
    got = "";
    if (readUntil(got, "+ok", "+OK", kModemEnterOkMs)) { return true; }
  }
  // đang sẵn ở chế độ lệnh (board khởi động lại giữa phiên, hoặc work mode CMD): "+++" chỉ là rác trong dòng lệnh
  String r;
  send("\r\n");
  nap(kModemGuardMs);
  return at("AT", r);
}
/// Vào chế độ lệnh: thử tốc độ đã đặt trước, scan = thử cả các tốc độ thường gặp (modem mới / bị đổi tốc độ).
bool enterAt(bool scan) {
  const int want = settings().baud;
  if (rs485ModemOpen(want) && tryEnter()) { return true; }
  if (!scan) { return false; }
  for (const int b : kModemBauds) {
    if (b == want) { continue; }
    if (rs485ModemOpen(b) && tryEnter()) { logf("Modem: trả lời ở %d baud (đang đặt %d)", b, want); return true; }
  }
  rs485ModemOpen(want);
  return false;
}
void exitAt() { atOk("AT+ENTM"); }

/// Sau AT+S / AT+Z: modem khởi động lại → chờ tới khi vào lại được chế độ lệnh (và ĐỂ NGUYÊN trong chế độ lệnh).
bool waitBack() {
  nap(kModemRebootMinMs);
  const uint32_t t0 = millis();
  while (millis() - t0 < kModemRebootMaxMs) {
    if (enterAt(false)) { return true; }
    nap(kModemRetryMs);
  }
  return false;
}

const char* const kNoReply = "Modem không trả lời — kiểm tra: nguồn 9–36 V (đèn POWER sáng, WORK nháy), dây A↔A / B↔B, tốc độ baud.";

// ---------------------------------------------------------------- đọc thông tin (đang ở chế độ lệnh)
void readSignal(Info& n) {
  const String csq = query("CSQ");
  n.csq = csq.length() ? static_cast<int>(std::strtol(csq.c_str(), nullptr, 10)) : -1;
  const String si = query("SYSINFO");                // tài liệu: "<n>,<tên mạng>" vd "4,LTE"; modem có thể chỉ trả tên mạng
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
  n.imei = query("IMEI"); n.iccid = query("ICCID"); n.number = quotedNumber(query("CNUM")); n.version = query("VER");
  n.apn = query("APN"); n.workMode = query("WKMOD"); n.ip = query("CIP"); n.time = query("CCLK");
  n.simSwitch = query("SIMSWITCH");                 // chỉ ĐỌC: loại có thẻ gắn sẵn (tài liệu DR154) — modem không có lệnh → rỗng
  readSignal(n);
  logf("Modem: ICCID=%s SIMSWITCH=%s SYSINFO=%s CSQ=%d IP=%s", n.iccid.c_str(), n.simSwitch.c_str(), n.sysinfo.c_str(), n.csq, n.ip.c_str());
  { const int c = n.apn.indexOf(','); if (c >= 0) { n.apn = strRange(n.apn, 0, c); } }   // không giữ mật khẩu APN trong trạng thái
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

bool doApply() {
  setStep("đang vào chế độ lệnh AT…");
  if (!enterAt(true)) { setErr(kNoReply); return false; }
  const Settings c = settings();
  setStep("đang đưa cấu hình xuống modem…");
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
  // Board chưa truyền dữ liệu qua modem: tắt cả 4 kết nối (mặc định hãng nối tới máy chủ thử test.usr.cn)
  for (const char* t : {"SOCKAEN", "SOCKBEN", "SOCKCEN", "SOCKDEN"}) { ensure(t, "OFF", changed, rejected); }
  ensure("NATEN", "OFF", changed, rejected);         // không nhận lệnh cấu hình từ phía mạng / tin nhắn (mật khẩu mặc định công khai)
  ensure("RSTIM", "0", changed, rejected);           // không tự khởi động lại vì "không có dữ liệu" (mặc định 30 phút)
  ensure("UART", String(c.baud) + ",8,1,NONE,NONE", changed, rejected);
  if (changed) {
    setStep("lưu cấu hình, chờ modem khởi động lại…");
    if (!atOk("AT+S")) { setErr("Modem không lưu được cấu hình (AT+S)."); exitAt(); return false; }
    if (!waitBack()) { setErr("Modem không trả lời lại sau khi lưu cấu hình."); return false; }
  }
  setStep("đang đọc thông tin SIM…");
  readAll();
  exitAt();
  if (rejected.length()) { setErr("Modem từ chối: " + rejected + " (phiên bản firmware modem khác tài liệu?)"); return false; }
  setErr("");
  return true;
}

bool doInfo() {
  setStep("đang đọc thông tin SIM…");
  if (!enterAt(true)) { setErr(kNoReply); { const MLock l; s_st.info.at = 0; } return false; }
  readAll();
  exitAt();
  setErr("");
  return true;
}

bool doRestart(const char* why) {
  setStep(String("khởi động lại modem (") + why + ")…");
  if (!enterAt(true)) { setErr(kNoReply); return false; }
  if (!atOk("AT+Z")) { setErr("Modem không nhận lệnh khởi động lại."); exitAt(); return false; }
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
  if (!enterAt(true)) { logf("Modem: AT xong — không vào được chế độ lệnh"); return; }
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
String smsExchange(const char* text, String& reply) {
  if (!atOk("AT+WKMOD=SMS") || !atOk(String("AT+DSTNUM=") + kModemSmsNumber) || !atOk("AT+SMSFLT=OFF")) { return "Modem không nhận cài đặt chế độ SMS."; }
  atOk("AT+VOLTEEN=ON");     // ví dụ "SMS mode" của sổ tay DR502-E: SMS trên 4G; bản firmware không có lệnh này thì bỏ qua
  setStep("chuyển modem sang chế độ SMS, chờ khởi động lại…");
  if (!atOk("AT+S") || !waitBack()) { return "Modem không trả lời sau khi chuyển sang chế độ SMS."; }
  setStep("chờ modem đăng ký mạng 4G…");
  if (!waitLte()) { return "Modem chưa vào được mạng 4G (SIM, anten, sóng) nên không gửi được tin."; }
  exitAt();
  nap(kModemSmsSettleMs);
  drain();
  setStep(String("gửi \"") + text + "\" tới " + kModemSmsNumber + ", chờ trả lời…");
  if (!send(text)) { return "Không ghi được ra cổng RS485."; }
  String got;
  const uint32_t t0 = millis(); uint32_t last = 0;
  std::array<uint8_t, 64> buf{};
  while (millis() - t0 < kModemSmsReplyMs) {
    const size_t n = rs485ModemRead(buf.data(), buf.size());
    for (size_t i = 0; i < n; i++) { if (buf[i] != 0 && got.length() < kModemRxMax) { got += static_cast<char>(buf[i]); } }
    if (n > 0) { last = millis(); }
    else if (got.length() && millis() - last >= kModemSmsQuietMs) { break; }   // đủ im lặng: hết tin (tin dài có thể tới thành nhiều phần)
    wdtFeed(WD_MODEM);
    if (n == 0) { delay(kModemPollMs); }
  }
  reply = cleanText(got);
  return reply.length() ? String("") : String("Không nhận được tin trả lời (kiểm tra SIM còn hạn, modem gửi được SMS trên 4G).");
}

void doQuery(int i) {
  if (i < 0 || static_cast<size_t>(i) >= kModemQueries.size()) { return; }
  const ModemQuery& q = idx(kModemQueries, i);
  setStep(String("hỏi ") + q.title + "…");
  if (!enterAt(true)) { setErr(kNoReply); const MLock l; Reply& r = idx(s_st.replies, i); r.err = kNoReply; r.text = ""; r.at = millis(); return; }
  String reply; const String err = smsExchange(q.sms, reply);
  // LUÔN đặt lại chế độ mạng, kể cả khi hỏi hỏng — ở chế độ SMS mọi byte trên dây là một tin nhắn
  setStep("đặt modem lại chế độ mạng 4G…");
  const bool back = enterAt(true) && atOk("AT+WKMOD=NET") && atOk("AT+S") && waitBack();
  if (back) { readAll(); exitAt(); } else { s_applied = false; }   // chưa chắc đã về NET: lần kiểm tra sau đưa lại cấu hình
  const String all = err.length() ? err : back ? String("") : String("Chưa đặt lại được chế độ mạng — board sẽ thử lại.");
  setErr(all);
  { const MLock l; Reply& r = idx(s_st.replies, i); r.text = reply; r.err = err; r.at = millis(); }
  if (reply.length()) {
    const String ev = String(q.title) + " (SIM): " + reply;
    actPost("sim", [ev] { evLog("sim", ev, false); });
  }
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
  actPost("sim", [ev] { evLog("modem_not_lte", ev, false); });
  doRestart("không ở 4G");
  { const MLock l; s_st.nonLte = 0; }
  s_nextRestartOk = millis() + s_restartGap; if (!s_nextRestartOk) { s_nextRestartOk = 1; }
  s_restartGap = min(s_restartGap * 2, kModemRestartGapMaxMs);   // mất sóng kéo dài: giãn dần, không khởi động lại liên tục
}

// ---------------------------------------------------------------- task
void runOp(int op) {
  if (op == OpApply) { s_applied = doApply(); }
  else if (op == OpInfo) { doInfo(); }
  else if (op == OpRestart) { doRestart("theo yêu cầu"); }
  else if (op == OpRaw) { doRaw(); }
  else if (op == OpAuto) { for (int i = 0; i < kModemAutoQueries; i++) { doQuery(i); } }
  else if (op >= OpQuery) { doQuery(op - OpQuery); }
}

/// Việc kế tiếp: yêu cầu của người dùng trước, rồi hỏi số dư theo lịch, rồi kiểm tra định kỳ. Đánh dấu bận trong CÙNG một lần khoá
/// (modemPut không chen được vào giữa). -1 = chưa có việc.
int takeOp() {
  const MLock l;
  if (!s_st.cfg.enabled || g_locked) { s_st.pending = -1; return -1; }
  const uint32_t now = millis();
  int op = s_st.pending; s_st.pending = -1;
  if (op < 0 && s_st.cfg.checkHours > 0 && s_applied && static_cast<int32_t>(now - s_nextAuto) >= 0) {
    s_nextAuto = now + static_cast<uint32_t>(s_st.cfg.checkHours) * 3600000UL;
    op = OpAuto;
  }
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
  for (;;) {
    wdtFeed(WD_MODEM);
    simHangPoint("modem");
    modemTick();
    delay(kModemIdleMs);
  }
}

// ---------------------------------------------------------------- cấu hình
bool charsOk(const String& s, size_t maxLen, const char* extra) {
  if (s.length() > maxLen) { return false; }
  for (const char c : s) { if (!isalnum(static_cast<unsigned char>(c)) && (c == 0 || strchr(extra, c) == nullptr)) { return false; } }
  return true;
}
/// Giá trị đi thẳng vào dòng lệnh AT: cấm dấu phẩy, khoảng trắng, xuống dòng (chèn lệnh khác).
String validate(const Settings& c) {
  bool bok = false; for (const int b : kModemBauds) { bok = bok || b == c.baud; }
  if (!bok) { return "Tốc độ baud modem không hợp lệ."; }
  if (!c.apn.length() || !charsOk(c.apn, kModemApnMax, ".-_")) { return "APN chỉ gồm chữ, số, '.', '-', '_' (tối đa 50 ký tự)."; }
  if (!charsOk(c.user, kModemApnMax, ".-_@#!$%&*") || !charsOk(c.pass, kModemApnMax, ".-_@#!$%&*")) { return "Tài khoản / mật khẩu APN không được có dấu phẩy hay khoảng trắng (tối đa 50 ký tự)."; }
  if (c.auth < 0 || c.auth > 2) { return "Kiểu xác thực APN phải là 0, 1 hoặc 2."; }
  if (c.checkHours != 0 && (c.checkHours < kModemCheckHoursMin || c.checkHours > kModemCheckHoursMax)) { return "Tự kiểm tra số dư: 0 (tắt) hoặc từ 6 đến 720 giờ."; }
  return "";
}
Settings fromJson(JsonObjectConst j, const Settings& def) {
  Settings c = def;
  c.enabled = j["Enabled"] | def.enabled; c.baud = j["Baud"] | def.baud; c.auth = j["Auth"] | def.auth; c.checkHours = j["CheckHours"] | def.checkHours;
  if (j["Apn"].is<const char*>()) { c.apn = j["Apn"].as<const char*>(); c.apn.trim(); }
  if (j["User"].is<const char*>()) { c.user = j["User"].as<const char*>(); c.user.trim(); }
  if (j["Pass"].is<const char*>()) { c.pass = j["Pass"].as<const char*>(); }   // không gửi = giữ mật khẩu đang có
  return c;
}
bool save(const Settings& c) {
  JsonDocument d;
  d["Enabled"] = c.enabled; d["Baud"] = c.baud; d["Apn"] = c.apn; d["User"] = c.user; d["Pass"] = c.pass; d["Auth"] = c.auth; d["CheckHours"] = c.checkHours;
  File f = LittleFS.open("/modem.tmp", "w");
  if (!f) { return false; }
  const size_t n = serializeJson(d, f); f.close();
  return n > 0 && LittleFS.rename("/modem.tmp", kPath);
}
}  // namespace

void modemBegin() {
  File f = LittleFS.open(kPath, "r");
  if (!f) { return; }
  JsonDocument d;
  const bool ok = !deserializeJson(d, f);
  f.close();
  if (!ok) { return; }
  const Settings c = fromJson(d.as<JsonObjectConst>(), Settings());
  if (validate(c).length()) { logf("modem.json không hợp lệ — bỏ qua"); return; }
  { const MLock l; s_st.cfg = c; }
  s_enabled = c.enabled;
}

void modemStart() {
  s_nextCheck = millis() + kModemStartMs;
  s_nextAuto = millis() + kModemFirstAutoMs;
  xTaskCreatePinnedToCore(modemTask, "modem", kStackModem, nullptr, 1, nullptr, 0);
}

void modemForget() {
  LittleFS.remove(kPath);
  s_enabled = false;
  const MLock l;
  s_st.cfg = Settings(); s_st.info = Info(); s_st.replies = {}; s_st.pending = -1; s_st.err = "";
}

bool modemEnabled() { return s_enabled; }
int modemBaud() { return settings().baud; }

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
    s_st.cfg = c; s_st.err = ""; s_st.nonLte = 0; s_st.info = Info();
    s_st.pending = c.enabled ? static_cast<int>(OpApply) : -1;
    s_st.op = c.enabled ? "cấu hình modem" : "";
  }
  s_enabled = c.enabled;
  engineRestart();     // thread "poll" đặt lại UART (modbusReconfigure) giữa hai giao dịch
  return "";
}

bool modemRaw(const String& list) {
  String up = list; up.toUpperCase();
  if (up.indexOf("CLEAR") >= 0 || up.indexOf("FOTA") >= 0 || up.indexOf("UPD") >= 0) { return false; }   // không xoá / nạp lại modem
  const MLock l;
  if (!s_st.cfg.enabled || s_st.busy || s_st.pending >= 0) { return false; }
  s_st.raw = list; s_st.pending = OpRaw; s_st.op = "dò lệnh AT";
  return true;
}

String modemRun(const String& op) {
  const MLock l;
  if (!s_st.cfg.enabled) { return "Chưa bật modem 4G (lưu cài đặt modem trước)."; }
  if (s_st.busy || s_st.pending >= 0) { return "Modem đang bận — chờ xong việc hiện tại."; }
  int code = op == "apply" ? OpApply : op == "info" ? OpInfo : op == "restart" ? OpRestart : -1;
  String title = op == "apply" ? "cấu hình modem" : op == "info" ? "đọc thông tin" : "khởi động lại modem";
  for (size_t i = 0; i < kModemQueries.size(); i++) {
    const ModemQuery& q = idx(kModemQueries, static_cast<int>(i));
    if (op == q.id) { code = OpQuery + static_cast<int>(i); title = q.title; }
  }
  if (code < 0) { return "Việc không hợp lệ."; }
  s_st.pending = code; s_st.op = std::move(title);
  return "";
}

void modemStatus(JsonObject out) {
  const MLock l;
  const Settings& c = s_st.cfg;
  const uint32_t now = millis();
  out["Enabled"] = c.enabled; out["Baud"] = c.baud; out["Apn"] = c.apn; out["User"] = c.user; out["HasPass"] = c.pass.length() > 0;
  out["Auth"] = c.auth; out["CheckHours"] = c.checkHours; out["SmsNumber"] = kModemSmsNumber;
  out["Busy"] = s_st.busy || s_st.pending >= 0; out["Op"] = s_st.op; out["Step"] = s_st.step; out["Err"] = s_st.err;
  out["NonLte"] = s_st.nonLte; out["Restarts"] = s_st.restarts;
  const Info& n = s_st.info;
  if (n.at) {
    const JsonObject i = out["Info"].to<JsonObject>();
    i["AgeSec"] = (now - n.at) / 1000; i["Lte"] = isLte(n); i["Net"] = n.netName; i["SysInfo"] = n.sysinfo; i["SimSwitch"] = n.simSwitch; i["Csq"] = n.csq;
    if (n.csq >= 0 && n.csq <= 31) { i["Dbm"] = n.csq * 2 - 113; }
    i["Number"] = n.number; i["Iccid"] = n.iccid; i["Imei"] = n.imei; i["Ip"] = n.ip; i["Apn"] = n.apn; i["Mode"] = n.workMode; i["Version"] = n.version; i["Time"] = n.time;
  }
  const JsonArray qs = out["Queries"].to<JsonArray>();
  for (size_t k = 0; k < kModemQueries.size(); k++) {
    const ModemQuery& q = idx(kModemQueries, static_cast<int>(k));
    const Reply& r = idx(s_st.replies, static_cast<int>(k));
    const JsonObject o = qs.add<JsonObject>();
    o["Id"] = q.id; o["Title"] = q.title; o["Sms"] = q.sms;
    if (r.at) { o["AgeSec"] = (now - r.at) / 1000; o["Text"] = r.text; o["Err"] = r.err; }
  }
}
