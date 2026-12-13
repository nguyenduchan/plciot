// Chế độ GATEWAY của board: lease + Modbus TCP slave.
//   Độc lập (mặc định): board tự đọc thiết bị + đẩy MQTTS lên cloud.
//   Gateway: một PC admin giữ LEASE (POST /api/lease qua HTTPS đã xác thực, gia hạn bằng nhịp tim) → board tạm dừng MQTTS và mở Modbus TCP slave
//   (cổng MBS_PORT) CHỈ cho IP của PC đó. Mất nhịp tim quá hạn → đóng slave, MQTTS nối lại — tự về độc lập, không ai phải can thiệp.
// Bản đồ Modbus TCP:
//   Unit 0 : I/O của board. Thanh ghi giữ/nhập (FC03/04, ghi FC06/16): D0 DI gộp · D1 DO gộp · D10..17 DI · D20..27 DO · D30.. bộ đếm (xem modbus.cpp).
//            Coil (FC01 đọc, FC05 ghi): coil n = DO(n+1), n = 0..7.  Discrete input (FC02): n = DI(n+1), n = 0..7.
//   Unit n ≠ 0 : CẦU sang RS485 — board VẪN LÀ MASTER RS485, chuyển FC03/04/06/16 tới slave Unit n (bus có khoá, không đụng vòng đọc).
#include "gw.h"
#include "consts.h"
#include <NetworkServer.h>
#include <NetworkClient.h>
#include <ETH.h>

namespace {
/// Ghi từ PC giữ lease: unit 0 (I/O trên board, đổi trạng thái DO) → chạy trên MAIN qua hàng đợi tác vụ (lần lượt với lệnh webapp, logic…);
/// unit ≠ 0 (cầu sang RS485) → giao dịch chờ thiết bị ở thread này.
MbErr slaveWrite(const Field& f, int a, Span<const uint16_t> w, int unit) {
  if (unit == 0) {
    MbErr r = MbErr::DoUnavailable;
    if (!actRun("Modbus TCP slave: ghi I/O", [&] { r = mbWrite(f, a, w); })) { return MbErr::DoUnavailable; }   // main bận → Slave Device Failure
    return r;
  }
  const BusLockFor b(f.localIo(), f.proto == Proto::ModbusTcp, tcpLaneOf(f));
  return mbWrite(f, a, w);
}
NetworkServer s_srv(MBS_PORT);
bool s_started = false, s_wasActive = false;
uint32_t s_until = 0; bool s_has = false; IPAddress s_holder;
NetworkClient s_cli;
uint8_t s_buf[300]; size_t s_n = 0; uint32_t s_lastRx = 0;

uint8_t exCode(MbErr e) {
  switch (e) {
    case MbErr::IllegalAddress: return 2;
    case MbErr::IllegalValue: case MbErr::BadRange: return 3;
    case MbErr::Timeout: case MbErr::ShortFrame: case MbErr::BadCrc: case MbErr::WrongUnit: case MbErr::BadFrame: case MbErr::ConnectFailed:
      return 0x0B;   // thiết bị sau board không trả lời
    case MbErr::NoRtu: return 0x0A;
    case MbErr::TooFast: return 6;   // Slave Device Busy: DO vừa đổi trạng thái, chưa đủ thời gian tối thiểu
    case MbErr::SafeMode:            // Slave Device Failure: board đang ở chế độ an toàn (khởi động lại liên tục)
    default: return 4;
  }
}

Field target(uint8_t unit) { Field f; f.proto = Proto::ModbusRtu; f.unit = unit; return f; }   // unit 0 → I/O board (localIo), còn lại ra RS485

/// Xử lý một PDU; trả độ dài PDU trả lời (đã gồm mã hàm). Lỗi → PDU ngoại lệ.
size_t handle(uint8_t unit, const uint8_t* q, size_t qn, uint8_t* r) {
  const auto fail = [&](uint8_t code) { r[0] = q[0] | 0x80; r[1] = code; return static_cast<size_t>(2); };
  const uint8_t fc = q[0];
  const Field f = target(unit);
  MbErr e = MbErr::Ok;
  if (fc == 3 || fc == 4) {
    if (qn < 5) { return fail(3); }
    const int a = (q[1] << 8) | q[2]; const int c = (q[3] << 8) | q[4];
    if (c < 1 || c > 125) { return fail(3); }
    std::array<uint16_t, 125> w{};
    { const BusLockFor b(unit == 0, f.proto == Proto::ModbusTcp, tcpLaneOf(f)); e = mbRead(f, a, c, w); }
    if (e != MbErr::Ok) { return fail(exCode(e)); }
    r[0] = fc; r[1] = lo8(static_cast<uint32_t>(c * 2));
    for (int i = 0; i < c; i++) { r[2 + i * 2] = hi8(idx(w, i)); r[3 + i * 2] = lo8(idx(w, i)); }
    return 2u + static_cast<size_t>(c) * 2u;
  }
  if (fc == 6) {
    if (qn < 5) { return fail(3); }
    if (g_locked) { return fail(4); }
    const int a = (q[1] << 8) | q[2]; const uint16_t v = (q[3] << 8) | q[4];
    e = slaveWrite(f, a, Span<const uint16_t>(&v, 1), unit);
    if (e != MbErr::Ok) { return fail(exCode(e)); }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    memcpy(r, q, 5); logf("Modbus TCP: ghi Unit %d D%d = %u", unit, a, v); return 5;
  }
  if (fc == 16) {
    if (qn < 6) { return fail(3); }
    const int a = (q[1] << 8) | q[2]; const int c = (q[3] << 8) | q[4];
    if (c < 1 || c > 123 || q[5] != c * 2 || qn < 6u + static_cast<size_t>(c) * 2u) { return fail(3); }
    if (g_locked) { return fail(4); }
    std::array<uint16_t, 123> w{}; for (int i = 0; i < c; i++) { idx(w, i) = static_cast<uint16_t>((q[6 + i * 2] << 8) | q[7 + i * 2]); }
    e = slaveWrite(f, a, Span<const uint16_t>(w.data(), static_cast<size_t>(c)), unit);
    if (e != MbErr::Ok) { return fail(exCode(e)); }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    memcpy(r, q, 5); logf("Modbus TCP: ghi Unit %d D%d..%d", unit, a, a + c - 1); return 5;
  }
  // coil / discrete input: chỉ I/O của board (Unit 0)
  if (fc == 1 || fc == 2 || fc == 5) {
    if (unit != 0) { return fail(1); }
    if (qn < 5) { return fail(3); }
    const int a = (q[1] << 8) | q[2];
    if (fc == 5) {
      if (g_locked) { return fail(4); }
      const uint16_t raw = (q[3] << 8) | q[4];
      if (raw != 0xFF00 && raw != 0x0000) { return fail(3); }
      if (a < 0 || a > 7) { return fail(2); }
      const uint16_t v = raw ? 1 : 0;
      e = slaveWrite(f, 20 + a, Span<const uint16_t>(&v, 1), unit);
      if (e != MbErr::Ok) { return fail(exCode(e)); }
      // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
      memcpy(r, q, 5); logf("Modbus TCP: coil DO%d = %u", a + 1, v); return 5;
    }
    const int c = (q[3] << 8) | q[4];
    if (c < 1 || c > 8) { return fail(3); }
    if (a < 0 || a + c > 8) { return fail(2); }
    std::array<uint16_t, 1> w{};
    e = mbRead(f, fc == 1 ? 1 : 0, 1, w);   // nhánh này chỉ cho unit 0 (I/O board): không qua bus RS485 — D1 = DO gộp, D0 = DI gộp
    if (e != MbErr::Ok) { return fail(exCode(e)); }
    r[0] = fc; r[1] = 1; r[2] = lo8((static_cast<uint32_t>(w[0]) >> a) & ((1u << c) - 1u));
    return 3;
  }
  return fail(1);
}

void serve() {
  while (s_cli && s_cli.available() && s_n < sizeof s_buf) { s_buf[s_n++] = lo8(static_cast<uint32_t>(s_cli.read())); s_lastRx = millis(); }
  while (s_n >= 7) {
    const size_t len = (s_buf[4] << 8) | s_buf[5];
    if (s_buf[2] || s_buf[3] || len < 2 || len > 254) { s_cli.stop(); s_n = 0; return; }   // không phải Modbus TCP
    const size_t total = 6 + len;
    if (s_n < total) { break; }
    uint8_t resp[270], pdu[260];
    size_t pn = handle(s_buf[6], s_buf + 7, len - 1, pdu);
    resp[0] = s_buf[0]; resp[1] = s_buf[1]; resp[2] = 0; resp[3] = 0; resp[4] = hi8(static_cast<uint32_t>(pn + 1)); resp[5] = lo8(static_cast<uint32_t>(pn + 1)); resp[6] = s_buf[6];
    if (pn > sizeof pdu) { pn = 0; }   // handle() không bao giờ trả quá pdu — chặn phòng hờ
    memcpy(resp + 7, pdu, pn);   // flawfinder: ignore — pn ≤ sizeof pdu (260) < sizeof resp − 7
    s_cli.write(resp, 7 + pn);
    memmove(s_buf, s_buf + total, s_n - total); s_n -= total;
  }
  if (s_cli && millis() - s_lastRx > kSlaveIdleMs) { s_cli.stop(); s_n = 0; }
}
}  // namespace

