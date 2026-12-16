// I/O trên board: DI1..DI8 (GPIO), DO1..DO8 (TCA9554 qua I2C), LED RGB, còi, nút BOOT.
#include "gw.h"
#include <atomic>
#include <array>
#include "consts.h"
#include <Wire.h>
#include <Preferences.h>

namespace {
uint8_t s_do = 0;          // trạng thái logic của DO (bit n = DOn+1 bật)
// Thời gian tối thiểu giữa hai lần đổi trạng thái DO (bảo vệ tiếp điểm). s_doEver: kênh đã đổi ít nhất một lần từ lúc khởi động
// (lần đổi ĐẦU sau khởi động luôn được — mọi DO đều tắt lúc khởi động nên không có chuyện bật/tắt dồn dập).
uint32_t s_doMinCfg[8] = {0}, s_doMinLease[8] = {0}, s_doLast[8] = {0};
uint8_t s_doEver = 0;
uint32_t doMin(int ch) { const uint32_t a = s_doMinCfg[ch]; const uint32_t b = leaseActive() ? s_doMinLease[ch] : 0; return a > b ? a : b; }
bool s_tca = false;
uint32_t s_btnDown = 0;
bool s_btnWas = false, s_resetArmed = false;
#ifdef FW_DEV_PUBKEY2
// Nút BOOT ảo (bản dev, lệnh USB "dev.boot" để test tự động): task lan đặt yêu cầu, main nhận và coi như nút đang được nhấn.
std::atomic<uint32_t> s_virtReq{0};          // ms giữ đang chờ main nhận (0 = không có)
uint32_t s_virtStart = 0, s_virtMs = 0;      // chỉ main
#endif

// ---- DI: lấy mẫu nền 2 ms → lọc rung → bộ đếm cạnh lên. Giá trị chính là MỨC đã lọc (tự phục hồi sau mất gói / khởi động lại);
// bộ đếm cạnh dành cho tín hiệu xung (đồng hồ lưu lượng, đếm sản phẩm) — không mất xung dù engine đọc chậm.
// Lọc: một kênh chỉ đổi mức khi mức thô mới giữ ổn định liên tục ≥ diFilterMs (tuỳ chọn "difilter" của kết nối Modbus RTU, mặc định 20 ms; 0 = tắt lọc).
volatile uint8_t s_diState = 0;                    // mức đã lọc (bit n = DIn+1 có tín hiệu)
volatile bool s_diPending = false;   // diStep: còn kênh có mức thô khác mức đã lọc (đang lọc rung)
volatile uint32_t s_diCount[8] = {0};             // sườn lên (Modbus đặt lại được)
volatile uint32_t s_diRiseSeq[8] = {0}, s_diFall[8] = {0}, s_diAt[8] = {0};   // sườn lên / xuống chỉ tăng; millis lần đổi mức gần nhất
uint8_t s_pulsing = 0;                             // chân đang trong xung (giữ IoLock khi sửa)
uint32_t s_pulseEnd[8] = {0};
uint8_t rawDi() {
  uint8_t m = 0;
  for (size_t i = 0; i < DI_PINS.size(); i++) { const bool lvl = digitalRead(DI_PINS[i]); if (DI_ACTIVE_LOW ? !lvl : lvl) { m = static_cast<uint8_t>(m | (1u << i)); } }
  return m;
}
// trạng thái bộ lọc rung — CHỈ task di (và ioBegin trước khi task chạy)
bool s_diInit = false; uint8_t s_diCand = 0; std::array<uint32_t, 8> s_diSince{};
void diStep(uint32_t now) {
  bool& init = s_diInit; uint8_t& cand = s_diCand; std::array<uint32_t, 8>& since = s_diSince;
  const uint8_t raw = rawDi();
  if (!init) { init = true; cand = raw; s_diState = raw; return; }   // trạng thái ban đầu không tính là cạnh
  bool pending = false;
  const uint32_t filt = static_cast<uint32_t>(max(0, g_cfg.rtu.diFilterMs));
  for (int i = 0; i < 8; i++) {
    const uint8_t b = bit8(i); const uint8_t rb = static_cast<uint8_t>(raw & b);
    if (rb != (cand & b)) { cand = static_cast<uint8_t>((cand & inv8(b)) | rb); idx(since, i) = now; }
    pending = pending || (s_diState & b) != (cand & b);
    if ((s_diState & b) != (cand & b) && (filt == 0 || now - idx(since, i) >= filt)) {
      const uint8_t ns = static_cast<uint8_t>((s_diState & inv8(b)) | (cand & b));
      if (cand & b) { s_diCount[i] = s_diCount[i] + 1; s_diRiseSeq[i] = s_diRiseSeq[i] + 1;
      } else { s_diFall[i] = s_diFall[i] + 1; }
      s_diAt[i] = now;
      s_diState = ns;
      engineDiChanged();
    }
    if ((s_diState & b) != (cand & b)) { pending = true; }
    if (now - s_diAt[i] > kStateAgeCapMs) { s_diAt[i] = now - kStateAgeCapMs; }
  }
  s_diPending = pending;
}
/// DI theo NGẮT: cạnh trên bất kỳ chân DI nào → ngắt GPIO đánh thức task; task lấy mẫu mỗi kDiSampleMs chừng nào còn kênh đang lọc rung,
/// ổn định hết thì NGỦ tới cạnh kế tiếp (tối đa kDiIdleMs — vẫn lấy mẫu kiểm tra, phòng lỡ ngắt). Trước đây lấy mẫu 2 ms liên tục (500 lần/giây).
TaskHandle_t s_diTask = nullptr;
#ifndef GW_SIM
void IRAM_ATTR diIsr() {
  if (!s_diTask) return;
  BaseType_t hp = pdFALSE;
  vTaskNotifyGiveFromISR(s_diTask, &hp);
  if (hp) portYIELD_FROM_ISR();
}
void IRAM_ATTR bootIsr() { actWakeFromIsr(); }
#endif
void diTask(void*) {
  wdtArm(WD_DI, kWdDiMs);
  for (;;) {
    wdtFeed(WD_DI);
    diStep(millis());
#ifdef GW_SIM
    delay(s_diPending ? kDiSampleMs : 100);   // bản giả lập: DI đọc từ tệp, không có ngắt → quét 100 ms khi yên (thử tay)
#else
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(s_diPending ? kDiSampleMs : kDiIdleMs));
#endif
  }
}

