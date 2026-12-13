// MQTT qua WebSocket (wss://) — xem ws.h. RFC 6455: client PHẢI mask mọi frame gửi đi; server KHÔNG được mask (mask = lỗi giao thức).
#include "gw.h"
#include "ws.h"
#include <esp_random.h>
#include <mbedtls/base64.h>
#include <mbedtls/sha1.h>
#include <cstring>

namespace {
constexpr uint8_t kOpCont = 0x0U, kOpText = 0x1U, kOpBin = 0x2U, kOpClose = 0x8U, kOpPing = 0x9U, kOpPong = 0xAU;
constexpr size_t kMaxHeaderBytes = 4096;   // phản hồi bắt tay dài hơn = không phải broker của hệ thống
constexpr const char* kWsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

String b64(const uint8_t* p, size_t n) {
  uint8_t out[64] = {};
  size_t olen = 0;
  if (mbedtls_base64_encode(out, sizeof out - 1U, &olen, p, n) != 0) { return String(); }
  out[olen] = 0U;
  return String(reinterpret_cast<const char*>(out));
}

/// Sec-WebSocket-Accept mong đợi = base64(SHA-1(key + GUID)).
String acceptOf(const String& key) {
  const String s = key + kWsGuid;
  uint8_t h[20] = {};
  if (mbedtls_sha1(reinterpret_cast<const uint8_t*>(s.c_str()), s.length(), h) != 0) { return String(); }
  return b64(h, sizeof h);
}

bool isControl(uint8_t op) { return op >= kOpClose; }
}  // namespace

bool WsClient::readLine(String& line, uint32_t deadline) {
  line = "";
  while (static_cast<int32_t>(deadline - millis()) > 0) {
    if (tls_->available() <= 0) {
      if (tls_->connected() == 0U) { return false; }
      delay(5);
      continue;
    }
    const int c = tls_->read();
    if (c < 0) { continue; }
    if (c == '\n') { return true; }
    if (c != '\r') { line += static_cast<char>(c); }
    if (line.length() > kMaxHeaderBytes) { return false; }
  }
  return false;
}

// flawfinder: ignore — open() là bắt tay WebSocket qua TLS, không mở tệp
bool WsClient::open(const String& host, uint16_t port, const String& path, int32_t timeoutMs, String& err, uint16_t viaPort) {
  stop();
  tls_ = wsTls_; raw_ = false; rejectStatus_ = 0; retryAfter_ = 0;
  int ok = 0;
  if (viaPort != 0U) {
    tls_->setTimeout(static_cast<uint32_t>(timeoutMs));   // overload dưới đây không nhận hạn chờ (mặc định 30 s > watchdog)
    ok = tls_->connect(IPAddress(127, 0, 0, 1), viaPort, host.c_str(), nullptr, nullptr, nullptr);
  } else {
    ok = tls_->connect(host.c_str(), port, timeoutMs);
  }
  if (ok == 0) { err = "không nối được TLS (mạng / chứng chỉ / tên miền)"; return false; }
  uint8_t nonce[16] = {};
  esp_fill_random(nonce, sizeof nonce);
  const String key = b64(nonce, sizeof nonce);
  String req = "GET " + (path.length() ? path : String("/")) + " HTTP/1.1\r\nHost: " + host;
  if (port != 443U) { req += ":" + String(port); }
  req += "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key +
         "\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\nUser-Agent: plciot-gw/" FW_VERSION "\r\n\r\n";
  if (tls_->write(reinterpret_cast<const uint8_t*>(req.c_str()), req.length()) != req.length()) { err = "gửi yêu cầu WebSocket lỗi"; tls_->stop(); return false; }
  const uint32_t deadline = millis() + static_cast<uint32_t>(timeoutMs);
  String line;
  if (!readLine(line, deadline)) { err = "server không trả lời bắt tay WebSocket"; tls_->stop(); return false; }
  if (!line.startsWith("HTTP/1.1 101")) {
    err = "server từ chối WebSocket: " + line;
    rejectStatus_ = static_cast<int>(strRange(line, 9, 12).toInt());
    String h;
    for (int i = 0; i < kRejectHeaderLines && readLine(h, deadline) && h.length() > 0U; i++) {
      h.toLowerCase();
      if (h.startsWith("retry-after:")) { retryAfter_ = static_cast<uint32_t>(strFrom(h, 12).toInt()); }
    }
    tls_->stop(); return false;
  }
  const String want = acceptOf(key);
  bool acceptOk = false;
  size_t total = 0;
  for (;;) {
    if (!readLine(line, deadline)) { err = "phản hồi bắt tay WebSocket bị cắt"; tls_->stop(); return false; }
    total += line.length();
    if (total > kMaxHeaderBytes) { err = "phản hồi bắt tay WebSocket quá dài"; tls_->stop(); return false; }
    if (!line.length()) { break; }   // dòng trống: hết header
    const int colon = line.indexOf(':');
    if (colon <= 0) { continue; }
    String name = strRange(line, 0, colon); name.toLowerCase();
    String val = strFrom(line, colon + 1); val.trim();
    if (name == "sec-websocket-accept") { acceptOk = want.length() > 0U && val == want; }
  }
  if (!acceptOk) { err = "Sec-WebSocket-Accept sai"; tls_->stop(); return false; }
  open_ = true;
  resetRx();
  return true;
}

