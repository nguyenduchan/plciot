#pragma once
// Khai báo chung của firmware gateway MCU. Mô hình giống gateway PC (scada/src/Plciot.Scada.Core):
//   cấu hình = ApiConfig {Config: ScadaConfig, Fields, Devices} do GatewayApp đẩy qua LAN (PUT /api/config);
//   mỗi field của Pack = d.<child>.<khoá MQTT> = giải mã(kiểu, thứ tự word, word từ D) / hệ số.
// Board chỉ chạy 2 giao thức: Modbus RTU (RS485 trên board) và Modbus TCP (qua cổng Ethernet).
// Modbus RTU với Unit ID 0 (địa chỉ broadcast, không slave thật nào trả lời) = I/O TRÊN BOARD:
//   D0 = DI1..DI8 (bit 0 = DI1, chỉ đọc), D1 = DO1..DO8 (ghi được), D10..D17 = DI1..DI8 (0/1), D20..D27 = DO1..DO8 (0/1, ghi được).
//   DI đã LỌC RUNG (mức đổi khi ổn định ≥ difilter ms). Bộ đếm cạnh lên của DI: D30..D37 (16 bit, vòng 65535→0), D40..D55 (32 bit, DIn = D40+2(n-1) word cao trước);
//   ghi vào bộ đếm = đặt lại giá trị (thường ghi 0).
// GW_SIM = bản giả lập trên PC (gateway-mcu/sim, build-sim.ps1). Bản nạp xuống board KHÔNG BAO GIỜ có cờ này.
#if defined(GW_SIM) && defined(ESP_PLATFORM)
#error "GW_SIM chi dung cho ban gia lap tren PC - bo -DGW_SIM khoi build_flags truoc khi nap xuong board"
#endif
#include <Arduino.h>
#include "consts.h"          // MỌI thông số cố định (timeout, giới hạn, cổng, chân…)
#include <ArduinoJson.h>
#include <array>
#include <vector>
#include <map>
#include <memory>
#include <functional>

// CLANG THREAD SAFETY ANALYSIS (docs/CODING-STANDARD-MCU.md §8): chú thích khoá nào bảo vệ dữ liệu nào — clang-tidy (analyze.ps1,
// -Wthread-safety) báo mọi chỗ đọc/ghi dữ liệu đó mà không giữ khoá. GCC bỏ qua (macro rỗng). Khoá của firmware là mutex ĐỆ QUY
// (reentrant_capability: lấy lồng không bị báo).
#if defined(__clang__)
#define GW_TSA(x) __attribute__((x))
#else
#define GW_TSA(x)
#endif
#define GW_CAPABILITY(n) GW_TSA(capability(n))
#define GW_SCOPED_CAPABILITY GW_TSA(scoped_lockable)
#define GW_GUARDED_BY(c) GW_TSA(guarded_by(c))
#define GW_REQUIRES(...) GW_TSA(requires_capability(__VA_ARGS__))
#define GW_ACQUIRE(...) GW_TSA(acquire_capability(__VA_ARGS__))
#define GW_RELEASE(...) GW_TSA(release_capability(__VA_ARGS__))
/// Đại diện một mutex FreeRTOS cho phân tích (SemaphoreHandle_t là con trỏ C, không gắn thuộc tính được). Rỗng, 1 byte.
struct GW_CAPABILITY("mutex") GW_TSA(reentrant_capability) Cap {};

/// Khung nhìn (con trỏ + số phần tử) KHÔNG sở hữu — thay cặp (T*, n) ở API bộ đệm (Soft AUTOSAR: không truyền con trỏ trần không kèm
/// kích thước; tương đương std::span của C++20, viết lại vì phân tích tĩnh chạy C++17). Người nhận kiểm size() trước khi ghi.
template <class T> class Span {
 public:
  constexpr Span() = default;
  constexpr Span(T* p, size_t n) : p_(n ? p : nullptr), n_(p ? n : 0) {}
  // Chuyển đổi NGẦM có chủ đích (như std::span): mảng / std::array / Span<T> → Span<const T> truyền thẳng vào API — 4 dòng dưới.
  // cppcheck-suppress noExplicitConstructor
  template <size_t N> constexpr Span(T (&a)[N]) : p_(a), n_(N) {}   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions): như std::span
  // cppcheck-suppress noExplicitConstructor
  template <class U, size_t N> constexpr Span(std::array<U, N>& a) : p_(a.data()), n_(N) {}   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions)
  // cppcheck-suppress noExplicitConstructor
  template <class U, size_t N> constexpr Span(const std::array<U, N>& a) : p_(a.data()), n_(N) {}   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions)
  // cppcheck-suppress noExplicitConstructor
  template <class U> constexpr Span(const Span<U>& o) : p_(o.data()), n_(o.size()) {}   // NOLINT(google-explicit-constructor,hicpp-explicit-conversions): Span<T> → Span<const T>
  [[nodiscard]] constexpr T* data() const { return p_; }
  [[nodiscard]] constexpr size_t size() const { return n_; }
  [[nodiscard]] constexpr bool empty() const { return n_ == 0; }
  constexpr T& operator[](size_t i) const { return p_[i]; }
  [[nodiscard]] constexpr T* begin() const { return p_; }
  [[nodiscard]] constexpr T* end() const { return p_ + n_; }
  [[nodiscard]] constexpr Span first(size_t n) const { return Span(p_, n < n_ ? n : n_); }
  [[nodiscard]] constexpr Span from(size_t off) const { return off < n_ ? Span(p_ + off, n_ - off) : Span(); }
 private:
  T* p_ = nullptr;
  size_t n_ = 0;
};
struct HttpRequest; struct HttpResponse;   // https.h

#ifndef FW_VERSION
#ifdef GW_SIM
#define FW_VERSION "mcu-sim"
#else
#define FW_VERSION "mcu-dev"
#endif
#endif

enum class Proto : uint8_t { None, ModbusTcp, ModbusRtu, Other };
enum class Access : uint8_t { Read, Write, ReadWrite };
enum class DType : uint8_t { UInt16, Int16, Bool, UInt32, Int32, Float32, Float64 };

struct Field {
  String child, field, wire, protocol;
  int addr = 0; double scale = 1;
  bool hasMin = false, hasMax = false; double min = 0, max = 0;
  // DẢI HỢP LỆ của cảm biến (NAMUR NE43, Params.vmin/vmax — đơn vị kỹ thuật sau Scale): đọc ra ngoài dải = cảm biến hỏng / đứt dây
  // (vd 4–20 mA thang 0–10 bar: vmin = -0.15 ≈ 3.76 mA, vmax = 10.6 ≈ 21 mA) → coi như MẤT SỐ LIỆU: logic về trạng thái an toàn.
  bool hasVmin = false, hasVmax = false; double vmin = 0, vmax = 0;
  [[nodiscard]] bool validValue(double v) const { return !(hasVmin && v < vmin) && !(hasVmax && v > vmax); }
  Proto proto = Proto::None; Access access = Access::ReadWrite; DType type = DType::UInt16;
  bool swap = false, enabled = true; int unit = 1;
  uint32_t everyMs = 0;              // Params.every: chu kỳ đọc RIÊNG của thiết bị ngoài (ms); 0 = theo PollMs chung. I/O board bỏ qua
  uint32_t minToggleMs = 0;          // đầu ra số: ms tối thiểu giữa hai lần ĐỔI trạng thái (PackMap.MinToggleMs), 0 = không giới hạn
  uint32_t lossOffSec = 0;           // DO board: mất người điều khiển quá ngần này giây → tự TẮT (PackMap.LossOffSec), 0 = giữ nguyên
  // Tuỳ chọn Modbus riêng của board (PackMap.Params — gateway PC giữ nguyên nhưng không dùng): đặt bởi mẫu thiết bị (trang cài đặt điện thoại)
  uint8_t fc = 3;                    // Params.fc: 3 = đọc holding (FC03), 4 = đọc input register (FC04, chỉ đọc)
  uint8_t wfc = 0;                   // Params.wfc: 16 = luôn ghi bằng FC16 (thiết bị không nhận FC06); 0 = tự chọn (1 word → FC06)
  bool bswap = false;                // Params.bswap = "1": đảo 2 byte trong mỗi word (thứ tự BA / BADC / DCBA)
  int raddr = -1;                    // Params.raddr: ĐỌC trạng thái ở thanh ghi khác (vd biến tần: ghi lệnh 2000H, đọc trạng thái 2100H); -1 = đọc tại addr
  bool vmap = false;                 // Params.von/voff: nút bật/tắt ghi số thô riêng (vd GD20: chạy = 1, dừng = 5) thay cho 1/0
  uint16_t von = 1, voff = 0, ron = 1;   // ron (Params.ron, mặc định = von): giá trị đọc được nghĩa là "đang bật" → báo 1, khác → 0
  // Modbus TCP: module riêng của thiết bị (Params.host / port); host rỗng = kết nối Modbus TCP chung (Cfg.tcp). Mảng cố định: chép không cấp phát.
  std::array<char, 40> host{}; uint16_t port = 0;
  [[nodiscard]] int rdAddr() const { return raddr >= 0 ? raddr : addr; }
  [[nodiscard]] int words() const { return type == DType::Float64 ? 4 : (type == DType::UInt32 || type == DType::Int32 || type == DType::Float32) ? 2 : 1; }
  [[nodiscard]] bool localIo() const { return proto == Proto::ModbusRtu && unit == 0; }
};

struct Conn { bool has = false; String host; int port = 0; String parity = "Even"; int diFilterMs = 20; };   // diFilterMs: lọc rung DI của board (tuỳ chọn "difilter" của kết nối Modbus RTU, 0 = tắt)

