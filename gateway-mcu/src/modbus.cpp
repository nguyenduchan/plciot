// Modbus master: RTU qua RS485 trên board (UART1, RTS đảo hướng tự động) và TCP qua Ethernet.
// FC03 (đọc holding; FC04 input register khi Params.fc = 4) + FC06 (ghi 1 word; FC16 khi Params.wfc = 16) / FC16 (ghi nhiều word).
// Unit ID 0 trên Modbus RTU = I/O của chính board (xem gw.h), không ra bus.
#include "gw.h"
#include <atomic>
#include <array>
#include <algorithm>
#include "consts.h"
#include <NetworkClient.h>
#include <driver/uart.h>

uint16_t crc16(Span<const uint8_t> p) {
  uint16_t c = 0xFFFF;
  for (const uint8_t b : p) { c ^= b; for (int i = 0; i < 8; i++) { c = (c & 1) ? (c >> 1) ^ 0xA001 : c >> 1; } }
  return c;
}

namespace {
struct TcpSlot { NetworkClient c; std::array<char, kHostMax> host{}; uint16_t port = 0; uint32_t used = 0; std::atomic<bool> busy{false}; };   // busy: một giao dịch đang dùng khe (hai thread cùng khe = lỗi, không được sập)
std::array<TcpSlot, kTcpSlots> s_tcp;   // chỉ dùng khi đang giữ g_tcpBus
/// Kết nối tới đúng module của thiết bị: khe đang giữ module đó, không có thì khe lâu không dùng nhất. nullptr = chưa có địa chỉ.
struct LaneEnt { std::array<char, kHostMax> host{}; uint16_t port = 0; uint8_t lane = 0; };
std::array<LaneEnt, 16> s_laneTab; size_t s_laneN = 0;   // bảng phân máy → luồng (ghi dưới Lock, bởi thread poll; đọc dưới Lock)
thread_local int t_laneHeld = -1;
/// Đóng kết nối của khe không dùng quá kTcpIdleCloseMs (đổi cấu hình bỏ một thiết bị: khe cũ vẫn giữ socket lwIP mãi — đo 2026-12-15:
/// bậc 7 → bậc 3 còn 15/16 socket, các thiết bị còn lại hết chỗ nối lại). Khe đang có giao dịch (busy) thì bỏ qua.
void tcpReapIdle() {
  const uint32_t now = millis();
  for (TcpSlot& s : s_tcp) {
    if (s.port == 0U || now - s.used < kTcpIdleCloseMs) { continue; }
    bool exp = false;
    if (!s.busy.compare_exchange_strong(exp, true)) { continue; }
    s.c.stop(); s.port = 0; s.host = {};
    s.busy.store(false);
  }
}
TcpSlot* tcpSlot(const Field& f, uint8_t lane) {
  tcpReapIdle();
  std::array<char, kHostMax> host = f.host; uint16_t port = f.port;
  if (!host[0]) {
    const Lock l;   // main có thể đang thay g_cfg
    if (!g_cfg.tcp.has || g_cfg.tcp.host.length() >= host.size()) { return nullptr; }
    std::copy(g_cfg.tcp.host.begin(), g_cfg.tcp.host.end(), host.begin()); port = static_cast<uint16_t>(g_cfg.tcp.port);
  }
  constexpr size_t per = kTcpSlots / kTcpLanes;   // luồng L dùng khe [L·per, (L+1)·per)
  TcpSlot* const base = &s_tcp[(lane % kTcpLanes) * per];
  TcpSlot* lru = base;
  for (size_t i = 0; i < per; i++) {
    TcpSlot& s = base[i];
    if (s.port == port && s.host == host) { s.used = millis(); return &s; }
    if (millis() - s.used > millis() - lru->used) { lru = &s; }
  }
  lru->c.stop(); lru->host = host; lru->port = port; lru->used = millis();
  return lru;
}
std::array<volatile uint32_t, kTcpLanes> s_connMs{};   // mỗi luồng TCP: chờ nối (0 = kModbusTcpMs)
uint16_t s_tid = 0;
int s_baud = 0; String s_parity;
uint32_t s_modemMode = 0;     // khung UART đang đặt cho modem (task modem dò cả parity khi modem lạ)
bool s_modemUart = false;      // UART đang đặt cho modem 4G (đổi dưới BusLock + s_uartMx)
SemaphoreHandle_t s_uartMx = xSemaphoreCreateRecursiveMutex();   // khoá LÁ cho Serial1 khi modem dùng: đọc tin không phải chờ BusLock (Modbus TCP chậm)
struct UartLock {
  UartLock() { lockTake(s_uartMx, "uart"); }
  ~UartLock() { xSemaphoreGiveRecursive(s_uartMx); }
  UartLock(const UartLock&) = delete; UartLock& operator=(const UartLock&) = delete; UartLock(UartLock&&) = delete; UartLock& operator=(UartLock&&) = delete;
};

/// Gọi khi đang giữ BusLock + UartLock.
void uartStart(int baud, uint32_t mode, bool modem) {
  Serial1.end();
#ifndef GW_SIM
  Serial1.setRxBufferSize(modem ? kModemUartRx : size_t{256});   // phải đặt trước begin()
#endif
  Serial1.begin(static_cast<unsigned>(baud), mode, RS485_RX, RS485_TX);
  Serial1.setPins(RS485_RX, RS485_TX, -1, RS485_RTS);
  Serial1.setMode(UART_MODE_RS485_HALF_DUPLEX);
  s_modemUart = modem; s_baud = baud;
}

MbErr exErr(uint8_t e) {
  switch (e) { case 1: return MbErr::IllegalFunction; case 2: return MbErr::IllegalAddress; case 3: return MbErr::IllegalValue; case 4: return MbErr::SlaveFailure; default: return MbErr::Exception; }
}

// ---------------------------------------------------------------- RTU
/// req = khung chưa có CRC; resp phải chứa được want byte. Mọi bộ đệm trên stack (không heap), mọi lần ghi UART đều kiểm.
MbErr rtuTransact(Span<const uint8_t> req, Span<uint8_t> resp, size_t want) {
  if (modemEnabled()) { return MbErr::ModemOwnsBus; }   // đọc thử / cầu Modbus TCP slave: không được ghi gì ra dây của modem
  bool has = false; { const Lock l; has = g_cfg.rtu.has; }   // main có thể đang thay g_cfg: đọc dưới khoá (thứ tự BusLock → Lock)
  if (!has) { return MbErr::NoRtu; }
  std::array<uint8_t, kMbFrameMax> frame{};
  if (req.empty() || req.size() + 2 > frame.size() || want < 5 || want > resp.size()) { return MbErr::BadFrame; }   // khung + CRC phải vừa bộ đệm
  std::copy(req.begin(), req.end(), frame.begin());
  const size_t n = req.size();
  const uint16_t c = crc16(Span<const uint8_t>(frame.data(), n)); frame[n] = lo8(c); frame[n + 1] = hi8(c);
  for (size_t k = 0; k < kMbFrameMax && Serial1.available(); k++) { Serial1.read(); }   // bỏ byte cũ — CÓ GIỚI HẠN: dây nhiễu phát liên tục không giữ thread mãi
  if (Serial1.write(frame.data(), n + 2) != n + 2) { return MbErr::TxFailed; }
  Serial1.flush();
  // chờ đủ khung trả lời (hoặc khung lỗi 5 byte); thời gian chờ theo baud
  const uint32_t t0 = millis(); const uint32_t timeout = kModbusRtuBaseMs + static_cast<uint32_t>(want * 11000UL / static_cast<size_t>(max(1200, s_baud)));
  size_t got = 0;
  while (millis() - t0 < timeout) {
    while (Serial1.available() && got < want) { resp[got++] = lo8(static_cast<uint32_t>(Serial1.read())); }
    if (got >= 5 && (resp[1] & 0x80)) { want = 5; }
    if (got >= want) { break; }
    delay(1);
  }
  if (got < want) { return got == 0 ? MbErr::Timeout : MbErr::ShortFrame; }
  if (resp[0] != req[0]) { return MbErr::WrongUnit; }
  const uint16_t rc = crc16(resp.first(want - 2));
  if (resp[want - 2] != (rc & 0xFF) || resp[want - 1] != (rc >> 8)) { return MbErr::BadCrc; }
  if (resp[1] & 0x80) { return exErr(resp[2]); }
  return MbErr::Ok;
}

// ---------------------------------------------------------------- TCP
/// resp nhận PDU trả lời (không có MBAP); gọi khi đang giữ g_tcpBus.
struct SlotBusy {   // giữ cờ bận của khe suốt giao dịch
  std::atomic<bool>& b; bool ok;
  explicit SlotBusy(std::atomic<bool>& x) : b(x), ok(!x.exchange(true)) {}
  ~SlotBusy() { if (ok) { b.store(false); } }
  SlotBusy(const SlotBusy&) = delete; SlotBusy& operator=(const SlotBusy&) = delete; SlotBusy(SlotBusy&&) = delete; SlotBusy& operator=(SlotBusy&&) = delete;
};
// Chẩn đoán: thời gian mỗi giao dịch Modbus TCP (ghi từ các luồng đọc, đọc từ main — số nguyên đơn, chấp nhận lệch nhẹ).
std::array<std::atomic<uint32_t>, 6> s_hW{}, s_hH{};   // phân bố thời gian ghi / chờ 7 byte đầu: <0,5 · <1 · <2 · <5 · <10 · ≥10 ms
void histAdd(std::array<std::atomic<uint32_t>, 6>& h, uint32_t us) { const size_t i = us < 500U ? 0U : us < 1000U ? 1U : us < 2000U ? 2U : us < 5000U ? 3U : us < 10000U ? 4U : 5U; h.at(i).fetch_add(1U); }
std::atomic<uint32_t> s_stN{0}, s_stTotUs{0}, s_stWaitUs{0}, s_stMaxMs{0}, s_stConn{0}, s_stPreUs{0}, s_stWrUs{0}, s_stBodyUs{0};
}  // namespace
void tcpStatsDiag(JsonObject out) {
  const uint32_t n = s_stN.load();
  out["N"] = n; out["Connects"] = s_stConn.load(); out["MaxMs"] = s_stMaxMs.load();
  out["PreAvgUs"] = n ? s_stPreUs.load() / n : 0U; out["WriteAvgUs"] = n ? s_stWrUs.load() / n : 0U; out["BodyAvgUs"] = n ? s_stBodyUs.load() / n : 0U;
  out["AvgUs"] = n ? s_stTotUs.load() / n : 0U; out["WaitAvgUs"] = n ? s_stWaitUs.load() / n : 0U;   // Wait = từ lúc ghi xong tới khi đủ 7 byte đầu
  { JsonArray hw = out["HistWrite"].to<JsonArray>(), hh = out["HistWait"].to<JsonArray>(); for (size_t i = 0; i < s_hW.size(); i++) { hw.add(s_hW.at(i).exchange(0U)); hh.add(s_hH.at(i).exchange(0U)); } }
  s_stPreUs = 0; s_stWrUs = 0; s_stBodyUs = 0; s_stN = 0; s_stTotUs = 0; s_stWaitUs = 0; s_stMaxMs = 0; s_stConn = 0;
}
namespace {
MbErr tcpTransact(const Field& f, Span<const uint8_t> pdu, Span<uint8_t> resp, size_t wantPdu) {
  const uint32_t us0 = micros();
  const uint8_t lane = t_laneHeld >= 0 ? static_cast<uint8_t>(t_laneHeld) : tcpLaneOf(f);   // luồng đang giữ khoá = luồng của khe (tra bảng lại có thể khác nếu kế hoạch vừa đổi)
  TcpSlot* const slot = tcpSlot(f, lane);
  if (slot == nullptr) { return MbErr::NoTcp; }
  const SlotBusy sb(slot->busy);
  if (!sb.ok) { return MbErr::TxFailed; }
  NetworkClient& s_sock = slot->c;
  const uint8_t unit = lo8(static_cast<uint32_t>(f.unit));
  const uint32_t cm = s_connMs.at(lane % kTcpLanes);
  bool fresh = false;   // socket vừa nối trong lần gọi này
  if (!s_sock.connected()) {
    s_sock.stop();
    if (!sockCanOpen()) { return MbErr::ConnectFailed; }
    wdtWhere("tcp: nối"); if (!s_sock.connect(slot->host.data(), slot->port, cm != 0U ? cm : kModbusTcpMs)) { return MbErr::ConnectFailed; }
    s_sock.setNoDelay(true); fresh = true; s_stConn.fetch_add(1U);
  }
  const uint16_t tid = ++s_tid;
  // Cả khung (MBAP + PDU) đi trong MỘT lần ghi: module RS485 → Ethernet (ZLAN / Waveshare) coi mỗi gói TCP là một lệnh, tách đôi là không trả lời.
  std::array<uint8_t, kMbFrameMax + 7> adu = {hi8(tid), lo8(tid), 0, 0, hi8(static_cast<uint32_t>(pdu.size() + 1)), lo8(static_cast<uint32_t>(pdu.size() + 1)), unit};
  if (pdu.size() > kMbFrameMax) { return MbErr::BadFrame; }
  std::copy(pdu.begin(), pdu.end(), adu.begin() + 7);
  for (size_t k = 0; k < kMbFrameMax && s_sock.available(); k++) { s_sock.read(); }   // bỏ byte cũ — có giới hạn (thiết bị gửi dồn dập)
  const uint32_t usPre = micros(); s_stPreUs.fetch_add(usPre - us0);
  wdtWhere("tcp: gửi"); size_t wr = s_sock.write(adu.data(), pdu.size() + 7);
  if (wr != pdu.size() + 7 && !fresh) {   // socket cũ đã bị phía thiết bị đóng (timeout rảnh của module RS485-Ethernet…): nối lại, gửi lại đúng một lần
    s_sock.stop();
    wdtWhere("tcp: nối"); if (!sockCanOpen() || !s_sock.connect(slot->host.data(), slot->port, cm != 0U ? cm : kModbusTcpMs)) { return MbErr::ConnectFailed; }
    s_sock.setNoDelay(true);
    wr = s_sock.write(adu.data(), pdu.size() + 7);
  }
  if (wr != pdu.size() + 7) { s_sock.stop(); return MbErr::TxFailed; }
  std::array<uint8_t, 7> rh{}; size_t got = 0; const uint32_t t0 = millis(); const uint32_t usW = micros(); s_stWrUs.fetch_add(usW - usPre); histAdd(s_hW, usW - usPre);
  while (got < rh.size() && millis() - t0 < kModbusTcpMs) { if (s_sock.available()) { rh[got++] = lo8(static_cast<uint32_t>(s_sock.read())); } else { delay(1); } }
  if (got < rh.size()) { s_sock.stop(); return MbErr::Timeout; }
  const uint32_t usH = micros(); s_stWaitUs.fetch_add(usH - usW); histAdd(s_hH, usH - usW);
  size_t len = static_cast<size_t>((static_cast<unsigned>(rh[4]) << 8) | rh[5]); len = len ? len - 1 : 0;
  // PDU ít nhất 2 byte (mã hàm + dữ liệu / mã lỗi): khung ngắn hơn trước đây làm đọc resp[0] chưa ghi
  if (len < 2 || len > resp.size() || ((rh[0] << 8) | rh[1]) != tid) { s_sock.stop(); return MbErr::BadFrame; }
  got = 0;
  while (got < len && millis() - t0 < kModbusTcpMs) { if (s_sock.available()) { resp[got++] = lo8(static_cast<uint32_t>(s_sock.read())); } else { delay(1); } }
  if (got < len) { s_sock.stop(); return MbErr::Timeout; }
  netTcpAlive();
  s_stBodyUs.fetch_add(micros() - usH);
  { const uint32_t us = micros() - us0; s_stN.fetch_add(1U); s_stTotUs.fetch_add(us); const uint32_t ms = us / 1000U; if (ms > s_stMaxMs.load()) { s_stMaxMs = ms; } }
  if (resp[0] & 0x80) { return exErr(resp[1]); }
  if (len < wantPdu) { return MbErr::ShortFrame; }
  return MbErr::Ok;
}

// ---------------------------------------------------------------- I/O trên board (Unit 0)
MbErr localRead(int addr, int count, Span<uint16_t> out) {   // I/O trên board đọc luôn được; count ≤ out.size() (mbRead đã kiểm)
  const uint8_t di = ioDi(); const uint8_t dout = ioDo();
  for (size_t i = 0; i < static_cast<size_t>(count); i++) {
    const int a = addr + static_cast<int>(i);
    if (a == 0) { out[i] = di;
    } else if (a == 1) { out[i] = dout;
    } else if (a >= 10 && a <= 17) { out[i] = (di >> (a - 10)) & 1;
    } else if (a >= 20 && a <= 27) { out[i] = (dout >> (a - 20)) & 1;
    } else if (a >= 30 && a <= 37) { out[i] = ioDiCount(a - 30) & 0xFFFF;                 // bộ đếm cạnh lên, 16 bit
    } else if (a >= 40 && a <= 55) { const uint32_t c = ioDiCount((a - 40) / 2); out[i] = ((a - 40) & 1) ? lo16(c) : lo16(c >> 16); }   // 32 bit, word cao trước
    else { out[i] = 0; }
  }
  return MbErr::Ok;
}

MbErr localWrite(int addr, Span<const uint16_t> w) {
  const IoLock io;   // đọc-sửa-ghi DO nguyên khối: hai nguồn ghi (cloud, API LAN, slave) không đè nhau
  uint8_t m = ioDo();
  for (size_t i = 0; i < w.size(); i++) {
    const int a = addr + static_cast<int>(i);
    if (a == 1) { m = lo8(w[i]);
    } else if (a >= 20 && a <= 27) { m = w[i] ? static_cast<uint8_t>(m | bit8(a - 20)) : static_cast<uint8_t>(m & inv8(bit8(a - 20)));
    } else if (a >= 30 && a <= 37) { ioDiCountSet(a - 30, w[i]);                           // ghi = đặt lại bộ đếm
    } else if (a >= 40 && a <= 55) { const int ch = (a - 40) / 2; const uint32_t c = ioDiCount(ch); ioDiCountSet(ch, ((a - 40) & 1) ? ((c & 0xFFFF0000u) | w[i]) : ((c & 0xFFFFu) | (static_cast<uint32_t>(w[i]) << 16))); }
    else { return MbErr::IllegalAddress; }   // DI chỉ đọc; ô khác không có
  }
  String why;
  switch (doRequestMask(m, why)) {
    case DoWhy::Ok: return MbErr::Ok;
    case DoWhy::SafeMode: logf("Từ chối BẬT DO: đang ở chế độ an toàn"); return MbErr::SafeMode;
    case DoWhy::TooFast: logf("Từ chối đổi DO quá nhanh (còn %u ms)", static_cast<unsigned>(ioDoWaitMs(m))); return MbErr::TooFast;   // bảo vệ tiếp điểm relay
    case DoWhy::Need: logf("Chương trình logic chặn lệnh: %s", why.c_str()); return MbErr::LogicNeed;
    case DoWhy::Interlock: logf("Chương trình logic chặn lệnh: %s", why.c_str()); return MbErr::LogicInterlock;
    case DoWhy::Unavailable:
    case DoWhy::Busy:
    default: return MbErr::DoUnavailable;
  }
}
}  // namespace