void WsClient::resetRx() {
  whyCode_ = ""; whyText_ = ""; rxAt_ = millis(); txAt_ = rxAt_;
  hdrLen_ = 0; hdrNeed_ = 2; left_ = 0; op_ = 0; inFrame_ = false; ctlLen_ = 0; rxLen_ = 0; rxPos_ = 0;
  mqPos_ = 0; mqLeft_ = 0; mqShift_ = 0; ackN_ = 0;
}

// flawfinder: ignore — openDirect() là bắt tay TLS, không mở tệp
bool WsClient::openDirect(NetworkClientSecure& tls, const String& host, const String& pins, int32_t timeoutMs, String& err, uint16_t viaPort, const IPAddress& ip, uint16_t port) {
  stop();
  tls_ = &tls; raw_ = true;
  tls_->setInsecure();   // chứng chỉ tự ký: không có CA — kiểm bằng dấu vân tay ngay dưới
  tls_->setTimeout(static_cast<uint32_t>(timeoutMs));
  const bool via = viaPort != 0U;   // 4G: qua cầu modem 127.0.0.1:viaPort · Wi-Fi / dây: thẳng tới ip:port của VPS
  if (tls_->connect(via ? IPAddress(127, 0, 0, 1) : ip, via ? viaPort : port, host.c_str(), nullptr, nullptr, nullptr) == 0) { err = "không nối được TLS tới VPS"; return false; }
  bool pinned = false;
  for (int from = 0; from < static_cast<int>(pins.length()) && !pinned;) {
    int comma = pins.indexOf(',', static_cast<unsigned>(from));
    if (comma < 0) { comma = static_cast<int>(pins.length()); }
    const String one = strRange(pins, from, comma);
    pinned = one.length() == 64U && tls_->verify(one.c_str(), nullptr);
    from = comma + 1;
  }
  if (!pinned) { err = "chứng chỉ VPS KHÔNG khớp dấu vân tay đã ghim"; tls_->stop(); return false; }
  open_ = true;
  resetRx();
  return true;
}

bool WsClient::sendFrame(uint8_t opcode, const uint8_t* p, size_t n) {
  if (raw_) {   // đường thẳng: byte MQTT đi nguyên; khung điều khiển WebSocket không tồn tại
    if (opcode != kOpBin) { return true; }
    if (tls_->write(p, n) != n) { noteWhy("tx", "gửi lỗi (socket đóng / hết hạn chờ)"); open_ = false; return false; }
    txAt_ = millis();
    modemUpNote();
    return true;
  }
  uint8_t mask[4] = {};
  esp_fill_random(mask, sizeof mask);
  size_t k = 0;
  tx_[k++] = static_cast<uint8_t>(0x80U | opcode);   // FIN + opcode
  if (n < 126U) {
    tx_[k++] = static_cast<uint8_t>(0x80U | n);
  } else if (n <= 0xFFFFU) {
    tx_[k++] = 0x80U | 126U;
    tx_[k++] = static_cast<uint8_t>((n >> 8U) & 0xFFU);
    tx_[k++] = static_cast<uint8_t>(n & 0xFFU);
  } else {
    tx_[k++] = 0x80U | 127U;
    const uint64_t n64 = n;
    for (int s = 56; s >= 0; s -= 8) { tx_[k++] = static_cast<uint8_t>((n64 >> static_cast<unsigned>(s)) & 0xFFU); }
  }
  for (size_t i = 0; i < sizeof mask; i++) { tx_[k++] = mask[i]; }
  for (size_t i = 0; i < n; i++) {
    tx_[k++] = static_cast<uint8_t>(p[i] ^ mask[i & 3U]);
    if (k == sizeof tx_) {
      if (tls_->write(tx_, k) != k) { noteWhy("tx", "gửi khung lỗi (socket đóng / hết hạn chờ)"); open_ = false; return false; }
      k = 0;
    }
  }
  if (k > 0U && tls_->write(tx_, k) != k) { noteWhy("tx", "gửi khung lỗi (socket đóng / hết hạn chờ)"); open_ = false; return false; }
  txAt_ = millis();
  modemUpNote();
  return true;
}