struct Cfg {
  String site = "factory1", device = "plc01", mqttId, solution;
  int pollMs = 500;
  String mobile = "Off";             // Off | MonitorOnly | Control (ScadaConfig.Mobile)
  String apiCa;                      // CA nội bộ (PEM) tin cho HTTPS tới server; rỗng = bộ CA công cộng (VPS). Chỉ đặt tại chỗ (docs/LAN-ONLY.md §5)
  String cloudHost, cloudTransport = "mqtts", cloudUser = CLOUD_DEFAULT_USER, cmdKey, apiUrl, qr;   // cloudHost/Port: MQTTS — chỉ để biết đã đăng ký + giữ cho bản cũ khi quay về
  String cloudWsHost, cloudWsPath;   // broker WSS qua Cloudflare — server cấp qua kit / hỏi cấu hình
  String cloudPin;                   // dấu vân tay SHA-256 chứng chỉ broker ("a,b"); cùng cloudHost/Port = đường THẲNG tới VPS (MQTTS ghim chứng chỉ)
  bool cloudDirect = true;           // server cho phép đường thẳng (admin tắt khi bị tấn công → board chỉ đi WSS qua Cloudflare); mặc định bật
  int cloudWsPort = 443;
  int cloudPort = CLOUD_DEFAULT_PORT;
  bool sendData = true;
  int teleMinMs = 1000, idleMs = 0, cmdMaxAgeSec = 10, remoteCmdPerSec = 5;
  int retentionDays = 1, histIntervalSec = 10;   // gửi bù dữ liệu offline: thời hạn lưu của gói cloud, chu kỳ một mẫu
  Conn rtu, tcp;
  std::vector<Field> pack;
  [[nodiscard]] bool cloudOn() const { return mobile != "Off"; }
  [[nodiscard]] bool remoteControl() const { return mobile == "Control"; }
};

// ---------------------------------------------------------------- store.cpp: cấu hình (LittleFS) + bí mật (NVS)
extern Cfg g_cfg;
extern JsonDocument g_raw;            // ApiConfig đúng như admin gửi (để trả lại nguyên vẹn, kể cả trường board không dùng)
extern int g_rev;                     // tăng mỗi lần cấu hình đổi: admin thấy đổi thì tải lại
extern uint32_t g_packGen;            // tăng mỗi lần storeApply thay g_cfg (giữ Lock): vòng đọc thấy đổi thì dựng lại kế hoạch đọc
/// Khoá chờ CÓ HẠN (thay portMAX_DELAY): quá maxMs → lockStuck (errlog tên khoá + task đang giữ, rồi panic có core dump — wdt.cpp).
[[noreturn]] void lockStuck(const char* name, SemaphoreHandle_t m, uint32_t maxMs);
void wdtNoteBlock(const char* name, uint32_t ms);       // wdt.cpp: ghi thời gian một thao tác chặn (tên + task gọi) — cho health: task sát hạn vì thao tác nào
void wdtNoteLockWait(const char* lock, uint32_t ms);    // wdt.cpp: thời gian chờ khoá (chỉ khi phải chờ)
/// Đo thời gian chặn của một đoạn mã có tên (TLS, ghi flash, đọc Modbus, nối MQTT, lệnh AT, việc trên main…).
struct BlockScope {
  const char* name; uint32_t t0;
  explicit BlockScope(const char* n) : name(n), t0(millis()) {}
  ~BlockScope() { wdtNoteBlock(name, millis() - t0); }
  BlockScope(const BlockScope&) = delete; BlockScope& operator=(const BlockScope&) = delete; BlockScope(BlockScope&&) = delete; BlockScope& operator=(BlockScope&&) = delete;
};
inline void lockTake(SemaphoreHandle_t m, const char* name, uint32_t maxMs = kLockMaxMs) {
  if (xSemaphoreTakeRecursive(m, 0) == pdTRUE) { return; }   // không tranh chấp: lấy ngay
  const uint32_t t0 = millis();
  if (xSemaphoreTakeRecursive(m, pdMS_TO_TICKS(maxMs)) != pdTRUE) { lockStuck(name, m, maxMs); }
  wdtNoteLockWait(name, millis() - t0);
}
extern SemaphoreHandle_t g_lock;      // khoá chung: cấu hình + giá trị + bus
extern Cap g_lockCap;                 // g_lock cho Clang Thread Safety Analysis
struct GW_SCOPED_CAPABILITY Lock {
  Lock() GW_ACQUIRE(g_lockCap) { lockTake(g_lock, "cfg"); }
  ~Lock() GW_RELEASE() { xSemaphoreGiveRecursive(g_lock); }
  Lock(const Lock&) = delete; Lock& operator=(const Lock&) = delete; Lock(Lock&&) = delete; Lock& operator=(Lock&&) = delete;   // sao chép = nhả mutex hai lần
};
// Khoá bus (RS485/TCP tới PLC): giữ trong lúc trao đổi với thiết bị chậm, KHÔNG giữ g_lock lúc đó (API trạng thái không bị treo).
// Thứ tự luôn là BusLock trước rồi mới Lock.
extern SemaphoreHandle_t g_bus;
extern SemaphoreHandle_t g_tcpBus[kTcpLanes];   // mỗi luồng TCP một khoá + khe riêng: bus Modbus TCP: TÁCH khỏi g_bus (RS485) → luồng đọc TCP chạy song song với luồng đọc RS485, thiết bị chậm bên này không chặn bên kia
struct BusLock {
  BusLock() { lockTake(g_bus, "bus", kBusLockMaxMs); }
  ~BusLock() { xSemaphoreGiveRecursive(g_bus); }
  BusLock(const BusLock&) = delete; BusLock& operator=(const BusLock&) = delete; BusLock(BusLock&&) = delete; BusLock& operator=(BusLock&&) = delete;
};
/// BusLock chỉ khi cần (on = false: không khoá). I/O trên board (Unit 0) KHÔNG đi qua bus RS485/TCP → không chờ PLC chậm, dùng IoLock.
struct BusLockIf {
  bool on;
  explicit BusLockIf(bool o) : on(o) { if (on) { lockTake(g_bus, "bus", kBusLockMaxMs); } }
  ~BusLockIf() { if (on) { xSemaphoreGiveRecursive(g_bus); } }
  BusLockIf(const BusLockIf&) = delete; BusLockIf& operator=(const BusLockIf&) = delete; BusLockIf(BusLockIf&&) = delete; BusLockIf& operator=(BusLockIf&&) = delete;
};
/// Khoá đúng bus của một field: I/O trên board không khoá; Modbus TCP lấy g_tcpBus; RS485 lấy g_bus.
void tcpLaneHeld(int lane);                      // modbus.cpp: luồng TCP đang giữ khoá của thread này (-1 = không) — khe kết nối dùng ĐÚNG luồng đó, không tra lại bảng
struct BusLockFor {
  SemaphoreHandle_t m; bool tcpHeld;
  BusLockFor(bool local, bool tcp, uint8_t lane = 0) : m(local ? nullptr : tcp ? g_tcpBus[lane % kTcpLanes] : g_bus), tcpHeld(!local && tcp) { if (m != nullptr) { lockTake(m, "bus", kBusLockMaxMs); } if (tcpHeld) { tcpLaneHeld(lane % kTcpLanes); } }
  ~BusLockFor() { if (tcpHeld) { tcpLaneHeld(-1); } if (m != nullptr) { xSemaphoreGiveRecursive(m); } }
  BusLockFor(const BusLockFor&) = delete; BusLockFor& operator=(const BusLockFor&) = delete; BusLockFor(BusLockFor&&) = delete; BusLockFor& operator=(BusLockFor&&) = delete;
};
struct TcpBusLock {
  TcpBusLock() { for (size_t i = 0; i < kTcpLanes; i++) { lockTake(g_tcpBus[i], "tcpbus", kBusLockMaxMs); } }   // mọi luồng, theo thứ tự
  ~TcpBusLock() { for (size_t i = kTcpLanes; i > 0; i--) { xSemaphoreGiveRecursive(g_tcpBus[i - 1]); } }
  TcpBusLock(const TcpBusLock&) = delete; TcpBusLock& operator=(const TcpBusLock&) = delete; TcpBusLock(TcpBusLock&&) = delete; TcpBusLock& operator=(TcpBusLock&&) = delete;
};
// Khoá I/O trên board: bus I2C (TCA9554 + RTC dùng chung) + trạng thái DO. Giữ rất ngắn (một giao dịch I2C ~1 ms, Wire có timeout).
// Có thể lấy khi đang giữ BusLock/Lock; ngược lại KHÔNG lấy BusLock/Lock khi đang giữ IoLock.
extern SemaphoreHandle_t g_io;
struct IoLock {
  IoLock() { lockTake(g_io, "io"); }
  ~IoLock() { xSemaphoreGiveRecursive(g_io); }
  IoLock(const IoLock&) = delete; IoLock& operator=(const IoLock&) = delete; IoLock(IoLock&&) = delete; IoLock& operator=(IoLock&&) = delete;
};
/// CHẾ ĐỘ KHOÁ (thiết bị báo mất trộm, admin khoá theo mã phần cứng trên server): dừng đọc/điều khiển PLC, từ chối mọi đăng nhập và ghép PC
/// (kể cả nút BOOT), ngừng gửi dữ liệu. Lưu NVS "lock" — reset bằng BOOT KHÔNG xoá được; chỉ server mở (sys:unlock có chữ ký / hết bị chặn).
extern bool g_locked;
extern String g_lockReason;
void setLocked(bool on, const String& reason);
void storeBegin();
String apiCaCheck(const String& pem);              // "" = hợp lệ (rỗng = xoá CA): một chứng chỉ PEM, ≤ kApiCaMaxBytes
String storeValidate(JsonObjectConst cfg);      // "" = hợp lệ, ngược lại câu báo lỗi (tiếng Việt, hiện trên GatewayApp)
void storeApply();                               // g_raw → g_cfg
bool storeSave();                                // g_raw → /config.json (mật khẩu cloud tách ra NVS)
void storeReset();                               // xoá cấu hình + dữ liệu chủ (giữ khoá danh tính), mạng về mặc định
void storeWipeOwner();                           // đổi chủ: xoá như storeReset nhưng GIỮ mạng; người gọi phải khởi động lại
String secretGet(const char* key);
bool secretUnreadable(const char* key);   // có bản mã nhưng không giải được: người gọi KHÔNG được ghi đè
// secretbox.cpp — mã hoá bí mật bằng khoá eFuse riêng của board (docs/BOARD-SECRETS.md)
void secretsBoot();                       // setup(), trước mọi chỗ đọc bí mật
bool boardKeyHmac(const char* label, uint8_t counter, uint8_t out[32]);   // HMAC bằng khoá eFuse riêng của board; false = không có khoá
bool boxSealing();                        // đang được phép ghi bản mã
bool secretsAwaitingSeal();               // chờ bản mới được xác nhận rồi mới mã hoá
bool boxSeal(const char* aad, const String& plain, String& out);
bool boxOpen(const char* aad, const String& sealed, String& out);
bool modemSealPass();                     // chuyển mật khẩu APN trong /modem.json sang bản mã; true = vừa chuyển
bool otaImagePending();                   // bản đang chạy chưa được xác nhận (còn có thể tự quay về bản cũ)
void secretSet(const char* key, const String& v);
String cloudPassword();
void setCloudPassword(const String& v);
String configMessage();                          // bản tin <base>/config (ConfigBuilder.cs)
/// Nhãn/đơn vị/ngưỡng hiển thị của field (MetaDescriber của GatewayApp): ngưỡng chỉ có với kiểu bồn/đồng hồ.
struct FieldLook { String devTitle, label, unit; bool hasLow = false, hasHigh = false; double low = 0, high = 0; };
/// Tra nhanh g_raw["Fields"]["<child>.<field>"]: ArduinoJson tìm tuyến tính nên tra từng field của cấu hình 1024 field là O(n²) (vài
/// giây, giữ main quá hạn watchdog). Dựng một lần cho mỗi lượt duyệt, chỉ sống trong lúc còn giữ Lock.
class FieldIndex {
 public:
  explicit FieldIndex(JsonObjectConst fields);
  [[nodiscard]] JsonObjectConst find(const String& child, const String& field) const;
 private:
  std::vector<std::pair<const char*, JsonObjectConst>> v_;   // xếp theo khoá
};
FieldLook fieldLook(const Field& f, const FieldIndex* index = nullptr);
ArduinoJson::Allocator* jsonPsram();             // bộ cấp phát PSRAM cho tài liệu JSON lớn (cấu hình)