// ---- TCA9554 (DO1..DO8). Thanh ghi: 0x01 = output, 0x03 = cấu hình (0 = chân ra). Mọi truy cập giữ IoLock.
// Không tin một lần ghi I2C thành công: đọc lại thanh ghi để chắc chip đang giữ đúng trạng thái (nhiễu, chip bị reset do sụt áp
// sẽ quay về "toàn bộ là input" = DO tắt mà firmware không hay). Task "io" kiểm lại mỗi 500 ms và ghi lại khi lệch.
uint8_t tcaOut(uint8_t mask) { return DO_ACTIVE_HIGH ? mask : inv8(mask); }

bool tcaWrite(uint8_t reg, uint8_t v) {
  Wire.beginTransmission(TCA9554_ADDR); Wire.write(reg); Wire.write(v);
  return Wire.endTransmission() == 0;
}

bool tcaRead(uint8_t reg, uint8_t& v) {
  Wire.beginTransmission(TCA9554_ADDR); Wire.write(reg);
  if (Wire.endTransmission(false) != 0) { return false; }
  if (Wire.requestFrom(static_cast<int>(TCA9554_ADDR), 1) != 1 || !Wire.available()) { return false; }
  v = static_cast<uint8_t>(Wire.read());
  return true;
}

/// Ghi output TRƯỚC rồi mới đặt chân là output (không bật nhầm tải), sau đó đọc lại cả hai thanh ghi.
bool tcaApply(uint8_t mask) {
  uint8_t o = 0, c = 0xFF;
  return tcaWrite(0x01, tcaOut(mask)) && tcaWrite(0x03, 0x00) && tcaRead(0x01, o) && tcaRead(0x03, c) && o == tcaOut(mask) && c == 0x00;
}

void wireStart() {
  Wire.begin(I2C_SDA, I2C_SCL, kI2cHz);
  Wire.setTimeOut(20);   // một thiết bị giữ SCL không làm treo task quá 20 ms
}

