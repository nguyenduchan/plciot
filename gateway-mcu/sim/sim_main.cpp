// Điểm vào của bản giả lập trên PC: gọi đúng setup()/loop() của firmware (src/main.cpp). Chỉ biên dịch khi có -DGW_SIM.
#ifdef GW_SIM
#include <Arduino.h>
#include <direct.h>
#include "../src/tunnel_frame.h"

void setup();
void loop();
bool ioSetDo(uint8_t mask);

// --cryptotest <khoá server SPKI b64u> <mqttId> <file lệnh đã ký>: kiểm crypto.cpp THẬT với chữ ký của server (cmdSign.js),
// và in khoá công khai + chữ ký "register|1|123" để kiểm ngược bằng Node. Dùng thư mục dữ liệu riêng (SIM_DATA) để không đụng khoá thật.
String idPublicKey(); String idSign(const String&); String idHw(); void cryptoBegin(); void storeBegin();
bool verifyCmd(const String&, const String&, const String&, String&);
static int tunnelFrameTest() {
  tunnel::Frame sent;
  sent.connectionId = 0x1234U;
  sent.type = tunnel::Type::Data;
  sent.sequence = 0xABCDU;
  sent.size = 4U;
  sent.payload[0] = 0x00U; sent.payload[1] = 0xAAU; sent.payload[2] = 0x55U; sent.payload[3] = 0xFFU;
  std::array<uint8_t, tunnel::kMaxFrameSize> encoded{};
  size_t encodedSize = 0;
  if (!tunnel::encode(sent, encoded.data(), encoded.size(), encodedSize)) { return 1; }
  const std::array<uint8_t, 15> expected = {0xAAU, 0x55U, 0x12U, 0x34U, 0x02U, 0xABU, 0xCDU, 0x00U,
                                             0x04U, 0x00U, 0xAAU, 0x55U, 0xFFU, 0x49U, 0xA9U};
  if (encodedSize != expected.size() || memcmp(encoded.data(), expected.data(), expected.size()) != 0) { return 6; }
  tunnel::Parser parser;
  tunnel::Frame received;
  bool decoded = false;
  for (size_t i = 0; i < encodedSize; i++) { decoded = parser.feed(encoded[i], received) || decoded; }
  if (!decoded || received.connectionId != sent.connectionId || received.type != sent.type || received.sequence != sent.sequence
      || received.size != sent.size || memcmp(received.payload.data(), sent.payload.data(), sent.size) != 0) { return 2; }
  encoded[encodedSize - 1U] ^= 0x01U;
  for (size_t i = 0; i < encodedSize; i++) { if (parser.feed(encoded[i], received)) { return 3; } }
  if (!tunnel::encode(sent, encoded.data(), encoded.size(), encodedSize)) { return 4; }
  decoded = false;
  for (size_t i = 0; i < encodedSize; i++) { decoded = parser.feed(encoded[i], received) || decoded; }
  if (!decoded || received.sequence != sent.sequence) { return 5; }
  printf("TUNNEL_FRAME ok size=%u\n", static_cast<unsigned>(encodedSize));
  return 0;
}
static int cryptoTest(int argc, char** argv) {
  storeBegin(); cryptoBegin();
  printf("PUB %s\nHW %s\nSIG %s\n", idPublicKey().c_str(), idHw().c_str(), idSign("register|1|123").c_str());
  if (argc >= 5) {
    FILE* f = fopen(argv[4], "rb"); std::string p; char b[1024]; size_t n;
    while (f && (n = fread(b, 1, sizeof b, f)) > 0) p.append(b, n);
    if (f) fclose(f);
    while (!p.empty() && (p.back() == '\n' || p.back() == '\r')) p.pop_back();
    String plain; bool ok = verifyCmd(String(p), String(argv[3]), String(argv[2]), plain);
    printf("VERIFY %s %s\n", ok ? "ok" : "FAIL", plain.c_str());
    String tampered = String(p); tampered.replace("\"v\":1", "\"v\":9");
    printf("TAMPER %s\n", verifyCmd(tampered, String(argv[3]), String(argv[2]), plain) ? "ACCEPTED(lỗi!)" : "rejected");
    printf("OTHERID %s\n", verifyCmd(String(p), String("ffffffffffffffff"), String(argv[2]), plain) ? "ACCEPTED(lỗi!)" : "rejected");
  }
  return 0;
}

int main(int argc, char** argv) {
  WSADATA w; WSAStartup(MAKEWORD(2, 2), &w);
  setvbuf(stdout, nullptr, _IONBF, 0);   // log ra tệp/ống hiện ngay (không đệm)
  if (argc >= 2 && strcmp(argv[1], "--tunnel-frame-test") == 0) { return tunnelFrameTest(); }
  if (const char* wp = getenv("SIM_WAIT_PID")) {   // vừa "khởi động lại" (ESP.restart): chờ tiến trình cũ nhả cổng
    HANDLE old = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)strtoul(wp, nullptr, 10));
    if (old) { WaitForSingleObject(old, 5000); CloseHandle(old); }
    SetEnvironmentVariableA("SIM_WAIT_PID", nullptr); _putenv("SIM_WAIT_PID=");
  }
  if (argc >= 2 && strcmp(argv[1], "--cryptotest") == 0) { _mkdir(simDataDir()); return cryptoTest(argc, argv); }
  srand((unsigned)GetTickCount() ^ (unsigned)GetCurrentProcessId());
  _mkdir(simDataDir());
  printf("=== GATEWAY WAVESHARE — BẢN GIẢ LẬP TRÊN PC (không phải board) ===\n");
  printf("Dữ liệu: %s\\  ·  DI: sửa %s\\di.txt (vd. 0x05)  ·  RS485: SIM_COM=COMx  ·  Cổng API: SIM_API_PORT (đang %d)\n\n", simDataDir(), simDataDir(), simApiPort());
  setup();
  if (const char* di = getenv("SIM_DO_INIT")) {   // thử nghiệm: bật sẵn DO sau khởi động (thử tắt khi mất kết nối / chế độ an toàn)
    uint8_t m = (uint8_t)strtol(di, nullptr, 0);
    printf("[sim] SIM_DO_INIT: đặt DO = 0x%02X → %s\n", m, ioSetDo(m) ? "ok" : "bị từ chối");
  }
  for (;;) loop();
}
#endif  // GW_SIM