// ---------------------------------------------------------------- net.cpp: cấu hình IP (NVS, tách khỏi ApiConfig — admin đẩy cấu hình thiết bị không đụng tới)
struct NetCfg { bool dhcp = false, autoIp = false; String ip, mask, gw, dns; };   // autoIp: DHCP, không có thì NET_AUTO_IP (dhcp = true)
NetCfg netLoad();
String netValidate(const NetCfg& n);             // "" = hợp lệ
void netSave(const NetCfg& n);
void netReset();                                 // về mặc định: tự động
void netApply();                                 // gọi sau ETH.begin(): IP tĩnh → ETH.config, DHCP → để nguyên
void netLoop();
bool netTempIp(const String& ip, uint32_t sec);    // đổi tạm IP Ethernet để với tới module còn ở IP xuất xưởng; false = Ethernet đang là đường ra mạng                                  // main: chế độ tự động — hết hạn chờ DHCP thì dùng NET_AUTO_IP, rút cáp thì xin lại
bool netIsDhcp();                                // Ethernet đang lấy địa chỉ bằng DHCP (không phải IP tĩnh / NET_AUTO_IP)
void netTcpAlive();                              // modbus.cpp: một thiết bị Modbus TCP vừa trả lời (giữ địa chỉ tự động)
bool netDnsAuto();                               // IP tĩnh mà DNS để trống (hoặc DNS công cộng cũ) → dùng DNS của mạng (wifi.cpp đồng bộ)
String netPref();                               // đường ra Internet ưu tiên: "auto" | "wifi" | "eth" (NVS net_pref, PUT /api/network {Pref})
// wifi.cpp: Wi-Fi station song song với Ethernet (cấu hình qua LAN: API /api/wifi*)
void wifiBegin();
void wifiLoop();
bool wifiApOn();                                 // đang phát Wi-Fi cài đặt (captive DNS cần trả lời nhanh)
void serialCfgLoop();                            // serialcfg.cpp: cài Wi-Fi qua cáp USB (dòng JSON, trả "@@{…}")                                 // gọi trong loop(): bật/tắt hotspot cài đặt tuỳ có dây / có Wi-Fi hay không
bool netEthUp();                                 // Ethernet đã cắm dây và có IP
String wifiScanJson();                           // [{Ssid,Rssi,Open}]
String wifiStatusJson();                         // {Supported,Saved,Connected,Ssid,Rssi,Ip,Mac} — không có mật khẩu
void wifiScanStart();                              // quét NỀN (trang cài đặt điện thoại): đặt yêu cầu rồi trả ngay — quét làm hotspot cài đặt gián đoạn vài giây
String wifiScanState();                            // {Scanning,Age(s, -1 chưa quét),Nets:[{Ssid,Rssi,Open}]} — giữ kết quả để trang hỏi lại sau khi rớt hotspot
String wifiConnectRequest(const String& ssid, const String& pass);   // nối NỀN: "" = đã nhận; khác "" = mã lỗi (busy, wifi_ssid_too_long, wifi_password_length)
String wifiJobJson();                              // {Busy,Op,Done,Ok,Err,Ssid} của lần nối nền gần nhất
bool wifiConnect(const String& ssid, const String& pass, String& err);   // nối thử rồi mới lưu; ssid rỗng = quên mạng
// Địa chỉ đang dùng: Ethernet nếu có IP, không thì Wi-Fi (board chỉ có Wi-Fi vẫn cài đặt/chạy cloud như khi cắm dây).
IPAddress netIp();
bool netUp();
bool netUplink();                                // có đường THẬT ra mạng (dây hoặc Wi-Fi đã nối) — KHÔNG tính IP của hotspot cài đặt
IPAddress netIpFor(const IPAddress& peer);       // IP của giao diện cùng mạng con với peer (Wi-Fi hay Ethernet) — cho gói tìm thiết bị
String netMaskFor(const IPAddress& peer);
void netLan(String& wifi, String& eth);          // địa chỉ LAN đang dùng ("" = không có) — báo server để webapp chủ trạm hiện "Mở cài đặt tại chỗ"
bool netApClient(const IPAddress& peer);         // gói đến từ máy đang nối Wi-Fi cài đặt (hotspot PLCIOT-xxxx, 192.168.4.x)
String netMask();                                // subnet đang dùng (cho gói tìm thiết bị)

// ---------------------------------------------------------------- crypto.cpp: danh tính ECDSA P-256 (khớp GatewayIdentity.cs)
void cryptoBegin();
String idPublicKey();                            // SPKI DER base64url
String idHw();                                   // 20 ký tự Crockford của SHA-256(SPKI)
String idSign(const String& msg);                // chữ ký IEEE P1363 base64url
bool verifyCmd(const String& payload, const String& mqttId, const String& keyB64u, String& unsignedOut);   // miền "cmd1"
void cmdMacWarmup(const String& mqttId, const String& keyB64u);  // tính sẵn khoá HMAC lệnh (ECDH, một lần) — gọi sau khi nối MQTT
bool verifySigned(const char* domain, const String& payload, const String& mqttId, const String& keyB64u, String& unsignedOut);   // "<domain>|<mqttId>|<json>" (rpc1…)
bool verifySig(const String& spkiB64u, const String& msg, const String& sigB64u);   // ECDSA P-256 P1363, khoá SPKI
std::vector<uint8_t> tlsCertDer();               // chứng chỉ TLS tự ký từ khoá danh tính (dấu nhận dạng = idHw)
struct mbedtls_pk_context;
mbedtls_pk_context* idKey();
String b64u(const uint8_t* p, size_t n);
std::vector<uint8_t> fromB64u(const String& s);
String sha256Hex(const uint8_t* p, size_t n);
String fingerprint();                            // XXXX-XXXX (để người duyệt đối chiếu)

// ---------------------------------------------------------------- io.cpp: DI/DO, LED, còi, nút BOOT
void ioBegin();
uint8_t ioDi();                                  // DI đã lọc rung (task nền lấy mẫu 2 ms; xem io.cpp)
uint32_t ioDiCount(int ch);                      // số lần chuyển 0→1 (cạnh lên) của DI ch (0..7) sau lọc, 32 bit vòng
void ioDiCountSet(int ch, uint32_t v);           // đặt lại bộ đếm
/// Số liệu sườn của một DI. rises = ioDiCount (đặt lại được qua Modbus); riseSeq, falls CHỈ TĂNG (dùng để phát hiện sườn).
struct DiStats { uint32_t rises = 0, riseSeq = 0, falls = 0, stateMs = 0; };
DiStats ioDiStats(int ch);
void ioDiFallsSet(int ch, uint32_t v);           // chỉ để khôi phục sau khởi động lại có chủ đích
uint8_t ioDo();
uint32_t ioDoStateMs(int ch);                    // DO ch đã ở trạng thái hiện tại bao lâu (dừng ở kStateAgeCapMs)