/// Gỡ kẹt bus I2C: một slave đang giữ SDA thấp (bị reset giữa chừng một byte) → phát tối đa 9 xung SCL cho nó nhả, rồi STOP.
void i2cRecover() {
#ifndef GW_SIM
  Wire.end();
  pinMode(I2C_SDA, INPUT_PULLUP);
  pinMode(I2C_SCL, OUTPUT_OPEN_DRAIN);
  for (int i = 0; i < 9 && digitalRead(I2C_SDA) == LOW; i++) {
    digitalWrite(I2C_SCL, LOW); delayMicroseconds(5);
    digitalWrite(I2C_SCL, HIGH); delayMicroseconds(5);
  }
  pinMode(I2C_SDA, OUTPUT_OPEN_DRAIN);
  digitalWrite(I2C_SDA, LOW); delayMicroseconds(5);
  digitalWrite(I2C_SCL, HIGH); delayMicroseconds(5);
  digitalWrite(I2C_SDA, HIGH); delayMicroseconds(5);
  pinMode(I2C_SDA, INPUT_PULLUP); pinMode(I2C_SCL, INPUT_PULLUP);
#endif
  wireStart();
}

uint32_t s_tcaFaults = 0;
// đo nhịp điều khiển (chỉ main ghi)
uint32_t s_ctlTicks = 0, s_ctlMaxUs = 0, s_ctlLastAllocs = 0, s_ctlMaxAllocs = 0;

void tcaSetOk(bool ok) {
  if (ok == s_tca) { return; }
  s_tca = ok;
  if (ok) { logf("TCA9554: DO hoạt động lại (đã ghi lại trạng thái 0x%02X)", s_do);
  } else { s_tcaFaults++; logErr("TCA9554 không trả lời / thanh ghi lệch — DO KHÔNG tin được (lần %u)", static_cast<unsigned>(s_tcaFaults)); }
}

/// Ghi TCA9554 rồi ĐỌC LẠI để xác nhận; lỗi I2C → gỡ kẹt bus, thử lại một lần. Gọi khi đang giữ IoLock. Chân đổi trạng thái thì hết xung.
bool writeDo(uint8_t mask) {
  if (!s_tca) { return false; }
  if (safeMode() && (mask & inv8(s_do))) { return false;   // chế độ an toàn: chỉ cho TẮT (chốt cuối, trọng tài đã chặn trước đó)
  }
  bool ok = tcaWrite(0x01, tcaOut(mask));
  uint8_t o = 0;
  ok = ok && tcaRead(0x01, o) && o == tcaOut(mask);
  if (!ok) { i2cRecover(); ok = tcaApply(mask); }   // thử lại MỘT lần sau khi gỡ kẹt bus
  if (!ok) { tcaSetOk(false); return false; }        // trạng thái chip không rõ: task io sẽ dò lại và ghi s_do (trạng thái cũ)
  const uint8_t changed = mask ^ s_do; const uint32_t now = millis();
  for (int i = 0; i < 8; i++) { if (changed & (1 << i)) { s_doLast[i] = now; s_doEver |= 1 << i; } }
  s_pulsing = static_cast<uint8_t>(s_pulsing & inv8(changed));
  s_do = mask;
  return true;
}

/// Đổi cur → next có được không. Gọi khi đang giữ IoLock.
DoWhy doCheck(uint8_t cur, uint8_t next, String& why) {
  if (safeMode() && (next & inv8(cur))) { return DoWhy::SafeMode; }
  if (ioDoWaitMs(next)) { return DoWhy::TooFast; }
  const String g = offlineGuard(cur, next, why);
  if (g.length()) { return g == "logic_need" ? DoWhy::Need : DoWhy::Interlock; }
  return DoWhy::Ok;
}

}  // namespace

