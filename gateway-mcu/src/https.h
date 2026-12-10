#pragma once
// Máy chủ HTTP/HTTPS tối giản (https.cpp) cho API cài đặt của board.
#include <Arduino.h>
#include <functional>
#include <memory>

struct HttpRequest {
  String method, path, body, auth, sha256, fwVersion, fwSig; IPAddress ip; bool tls = false;   // fwVersion/fwSig: X-Fw-Version, X-Fw-Sig (POST /api/ota)
  /// Thân lớn (chỉ POST /api/ota, sau khi đã xác thực): đọc từng khúc, không nạp vào RAM. contentLen = số byte khai báo.
  size_t contentLen = 0;
  std::function<int(uint8_t*, size_t)> readBody;   // trả số byte đọc được, 0 = chưa có (gọi lại), <0 = lỗi/đứt
};
struct HttpResponse {
  int code = 500; String type = "application/json; charset=utf-8", body = "{\"ok\":false,\"err\":\"no_response\"}";
  void json(int c, const String& b) { code = c; type = "application/json; charset=utf-8"; body = b; }
  void html(const String& b) { code = 200; type = "text/html; charset=utf-8"; body = b; }
  [[nodiscard]] String serialize() const;
};

class HttpServer {
 public:
  HttpServer(int port, bool tls);
  ~HttpServer();
  HttpServer(const HttpServer&) = delete;
  HttpServer& operator=(const HttpServer&) = delete;
  HttpServer(HttpServer&&) = delete;
  HttpServer& operator=(HttpServer&&) = delete;
  bool begin();
  /// Nhận tối đa một kết nối (không chặn khi không có ai), đọc yêu cầu, gọi route, trả lời, đóng.
  bool handle(const std::function<void(const HttpRequest&, HttpResponse&)>& route);   // true = đã phục vụ một kết nối
  [[nodiscard]] int port() const { return port_; }
 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;   // sở hữu duy nhất; tạo ở begin()
  int port_; bool tls_;
};