// ---- GHI DO: MỌI đường ghi (lệnh cloud / LAN / Modbus slave, chương trình logic, hẹn giờ, script, xung) đi qua đây.
// Trọng tài chung: chế độ an toàn → thời gian tối thiểu bật/tắt → điều kiện + liên động (offlineGuard). Lệnh TẮT chỉ bị thời gian tối thiểu.
// Ai nhường ai (script nhường hẹn giờ / tay, khoá, lease…) vẫn do nguồn gọi quyết trước khi đề nghị.
// [[nodiscard]] trên kiểu: MỌI hàm trả DoWhy buộc người gọi xét kết quả (Soft AUTOSAR — lỗi tường minh, docs/CODING-STANDARD-MCU.md §7)
enum class [[nodiscard]] DoWhy : uint8_t { Ok, SafeMode, TooFast, Need, Interlock, Unavailable, Busy };
const char* doWhyCode(DoWhy w);                  // "" | safe_mode | wait | need | interlock | unavailable | busy
/// Gom đề nghị từng chân rồi ghi TCA9554 MỘT lần; giữ IoLock suốt vòng đời. Liên động tính cả các chân đã nhận trước đó trong đợt.
class DoBatch {
 public:
  DoBatch();
  [[nodiscard]] uint8_t from() const { return from_; }
  [[nodiscard]] uint8_t to() const { return to_; }
  DoWhy request(int ch, bool on, String& why);   // ch 0..7; why chỉ điền khi Need / Interlock
  [[nodiscard]] bool commit();                   // false = không ghi được (to() trở về from())
 private:
  IoLock lock_;
  uint8_t from_, to_;
};
DoWhy doRequestMask(uint8_t mask, String& why);  // lệnh tay: được cả mặt nạ hoặc không đổi gì; ghi xong thì logic nhường các chân đó
DoWhy doPulse(int ch, uint32_t ms, String& why); // chân đang TẮT: bật, firmware tự tắt sau ms (kPulseMinMs..kPulseMaxMs). Đang bật: Busy
void ioPulseCancel(uint8_t mask);                // nguồn gọi chuyển sang giữ mức: bỏ hẹn tắt
uint8_t ioPulsing();                             // các chân đang trong xung
void ioPulseTick();                              // main, mỗi lượt loop: tắt xung đã đến hạn
uint32_t ioPulseNextMs();                        // còn bao lâu tới xung kế tiếp (UINT32_MAX = không có)
void ioDoForce(uint8_t mask);                    // ghi KHÔNG qua trọng tài: chỉ để tắt hết trước khi khởi động lại (và máy giả lập)
bool ioDoOk();                                   // TCA9554 đang trả lời và thanh ghi khớp trạng thái mong muốn (false = DO không tin được)
// Bảo vệ tiếp điểm relay: thời gian tối thiểu giữa hai lần ĐỔI trạng thái của từng DO. Nguồn: cấu hình board (field Unit 0 có MinToggleMs)
// và PC đang giữ lease (DoMinMs gửi kèm nhịp tim); lấy giá trị LỚN hơn. Chặn mọi đường ghi DO: engine/cloud, API LAN, Modbus TCP slave.
void ioDoMinCfg(const uint32_t* ms8);           // từ cấu hình board (storeApply)
void ioDoMinLease(const uint32_t* ms8);         // từ PC giữ lease (chỉ hiệu lực khi lease còn)
uint32_t ioDoWaitMs(uint8_t mask);              // ms còn phải chờ trước khi được đặt DO = mask (0 = được ngay)
uint32_t ioDoLastChange(int ch);                // millis lần đổi trạng thái gần nhất của DO ch (0..7); 0 = chưa đổi lần nào
void ioLed(uint8_t r, uint8_t g, uint8_t b);
void ioBeep(int ms);
void ioLoop();                                   // nút BOOT (main)
#ifdef FW_DEV_PUBKEY2
void ioBootVirtual(uint32_t ms);                 // bản dev: coi như BOOT được giữ ms (test tự động qua USB); gọi từ task nào cũng được
#endif
bool ioButtonBusy();                             // nút BOOT đang giữ: main thức dày hơn để đo thời gian giữ
void ioTick();                                   // main, mỗi kIoTickMs: kiểm TCA9554 + safetyTick + offlineTick

// ---------------------------------------------------------------- modbus.cpp
void modbusBegin();
void modbusReconfigure();                        // sau khi cấu hình đổi (baud/parity/host)
/// Kết quả giao dịch Modbus / RS485: mã TƯỜNG MINH, không cấp phát (trước là String err — mỗi lần thiết bị mất kết nối lại cấp phát).
/// [[nodiscard]] trên kiểu: bỏ qua kết quả = lỗi biên dịch (-Werror=unused-result). Tên mã (mbErrCode) giữ đúng chuỗi cũ của API / JSON.
enum class [[nodiscard]] MbErr : uint8_t {
  Ok, Timeout, ShortFrame, WrongUnit, BadCrc, BadFrame, BadRange, NoRtu, NoTcp, ConnectFailed, ModemOwnsBus, Unsupported,
  IllegalFunction, IllegalAddress, IllegalValue, SlaveFailure, Exception, TxFailed, SafeMode, TooFast, LogicNeed, LogicInterlock, DoUnavailable,
};
const char* mbErrCode(MbErr e);                  // "" | timeout | short_frame | … | toggle_too_fast | logic_need | do_unavailable
/// Đọc count thanh ghi vào out (out.size() ≥ count, không thì BadRange) · ghi words (1..123 thanh ghi).
MbErr mbRead(const Field& f, int addr, int count, Span<uint16_t> out);
void tcpConnectMs(uint8_t lane, uint32_t ms);          // modbus.cpp: thời gian chờ nối của luồng (0 = mặc định kModbusTcpMs)
void tcpStatsDiag(JsonObject out);                    // modbus.cpp: Diag.Poll.Tcp — thời gian trung bình / lớn nhất mỗi giao dịch Modbus TCP, tách phần chờ trả lời
uint8_t tcpLaneOf(const Field& f);                      // modbus.cpp: luồng TCP phụ trách máy (host:port) của field — chọn khoá bus + khe kết nối
void tcpLaneSet(const std::vector<std::pair<Field, uint8_t>>& hosts);   // engine.cpp (lúc dựng kế hoạch): phân máy cho các luồng
MbErr mbWrite(const Field& f, int addr, Span<const uint16_t> words);
// debug từ xa: gửi byte thô trên RS485 (khung truyền tạm), nhận tới khi dây im; crc16 Modbus
MbErr rs485Raw(int baud, const String& parity, Span<const uint8_t> tx, Span<uint8_t> rx, size_t& got, uint32_t waitMs);
uint16_t crc16(Span<const uint8_t> p);
int debugRun(const String& body, String& resp);   // debug.cpp — chỉ gọi từ apiRpc

// Modem 4G chiếm cổng RS485: modbusReconfigure đặt UART cho modem, giao dịch Modbus RTU ngoài bị từ chối ("modem_owns_rs485").
[[nodiscard]] bool rs485ModemOpen(int baud, uint32_t mode = SERIAL_8N1);   // đặt UART theo baud + khung (8-N-1 / 8-E-1 / 8-O-1); false = modem đã tắt
[[nodiscard]] size_t rs485ModemRead(Span<uint8_t> buf);   // đọc những byte đang chờ (không chặn), trả số byte
[[nodiscard]] bool rs485ModemWrite(Span<const uint8_t> p); // false = không ghi đủ (modem tắt / UART không phải của modem)
uint32_t rs485ModemErrors();                     // lỗi UART (tràn, sai khung) từ lúc khởi động
int rs485ModemLastError();                       // mã lỗi UART gần nhất (hardwareSerial_error_t)

// ---------------------------------------------------------------- modem.cpp: modem 4G USR-DR502 trên RS485 (docs/MODEM-4G.md)
void otaDryRun();                                // bản dev: tải firmware qua MQTT, không ghi flash
void modemBegin();                               // storeBegin: đọc /modem.json (sau LittleFS)
// netmeter.cpp: đo dữ liệu theo đường mạng (Ethernet · Wi-Fi · 4G) theo ngày
void netMeterBegin();                            // sau LittleFS + ETH.begin
void netMeterLoop();                             // thread cloud: chen bộ đếm vào netif, ghi flash định kỳ
void netMeterFlush();                            // ghi flash ngay (trước khi khởi động lại)
void netMeterModem(uint32_t tx, uint32_t rx);    // modem.cpp: byte IP ước lượng qua 4G (mọi task)
String netMeterReport(uint32_t& sentDay);        // JSON {q:"net",d:[[ngày,ethTx,ethRx,wifiTx,wifiRx,4gTx,4gRx]]} từ ngày liền trước sentDay; cập nhật sentDay
void netMeterDays4g(JsonArray out);              // [[ngày, byte 4G]] cho gói q:"sim"
void modemStart();                               // setup: chạy task "modem"
void modemForget();                              // xoá dữ liệu chủ
bool modemEnabled();
int modemBaud();
// Đường dữ liệu 4G: modem là ống TCP trong suốt tới broker; board nối TLS vào cầu 127.0.0.1:modemLinkPort().
int modemDataMode();                             // 0 không dùng 4G · 1 4G cùng đường khác · 2 chỉ 4G (dẫn xuất từ modemRoute)
String modemRoute();                             // thứ tự ưu tiên đường nối cloud: d dây · w Wi-Fi · g 4G (vd "dwg"); không có modem thì không có 'g'
bool netWifiUp();                                // Wi-Fi (STA) đã có IP
void netPreferChannel(char ch);                  // đặt đường mặc định của hệ điều hành cho kết nối trực tiếp: 'd' dây · 'w' Wi-Fi
void modemLinkWant(bool on);                     // thread cloud: có cần đường dữ liệu lúc này không
bool modemLinkReady();
uint32_t modemLinkEpoch();                       // đếm số lần đường dữ liệu 4G vừa sẵn sàng (đổi = modem khởi động lại / nối lại)
uint16_t modemLinkPort();                        // socket A (MQTT)
uint16_t modemApiPort();
uint16_t modemDirectPort();                      // socket C (MQTTS thẳng tới VPS)
bool modemHasDirect();                           // modem đã nhận cấu hình socket C
void modemForceCloudflare(bool on);              // đường thẳng hỏng → bật socket A (modem khởi động lại); ổn lại → tắt (tiết kiệm data nền)
bool modemCloudflareOn();                        // socket A đang bật ở modem
bool modemTakeLocalFault();                      // phiên vừa đứt do mất byte tại chỗ (nối lại nhanh được)
String modemTakeFault();                         // lý do đứt phía modem gần nhất (RS485 mất byte, modem không gửi được, đóng đường 4G) rồi xoá; "" = không có
uint32_t modemSockATxAt();                       // millis() của khung kênh MQTT phát lên modem gần nhất (0 = chưa)
void modemUpNote();                              // thread cloud: vừa ghi dữ liệu vào phiên TLS đi qua cầu 4G (đo thời gian tới lúc lên modem)
void modemTraceDump();                           // xin task modem in nhật ký khung gần nhất (PUBACK về chậm)
void cloudAckStats(JsonObject out);              // thời gian chờ PUBACK của tin QoS 1 (chẩn đoán đường truyền)
void cloudDevBusy(int n, int retryAfterSec);      // bản dev: n lần nối kế tiếp bị giả lập "server bận" (503 + Retry-After)
void cloudDevProbe(int n, int gapMs);            // bản dev: gửi n gói thử QoS 1 (ack giả, không đóng cắt gì)
void modemDevLoss(int txPct, int rxPct);       // bản dev: thử chống mất gói                         // socket B (HTTPS tới modemApiHost())
String modemApiHost();
bool cloudVia4g();                               // cloud.cpp: đường ra server hiện là modem 4G
void modemLinkResult(bool ok);                   // thread cloud: nối cloud qua 4G được / hỏng
String modemPut(JsonObjectConst in);             // main: lưu cài đặt {Enabled,Baud,Apn,User,Pass,Auth,CheckHours}; "" = ok
bool modemRaw(const String& list);   // bản dev: dò lệnh AT qua cáp USB
bool modemProfile(JsonObjectConst q, JsonDocument& o);   // xem / thay / bỏ hồ sơ cấu hình modem (dữ liệu); false = hồ sơ sai
String modemRun(const String& op);               // xếp một việc: apply | reset (khôi phục gốc + cấu hình chuẩn) | info | restart | balance | data | promo; "" = ok
String modemSimReport();                         // JSON {q:"sim",auto:1,tx,rx,days,info}: báo hằng ngày lên server (webapp Quản lý 4G đọc)
bool modemAtRemote(const String& id, JsonArrayConst cmds, String& err);   // sys modem_at (server ký): xếp loạt lệnh AT chỉ đọc cho task modem
bool modemSmsRemote(const String& id, const String& to, const String& text, String& err);   // sys modem_sms (server ký): SMS tới đầu số nhà mạng 3 chữ số
bool modemTakeAtResult(String& out);             // kết quả loạt lệnh (JSON fwq q:"sim") đang chờ gửi lên server
void modemAtResultSent();
void modemStatus(JsonObject out);                // cài đặt (không có mật khẩu) + thông tin SIM + trả lời của tổng đài