MbErr rs485Raw(int baud, const String& parity, Span<const uint8_t> tx, Span<uint8_t> rx, size_t& got, uint32_t waitMs) {
  got = 0;
  if (tx.empty() || rx.empty()) { return MbErr::BadFrame; }
  const BusLock b;
  if (modemEnabled()) { return MbErr::ModemOwnsBus; }
  { const UartLock u; uartStart(baud, parity == "Even" ? SERIAL_8E1 : parity == "Odd" ? SERIAL_8O1 : SERIAL_8N1, false); s_parity = ""; }
  MbErr e = MbErr::Ok;
  for (size_t k = 0; k < kMbFrameMax && Serial1.available(); k++) { Serial1.read(); }
  if (Serial1.write(tx.data(), tx.size()) != tx.size()) { e = MbErr::TxFailed; }
  else {
    Serial1.flush();
    const uint32_t t0 = millis(); uint32_t last = t0;
    while (millis() - t0 < waitMs && got < rx.size()) {
      if (Serial1.available()) { rx[got++] = lo8(static_cast<uint32_t>(Serial1.read())); last = millis(); continue; }
      if (got > 0 && millis() - last >= kDbgRtuIdleMs) { break; }   // dây đã im: hết khung trả lời
      delay(1);
    }
  }
  s_baud = 0;              // UART đang ở khung tạm: buộc đặt lại theo cấu hình
  modbusReconfigure();
  return e;
}