size_t WsClient::write(const uint8_t* buf, size_t size) {
  if (!open_ || buf == nullptr) { return 0; }
  return sendFrame(kOpBin, buf, size) ? size : 0;
}

void WsClient::onControl() {
  if (op_ == kOpPing) {
    sendFrame(kOpPong, ctl_, ctlLen_);
  } else if (op_ == kOpClose) {
    String t = "server đóng WebSocket";
    if (ctlLen_ >= 2U) {   // mã đóng (1001 = server / Cloudflare tắt, 1006 không bao giờ có trên dây) + lý do dạng chữ (chỉ giữ ký tự in được)
      t += ", mã " + String((static_cast<unsigned>(ctl_[0]) << 8U) | ctl_[1]);
      String r;
      for (size_t i = 2; i < ctlLen_ && r.length() < 40U; i++) { if (ctl_[i] >= 0x20U && ctl_[i] < 0x7FU) { r += static_cast<char>(ctl_[i]); } }
      if (r.length()) { t += " (" + r + ")"; }
    }
    noteWhy("ws_close", t);
    sendFrame(kOpClose, ctl_, ctlLen_ >= 2U ? 2U : 0U);   // trả lại mã đóng của server
    open_ = false;
    tls_->stop();
  }
}

void WsClient::pump() {
  if (rxPos_ == rxLen_) { rxPos_ = 0; rxLen_ = 0; }
  // có giới hạn số bước mỗi lần gọi: server gửi dồn dập (vd. ping liên tục) không giữ thread cloud mãi trong một lần bóc
  for (size_t step = 0; step < kWsPumpMaxSteps && open_ && tls_->available() > 0; step++) {
    rxAt_ = millis();
    if (raw_) {
      if (rxPos_ > 0U && rxPos_ < rxLen_) { memmove(rx_, rx_ + rxPos_, rxLen_ - rxPos_); rxLen_ -= rxPos_; rxPos_ = 0; }
      if (rxLen_ == sizeof rx_) { return; }
      const int got = tls_->read(rx_ + rxLen_, sizeof rx_ - rxLen_);
      if (got <= 0) { return; }
      rxLen_ += static_cast<size_t>(got);
      continue;
    }
    if (!inFrame_) {
      const int c = tls_->read();
      if (c < 0) { return; }
      hdr_[hdrLen_++] = static_cast<uint8_t>(c);
      if (hdrLen_ == 2U) {
        if ((hdr_[1] & 0x80U) != 0U) { noteWhy("proto", "server gửi khung có mask"); stop(); return; }   // server mask frame: lỗi giao thức
        const uint8_t len7 = static_cast<uint8_t>(hdr_[1] & 0x7FU);
        hdrNeed_ = len7 == 126U ? 4U : len7 == 127U ? 10U : 2U;
      }
      if (hdrLen_ < hdrNeed_) { continue; }
      const uint8_t op = static_cast<uint8_t>(hdr_[0] & 0x0FU);
      const bool fin = (hdr_[0] & 0x80U) != 0U;
      const uint8_t len7 = static_cast<uint8_t>(hdr_[1] & 0x7FU);
      uint64_t len = len7;
      if (len7 == 126U) { len = (static_cast<uint64_t>(hdr_[2]) << 8U) | hdr_[3]; }
      if (len7 == 127U) { len = 0; for (size_t i = 2; i < 10U; i++) { len = (len << 8U) | hdr_[i]; } }
      hdrLen_ = 0; hdrNeed_ = 2;
      const bool known = op == kOpCont || op == kOpText || op == kOpBin || op == kOpClose || op == kOpPing || op == kOpPong;
      if (!known || (isControl(op) && (len > sizeof ctl_ || !fin))) { noteWhy("proto", "khung lạ (opcode " + String(op) + ")"); stop(); return; }
      op_ = op; left_ = len; ctlLen_ = 0; inFrame_ = true;
      if (left_ == 0U) { inFrame_ = false; if (isControl(op_)) { onControl(); } }
      continue;
    }
    if (isControl(op_)) {
      const int c = tls_->read();
      if (c < 0) { return; }
      ctl_[ctlLen_++] = static_cast<uint8_t>(c);
      if (--left_ == 0U) { inFrame_ = false; onControl(); }
      continue;
    }
    if (rxPos_ > 0U && rxPos_ < rxLen_) { memmove(rx_, rx_ + rxPos_, rxLen_ - rxPos_); rxLen_ -= rxPos_; rxPos_ = 0; }
    const size_t space = sizeof rx_ - rxLen_;
    if (space == 0U) { return; }   // bộ đệm đầy: PubSubClient đọc bớt rồi bóc tiếp
    const size_t avail = static_cast<size_t>(tls_->available());
    size_t n = space < avail ? space : avail;
    if (static_cast<uint64_t>(n) > left_) { n = static_cast<size_t>(left_); }
    const int r = tls_->read(rx_ + rxLen_, n);
    if (r <= 0) { return; }
    rxLen_ += static_cast<size_t>(r);
    left_ -= static_cast<uint64_t>(r);
    if (left_ == 0U) { inFrame_ = false; }
  }
}