// ---------------------------------------------------------------- slave.cpp: CHẾ ĐỘ GATEWAY (lease) + Modbus TCP slave
// Mặc định board chạy ĐỘC LẬP: tự đọc thiết bị, đẩy MQTTS lên cloud. Khi một PC admin (GatewayApp/C# gateway) xin LEASE qua API mã hoá
// (POST /api/lease, gia hạn bằng nhịp tim) board chuyển sang chế độ GATEWAY: tạm dừng MQTTS, KHÔNG poll RS485 cho cloud, mở Modbus TCP slave
// cho đúng IP đó. Unit 0 = I/O board (FC01/02/03/04/05/06/16, xem modbus.cpp); Unit n ≠ 0 = cầu sang RS485 (board vẫn là master RS485).
// Mất nhịp tim quá hạn → tự về độc lập.
bool leaseActive();
IPAddress leaseHolder();
void leaseSet(const IPAddress& ip, uint32_t ttlMs);
void leaseRelease();
uint32_t leaseRemainingMs();
bool slaveLoop();                                // true = đang phục vụ PC giữ lease (thread lan không ngủ lâu)

// ---------------------------------------------------------------- engine.cpp: đọc theo chu kỳ, giá trị, ghi
extern bool g_running;
extern String g_status;                          // online | plc_fault | no_devices | đã dừng — task poll ghi (giữ Lock); task khác đọc qua engineStatus()
String engineStatus();                           // bản sao g_status (giữ Lock) — String đọc trong lúc task khác gán là dùng vùng nhớ đã giải phóng
void engineBegin();
void engineDiChanged();                          // task di: DI vừa đổi mức (đã lọc rung) → thread poll cập nhật ngay, không chờ vòng RS485
void engineRestart();                            // cấu hình đổi: bỏ giá trị cũ, đọc lại ngay
/// "" = ok, còn lại mã lỗi (read_only, value_out_of_range, logic_need…). byLogic = lệnh do chương trình logic (offline.cpp) quyết định.
[[nodiscard]] String engineWrite(const String& child, const String& key, double v, bool byWire, bool byLogic = false);
void engineValues(JsonObject out);               // "child.field" → số (cho GET /api/state)
String engineTelemetry();                        // {"schema":2,"d":{child:{khoá:số}}}; rỗng = chưa có giá trị
std::vector<String> engineTelemetryParts(size_t budget = 3800);   // gói để gửi: 1 gói chung, vượt budget thì tách theo thiết bị (part/parts)
void engineAges(JsonObject out);                 // "child.field" → ms từ lần đọc được gần nhất (field chưa đọc được lần nào: không có)
int32_t engineAgeMs(const String& key);
void engineSensorFaults(JsonArray out);          // cảm biến đang ngoài dải hợp lệ (NE43): [{Key, Value, Since}] — chẩn đoán
bool engineHasValues();                          // vòng đọc gần nhất có ít nhất một giá trị (telemetry không rỗng)
bool engineLatest(const String& key, double& v); // giá trị vòng đọc gần nhất, KỂ CẢ ngoài dải NE43 (đúng như telemetry gửi đi)
bool engineValue(const String& key, double& v);  // giá trị mới nhất "child.field" (false = vòng đọc gần nhất không có)          // -1 = chưa từng đọc được (logic dùng: tuổi quá lớn → coi như mất cảm biến)
bool engineBad(const String& key);               // giá trị đang ngoài dải hợp lệ (NE43)
uint32_t engineSeq();
[[nodiscard]] uint32_t engineLoops();              // vòng đọc đã chạy xong (tăng cả khi chưa cấu hình thiết bị nào) — "thread đọc còn sống"
void cloudDiag(JsonObject out);                  // nhịp gói giám sát: Sent, GapLastMs, GapMaxMs, Late (cách > kTeleLateMs)
void engineDiag(JsonObject out);                 // vòng đọc: số chu kỳ, số cấp phát heap của thread poll lần cuối / lớn nhất (phải 0 khi ổn định)
void engineProbe(const std::vector<Field>& fs, std::vector<double>& out, std::vector<String>& errs);   // đọc thử (không đụng giá trị đang chạy)                            // tăng mỗi chu kỳ đọc xong

// ---------------------------------------------------------------- alert.cpp: cảnh báo ngưỡng tính tại gateway (AlertEngine.cs)
void alertEvaluate(std::vector<String>& fired);    // main, mỗi chu kỳ đọc: so giá trị vừa đọc với ngưỡng (không cấp phát trừ khi phát cảnh báo)
// ---------------------------------------------------------------- backfill.cpp: dữ liệu lúc mất cloud → gửi bù khi nối lại (LocalHistoryDb.cs)
bool backfillDue(bool cloudOk);                  // đang offline và tới mốc ghi (không cấp phát): chỉ khi đó mới dựng gói cho backfillRecord
void backfillRecord(const std::vector<String>& parts, bool cloudOk);   // gọi mỗi chu kỳ đọc (các phần của engineTelemetryParts); tự lấy mẫu theo LocalHistoryIntervalSec
bool backfillNext(String& payload);                           // gói bù kế tiếp {"schema":2,"bf":1,"ts":…,"d":…}; false = hết
void backfillAck();                                           // gói vừa lấy đã gửi xong → bỏ khỏi hàng đợi
size_t backfillPending();

// ---------------------------------------------------------------- api.cpp: API LAN cho GatewayApp + tìm thiết bị UDP
bool apiAdminToken(const String& authHeader);    // header "Bearer <token>" là phiên của PC quản trị đã đăng nhập
String apiRpcCaller();                           // yêu cầu đang xử lý đến từ GatewayAdmin qua relay: tên máy ("" = LAN)
bool apiWindowOpen();                            // đang trong cửa sổ cài đặt tại chỗ (nhấn BOOT / chưa có chủ / chủ mở từ webapp)
bool apiWindowAtBoard();                         // cửa sổ mở tại board (không phải từ webapp)
bool apiOpenWindowRemote(uint32_t ms);           // chủ trạm mở từ webapp; false = board đang bị khoá
bool apiTryTake();                               // giữ khoá API nếu đang rảnh (không chờ)
void apiGive();
// ---------------------------------------------------------------- claim.cpp: kích hoạt board chưa có chủ (mã lấy trước / link + QR)
void claimTick();                                // thread cloud
void claimSetCode(const String& code);
void claimState(JsonObject account);             // CodeSaved, Msg, ClaimUrl, Qr — CHỈ cho người đứng cạnh board
void claimForget();
void apiApplyChange(const char* why);            // lưu g_raw → áp dụng → đọc lại → nối lại cloud, tăng g_rev
// mobile.cpp: TRANG CÀI ĐẶT BẰNG ĐIỆN THOẠI cho kỹ thuật viên (https://<IP>/m) — RS485 theo mẫu thiết bị từ server + DI/DO + đọc/ghi thử.
// Phiên "kỹ thuật viên": nhấn BOOT, chỉ chạm được thiết bị RS485/DI/DO (không thấy cloud/logic/PC quản trị). Tắt hẳn khi chạy thật (NVS m_off).
bool mobileHandle(const HttpRequest& q, HttpResponse& r);   // true = đã xử lý (đường /m, /api/m/*)
bool mobileEnabled();
bool mobileApWanted();
void mobileEndSetup(const String& by);            // kết thúc phiên cài đặt tại chỗ (KTV "Chạy bình thường" / chủ trạm trên webapp)
void cloudNoteUpdating();                        // sắp tải kiểu đứng chờ (HTTPS): báo status "updating" cho webapp
bool cloudControlBusy();                         // cloud.cpp: vừa có lệnh điều khiển — việc phụ nên nhường
void cloudGoingDown(const char* st);             // chỉ trong thread cloud (main dùng cloudRequestGoingDown)
void cloudRequestGoingDown(const char* st);      // main: nhờ thread cloud báo trạng thái + ngắt MQTT gọn (không chặn)
bool cloudGoingDownDone();             // cloud.cpp: sắp khởi động lại → status "rebooting" + ngắt MQTT GỌN (không bắn "offline" oan)                           // đang lắp đặt (nhấn BOOT / có KTV đăng nhập) → phát Wi-Fi cài đặt PLCIOT-xxxx
void mobileSetEnabled(bool on, const String& by);
void apiBegin();
bool apiUnclaimed();                             // board chưa có chủ: chưa PC quản trị, chưa tài khoản
bool apiLoop();                                  // true = vừa phục vụ một kết nối / gói (thread lan không ngủ lâu)
bool apiStarted();                               // cổng HTTPS/HTTP + tìm thiết bị đã mở (đường nạp firmware qua LAN còn dùng được)
void apiCloseWindow();                           // kết thúc cài đặt tại chỗ (KTV bấm "Chạy bình thường")
void apiOpenWindow(uint32_t ms);                 // mở ghép PC admin mới trong khoảng này (nút BOOT / lúc khởi động)
void apiForgetAdmins();                          // reset: xoá danh sách PC admin đã ghép
/// Cài đặt từ xa (gw/<id>/rpc đã kiểm chữ ký server): chạy một route API LAN được phép từ xa. Trả mã HTTP, resp = thân trả lời.
/// appr = mã duyệt của chủ trạm (bắt buộc với PUT /api/offline — đổi chương trình logic).
int apiRpc(const String& method, const String& path, const String& body, const String& adm, const String& appr, String& resp);
/// Cài đặt qua cáp USB: chạy một route /api/* với quyền đầy đủ như tại board (serialcfg.cpp, lệnh "api"). Trả mã HTTP.
int apiUsb(const String& method, const String& path, const String& body, String& resp);

