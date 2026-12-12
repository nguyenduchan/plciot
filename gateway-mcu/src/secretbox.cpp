// Mã hoá thông tin nhạy cảm trong flash (mật khẩu Wi-Fi, MQTT, APN, khoá danh tính). Cài đặt thường và firmware KHÔNG mã hoá.
// Khoá AES-256 suy từ một khoá HMAC ngẫu nhiên RIÊNG TỪNG BOARD nằm trong eFuse (cấm đọc, chỉ khối HMAC của chip dùng được) → chép
// flash / tháo chip nhớ ra đọc chỉ thấy bản mã. KHÔNG chặn được người tự nạp firmware riêng lên đúng board đó (cần Secure Boot).
// Bản mã nằm ở khoá NVS TÊN KHÁC ("s.<tên>"): firmware cũ (chưa biết mã hoá) không đọc nhầm, không ghi đè mất.
// Chỉ bắt đầu mã hoá khi bản đang chạy đã được xác nhận (không còn tự quay về bản cũ), xem secretsBoot(). Chi tiết: docs/BOARD-SECRETS.md.
#include "gw.h"
#ifndef GW_SIM
#include <LittleFS.h>
#include <Preferences.h>
#include <bootloader_random.h>
#include <esp_efuse.h>
#include <esp_hmac.h>
#include <esp_random.h>
#include <mbedtls/gcm.h>
#include <mbedtls/platform_util.h>
#include <nvs.h>
#include <nvs_flash.h>