void WsClient::track(const uint8_t* p, size_t n) {
  mqAt_ = millis();
  for (size_t i = 0; i < n; i++) {
    if (mqPos_ == 0) { mqPos_ = 1; mqType_ = p[i]; mqId_ = 0; mqLeft_ = 0; mqShift_ = 0; continue; }
    if (mqPos_ == 1) {
      mqLeft_ |= static_cast<uint32_t>(p[i] & 0x7FU) << mqShift_;
      mqShift_ += 7U;
      if ((p[i] & 0x80U) == 0U) { mqPos_ = mqLeft_ > 0U ? 2 : 0; }
      continue;
    }
    if (mqType_ == 0x40U) { mqId_ = static_cast<uint16_t>((mqId_ << 8U) | p[i]); }
    if (--mqLeft_ == 0U) {
      mqPos_ = 0;
      if (mqType_ == 0x40U && ackN_ < sizeof acks_ / sizeof acks_[0]) { acks_[ackN_++] = mqId_; }
    }
  }
}

bool WsClient::takeAck(uint16_t& id) {
  if (ackN_ == 0U) { return false; }
  id = acks_[--ackN_];
  return true;
}

void WsClient::guardStall() {
  if (!open_ || mqPos_ == 0) { return; }
  wdtFeedSelf();   // PubSubClient đang chờ phần còn lại của gói
  if (millis() - mqAt_ >= kMqttStallMs) {
    logf("MQTT: đứng giữa một gói %u ms — đóng kết nối", static_cast<unsigned>(millis() - mqAt_));
    noteWhy("stall", "đứng giữa một gói MQTT " + String(static_cast<unsigned>(millis() - mqAt_)) + " ms");
    stop();
  }
}

int WsClient::available() {
  // PubSubClient hỏi available() cho TỪNG byte: còn dữ liệu trong rx_ thì trả ngay — bóc TLS (mbedtls_ssl_read) mỗi byte làm gói 11 KB mất ~1,3 s
  if (rxLen_ > rxPos_) { return static_cast<int>(rxLen_ - rxPos_); }
  pump();
  if (rxLen_ == rxPos_) { guardStall(); }
  return static_cast<int>(rxLen_ - rxPos_);
}

// flawfinder: ignore — read() của Client: chỉ trả byte đã có trong rx_, không quá size
int WsClient::read() {
  if (available() <= 0) { return -1; }
  track(&rx_[rxPos_], 1);
  return rx_[rxPos_++];
}

// flawfinder: ignore — read() của Client: chỉ trả byte đã có trong rx_, không quá size
int WsClient::read(uint8_t* buf, size_t size) {
  if (buf == nullptr || available() <= 0) { return -1; }
  size_t n = rxLen_ - rxPos_;
  if (n > size) { n = size; }
  // flawfinder: ignore — n = min(size, rxLen_ - rxPos_) nên không vượt buf lẫn rx_
  memcpy(buf, rx_ + rxPos_, n);
  track(buf, n);
  rxPos_ += n;
  return static_cast<int>(n);
}

int WsClient::peek() {
  if (available() <= 0 || rxPos_ >= sizeof rx_) { return -1; }
  return rx_[rxPos_];
}

void WsClient::stop() {
  if (open_) {
    static const uint8_t kNormal[2] = {0x03U, 0xE8U};   // 1000 = đóng bình thường
    sendFrame(kOpClose, kNormal, sizeof kNormal);
  }
  open_ = false;
  tls_->stop();
  hdrLen_ = 0; hdrNeed_ = 2; left_ = 0; inFrame_ = false; ctlLen_ = 0; rxLen_ = 0; rxPos_ = 0;
}

void WsClient::noteWhy(const char* code, const String& text) {
  if (whyCode_[0] != 0) { return; }   // lý do đầu tiên là gốc, các lỗi sau chỉ là hệ quả
  whyCode_ = code; whyText_ = text;
}

uint8_t WsClient::connected() {
  if (open_ && tls_->connected() == 0U) { noteWhy("tcp", "TCP/TLS bị đóng, không có khung đóng WebSocket"); open_ = false; }
  return open_ ? 1U : 0U;
}