void modbusBegin() { modbusReconfigure(); }

void modbusReconfigure() {
  const int mbaud = modemBaud();   // đọc trước khi khoá (khoá của modem.cpp là khoá lá)
  const BusLock b; const Lock l; const UartLock u;
  if (modemEnabled()) {
    // đã ở chế độ modem: không đụng (task modem có thể đang dò tốc độ khác)
    if (!s_modemUart) { uartStart(mbaud, SERIAL_8N1, true); s_modemMode = SERIAL_8N1; s_parity = ""; logf("RS485: dành cho modem 4G, %d baud 8-N-1", mbaud); }
    return;
  }
  if (s_modemUart) { Serial1.end(); s_modemUart = false; s_baud = 0; s_parity = ""; }
  if (!g_cfg.rtu.has) { return; }
  const int baud = g_cfg.rtu.port > 0 ? g_cfg.rtu.port : kRtuDefaultBaud;
  if (baud == s_baud && g_cfg.rtu.parity == s_parity) { return; }
  const uint32_t mode = g_cfg.rtu.parity == "None" ? SERIAL_8N1 : g_cfg.rtu.parity == "Odd" ? SERIAL_8O1 : SERIAL_8E1;
  uartStart(baud, mode, false);
  s_parity = g_cfg.rtu.parity;
  logf("RS485: %d baud, parity %s", baud, s_parity.c_str());
}