// ---------------------------------------------------------------- cloud.cpp
void cloudBegin();
void cloudLoop();
void cloudWait();                                // thread cloud: ngủ chờ gói MQTT đến (select) / tác vụ gửi — CPU nghỉ
void cloudSetTask(TaskHandle_t t);
void cloudRestart();                             // cấu hình cloud đổi: nối lại
bool cloudWanted();                              // cấu hình cần MQTT (đã cài cloud, không bị PC giữ lease) — dù đang có mạng hay không
bool cloudLinkOk();                              // MQTT đang nối (đường mạng hiện tại ra được Internet)
void cloudOnNewData();                           // main (engine chốt vòng đọc): cảnh báo, gửi bù, đánh dấu cần gửi telemetry
void cloudExpedite();                            // logic tại biên vừa đổi đầu ra: gửi telemetry ngay
String cloudStateName();                         // Disabled | Disconnected | Connecting | Connected (CloudState của C#)
uint32_t sockOpenNow();                              // đếm socket lwIP đang mở ngay lúc gọi
bool sockCanOpen();                                 // còn chỗ mở thêm socket (chừa kSockReserve cho cloud / cầu modem)
void sockSample();                                  // sockmon.cpp: đếm socket lwIP đang mở, log khi gần cạn
void sockDiag(JsonObject o);
void cloudPinIdleTele(bool on);                     // bản dev (thang tải): bỏ qua nhịp lưu server đẩy xuống — gói giám sát luôn đi theo CloudTelemetryMinMs
bool cloudPublishFwq(const String& json);        // gw/<id>/fwq: hỏi server thông tin / một đoạn firmware qua MQTT (khi HTTPS hỏng)
// Việc cloud do admin yêu cầu (POST /api/cloud): register (value = LoginResult JSON) | enroll (value = QR). Trả (ok, câu báo).
bool cloudAction(const String& action, const String& api, const String& value, String& msg);
/// Ghép PC bằng webapp (OTP) thay cho nút BOOT: hỏi server (VPS hoặc server cài trên PC trong LAN) tài khoản của phiên webapp
/// có sở hữu board này không. false + why khi không (chưa đăng ký cloud, không có server, không phải chủ…).
bool cloudOwnsBoard(const String& webToken, String& why);
bool timeSynced();
/// Số đo cho sức khoẻ board (health.cpp): đường đang dùng + sóng (dBm; false = không đo được, vd dây), hàng đợi gửi đầy (%), thiết bị Modbus (engine.cpp).
bool cloudSignal(int& dbm, char* kind, size_t cap);
uint32_t cloudBacklogPct();
void healthNoteDrop();   // cloud.cpp: vừa rớt kết nối cloud (không tính lần khởi động)
int modemCsqNow();       // modem.cpp: CSQ gần nhất (-1 = chưa có)
struct EngHealth { uint32_t errPct = 0, latMs = 0, cycMaxMs = 0, pollMs = 0; char errName[32] = {}, latName[32] = {}; };
void engineHealth(EngHealth& h);   // lấy số đo cửa sổ vừa qua (cycMaxMs về 0 sau khi lấy)
int64_t nowMs();

// ---------------------------------------------------------------- safety.cpp: chế độ an toàn + tắt DO khi mất người điều khiển
// Chế độ AN TOÀN: khởi động lại bất thường (panic / watchdog / sụt áp) ≥ 3 lần liền, mỗi lần chạy chưa đủ 2 phút → DO giữ TẮT,
//   mọi lệnh BẬT bị từ chối ("safe_mode") cho tới khi chạy ổn định 30 phút (hoặc tắt nguồn bật lại — power_on xoá bộ đếm).
// Mất người điều khiển: xem Field::lossOffSec. "Người điều khiển" = MQTT cloud (chạy độc lập, cloud bật) hoặc PC giữ lease.
void safetyBegin();                              // sau wdtBegin (cần bootReason), trước ioBegin
bool safeMode();
uint32_t safetyBootFails();                      // số lần khởi động lại bất thường liên tiếp (gồm lần này)
void safetyLink(bool cloudExpected, bool lease, bool cloudUp);   // loop(): cloud có bật không, PC đang giữ lease không, MQTT đang nối không
void safetyTick();                               // main (ioTick): bộ đếm khởi động, hết chế độ an toàn
bool safetyLinkExpected();                       // có cần người điều khiển (cloud đã cài / PC từng giữ lease)
bool safetyLinkDown(uint32_t& downMs);           // đang mất người điều khiển; downMs = mất bao lâu

// ---------------------------------------------------------------- offline.cpp: chương trình logic (/offline.json): DO1..8 + đầu ra field RS485/TCP
void offlineBegin();                             // sau storeBegin: đọc /offline.json
void offlineLegacyLoss(const uint32_t* sec8);    // Field::lossOffSec theo chân (storeApply) — dùng khi chân chưa có trong file
void offlineTick();                              // task io (500 ms)
void offlineGet(JsonDocument& out);              // GET /api/offline: chính sách + trạng thái chạy
String offlinePut(JsonObjectConst in, uint32_t& rev, const String& via);   // PUT /api/offline: "" = ok | "rev_conflict" | câu báo lỗi; via = "LAN" | "từ xa: <máy admin>"
void offlineCloud(JsonObject out);               // chương trình gửi lên cloud (trong bản tin config): {rev,sha,tz,do:[…]}
/// Chương trình logic chặn lệnh: DO đang = cur, muốn = next. "" = cho phép | "logic_need" | "logic_interlock" (why = câu tiếng Việt).
/// Gọi được khi đang giữ IoLock (thứ tự IoLock → OLock). Lệnh TẮT luôn được phép.
String offlineGuard(uint8_t cur, uint8_t next, String& why);
void offlineTest(uint32_t sec);                  // thử mất mạng sec giây (0 = dừng)
/// Đầu ra là field của thiết bị RS485 / Modbus TCP: chặn lệnh BẬT (điều kiện, liên động — kể cả khi không rõ trạng thái). "" = cho phép.
/// Gọi KHÔNG giữ Lock/IoLock (engineWrite, trước khi ghi).
String offlineGuardField(const String& key, double v, bool byLogic, String& why);
void offlineFieldWritten(const String& key, double v, bool byLogic);   // ghi xong (mọi nguồn): cập nhật trạng thái, thao tác tay → nhường
void offlineDrainWrites();                       // task đọc (engine.cpp): thực hiện lệnh ghi field chương trình đã xếp hàng
void offlineNoteManual(uint8_t changed);         // DO đổi bằng tay (API LAN) — chân đang chạy logic offline thì nhường

uint8_t offlineOwnedDo();                        // DO đang trong giờ hẹn / chủ trạm cho chạy tự động / logic mất mạng đang chạy (script nhường)
bool offlineOwnsField(const String& key);        // như trên, cho đầu ra là field
int offlineTzMin();

// ---------------------------------------------------------------- script.cpp: script logic Berry (/script.json) — docs/GATEWAY-SCRIPT.md
void scriptBegin();                              // sau offlineBegin
String scriptPut(JsonObjectConst in, uint32_t& rev, const String& via);   // {Rev, Src, Name, Id, Ver}; Src "" = gỡ. "" = ok
void scriptGet(JsonDocument& out);               // script đang chạy, trạng thái, nhật ký, giới hạn từng thiết bị
void scriptIoTick();                             // main, sau offlineTick: áp lệnh DO qua mọi lớp chặn
void scriptDrainWrites();                        // task đọc: ghi thiết bị RS485 / Modbus TCP
void scriptNoteManual(uint8_t changed);          // DO bị đổi tay / tự tắt vì chạy quá lâu
void scriptNoteManualField(const String& key);