namespace {
constexpr size_t kNonceLen = 12, kTagLen = 16, kKeyLen = 32;
constexpr size_t kFsSpare = 32U * 1024U;   // chừa lại khi lấp chỗ trống LittleFS
constexpr int kMetaChurn = 120;            // số lần ghi tệp nhỏ để LittleFS dồn lại (xoá) các khối thư mục cũ
const char* const kKdfLabel = "plciot-secretbox1";
const char* const kBak = "/nvs.bak";
const char* const kBakTmp = "/nvs.tmp";
const char* const kWipe = "/wipe.tmp";
const char* const kNvsSecrets[] = {"wifi_pass", "cloud_pw", "gw_key"};   // namespace "gw"
const char* const kNamespaces[] = {"gw", "ota", "script"};               // dữ liệu NVS của dự án (toàn chuỗi)

uint8_t s_key[kKeyLen];
bool s_ready = false;   // có khoá
bool s_seal = false;    // được phép ghi bản mã
hmac_key_id_t s_hmacId = HMAC_KEY0;   // khối eFuse đang dùng (đúng khi s_ready)

bool deriveKey() {
  esp_efuse_block_t blk = EFUSE_BLK_KEY_MAX;
  if (!esp_efuse_find_purpose(ESP_EFUSE_KEY_PURPOSE_HMAC_UP, &blk)) {
    blk = esp_efuse_find_unused_key_block();
    if (blk == EFUSE_BLK_KEY_MAX) { return false; }
    uint8_t k[kKeyLen];
    bootloader_random_enable();   // chạy trước Wi-Fi: không bật nguồn nhiễu thì esp_fill_random chỉ là giả ngẫu nhiên
    esp_fill_random(k, sizeof k);
    bootloader_random_disable();
    const esp_err_t e = esp_efuse_write_key(blk, ESP_EFUSE_KEY_PURPOSE_HMAC_UP, k, sizeof k);   // KHÔNG hoàn lại được
    mbedtls_platform_zeroize(k, sizeof k);
    if (e != ESP_OK) { return false; }
    logf("Đã tạo khoá mã hoá riêng của board trong eFuse (khối %d)", static_cast<int>(blk - EFUSE_BLK_KEY0));
  }
  if (!esp_efuse_get_key_dis_read(blk)) { return false; }   // khoá còn đọc được thì không có giá trị bảo vệ
  const auto id = static_cast<hmac_key_id_t>(static_cast<int>(blk) - static_cast<int>(EFUSE_BLK_KEY0));
  s_hmacId = id;
  return esp_hmac_calculate(id, kKdfLabel, strlen(kKdfLabel), s_key) == ESP_OK;   // flawfinder: ignore — chuỗi hằng
}

/// enc = true: in → nonce|bản mã|thẻ. enc = false: ngược lại. aad = tên mục (không tráo bản mã giữa các mục được).
bool gcm(bool enc, const char* aad, const uint8_t* in, size_t n, uint8_t* nonce, uint8_t* out, uint8_t* tag) {
  mbedtls_gcm_context c;
  mbedtls_gcm_init(&c);
  const auto done = defer([&] { mbedtls_gcm_free(&c); });
  if (mbedtls_gcm_setkey(&c, MBEDTLS_CIPHER_ID_AES, s_key, kKeyLen * 8U) != 0) { return false; }
  const auto* a = reinterpret_cast<const uint8_t*>(aad);
  const size_t al = strlen(aad);   // flawfinder: ignore — aad là tên mục (chuỗi hằng / c_str)
  if (enc) { return mbedtls_gcm_crypt_and_tag(&c, MBEDTLS_GCM_ENCRYPT, n, nonce, kNonceLen, a, al, in, out, kTagLen, tag) == 0; }
  return mbedtls_gcm_auth_decrypt(&c, n, nonce, kNonceLen, a, al, tag, kTagLen, in, out) == 0;
}

bool writeFile(const char* path, const String& s) {
  File f = LittleFS.open(path, "w");
  if (!f) { return false; }
  const size_t n = f.print(s);
  f.close();
  return n == s.length();
}

String readFile(const char* path) {
  File f = LittleFS.open(path, "r");
  if (!f) { return ""; }
  const String s = f.readString();
  f.close();
  return s;
}

/// Ghi lại NVS từ bản sao (đã mã hoá) trên LittleFS sau khi xoá cả phân vùng. Gọi lại được nếu mất điện giữa chừng.
bool restoreNvs() {
  String plain;
  JsonDocument d;
  if (!boxOpen(kBak, readFile(kBak), plain) || deserializeJson(d, plain)) { return false; }
  if (nvs_flash_erase() != ESP_OK || nvs_flash_init() != ESP_OK) { return false; }
  for (JsonPair ns : d.as<JsonObject>()) {
    Preferences p;
    if (!p.begin(ns.key().c_str(), false)) { return false; }
    for (JsonPair kv : ns.value().as<JsonObject>()) {
      const String v = kv.value().as<const char*>();
      if (p.putString(kv.key().c_str(), v) != v.length()) { return false; }
    }
    p.end();
  }
  LittleFS.remove(kBak);
  return true;
}

/// NVS ghi nối đuôi: bản chữ thường cũ vẫn nằm trong flash sau khi xoá khoá → chép ra, xoá cả phân vùng, ghi lại.
bool scrubNvs() {
  JsonDocument d;
  nvs_iterator_t it = nullptr;
  esp_err_t e = nvs_entry_find(NVS_DEFAULT_PART_NAME, nullptr, NVS_TYPE_ANY, &it);
  while (e == ESP_OK) {
    nvs_entry_info_t info;
    nvs_entry_info(it, &info);
    for (const char* ns : kNamespaces) {
      if (strcmp(ns, info.namespace_name) != 0 || strcmp(info.key, "sb_wipe") == 0) { continue; }
      if (info.type != NVS_TYPE_STR) { nvs_release_iterator(it); return false; }   // kiểu lạ: thà không xoá còn hơn mất dữ liệu
      Preferences p;
      if (!p.begin(ns, true)) { nvs_release_iterator(it); return false; }
      d[ns][String(info.key)] = p.getString(info.key, "");
      p.end();
    }
    e = nvs_entry_next(&it);
  }
  nvs_release_iterator(it);
  if (e != ESP_ERR_NVS_NOT_FOUND) { return false; }   // liệt kê dở dang: xoá lúc này là mất dữ liệu
  String plain, sealed, check;
  serializeJson(d, plain);
  if (!boxSeal(kBak, plain, sealed) || !writeFile(kBakTmp, sealed) || !boxOpen(kBak, readFile(kBakTmp), check) || check != plain) { return false; }
  if (!LittleFS.rename(kBakTmp, kBak)) { return false; }
  return restoreNvs();
}

/// Xoá dấu vết chữ thường trên LittleFS (modem.json cũ): lấp đầy khối trống, rồi ghi nhiều lần một tệp nhỏ để khối thư mục được dồn lại.
void scrubFs() {
  const size_t total = LittleFS.totalBytes(), used = LittleFS.usedBytes();
  size_t left = total > used + kFsSpare ? total - used - kFsSpare : 0U;
  std::vector<uint8_t> chunk(4096, 0);
  if (File f = LittleFS.open(kWipe, "w")) {
    while (left >= chunk.size() && f.write(chunk.data(), chunk.size()) == chunk.size()) { left -= chunk.size(); delay(1); }
    f.close();
  }
  LittleFS.remove(kWipe);
  for (int i = 0; i < kMetaChurn; i++) {
    if (File f = LittleFS.open(kWipe, "w")) { f.write(chunk.data(), 200); f.close(); }
    LittleFS.remove(kWipe);
    delay(1);
  }
}

bool anySealed() {
  Preferences p;
  if (!p.begin("gw", false)) { return false; }
  bool any = false;
  for (const char* k : kNvsSecrets) { any = any || p.isKey((String("s.") + k).c_str()); }
  p.end();
  return any;
}

/// Chuyển mọi bí mật còn chữ thường sang bản mã. Trả true nếu vừa chuyển (hoặc lần trước chưa dọn xong) → cần dọn flash.
bool sealExisting() {
  Preferences p;
  if (!p.begin("gw", false)) { return false; }
  for (const char* k : kNvsSecrets) {
    if (!p.isKey(k)) { continue; }
    const String v = p.getString(k, "");
    if (v.length()) {
      const String sk = String("s.") + k;
      String sealed, check;
      p.putString("sb_wipe", "1");   // đặt TRƯỚC khi chuyển: mất điện giữa chừng thì lần sau vẫn dọn
      if (!boxSeal(k, v, sealed) || p.putString(sk.c_str(), sealed) != sealed.length() || !boxOpen(k, p.getString(sk.c_str(), ""), check) || check != v) {
        logErr("Không mã hoá được \"%s\" — giữ nguyên", k);
        continue;
      }
    }
    p.remove(k);
  }
  if (modemSealPass()) { p.putString("sb_wipe", "1"); }
  const bool wipe = p.isKey("sb_wipe");
  p.end();
  return wipe;
}
}  // namespace