namespace { volatile uint32_t s_uartErrors = 0; volatile int s_uartLast = 0; }
bool rs485ModemOpen(int baud, uint32_t mode) {
  const BusLock b; const UartLock u;
  if (!modemEnabled()) { return false; }
  if (!s_modemUart || baud != s_baud || mode != s_modemMode) { uartStart(baud, mode, true); s_modemMode = mode; s_parity = ""; }
#ifndef GW_SIM
  Serial1.setRxFIFOFull(kModemRxFifo);
  // Chạy trên uart_event_task (stack chỉ 2 KB): CHỈ ghi nhận, KHÔNG gọi logf — tràn stack đè heap, board crash ở task bất kỳ về sau.
  Serial1.onReceiveError([](hardwareSerial_error_t e) { s_uartLast = static_cast<int>(e); s_uartErrors = s_uartErrors + 1; });
#endif
  return true;
}

uint32_t rs485ModemErrors() { return s_uartErrors; }
int rs485ModemLastError() { return s_uartLast; }

size_t rs485ModemRead(Span<uint8_t> buf) {
  const UartLock u;
  if (buf.empty() || !s_modemUart || !modemEnabled()) { return 0; }
  size_t n = 0;
  while (n < buf.size() && Serial1.available()) { buf[n++] = lo8(static_cast<uint32_t>(Serial1.read())); }
  return n;
}