// ---------------------------------------------------------------- ota.cpp: cập nhật firmware có DUYỆT + chữ ký + tự quay lại; nhật ký sự kiện
// Board có chủ (đã gắn tài khoản cloud): chỉ cài trong 15 phút sau khi chủ trạm bấm "Cho phép cập nhật" trên webapp (sys ota_allow).
// Mọi bản cài phải có chữ ký nhà phát triển `fw1|<sha256>|<phiên bản>` khớp FW_SIGN_PUBKEY (fwkey.h).
void otaBegin();                                 // sau storeBegin: phát hiện vừa cập nhật / vừa quay về bản cũ
void otaLoop();                                  // loop(): xác nhận bản mới khi khoẻ (hoặc quay về), tải từ server khi vừa được duyệt
void otaDevLoss(int pct);                       // CHỈ bản dev (serialcfg dev.otaloss): rơi pct % gói trả lời firmware để thử hỏi lại
void otaCancel(const String& by);                // tín hiệu ota_cancel có chữ ký server: dừng tải, đóng cửa sổ cho phép
void otaAllow(uint32_t ttlSec, const String& by, const String& want);   // tín hiệu ota_allow có chữ ký server (want = bản chủ trạm chọn)
bool otaApproved(String& why);
String otaNonce();                                 // GET /api/ota/nonce: mã dùng một lần cho lệnh cho phép chuyển qua gateway PC
bool otaAllowRelay(const String& packet, const String& via, String& err);   // POST /api/ota/allow: ota_allow server ký kèm nonce
String otaStatusJson();                          // GET /api/ota (kèm kết quả kiểm tra sức khoẻ khi bản mới đang chờ xác nhận)
bool otaStart(size_t total, const String& ver, const String& shaHex, const String& sig, const String& src, String& err);
bool otaWrite(const uint8_t* p, size_t n, String& err);
bool otaFinish(String& err);                     // đối chiếu SHA-256 → đặt bản mới → khởi động lại sau 1,5 s (qua enterSafeState)
void otaAbort();
/// gw/<id>/fw (server → board): thông tin firmware / một đoạn firmware qua MQTT. Đường dự phòng khi HTTPS tới server hỏng mà MQTT vẫn nối
/// (vd. RAM trong phân mảnh: mbedTLS chỉ cấp phát RAM trong, kết nối MQTT TLS mở sẵn thì không cần cấp mới). Chữ ký + SHA-256 kiểm như mọi đường.
void otaOnFw(const uint8_t* p, size_t n);
/// Lệnh {sys:"reboot"} có chữ ký server (chủ trạm bấm trên webapp, step-up): TẮT DO rồi khởi động lại sau vài giây.
void otaRemoteReboot(const String& by);
String netDiag(const String& url);               // chẩn đoán HTTPS lỗi: DNS / TCP 443 / TLS + RAM trong (câu tiếng Việt)
// diag.cpp: hộp thư chẩn đoán — lần rớt + lỗi kèm giờ, giữ trên board (/diag.log) tới khi gửi được lên server
void diagAdd(const char* cause, const char* text, uint32_t count, int64_t at);   // lỗi (at: epoch giây, 0 = bây giờ)
void diagEvent(const char* type, const char* text);                             // từ evLog: chỉ lấy sự kiện lỗi
void diagDropBegin(const char* cause, const char* text, const char* via, uint32_t upSec, uint32_t rxIdleSec, uint32_t txIdleSec);
void diagDropRetry(const char* err);                                            // một lần nối lại hỏng
void diagDropEnd();                                                             // nối lại được
void diagService(bool linked, bool (*send)(const String&));                     // thread cloud, mỗi lượt: gửi + ghi flash đúng nhịp
void diagFlush();                                                               // trước khi khởi động lại / abort

// errlog.cpp: nhật ký LỖI NGHIÊM TRỌNG (chỉ lỗi cần kỹ sư sửa — không phải lỗi môi trường như mất mạng / Modbus): /errors.log
void logErr(const char* fmt, ...) __attribute__((format(printf, 1, 2)));   // NOLINT(cert-dcl50-cpp): như logf; mọi thread, không heap
bool errLogPending();
void errLogFlush();                               // main: ghi lỗi đang chờ xuống flash (gọi sau mỗi lượt + trước khi khởi động lại)
String errRecent(int n);                          // JSON mảng n dòng gần nhất (GET /api/errors)
void errBootCheck();                              // setup: khởi động lại bất thường + tóm tắt core dump sau crash → nhật ký lỗi
void enterSafeState(const char* why);            // TẮT mọi DO + lưu bộ đếm DI — gọi trước MỌI lần khởi động lại có chủ đích
/// Nhật ký sự kiện (/events.log). alertOwner = cảnh báo bảo mật: gửi gw/<id>/alert k="sec.<type>" → thông báo đỏ về điện thoại chủ trạm.
void evLog(const char* type, const String& text, bool alertOwner = false);
String evRecent(int n);                          // JSON array các sự kiện mới nhất
bool evNextAlert(String& out);                   // cảnh báo bảo mật chờ gửi (cloudLoop)
void evAlertSent();
int httpsGet(const String& url, String& resp);
int engineDevFaults(char* names, size_t cap);      // số thiết bị (không phải I/O của board) không phản hồi + tên (phân cách ', ') — không cấp phát, gọi từ thread nào cũng được
void engineMemStats(JsonObject o);                 // engine.cpp: kích thước bảng tra / kế hoạch đọc (debug mem.detail)
int cfgPushApply(const String& body, String& resp);   // cloud.cpp: server đẩy cấu hình qua MQTT (rpc ký, appr "cfg")
int httpsViaCloud(const String& url, const String& body, const String& bearer, bool get, String& resp);   // cloud.cpp: nhờ task cloud (lõi 1) chạy một yêu cầu HTTPS — httpsJson gọi khi bị gọi từ lõi 0
int httpsGetOnCloud(const String& url, String& resp);   // cloud.cpp: như httpsGet nhưng chạy trên task cloud (core 1) — dùng từ task lan
int httpsPostOnCloud(const String& path, const String& body, String& resp);   // như httpsPost nhưng task cloud chạy (gọi từ task lan)
void cloudRunPendingGet();
int httpsPost(const String& path, const String& body, String& resp);   // cloud.cpp: POST JSON tới <server>/<path> (không token)
String httpsLastError();                          // cloud.cpp: tên lỗi ESP-IDF của lần HTTPS gần nhất ("" = không lỗi)   // cloud.cpp: GET HTTPS (CA của ESP-IDF)

// ---------------------------------------------------------------- wdt.cpp: watchdog phần mềm theo từng task + watchdog phần cứng cho chính nó
// MÔ HÌNH: VÒNG LẶP SỰ KIỆN trên MAIN THREAD + thread phụ chỉ chờ I/O (không thread nào được im lặng quá kMaxBlockMs):
//   main = loop() (core 1): HÀNG ĐỢI TÁC VỤ (actions.cpp) — MỌI logic / đổi trạng thái, lần lượt — + việc định kỳ (BOOT, ioTick, LED, RTC…)
//   "lan" (core 0): socket API LAN, Modbus TCP slave, Wi-Fi · "cloud" (core 1): socket MQTT, HTTPS, tải firmware
//   "modem" (core 0): modem 4G trên RS485 · "poll" (core 1): giao dịch RS485/TCP · "dns" (core 0): phân giải tên (lwIP chặn tới ~21 s) · "di" (core 0): lấy mẫu DI 2 ms
//   Thread phụ chờ xong → đẩy phần xử lý vào hàng đợi main (actRun / actPost).
// Mỗi task gọi wdtFeed() (hoặc wdtFeedSelf() trong hàm dùng chung) — mỗi thao tác chặn có timeout < kMaxBlockMs và báo sống giữa các bước.
// Quá hạn → ghi tên task vào NVS ("wdt") → khởi động lại (DO về TẮT ở ioBegin). Thiếu RAM kéo dài (rò bộ nhớ) → khởi động lại "mem".
enum WdId : uint8_t { WD_LOOP, WD_LAN, WD_CLOUD, WD_DNS, WD_POLL, WD_POLLT, WD_POLLT2, WD_POLLT3, WD_POLLT4, WD_DI, WD_MODEM, WD_SCRIPT, WD_SYNC, WD_COUNT };   // MỌI task phải có một slot (analyze.ps1 quy tắc R8)
void wdtBegin();                                 // gọi ĐẦU TIÊN trong setup(): ghi nhận lý do khởi động, chạy task giám sát
void wdtArm(int id, uint32_t timeoutMs);         // bắt đầu canh (hoặc đổi hạn) — gọi trong CHÍNH task đó (gắn task ↔ slot)
void wdtDisarm(int id);                          // thôi canh (task rảnh chờ việc vô hạn, vd. "dns")
void wdtFeed(int id);
void serialCfgUnstick();   // serialcfg.cpp: đọc cạn FIFO nhận USB (xem lỗi kẹt cổng ở đó)
void wdtFeedSelf();
void wdtWhere(const char* step);   // như wdtFeedSelf + ghi tên bước (chuỗi hằng): in kèm khi watchdog cắn task này
void wdtHwAttachSelf();                          // đưa thread đang chạy vào Task WDT CỨNG (kHwWdtSec, panic → khởi động lại)
void wdtHwFeed();                              // báo sống cho slot của task đang chạy (hàm dùng chung nhiều task: HTTPS, DNS, đọc thử…)
String bootReason();                             // lý do lần khởi động này: power_on | sw | panic | wdt:<task> | wdt:mem | brownout …
// heapmon.cpp: đếm cấp phát heap của CHÍNH thread gọi trong một đoạn (đường điều khiển chu kỳ không được cấp phát — docs/CODING-STANDARD-MCU.md)
enum class HeapSlot : uint8_t { Ctl, Poll, Apply };   // Ctl = nhịp điều khiển (ioTick) · Poll = thread poll một chu kỳ đọc · Apply = main chốt kết quả chu kỳ
void heapWatchStart(HeapSlot s = HeapSlot::Ctl);
uint32_t heapWatchStop(HeapSlot s = HeapSlot::Ctl); // số lần malloc/calloc/realloc/new của thread đó từ lúc Start
void ioCtlDiag(JsonObject out);                  // nhịp điều khiển (ioTick): số nhịp, thời gian dài nhất, số cấp phát heap lần cuối / lớn nhất
struct WdtHealth {
  uint32_t gapPct = 0, stackFreeMin = 0; const char* gapTask = ""; const char* stackTask = "";
  char gapOp[40] = {};    // thao tác chặn dài nhất của CHÍNH task im lâu nhất (vd "modbus 2900 ms"); rỗng = không ghi nhận
  char gapTop[56] = {};   // 3 task sát hạn nhất: "poll 45%, lan 30%, cloud 12%"
  char blkTop[112] = {};   // 3 thao tác chặn dài nhất trong cửa sổ: "https 2938 ms (cloud), store-save 120 ms (loop)…"
};
void wdtHealth(WdtHealth& h);                      // health.cpp: task im lâu nhất (% hạn watchdog, trong cửa sổ đo) + stack còn dư ít nhất
void healthService(bool linked, bool (*send)(const String&));   // health.cpp (thread cloud, mỗi lượt): đo + gửi khi vượt ngưỡng / đổi mức
void healthAttach(String& telemetry);             // health.cpp (thread cloud): chèn "hw":{số đo hệ thống} vào gói giám sát sắp gửi
void debugMemSnapshot(JsonObject out);            // debug.cpp: như op mem.detail (cho health.cpp gửi kèm khi vượt ngưỡng)
void healthLive(uint32_t sec, uint32_t holdSec);   // health.cpp: bật gửi mẫu sức khoẻ dày hơn (admin đang debug) — sec 0 = tắt; holdSec 0 = mặc định
void wdtDiag(JsonObject out);                    // chẩn đoán: RAM (trống/thấp nhất/khối liền), stack còn lại, lượt dài nhất của từng task
/// Khởi động lại CÓ ĐIỀU PHỐI: loop() làm (báo cloud "rebooting" → TẮT DO → restart) sau inMs. Gọi từ task nào cũng được.
void sysReboot(const char* why, uint32_t inMs);
bool sysRebootPending();
void sysRebootTick();                            // loop()
#ifdef GW_SIM
void simHangPoint(const char* task);             // bản giả lập: SIM_HANG=<task>:<giây> → treo có chủ đích một lần (thử watchdog + phục hồi)
#else
inline void simHangPoint(const char*) {}
#endif