/// MAIN (mỗi kIoTickMs): kiểm thanh ghi TCA9554 (lệch thì ghi lại, mất thì gỡ kẹt bus và dò lại) + bộ đếm an toàn + CHƯƠNG TRÌNH LOGIC.
/// Trước đây chạy trong task "io" riêng → logic tự động ghi DO song song với lệnh webapp / LAN; giờ cùng hàng đợi main, chạy lần lượt.
void ioTick() {
  const uint32_t t0 = micros();
  heapWatchStart();   // đo: nhịp điều khiển KHÔNG được cấp phát heap (Diag.CtlHeap)
  {
    const IoLock l;
    uint8_t o = 0, c = 0xFF;
    bool ok = tcaRead(0x01, o) && tcaRead(0x03, c);
    if (ok && (o != tcaOut(s_do) || c != 0x00)) { logf("TCA9554 lệch (out 0x%02X cfg 0x%02X, cần 0x%02X) — ghi lại", o, c, tcaOut(s_do)); ok = tcaApply(s_do); }
    if (!ok) { i2cRecover(); ok = tcaApply(s_do); }
    tcaSetOk(ok);
    const uint32_t now = millis();
    for (uint32_t& at : s_doLast) { if (now - at > kStateAgeCapMs) { at = now - kStateAgeCapMs; } }
  }
  safetyTick();
  offlineTick();
  const uint32_t allocs = heapWatchStop(); const uint32_t us = micros() - t0;
  scriptIoTick();   // ngoài phép đo heap: có script mới chạy
  s_ctlTicks++; s_ctlLastAllocs = allocs;
  if (allocs > s_ctlMaxAllocs) { s_ctlMaxAllocs = allocs; }
  if (us > s_ctlMaxUs) { s_ctlMaxUs = us; }
}

void ioCtlDiag(JsonObject out) {
  out["Ticks"] = s_ctlTicks; out["MaxUs"] = s_ctlMaxUs; out["HeapAllocsLast"] = s_ctlLastAllocs; out["HeapAllocsMax"] = s_ctlMaxAllocs;
}

SemaphoreHandle_t g_io = xSemaphoreCreateRecursiveMutex();

void ioBegin() {
  for (const uint8_t p : DI_PINS) { pinMode(p, INPUT); }
  diStep(millis());                                     // mẫu đầu tiên làm trạng thái ban đầu
  {   // khởi động lại có chủ đích (cập nhật firmware, đổi mạng): enterSafeState() đã lưu bộ đếm xung DI → đọc lại
    Preferences p; p.begin("gw", false);
    if (p.isKey("dicnt")) { String c = p.getString("dicnt", ""); int ch = 0; unsigned from = 0;   // 8 số sườn lên, rồi 8 số sườn xuống
      for (unsigned i = 0; i <= c.length() && ch < 16; i++) { if (i == c.length() || c[i] == ',') {
        const uint32_t n = static_cast<uint32_t>(strtoul(c.substring(from, i).c_str(), nullptr, 10));
        if (ch < 8) { s_diCount[ch] = n; } else { s_diFall[ch - 8] = n; }
        ch++; from = i + 1; } }
      p.remove("dicnt"); }
    p.end();
  }
  xTaskCreatePinnedToCore(diTask, "di", kStackDi, nullptr, 2, &s_diTask, 0);
#ifndef GW_SIM
  for (uint8_t p : DI_PINS) attachInterrupt(digitalPinToInterrupt(p), diIsr, CHANGE);   // cạnh DI → đánh thức task di
#endif
  pinMode(PIN_BOOT, INPUT_PULLUP);
#ifndef GW_SIM
  attachInterrupt(digitalPinToInterrupt(PIN_BOOT), bootIsr, CHANGE);   // nhấn / nhả BOOT → đánh thức main (main không cần quét nút)
#endif
  pinMode(PIN_BUZZER, OUTPUT); digitalWrite(PIN_BUZZER, LOW);
  {
    const IoLock l;
    wireStart();
    // tắt mọi đầu ra trước khi chuyển chân sang chế độ ra (không bật nhầm tải lúc khởi động); TCA9554 không bị reset theo ESP32
    // nên tới đây DO vẫn giữ trạng thái trước lúc khởi động lại
    s_do = 0;
    s_tca = tcaApply(0);
    if (!s_tca) { i2cRecover(); s_tca = tcaApply(0); }
  }
  if (!s_tca) { logErr("Không thấy TCA9554 (0x%02X) trên I2C SDA%d/SCL%d — DO không dùng được (task io sẽ dò lại)", TCA9554_ADDR, I2C_SDA, I2C_SCL); }
  ioLed(0, 0, 16);
}

uint8_t ioDi() { return s_diState; }
uint32_t ioDiCount(int ch) { return ch >= 0 && ch < 8 ? s_diCount[ch] : 0; }
void ioDiCountSet(int ch, uint32_t v) { if (ch >= 0 && ch < 8) { s_diCount[ch] = v; } }

uint8_t ioDo() { return s_do; }