bool rs485ModemWrite(Span<const uint8_t> p) {
  const UartLock u;
  if (p.empty() || !s_modemUart || !modemEnabled()) { return false; }
  const bool ok = Serial1.write(p.data(), p.size()) == p.size();
  Serial1.flush();
  return ok;
}

const char* mbErrCode(MbErr e) {
  switch (e) {
    case MbErr::Ok: return "";
    case MbErr::Timeout: return "timeout";
    case MbErr::ShortFrame: return "short_frame";
    case MbErr::WrongUnit: return "wrong_unit";
    case MbErr::BadCrc: return "bad_crc";
    case MbErr::BadFrame: return "bad_frame";
    case MbErr::BadRange: return "bad_range";
    case MbErr::NoRtu: return "no_rtu_connection";
    case MbErr::NoTcp: return "no_tcp_connection";
    case MbErr::ConnectFailed: return "connect_failed";
    case MbErr::ModemOwnsBus: return "modem_owns_rs485";
    case MbErr::Unsupported: return "unsupported_protocol";
    case MbErr::IllegalFunction: return "illegal_function";
    case MbErr::IllegalAddress: return "illegal_address";
    case MbErr::IllegalValue: return "illegal_value";
    case MbErr::SlaveFailure: return "slave_failure";
    case MbErr::Exception: return "modbus_exception";
    case MbErr::TxFailed: return "tx_failed";
    case MbErr::SafeMode: return "safe_mode";
    case MbErr::TooFast: return "toggle_too_fast";
    case MbErr::LogicNeed: return "logic_need";
    case MbErr::LogicInterlock: return "logic_interlock";
    case MbErr::DoUnavailable: return "do_unavailable";
    default: return "modbus_error";
  }
}

