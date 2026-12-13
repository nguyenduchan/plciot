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
  explicit WsClient(NetworkClientSecure& tls) : tls_(&tls), wsTls_(&tls) {}
  ~WsClient() override = default;
  WsClient(const WsClient&) = delete;
  WsClient& operator=(const WsClient&) = delete;
  WsClient(WsClient&&) = delete;
  WsClient& operator=(WsClient&&) = delete;

  /// Mở TLS tới host:port rồi bắt tay WebSocket tại path. Trả true khi server trả 101 + Accept đúng. err = lý do khi lỗi.
  /// viaPort != 0: TCP tới 127.0.0.1:viaPort (cầu modem 4G) — TLS vẫn gửi SNI và kiểm chứng chỉ theo host.
  bool open(const String& host, uint16_t port, const String& path, int32_t timeoutMs, String& err, uint16_t viaPort = 0);   // flawfinder: ignore — open() là bắt tay WebSocket qua TLS, không mở tệp

  /// MQTT thẳng trên TLS (không WebSocket, không Cloudflare) tới broker host:port qua cầu 127.0.0.1:viaPort (4G), hoặc viaPort = 0: nối thẳng tới ip:port (Wi-Fi / dây). Chứng chỉ tự ký của broker
  /// được GHIM: dấu vân tay SHA-256 phải khớp một mục trong pins ("a,b") trước khi gửi bất cứ gì. tls = phiên TLS riêng cho đường này.
  bool openDirect(NetworkClientSecure& tls, const String& host, const String& pins, int32_t timeoutMs, String& err, uint16_t viaPort,
                  const IPAddress& ip = IPAddress(127, 0, 0, 1), uint16_t port = 0);   // flawfinder: ignore — không mở tệp
  [[nodiscard]] bool direct() const { return raw_; }
  [[nodiscard]] int rejectStatus() const { return rejectStatus_; }       // mã HTTP khi server từ chối WebSocket (0 = không phải bị từ chối)
  [[nodiscard]] uint32_t retryAfterSec() const { return retryAfter_; }   // header Retry-After của lần từ chối (0 = không có)
  [[nodiscard]] int fd() const { return tls_->fd(); }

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
  /// Mã gói của một PUBACK đã đọc được (broker xác nhận tin QoS 1). false = không còn.
  bool takeAck(uint16_t& id);
  /// Vì sao phiên vừa đóng (lý do ĐẦU TIÊN kể từ open(); stop() có chủ đích không ghi): "ws_close" server gửi khung đóng · "tcp" TCP/TLS
  /// đóng không có khung đóng · "proto" khung sai · "stall" đứng giữa gói · "tx" gửi lỗi. "" = chưa đóng / đóng có chủ đích.
  [[nodiscard]] const char* whyCode() const { return whyCode_; }
  [[nodiscard]] const String& whyText() const { return whyText_; }
  [[nodiscard]] uint32_t rxAt() const { return rxAt_; }   // millis() lần cuối nhận được byte (đo đường im bao lâu trước khi đứt)
  [[nodiscard]] uint32_t txAt() const { return txAt_; }   // millis() lần cuối gửi được khung
  operator bool() override { return connected() != 0U; }   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions): chữ ký của Client

 private:
  void pump();                       // đọc byte TLS đang có → bóc frame vào rx_ (không chờ)
  bool sendFrame(uint8_t opcode, const uint8_t* p, size_t n);
  void onControl();                  // frame điều khiển đã đủ: ping → pong, close → đóng
  bool readLine(String& line, uint32_t deadline);
  void track(const uint8_t* p, size_t n);   // theo ranh giới gói MQTT đã giao cho người đọc
  void guardStall();                        // đứng giữa một gói quá lâu → đóng (PubSubClient bỏ dở rồi đọc lệch sẽ ghi tràn bộ đệm)
  void noteWhy(const char* code, const String& text);   // ghi lý do đóng (chỉ lý do đầu tiên)

  NetworkClientSecure* tls_;          // phiên đang dùng (wsTls_ hoặc phiên đường thẳng)
  NetworkClientSecure* wsTls_;
  bool raw_ = false;                  // MQTT thẳng trên TLS: không bóc / dựng khung WebSocket
  int rejectStatus_ = 0;
  uint32_t retryAfter_ = 0;
  void resetRx();
  bool open_ = false;
  const char* whyCode_ = "";
  String whyText_;
  uint32_t rxAt_ = 0, txAt_ = 0;
  // giải frame đến
  uint8_t hdr_[14] = {};
  size_t hdrLen_ = 0, hdrNeed_ = 2;
  uint64_t left_ = 0;                // byte dữ liệu còn lại của frame hiện tại
  uint8_t op_ = 0;                   // opcode frame hiện tại (0 = tiếp nối)
  bool inFrame_ = false;
  uint8_t ctl_[125] = {};
  size_t ctlLen_ = 0;
  uint8_t rx_[2048] = {};
  size_t rxLen_ = 0, rxPos_ = 0;
  uint8_t tx_[1024] = {};
  uint8_t mqPos_ = 0;                // 0 = chờ byte loại gói · 1 = đang đọc độ dài · 2 = đang đọc thân
  uint32_t mqLeft_ = 0, mqShift_ = 0, mqAt_ = 0;
  uint8_t mqType_ = 0;               // byte loại của gói đang đọc
  uint16_t mqId_ = 0;                // mã gói đang ghép của PUBACK
  uint16_t acks_[16] = {};           // PUBACK chờ takeAck (đầy thì bỏ: tin sẽ được gửi lại)
  size_t ackN_ = 0;
};
