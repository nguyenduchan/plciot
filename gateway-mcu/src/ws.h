#pragma once
// MQTT qua WebSocket (wss://) cho PubSubClient: lớp Client mỏng bọc NetworkClientSecure (TLS kiểm CA + tên miền).
// Bắt tay HTTP Upgrade (Sec-WebSocket-Protocol: mqtt, kiểm Sec-WebSocket-Accept), gói gửi đi = frame nhị phân có mask,
// gói đến = bóc frame (dữ liệu nhị phân/tiếp nối), tự trả pong khi có ping, đóng khi server gửi close. Không nén, không chia luồng.
// KHÔNG an toàn đa luồng — dùng dưới khoá MQTT của cloud.cpp như NetworkClientSecure.
#include <Arduino.h>
#include <Client.h>
#include <NetworkClientSecure.h>

class WsClient final : public Client {
 public:
  explicit WsClient(NetworkClientSecure& tls) : tls_(tls) {}
  ~WsClient() override = default;
  WsClient(const WsClient&) = delete;
  WsClient& operator=(const WsClient&) = delete;
  WsClient(WsClient&&) = delete;
  WsClient& operator=(WsClient&&) = delete;

  /// Mở TLS tới host:port rồi bắt tay WebSocket tại path. Trả true khi server trả 101 + Accept đúng. err = lý do khi lỗi.
  // flawfinder: ignore — open() là bắt tay WebSocket qua TLS, không mở tệp
  bool open(const String& host, uint16_t port, const String& path, int32_t timeoutMs, String& err);

  // Client (PubSubClient chỉ dùng khi đã mở bằng open(): connected() đúng nên nó không tự gọi connect)
  int connect(IPAddress /*ip*/, uint16_t /*port*/) override { return 0; }
  int connect(const char* /*host*/, uint16_t /*port*/) override { return 0; }
  size_t write(uint8_t b) override { return write(&b, 1); }
  size_t write(const uint8_t* buf, size_t size) override;
  int available() override;
  // flawfinder: ignore — read() của Client: chỉ trả byte đã có trong rx_, không quá size
  int read() override;
  // flawfinder: ignore — read() của Client: chỉ trả byte đã có trong rx_, không quá size
  int read(uint8_t* buf, size_t size) override;
  int peek() override;
  void flush() override {}
  void stop() override;
  uint8_t connected() override;
  operator bool() override { return connected() != 0U; }   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions): chữ ký của Client

 private:
  void pump();                       // đọc byte TLS đang có → bóc frame vào rx_ (không chờ)
  bool sendFrame(uint8_t opcode, const uint8_t* p, size_t n);
  void onControl();                  // frame điều khiển đã đủ: ping → pong, close → đóng
  bool readLine(String& line, uint32_t deadline);

  NetworkClientSecure& tls_;
  bool open_ = false;
  // giải frame đến
  uint8_t hdr_[14] = {};
  size_t hdrLen_ = 0, hdrNeed_ = 2;
  uint64_t left_ = 0;                // byte dữ liệu còn lại của frame hiện tại
  uint8_t op_ = 0;                   // opcode frame hiện tại (0 = tiếp nối)
  bool inFrame_ = false;
  uint8_t ctl_[125] = {};
  size_t ctlLen_ = 0;
  uint8_t rx_[1024] = {};
  size_t rxLen_ = 0, rxPos_ = 0;
  uint8_t tx_[1024] = {};
};