void tcpConnectMs(uint8_t lane, uint32_t ms) { s_connMs.at(lane % kTcpLanes) = ms; }

void tcpLaneHeld(int lane) { t_laneHeld = lane; }

uint8_t tcpLaneOf(const Field& f) {
  const Lock l;
  for (size_t i = 0; i < s_laneN; i++) {
    const LaneEnt& e = s_laneTab[i];
    if (e.port == f.port && e.host == f.host) { return e.lane; }
  }
  return 0;
}

void tcpLaneSet(const std::vector<std::pair<Field, uint8_t>>& hosts) {
  const Lock l;
  s_laneN = 0;
  for (const auto& h : hosts) {
    if (s_laneN >= s_laneTab.size()) { break; }
    LaneEnt& e = s_laneTab[s_laneN++]; e.host = h.first.host; e.port = h.first.port; e.lane = h.second;
  }
}

MbErr mbRead(const Field& f, int addr, int count, Span<uint16_t> out) {
  if (count < 1 || count > 125 || static_cast<size_t>(count) > out.size()) { return MbErr::BadRange; }
  if (f.localIo()) { return localRead(addr, count, out); }
  const size_t words = static_cast<size_t>(count);
  const std::array<uint8_t, 5> pdu = {static_cast<uint8_t>(f.fc == 4 ? 4 : 3), hi8(static_cast<uint32_t>(addr)), lo8(static_cast<uint32_t>(addr)), hi8(static_cast<uint32_t>(count)), lo8(static_cast<uint32_t>(count))};
  std::array<uint8_t, kMbFrameMax> resp{};
  if (f.proto == Proto::ModbusRtu) {
    std::array<uint8_t, 6> req = {lo8(static_cast<uint32_t>(f.unit))}; std::copy(pdu.begin(), pdu.end(), req.begin() + 1);
    const MbErr e = rtuTransact(req, resp, 5u + words * 2u);
    if (e != MbErr::Ok) { return e; }
    for (size_t i = 0; i < words; i++) { out[i] = static_cast<uint16_t>((resp[3 + i * 2] << 8) | resp[4 + i * 2]); }
    return MbErr::Ok;
  }
  if (f.proto == Proto::ModbusTcp) {
    const MbErr e = tcpTransact(f, pdu, resp, 2u + words * 2u);
    if (e != MbErr::Ok) { return e; }
    for (size_t i = 0; i < words; i++) { out[i] = static_cast<uint16_t>((resp[2 + i * 2] << 8) | resp[3 + i * 2]); }
    return MbErr::Ok;
  }
  return MbErr::Unsupported;
}