// ---------------------------------------------------------------- actions.cpp: HÀNG ĐỢI TÁC VỤ CỦA MAIN THREAD (loop())
// MỌI logic / hành động đổi trạng thái chạy LẦN LƯỢT trên main thread theo thứ tự đến; thread khác chỉ CHỜ I/O rồi đẩy phần xử lý vào đây.
/// Xếp hàng fn cho main và CHỜ chạy xong. Chờ tới lượt tối đa waitMs (báo sống) → quá hạn: huỷ, trả false (người gọi báo "busy").
/// Gọi trên main → chạy ngay. fn được tham chiếu biến của người gọi (luôn chạy xong trước khi actRun trả về).
/// KHÔNG gọi khi đang giữ khoá mà tác vụ trên main cần (Lock, IoLock, khoá MQTT…) — main sẽ chờ khoá đó.
/// false = tác vụ KHÔNG chạy (hàng đầy / chờ quá hạn — đã ghi logErr): người gọi phải xử lý ([[nodiscard]]).
[[nodiscard]] bool actRun(const char* name, std::function<void()> fn, uint32_t waitMs = kActWaitMs);
[[nodiscard]] bool actPost(const char* name, std::function<void()> fn);   // xếp hàng rồi đi luôn (lambda bắt theo GIÁ TRỊ)
/// Tác vụ DÙNG LẠI cho việc lặp theo chu kỳ (kết quả vòng đọc): dựng MỘT lần (cấp phát lúc khởi tạo), mỗi lần chạy không cấp phát
/// (hàng đợi là vòng đệm cố định). Cùng ngữ nghĩa với actRun; lần trước bị huỷ mà còn nằm trong hàng thì không xếp thêm.
struct ActJob;
std::shared_ptr<ActJob> actJob(const char* name, std::function<void()> fn);
[[nodiscard]] bool actRunJob(const std::shared_ptr<ActJob>& j, uint32_t waitMs = kActWaitMs);
bool actOnMain();                                // đang chạy trên main thread
void actBindMain();                              // setup(): đánh dấu main thread
bool actLoop();                                  // loop(): chạy tác vụ đang chờ (giới hạn kActBudgetMs) — true = còn
void actIdle(uint32_t ms);                       // loop(): ngủ chờ tác vụ mới tối đa ms (CPU nghỉ)
void actWake();                                  // đánh thức main (có tác vụ / sự kiện)
#ifndef GW_SIM
void actWakeFromIsr();                           // từ ngắt GPIO (nút BOOT)
#endif
void actDiag(JsonObject out);                    // Queued, MaxQueued, Done, Dropped, MaxRunMs, MaxWaitMs, Running

// ---------------------------------------------------------------- netdns.cpp: phân giải tên CÓ HẠN GIỜ (task "dns" chịu phần chặn của lwIP)
/// host là IP → trả ngay. Có trong bộ nhớ đệm (≤ 10 phút) → trả ngay. Không thì nhờ task "dns" hỏi và chờ tối đa maxMs (báo sống trong lúc chờ).
/// Kết quả cũng nằm trong bộ đệm DNS của lwIP → getaddrinfo ngay sau đó (esp_http_client, NetworkClientSecure) trả tức thì.
bool netResolve(const String& host, IPAddress& ip, uint32_t maxMs, String* err = nullptr);
void netDevDnsFail(bool on);                      // bản dev (USB dev.dns): mọi TÊN (không phải IP) coi như không phân giải được — thử "DNS hỏng mà đường thẳng bằng IP vẫn nối"
void netDnsBegin();

// ---------------------------------------------------------------- rtc.cpp: đồng hồ PCF85063 trên board (I2C chung với TCA9554)
// Khởi động: RTC hợp lệ → đặt giờ hệ thống ngay (có giờ cả khi mất mạng). Có giờ mạng (NTP / header Date của server) → ghi lại vào RTC.
int64_t daysFromCivil(int y, int m, int d);      // rtc.cpp: số ngày từ 1970-01-01 (lịch Gregory, không dùng TZ hệ thống)
void rtcBegin();                                 // sau ioBegin (Wire đã chạy)
void rtcLoop();                                  // trong loop(): ghi giờ mạng xuống RTC khi cần
void rtcNoteNetTime();                           // giờ hệ thống vừa được đặt theo mạng
bool timeTrusted();                              // có giờ tin được (server, PC đặt, hoặc RTC hợp lệ) — logic theo lịch dùng cờ này
const char* timeSource();                        // ntp (server) | pc (GatewayApp đặt qua LAN) | rtc | none
bool rtcSetFromPc(int64_t ms, const String& by, bool force, String& err);   // PC quản trị đặt giờ (offline); giờ server ưu tiên trừ khi force
String rtcStatusJson();                          // GET /api/time

// ---------------------------------------------------------------- tiện ích
/// Nhật ký (USB). NGOẠI LỆ có chủ đích với CERT DCL50-CPP / AUTOSAR A8-4-1 (hàm variadic kiểu C): giữ dạng printf để log gọn và nhẹ;
/// bù lại thuộc tính format(printf) cho trình biên dịch kiểm kiểu từng đối số ở MỌI lời gọi (-Wformat=2) — sai kiểu là lỗi biên dịch.
void logf(const char* fmt, ...) __attribute__((format(printf, 1, 2)));   // NOLINT(cert-dcl50-cpp)
String conRecent(size_t maxBytes);                // phần cuối của console logf trong RAM (debug từ xa)
/// Chuỗi hex của n byte (thường/hoa) — thay các vòng snprintf("%02x") (không variadic, không bỏ qua giá trị trả về).
inline String hexStr(const uint8_t* p, size_t n, bool upper = false) {
  static const char kLo[] = "0123456789abcdef", kUp[] = "0123456789ABCDEF";
  const char* k = upper ? kUp : kLo;
  String s;
  if (p == nullptr) { return s; }
  s.reserve(static_cast<unsigned>(n * 2));
  for (size_t i = 0; i < n; i++) { s += k[(p[i] >> 4) & 0x0Fu]; s += k[p[i] & 0x0Fu]; }
  return s;
}
/// RAII cho tài nguyên của C API (mbedtls_*_free…): chạy hàm dọn khi ra khỏi phạm vi — mọi đường return đều giải phóng (CERT MEM, không rò).
template <class F> class Defer {
 public:
  explicit Defer(F f) : f_(std::move(f)) {}
  ~Defer() { f_(); }
  Defer(const Defer&) = delete;
  Defer& operator=(const Defer&) = delete;
  Defer(Defer&&) = delete;              // C++17: defer() trả prvalue (bỏ qua sao chép bắt buộc) — không cần di chuyển
  Defer& operator=(Defer&&) = delete;
 private:
  F f_;
};
template <class F> Defer<F> defer(F f) { return Defer<F>(std::move(f)); }
/// Tách byte / word có kiểu tường minh (MISRA: không chuyển kiểu thu hẹp ngầm khi đóng gói khung Modbus / số).
/// Đảo bit / tạo mặt nạ trên kiểu KHÔNG DẤU (AUTOSAR M5-0-21, MISRA C++ 8.x): '~b' với b là uint8_t bị nâng lên int → số ÂM.
constexpr uint8_t inv8(uint32_t v) { return static_cast<uint8_t>(~v & 0xFFu); }
constexpr uint8_t bit8(int i) { return static_cast<uint8_t>((1u << static_cast<unsigned>(i & 7)) & 0xFFu); }
constexpr uint8_t lo8(uint32_t v) { return static_cast<uint8_t>(v & 0xFFu); }
constexpr uint8_t hi8(uint32_t v) { return static_cast<uint8_t>((v >> 8) & 0xFFu); }
constexpr uint16_t lo16(uint64_t v) { return static_cast<uint16_t>(v & 0xFFFFu); }
/// Phần tử thứ i (chỉ số int đã nằm trong giới hạn) của container stdlib — ép kiểu chỉ số ở MỘT chỗ thay vì rải static_cast.
template <class C> auto& idx(C& c, int i) { return c[static_cast<typename C::size_type>(i)]; }

/// Cắt chuỗi theo chỉ số int (kết quả indexOf): chỉ số âm / vượt độ dài → an toàn (CERT STR53: không truy cập ngoài chuỗi).
inline String strFrom(const String& s, int from) { return from < 0 || static_cast<unsigned>(from) >= s.length() ? String() : s.substring(static_cast<unsigned>(from)); }
inline String strRange(const String& s, int from, int to) {
  if (from < 0) { from = 0; }
  if (to < from) { return String(); }
  return s.substring(static_cast<unsigned>(from), static_cast<unsigned>(to));
}
