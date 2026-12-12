#pragma once
#ifndef GW_SIM
#error "gateway-mcu/sim chi dung cho ban gia lap tren PC (bien dich voi -DGW_SIM) - KHONG dung khi nap xuong board"
#endif
#include <Client.h>
#include <mbedtls/ssl.h>
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/entropy.h>
#include <mbedtls/x509_crt.h>
#include <mbedtls/sha256.h>
#include <cstdio>
#include <cstring>
// TLS client của bản giả lập: CHÍNH mbedtls (cùng thư viện ESP-IDF dùng) chạy trên socket Windows.
// Cùng các hàm firmware gọi trên NetworkClientSecure của Arduino-ESP32: setInsecure, setHandshakeTimeout, connect, getPeerCertificate…
class NetworkClientSecure : public Client {
 public:
  NetworkClientSecure();
  ~NetworkClientSecure();
  void setInsecure() { insecure_ = true; }
  void setHandshakeTimeout(unsigned long sec) { hsTimeoutMs_ = sec * 1000; }
  /// Kiểm chứng chỉ server theo kho chứng chỉ gốc của Windows (dùng cho HTTPS; MQTTS của firmware dùng setInsecure + ghim).
  void useSystemRoots() { insecure_ = false; }
  /// Arduino-ESP32: bộ CA gốc dựng sẵn của ESP-IDF (MQTT qua wss) — bản giả lập dùng kho chứng chỉ gốc của Windows.
  void useBuiltinCACertBundle() { insecure_ = false; }
  int connect(IPAddress ip, uint16_t port) override { return connect(ip.toString().c_str(), port); }
  int connect(const char* host, uint16_t port) override;
  int connect(const char* host, uint16_t port, int32_t /*timeoutMs*/) { return connect(host, port); }   // Arduino-ESP32 3.x: có thời gian chờ
  /// TCP tới ip nhưng SNI + kiểm chứng chỉ theo host (cầu modem 4G).
  int connect(IPAddress ip, uint16_t port, const char* host, const char* /*ca*/, const char* /*cert*/, const char* /*key*/) {
    sni_ = host; const int r = connect(ip.toString().c_str(), port); sni_ = nullptr; return r;
  }
  void setTimeout(uint32_t) {}
  size_t write(uint8_t c) override { return write(&c, 1); }
  size_t write(const uint8_t* p, size_t n) override;
  int available() override;
  int read() override;
  int read(uint8_t* buf, size_t n) override;
  int peek() override;
  void flush() override {}
  void stop() override;
  uint8_t connected() override;
  operator bool() override { return connected(); }
  const mbedtls_x509_crt* getPeerCertificate() { return open_ ? mbedtls_ssl_get_peer_cert(&ssl_) : nullptr; }
  /// Ghim chứng chỉ như Arduino-ESP32: fp = 64 ký tự hex SHA-256 của chứng chỉ server.
  bool verify(const char* fp, const char* /*domain*/) {
    const mbedtls_x509_crt* c = getPeerCertificate();
    if (c == nullptr || fp == nullptr || std::strlen(fp) != 64) { return false; }
    unsigned char h[32]; if (mbedtls_sha256(c->raw.p, c->raw.len, h, 0) != 0) { return false; }
    char hex[65]; for (int i = 0; i < 32; i++) { std::snprintf(hex + i * 2, 3, "%02x", h[i]); }
    for (int i = 0; i < 64; i++) { if (hex[i] != (fp[i] | 0x20)) { return false; } }
    return true;
  }
  SOCKET socket() const { return s_; }
  int fd() const { return static_cast<int>(s_); }
 private:
  bool fill(int waitMs);
  const char* sni_ = nullptr;
  SOCKET s_ = INVALID_SOCKET;
  bool insecure_ = false, open_ = false, inited_ = false;
  unsigned long hsTimeoutMs_ = 10000;
  mbedtls_ssl_context ssl_;
  mbedtls_ssl_config conf_;
  uint8_t rx_[2048]; int rxLen_ = 0, rxPos_ = 0;
};