MbErr mbWrite(const Field& f, int addr, Span<const uint16_t> w) {
  const size_t count = w.size();
  if (count < 1 || count > 123) { return MbErr::BadRange; }   // FC16 tối đa 123 thanh ghi (6 + 246 byte ≤ pdu)
  if (f.localIo()) { return localWrite(addr, w); }
  std::array<uint8_t, kMbFrameMax> pdu{}; size_t n = 0;
  if (count == 1 && f.wfc != 16) { pdu[0] = 6; pdu[1] = hi8(static_cast<uint32_t>(addr)); pdu[2] = lo8(static_cast<uint32_t>(addr)); pdu[3] = hi8(w[0]); pdu[4] = lo8(w[0]); n = 5; }
  else {
    pdu[0] = 16; pdu[1] = hi8(static_cast<uint32_t>(addr)); pdu[2] = lo8(static_cast<uint32_t>(addr)); pdu[3] = hi8(static_cast<uint32_t>(count)); pdu[4] = lo8(static_cast<uint32_t>(count)); pdu[5] = lo8(static_cast<uint32_t>(count * 2)); n = 6;
    for (const uint16_t v : w) { pdu[n++] = hi8(v); pdu[n++] = lo8(v); }
  }
  std::array<uint8_t, kMbFrameMax> resp{};
  if (f.proto == Proto::ModbusRtu) {
    std::array<uint8_t, kMbFrameMax + 2> req{}; req[0] = lo8(static_cast<uint32_t>(f.unit));
    std::copy(pdu.begin(), pdu.begin() + static_cast<std::ptrdiff_t>(n), req.begin() + 1);   // n ≤ 6 + 2·123 = 252 < kMbFrameMax (count đã kiểm)
    return rtuTransact(Span<const uint8_t>(req.data(), n + 1), resp, 8);
  }
  if (f.proto == Proto::ModbusTcp) { return tcpTransact(f, Span<const uint8_t>(pdu.data(), n), resp, 5); }
  return MbErr::Unsupported;
}