bool boardKeyHmac(const char* label, uint8_t counter, uint8_t out[32]) {
  if (!s_ready) { return false; }
  String msg = label;
  msg += static_cast<char>('0' + counter);
  return esp_hmac_calculate(s_hmacId, msg.c_str(), msg.length(), out) == ESP_OK;
}
bool boxSealing() { return s_ready && s_seal; }
bool secretsAwaitingSeal() { return s_ready && !s_seal; }

bool boxSeal(const char* aad, const String& plain, String& out) {
  if (!s_ready) { return false; }
  const size_t n = plain.length();
  std::vector<uint8_t> buf(kNonceLen + n + kTagLen);
  esp_fill_random(buf.data(), kNonceLen);
  if (!gcm(true, aad, reinterpret_cast<const uint8_t*>(plain.c_str()), n, buf.data(), buf.data() + kNonceLen, buf.data() + kNonceLen + n)) { return false; }
  out = b64u(buf.data(), buf.size());
  return true;
}

bool boxOpen(const char* aad, const String& sealed, String& out) {
  if (!s_ready) { return false; }
  std::vector<uint8_t> buf = fromB64u(sealed);
  if (buf.size() < kNonceLen + kTagLen) { return false; }
  const size_t n = buf.size() - kNonceLen - kTagLen;
  std::vector<uint8_t> plain(n + 1U, 0);
  if (!gcm(false, aad, buf.data() + kNonceLen, n, buf.data(), plain.data(), buf.data() + kNonceLen + n)) { return false; }
  out = String(reinterpret_cast<const char*>(plain.data()));
  mbedtls_platform_zeroize(plain.data(), plain.size());
  return true;
}

void secretsBoot() {
  if (!LittleFS.begin(true)) { return; }
  s_ready = deriveKey();
  if (!s_ready) { logErr("Không tạo / dùng được khoá eFuse — thông tin nhạy cảm CHƯA được mã hoá"); return; }
  LittleFS.remove(kWipe);
  LittleFS.remove(kBakTmp);
  if (LittleFS.exists(kBak) && !restoreNvs()) { logErr("Không khôi phục được NVS từ bản sao"); return; }
  // Bản vừa cập nhật chưa xác nhận còn có thể tự quay về bản cũ — bản cũ có thể không đọc được bản mã → chưa mã hoá.
  // Đã có bản mã thì giữ mã hoá (bản trước chính là bản đã mã hoá).
  s_seal = !otaImagePending() || anySealed();
  if (!s_seal || !sealExisting()) { return; }
  logf("Mã hoá thông tin nhạy cảm: đang xoá dấu vết cũ trong flash (khoảng 1 phút, đừng tắt nguồn)");
  scrubFs();
  if (!scrubNvs()) { logErr("Chưa xoá được dấu vết cũ trong NVS — thử lại ở lần khởi động sau"); return; }
  logf("Đã mã hoá thông tin nhạy cảm");
}
#else
bool boardKeyHmac(const char*, uint8_t, uint8_t*) { return false; }
bool boxSealing() { return false; }
bool secretsAwaitingSeal() { return false; }
bool boxSeal(const char*, const String&, String&) { return false; }
bool boxOpen(const char*, const String&, String&) { return false; }
void secretsBoot() {}
#endif