void ioDoMinCfg(const uint32_t* ms8) { for (int i = 0; i < 8; i++) { s_doMinCfg[i] = ms8[i]; } }
void ioDoMinLease(const uint32_t* ms8) { for (int i = 0; i < 8; i++) { s_doMinLease[i] = ms8[i]; } }

uint32_t ioDoWaitMs(uint8_t mask) {
  const uint8_t changed = mask ^ s_do; const uint32_t now = millis(); uint32_t wait = 0;
  for (int i = 0; i < 8; i++) {
    if (!(changed & (1 << i)) || !(s_doEver & (1 << i))) { continue; }
    const uint32_t mn = doMin(i); const uint32_t el = now - s_doLast[i];
    if (mn && el < mn && mn - el > wait) { wait = mn - el; }
  }
  return wait;
}

bool ioDoOk() { return s_tca; }

uint32_t ioDoLastChange(int ch) { return ch >= 0 && ch < 8 && (s_doEver & (1 << ch)) ? s_doLast[ch] : 0; }

DiStats ioDiStats(int ch) {
  DiStats d;
  if (ch < 0 || ch >= 8) { return d; }
  const uint32_t at = s_diAt[ch];   // đọc mốc TRƯỚC millis(): task di (lõi khác) cập nhật giữa chừng cũng không ra số âm
  d.rises = s_diCount[ch]; d.riseSeq = s_diRiseSeq[ch]; d.falls = s_diFall[ch];
  d.stateMs = millis() - at;
  return d;
}
void ioDiFallsSet(int ch, uint32_t v) { if (ch >= 0 && ch < 8) { s_diFall[ch] = v; } }

uint32_t ioDoStateMs(int ch) {
  if (ch < 0 || ch >= 8) { return 0; }
  const IoLock l;
  return millis() - s_doLast[ch];
}

const char* doWhyCode(DoWhy w) {
  switch (w) {
    case DoWhy::SafeMode: return "safe_mode";
    case DoWhy::TooFast: return "wait";
    case DoWhy::Need: return "need";
    case DoWhy::Interlock: return "interlock";
    case DoWhy::Unavailable: return "unavailable";
    case DoWhy::Busy: return "busy";
    case DoWhy::Ok:
    default: return "";
  }
}

DoBatch::DoBatch() : from_(s_do), to_(s_do) {}   // lock_ đã lấy trước khi đọc s_do (thứ tự khai báo)

DoWhy DoBatch::request(int ch, bool on, String& why) {
  if (ch < 0 || ch >= 8) { return DoWhy::Unavailable; }
  const uint8_t b = bit8(ch);
  const uint8_t next = static_cast<uint8_t>(on ? (to_ | b) : (to_ & inv8(b)));
  if (next == to_) { return DoWhy::Ok; }
  const DoWhy r = doCheck(to_, next, why);
  if (r == DoWhy::Ok) { to_ = next; }
  return r;
}

bool DoBatch::commit() {
  if (to_ == from_) { return true; }
  if (writeDo(to_)) { return true; }
  to_ = from_;
  return false;
}

DoWhy doRequestMask(uint8_t mask, String& why) {
  const IoLock l;
  const uint8_t before = s_do;
  if (mask == before) { return DoWhy::Ok; }
  const DoWhy r = doCheck(before, mask, why);
  if (r != DoWhy::Ok) { return r; }
  if (!writeDo(mask)) { return DoWhy::Unavailable; }
  offlineNoteManual(before ^ mask);   // người đổi DO lúc đang chạy logic mất mạng / script → chúng nhường chân đó
  return DoWhy::Ok;
}

DoWhy doPulse(int ch, uint32_t ms, String& why) {
  if (ch < 0 || ch >= 8) { return DoWhy::Unavailable; }
  DoBatch batch;
  if (batch.from() & bit8(ch)) { return DoWhy::Busy; }
  const DoWhy r = batch.request(ch, true, why);
  if (r != DoWhy::Ok) { return r; }
  if (!batch.commit()) { return DoWhy::Unavailable; }
  s_pulseEnd[ch] = millis() + min(max(ms, kPulseMinMs), kPulseMaxMs);
  s_pulsing = static_cast<uint8_t>(s_pulsing | bit8(ch));   // sau commit: lần ghi vừa rồi xoá cờ của chân đổi trạng thái
  return DoWhy::Ok;
}