bool leaseActive() { return s_has && static_cast<int32_t>(s_until - millis()) > 0; }
IPAddress leaseHolder() { return s_holder; }
uint32_t leaseRemainingMs() { return leaseActive() ? s_until - millis() : 0; }

void leaseSet(const IPAddress& ip, uint32_t ttlMs) {
  if (g_locked) { return;   // thiết bị bị khoá (báo mất): không nhận lease
  }
  if (!leaseActive()) { logf("Chế độ GATEWAY: PC %s giữ lease — dừng MQTTS, mở Modbus TCP slave cổng %d", ip.toString().c_str(), MBS_PORT); }
  s_holder = ip; s_until = millis() + ttlMs; s_has = true;
}

void leaseRelease() { s_has = false; }

bool slaveLoop() {
  if (!s_started) {
    if (!netUp()) { return false; }
    s_srv.begin(); s_started = true;
    logf("Modbus TCP slave: cổng %d (chỉ nhận PC đang giữ lease)", MBS_PORT);
  }
  const bool act = leaseActive() && !g_locked;
  if (s_wasActive && !act) { logf("Hết lease — về chế độ ĐỘC LẬP (MQTTS nối lại)"); s_cli.stop(); s_n = 0; s_has = false; }
  s_wasActive = act;
  NetworkClient c = s_srv.accept();
  if (c) {
    if (act && c.remoteIP() == s_holder) { s_cli.stop(); s_cli = std::move(c); s_cli.setNoDelay(true); s_n = 0; s_lastRx = millis(); }
    else { c.stop();   // không phải PC giữ lease (hoặc đang độc lập): từ chối ngay
    }
  }
  if (s_cli) { if (!act) { s_cli.stop(); s_n = 0; } else { serve(); } }
  return s_cli && act;   // PC giữ lease đang nối: trả lời nhanh (không ngủ lâu)
}
