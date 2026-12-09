// Modbus master: RTU qua RS485 trên board (UART1, RTS đảo hướng tự động) và TCP qua Ethernet.
// FC03 (đọc holding; FC04 input register khi Params.fc = 4) + FC06 (ghi 1 word; FC16 khi Params.wfc = 16) / FC16 (ghi nhiều word).
// Unit ID 0 trên Modbus RTU = I/O của chính board (xem gw.h), không ra bus.
#include "gw.h"
#include <array>
#include <algorithm>
#include "consts.h"
#include <NetworkClient.h>
#include <driver/uart.h>

namespace {
NetworkClient s_tcp;
String s_tcpHost; int s_tcpPort = 0;
uint16_t s_tid = 0;
int s_baud = 0; String s_parity;
uint32_t s_modemMode = 0;     // khung UART đang đặt cho modem (task modem dò cả parity khi modem lạ)
bool s_modemUart = false;      // UART đang đặt cho modem 4G (đổi dưới BusLock + s_uartMx)
SemaphoreHandle_t s_uartMx = xSemaphoreCreateRecursiveMutex();   // khoá LÁ cho Serial1 khi modem dùng: đọc tin không phải chờ BusLock (Modbus TCP chậm)
struct UartLock {
  UartLock() { xSemaphoreTakeRecursive(s_uartMx, portMAX_DELAY); }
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

uint16_t crc16(const uint8_t* p, size_t n) {
  uint16_t c = 0xFFFF;
  while (n--) { c ^= *p++; for (int i = 0; i < 8; i++) { c = (c & 1) ? (c >> 1) ^ 0xA001 : c >> 1; } }
  return c;
}

const char* exName(uint8_t e) {
  switch (e) { case 1: return "illegal_function"; case 2: return "illegal_address"; case 3: return "illegal_value"; case 4: return "slave_failure"; default: return "modbus_exception"; }
}

// ---------------------------------------------------------------- RTU
bool rtuTransact(const uint8_t* req, size_t n, uint8_t* resp, size_t want, String& err) {
  if (modemEnabled()) { err = "modem_owns_rs485"; return false; }   // đọc thử / cầu Modbus TCP slave: không được ghi gì ra dây của modem
  bool has = false; { const Lock l; has = g_cfg.rtu.has; }   // main có thể đang thay g_cfg: đọc dưới khoá (thứ tự BusLock → Lock)
  if (!has) { err = "no_rtu_connection"; return false; }
  uint8_t frame[260];
  if (req == nullptr || resp == nullptr || n + 2 > sizeof frame) { err = "bad_frame"; return false; }   // khung + CRC phải vừa bộ đệm
  memcpy(frame, req, n);   // flawfinder: ignore — n + 2 ≤ sizeof frame đã kiểm ngay trên
  const uint16_t c = crc16(frame, n); frame[n] = lo8(c); frame[n + 1] = hi8(c);
  while (Serial1.available()) { Serial1.read(); }
  Serial1.write(frame, n + 2); Serial1.flush();
  // chờ đủ khung trả lời (hoặc khung lỗi 5 byte); thời gian chờ theo baud
  const uint32_t t0 = millis(); const uint32_t timeout = kModbusRtuBaseMs + static_cast<uint32_t>(want * 11000UL / static_cast<size_t>(max(1200, s_baud)));
  size_t got = 0;
  while (millis() - t0 < timeout) {
    while (Serial1.available() && got < want) { resp[got++] = lo8(static_cast<uint32_t>(Serial1.read())); }
    if (got >= 5 && (resp[1] & 0x80)) { want = 5; }
    if (got >= want) { break; }
    delay(1);
  }
  if (got < want) { err = got == 0 ? "timeout" : "short_frame"; return false; }
  if (resp[0] != req[0]) { err = "wrong_unit"; return false; }
  const uint16_t rc = crc16(resp, want - 2);
  if (resp[want - 2] != (rc & 0xFF) || resp[want - 1] != (rc >> 8)) { err = "bad_crc"; return false; }
  if (resp[1] & 0x80) { err = exName(resp[2]); return false; }
  return true;
}

// ---------------------------------------------------------------- TCP
bool tcpTransact(uint8_t unit, const uint8_t* pdu, size_t n, uint8_t* resp, size_t wantPdu, String& err) {
  bool has = false; String host; int port = 0;
  { const Lock l; has = g_cfg.tcp.has; host = g_cfg.tcp.host; port = g_cfg.tcp.port; }   // bản sao dưới khoá (main có thể đang thay g_cfg)
  if (!has) { err = "no_tcp_connection"; return false; }
  if (s_tcpHost != host || s_tcpPort != port) { s_tcp.stop(); s_tcpHost = host; s_tcpPort = port; }
  if (!s_tcp.connected()) {
    s_tcp.stop();
    if (!s_tcp.connect(s_tcpHost.c_str(), static_cast<uint16_t>(s_tcpPort), kModbusTcpMs)) { err = "connect_failed"; return false; }
    s_tcp.setNoDelay(true);
  }
  uint8_t hdr[7]; const uint16_t tid = ++s_tid;
  hdr[0] = hi8(tid); hdr[1] = lo8(tid); hdr[2] = 0; hdr[3] = 0; hdr[4] = hi8(static_cast<uint32_t>(n + 1)); hdr[5] = lo8(static_cast<uint32_t>(n + 1)); hdr[6] = unit;
  while (s_tcp.available()) { s_tcp.read(); }
  s_tcp.write(hdr, 7); s_tcp.write(pdu, n);
  uint8_t rh[7]; size_t got = 0; const uint32_t t0 = millis();
  while (got < 7 && millis() - t0 < kModbusTcpMs) { if (s_tcp.available()) { rh[got++] = lo8(static_cast<uint32_t>(s_tcp.read())); } else { delay(1); } }
  if (got < 7) { s_tcp.stop(); err = "timeout"; return false; }
  size_t len = static_cast<size_t>((static_cast<unsigned>(rh[4]) << 8) | rh[5]); len = len ? len - 1 : 0;
  if (len > 256 || ((rh[0] << 8) | rh[1]) != tid) { s_tcp.stop(); err = "bad_frame"; return false; }
  got = 0;
  while (got < len && millis() - t0 < kModbusTcpMs) { if (s_tcp.available()) { resp[got++] = lo8(static_cast<uint32_t>(s_tcp.read())); } else { delay(1); } }
  if (got < len) { s_tcp.stop(); err = "timeout"; return false; }
  if (resp[0] & 0x80) { err = exName(resp[1]); return false; }
  if (len < wantPdu) { err = "short_frame"; return false; }
  return true;
}

// ---------------------------------------------------------------- I/O trên board (Unit 0)
bool localRead(int addr, int count, uint16_t* out, String& /*err: I/O trên board đọc luôn được*/) {
  const uint8_t di = ioDi(); const uint8_t dout = ioDo();
  for (int i = 0; i < count; i++) {
    const int a = addr + i;
    if (a == 0) { out[i] = di;
    } else if (a == 1) { out[i] = dout;
    } else if (a >= 10 && a <= 17) { out[i] = (di >> (a - 10)) & 1;
    } else if (a >= 20 && a <= 27) { out[i] = (dout >> (a - 20)) & 1;
    } else if (a >= 30 && a <= 37) { out[i] = ioDiCount(a - 30) & 0xFFFF;                 // bộ đếm cạnh lên, 16 bit
    } else if (a >= 40 && a <= 55) { const uint32_t c = ioDiCount((a - 40) / 2); out[i] = ((a - 40) & 1) ? lo16(c) : lo16(c >> 16); }   // 32 bit, word cao trước
    else { out[i] = 0; }
  }
  return true;
}

bool localWrite(int addr, const uint16_t* w, int count, String& err) {
  const IoLock io;   // đọc-sửa-ghi DO nguyên khối: hai nguồn ghi (cloud, API LAN, slave) không đè nhau
  uint8_t m = ioDo();
  for (int i = 0; i < count; i++) {
    const int a = addr + i;
    if (a == 1) { m = lo8(w[i]);
    } else if (a >= 20 && a <= 27) { m = w[i] ? static_cast<uint8_t>(m | bit8(a - 20)) : static_cast<uint8_t>(m & inv8(bit8(a - 20)));
    } else if (a >= 30 && a <= 37) { ioDiCountSet(a - 30, w[i]);                           // ghi = đặt lại bộ đếm
    } else if (a >= 40 && a <= 55) { const int ch = (a - 40) / 2; const uint32_t c = ioDiCount(ch); ioDiCountSet(ch, ((a - 40) & 1) ? ((c & 0xFFFF0000u) | w[i]) : ((c & 0xFFFFu) | (static_cast<uint32_t>(w[i]) << 16))); }
    else { err = "illegal_address"; return false; }   // DI chỉ đọc; ô khác không có
  }
  String why;
  switch (doRequestMask(m, why)) {
    case DoWhy::Ok: return true;
    case DoWhy::SafeMode: err = "safe_mode"; logf("Từ chối BẬT DO: đang ở chế độ an toàn"); break;
    case DoWhy::TooFast: err = "toggle_too_fast"; logf("Từ chối đổi DO quá nhanh (còn %u ms)", static_cast<unsigned>(ioDoWaitMs(m))); break;   // bảo vệ tiếp điểm relay
    case DoWhy::Need: err = "logic_need"; logf("Chương trình logic chặn lệnh: %s", why.c_str()); break;
    case DoWhy::Interlock: err = "logic_interlock"; logf("Chương trình logic chặn lệnh: %s", why.c_str()); break;
    case DoWhy::Unavailable:
    case DoWhy::Busy:
    default: err = "do_unavailable"; break;
  }
  return false;
}
}  // namespace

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

size_t rs485ModemRead(uint8_t* buf, size_t max) {
  const UartLock u;
  if (buf == nullptr || !s_modemUart || !modemEnabled()) { return 0; }
  size_t n = 0;
  while (n < max && Serial1.available()) { buf[n++] = lo8(static_cast<uint32_t>(Serial1.read())); }
  return n;
}

bool rs485ModemWrite(const uint8_t* p, size_t n) {
  const UartLock u;
  if (p == nullptr || !s_modemUart || !modemEnabled()) { return false; }
  const bool ok = Serial1.write(p, n) == n;
  Serial1.flush();
  return ok;
}

bool mbRead(const Field& f, int addr, int count, uint16_t* out, String& err) {
  if (count < 1 || count > 125) { err = "bad_range"; return false; }
  if (f.localIo()) { return localRead(addr, count, out, err); }
  const std::array<uint8_t, 5> pdu = {static_cast<uint8_t>(f.fc == 4 ? 4 : 3), hi8(static_cast<uint32_t>(addr)), lo8(static_cast<uint32_t>(addr)), hi8(static_cast<uint32_t>(count)), lo8(static_cast<uint32_t>(count))};
  uint8_t resp[260];
  if (f.proto == Proto::ModbusRtu) {
    std::array<uint8_t, 6> req = {lo8(static_cast<uint32_t>(f.unit))}; std::copy(pdu.begin(), pdu.end(), req.begin() + 1);
    if (!rtuTransact(req.data(), req.size(), resp, 5u + static_cast<size_t>(count) * 2u, err)) { return false; }
    for (int i = 0; i < count; i++) { out[i] = (resp[3 + i * 2] << 8) | resp[4 + i * 2]; }
    return true;
  }
  if (f.proto == Proto::ModbusTcp) {
    if (!tcpTransact(lo8(static_cast<uint32_t>(f.unit)), pdu.data(), pdu.size(), resp, 2u + static_cast<size_t>(count) * 2u, err)) { return false; }
    for (int i = 0; i < count; i++) { out[i] = (resp[2 + i * 2] << 8) | resp[3 + i * 2]; }
    return true;
  }
  err = "unsupported_protocol";
  return false;
}

bool mbWrite(const Field& f, int addr, const uint16_t* w, int count, String& err) {
  if (w == nullptr || count < 1 || count > 123) { err = "bad_range"; return false; }   // FC16 tối đa 123 thanh ghi (6 + 246 byte ≤ pdu)
  if (f.localIo()) { return localWrite(addr, w, count, err); }
  uint8_t pdu[260]; size_t n = 0;
  if (count == 1 && f.wfc != 16) { pdu[0] = 6; pdu[1] = hi8(static_cast<uint32_t>(addr)); pdu[2] = lo8(static_cast<uint32_t>(addr)); pdu[3] = hi8(w[0]); pdu[4] = lo8(w[0]); n = 5; }
  else {
    pdu[0] = 16; pdu[1] = hi8(static_cast<uint32_t>(addr)); pdu[2] = lo8(static_cast<uint32_t>(addr)); pdu[3] = hi8(static_cast<uint32_t>(count)); pdu[4] = lo8(static_cast<uint32_t>(count)); pdu[5] = lo8(static_cast<uint32_t>(count * 2)); n = 6;
    for (int i = 0; i < count; i++) { pdu[n++] = hi8(w[i]); pdu[n++] = lo8(w[i]); }
  }
  uint8_t resp[260];
  if (f.proto == Proto::ModbusRtu) {
    uint8_t req[262] = {static_cast<uint8_t>(f.unit)}; memcpy(req + 1, pdu, n);   // flawfinder: ignore — n ≤ 6 + 2·123 = 252 < sizeof req (count đã kiểm)
    return rtuTransact(req, n + 1, resp, 8, err);
  }
  if (f.proto == Proto::ModbusTcp) { return tcpTransact(lo8(static_cast<uint32_t>(f.unit)), pdu, n, resp, 5, err); }
  err = "unsupported_protocol";
  return false;
}