void ioPulseCancel(uint8_t mask) { const IoLock l; s_pulsing = static_cast<uint8_t>(s_pulsing & inv8(mask)); }

uint8_t ioPulsing() { const IoLock l; return s_pulsing; }

void ioPulseTick() {
  uint8_t done = 0;
  {
    DoBatch batch;
    if (!s_pulsing) { return; }
    const uint32_t now = millis(); uint8_t due = 0;
    for (int i = 0; i < 8; i++) {
      if (!(s_pulsing & bit8(i)) || static_cast<int32_t>(now - s_pulseEnd[i]) < 0) { continue; }
      String why;
      if (batch.request(i, false, why) == DoWhy::Ok) { due = static_cast<uint8_t>(due | bit8(i)); }
      else { s_pulseEnd[i] = now + kPulseRetryMs; }
    }
    if (!due) { return; }
    if (batch.commit()) { done = due; s_pulsing = static_cast<uint8_t>(s_pulsing & inv8(due)); }
    else { for (int i = 0; i < 8; i++) { if (due & bit8(i)) { s_pulseEnd[i] = now + kPulseRetryMs; } } }
  }
  if (done) { logf("Hết xung: tắt DO 0x%02X", done); cloudExpedite(); }
}

uint32_t ioPulseNextMs() {
  const IoLock l;
  uint32_t best = UINT32_MAX; const uint32_t now = millis();
  for (int i = 0; i < 8; i++) {
    if (!(s_pulsing & bit8(i))) { continue; }
    const int32_t left = static_cast<int32_t>(s_pulseEnd[i] - now);
    best = min(best, static_cast<uint32_t>(left > 0 ? left : 0));
  }
  return best;
}

void ioDoForce(uint8_t mask) { const IoLock l; writeDo(mask); s_pulsing = 0; }

void ioLed(uint8_t r, uint8_t g, uint8_t b) { rgbLedWrite(PIN_RGB, r, g, b); }

void ioBeep(int ms) { digitalWrite(PIN_BUZZER, HIGH); delay(static_cast<uint32_t>(ms > 0 ? ms : 0)); digitalWrite(PIN_BUZZER, LOW); }

/// Nút BOOT: nhấn ngắn (< 3 s) → mở cho admin đăng nhập 10 phút; giữ 10 s → xoá cấu hình (giữ khoá danh tính và mã kết nối).
#ifdef FW_DEV_PUBKEY2
void ioBootVirtual(uint32_t ms) { s_virtReq.store(ms); actWake(); }
#endif

/// Nút thật HOẶC (bản dev) nút ảo: cả hai đi cùng một đường xử lý trong ioLoop.
static bool bootDown(uint32_t now) {
  const bool pin = digitalRead(PIN_BOOT) == LOW;
#ifdef FW_DEV_PUBKEY2
  const uint32_t req = s_virtReq.exchange(0);
  if (req) { s_virtStart = now; s_virtMs = req; }
  if (s_virtMs && now - s_virtStart >= s_virtMs) { s_virtMs = 0; }
  return pin || s_virtMs != 0;
#else
  (void)now;
  return pin;
#endif
}

bool ioButtonBusy() {
  return s_btnWas || s_resetArmed;   // board: nhấn → ngắt GPIO đánh thức main; đang giữ → main thức dày để đo thời gian giữ
}

void ioLoop() {
  const uint32_t now = millis();
  const bool down = bootDown(now);
  if (down && !s_btnWas) { s_btnDown = now; s_resetArmed = false; }
  if (down && !s_resetArmed && now - s_btnDown > kBootResetHoldMs) { s_resetArmed = true; ioBeep(600); }
  if (!down && s_btnWas) {
    const uint32_t held = now - s_btnDown;
    if (s_resetArmed) {
      logf("Giữ BOOT 10 giây: xoá cấu hình, khởi động lại");
      evLog("factory_reset", "Giữ nút BOOT 10 giây: xoá cấu hình", true);
      storeReset();
      sysReboot("xoá cấu hình (giữ BOOT 10 giây)", 0);
    } else if (held > 30 && held < kBootShortMaxMs) {
      apiOpenWindow(SETUP_WINDOW_MS);
      ioBeep(80);
    }
  }
  s_btnWas = down;
}
