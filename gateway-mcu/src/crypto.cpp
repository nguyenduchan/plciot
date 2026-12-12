// Danh tính mật mã của board (khớp scada/src/Plciot.Scada.Services/Ui/GatewayIdentity.cs) và kiểm chữ ký lệnh cloud
// (khớp scada/src/Plciot.Scada.Core/CmdSignature.cs, cloud/app/src/cmdSign.js): ECDSA P-256 / SHA-256, chữ ký IEEE P1363 (r||s).
// Khoá riêng sinh trên board lần đầu, lưu NVS ("gw_key", PKCS#8/SEC1 DER), không bao giờ rời board.
#include "gw.h"
#include <mbedtls/platform_util.h>
#include <ETH.h>
#include <mbedtls/pk.h>
#include <mbedtls/ecp.h>
#include <mbedtls/sha256.h>
#include <mbedtls/base64.h>
#include <mbedtls/x509_crt.h>
#include <mbedtls/ecdh.h>
#include <mbedtls/md.h>
#include <esp_random.h>

namespace {
mbedtls_pk_context s_pk;
std::vector<uint8_t> s_spki;
const char* B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

int rng(void*, unsigned char* buf, size_t len) { esp_fill_random(buf, len); return 0; }

void sha256(const uint8_t* p, size_t n, uint8_t out[32]) { mbedtls_sha256(p, n, out, 0); }

// DER ECDSA-Sig-Value { r INTEGER, s INTEGER } ↔ r||s 32+32 byte
bool derToRaw(const uint8_t* d, size_t n, uint8_t out[64]) {
  size_t i = 0;
  const auto len = [&](size_t& L) -> bool {
    if (i >= n) { return false; }
    const uint8_t b = d[i++];
    if (b < 0x80) { L = b; return true; }
    int k = b & 0x7f; if (k > 2) { return false; } L = 0;
    while (k--) { if (i >= n) { return false; } L = (L << 8) | d[i++]; }
    return true;
  };
  size_t L = 0;
  if (i >= n || d[i] != 0x30) { return false; }
  i++;
  if (!len(L)) { return false; }
  memset(out, 0, 64);
  for (int part = 0; part < 2; part++) {
    if (i >= n || d[i] != 0x02) { return false; }
    i++;
    if (!len(L) || i + L > n) { return false; }
    const uint8_t* v = d + i; size_t vl = L; i += L;
    while (vl > 32 && *v == 0) { v++; vl--; }
    if (vl > 32) { return false; }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    memcpy(out + static_cast<size_t>(part) * 32 + (32 - vl), v, vl);
  }
  return true;
}

size_t rawToDer(const uint8_t raw[64], uint8_t* out) {
  uint8_t tmp[2][34]; size_t tl[2];
  for (int part = 0; part < 2; part++) {
    const uint8_t* v = raw + static_cast<size_t>(part) * 32; size_t vl = 32;
    while (vl > 1 && *v == 0) { v++; vl--; }
    size_t k = 0;
    if (*v & 0x80) { tmp[part][k++] = 0; }
    // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
    memcpy(tmp[part] + k, v, vl); tl[part] = k + vl;
  }
  size_t i = 0;
  out[i++] = 0x30; out[i++] = static_cast<uint8_t>(tl[0] + tl[1] + 4);
  // flawfinder: ignore — kích thước nguồn/đích đã kiểm (xem điều kiện ngay trước) / chép đúng sizeof kiểu số
  for (int part = 0; part < 2; part++) { out[i++] = 0x02; out[i++] = static_cast<uint8_t>(tl[part]); memcpy(out + i, tmp[part], tl[part]); i += tl[part]; }
  return i;
}

/// Khoá danh tính suy từ khoá eFuse của chip: xoá sạch flash vẫn ra đúng khoá cũ (docs/BOARD-SECRETS.md). false = sinh ngẫu nhiên.
bool deriveIdentity() {
#ifndef GW_SIM
  uint8_t d[32];
  const auto wipe = defer([&] { mbedtls_platform_zeroize(d, sizeof d); });
  for (uint8_t i = 0; i < 8; i++) {
    if (!boardKeyHmac("plciot-identity1", i, d)) { return false; }
    mbedtls_ecp_keypair* kp = mbedtls_pk_ec(s_pk);
    if (mbedtls_ecp_read_key(MBEDTLS_ECP_DP_SECP256R1, kp, d, sizeof d) != 0) { continue; }   // ngoài [1, n-1] (cực hiếm): thử số đếm kế
    return mbedtls_ecp_keypair_calc_public(kp, rng, nullptr) == 0;
  }
#endif
  return false;
}
}  // namespace

String b64u(const uint8_t* p, size_t n) {
  size_t olen = 0;
  std::vector<uint8_t> buf(4 * ((n + 2) / 3) + 4);
  mbedtls_base64_encode(buf.data(), buf.size(), &olen, p, n);
  String s; s.reserve(olen);
  for (size_t i = 0; i < olen; i++) { const char c = static_cast<char>(buf[i]); if (c == '=') { break; } s += c == '+' ? '-' : c == '/' ? '_' : c; }
  return s;
}

std::vector<uint8_t> fromB64u(const String& in) {
  String s = in; s.replace('-', '+'); s.replace('_', '/');
  while (s.length() % 4) { s += '='; }
  std::vector<uint8_t> out(s.length() * 3 / 4 + 3);
  size_t olen = 0;
  if (mbedtls_base64_decode(out.data(), out.size(), &olen, reinterpret_cast<const uint8_t*>(s.c_str()), s.length()) != 0) { return {}; }
  out.resize(olen);
  return out;
}

String sha256Hex(const uint8_t* p, size_t n) {
  uint8_t h[32]; sha256(p, n, h);
  const String hex = hexStr(h, 32);
  return String(hex);
}

void cryptoBegin() {
  mbedtls_pk_init(&s_pk);
  const String stored = secretGet("gw_key");
  bool ok = false;
  if (stored.length()) {
    auto der = fromB64u(stored);
    ok = !der.empty() && mbedtls_pk_parse_key(&s_pk, der.data(), der.size(), nullptr, 0, rng, nullptr) == 0;
    if (!ok) { mbedtls_pk_free(&s_pk); mbedtls_pk_init(&s_pk); logErr("Khoá danh tính hỏng — sinh khoá mới (phải đăng ký cloud lại)"); }
  }
  const bool keep = !ok && secretUnreadable("gw_key");   // bản mã còn đó nhưng không giải được: dùng khoá tạm, không ghi đè
  if (!ok) {
    mbedtls_pk_setup(&s_pk, mbedtls_pk_info_from_type(MBEDTLS_PK_ECKEY));
    const bool derived = !keep && deriveIdentity();
    // cppcheck-suppress knownConditionTrueFalse ; bản giả lập: deriveIdentity luôn false, board thật thì không
    if (!derived) { mbedtls_ecp_gen_key(MBEDTLS_ECP_DP_SECP256R1, mbedtls_pk_ec(s_pk), rng, nullptr); }
    uint8_t buf[256];
    const int n = mbedtls_pk_write_key_der(&s_pk, buf, sizeof buf);   // ghi vào CUỐI bộ đệm
    if (n > 0 && !keep) { secretSet("gw_key", b64u(buf + sizeof buf - static_cast<size_t>(n), static_cast<size_t>(n))); }
    // cppcheck-suppress knownConditionTrueFalse ; như trên
    logf("Khoá danh tính ECDSA P-256: %s", derived ? "suy từ khoá eFuse của chip" : "sinh ngẫu nhiên");
  }
  uint8_t buf[160];
  const int n = mbedtls_pk_write_pubkey_der(&s_pk, buf, sizeof buf);
  if (n > 0) { s_spki.assign(buf + sizeof buf - n, buf + sizeof buf); }
}

String idPublicKey() { return b64u(s_spki.data(), s_spki.size()); }

String idHw() {
  uint8_t h[32]; sha256(s_spki.data(), s_spki.size(), h);
  String s; uint32_t acc = 0; int bits = 0;
  for (int i = 0; i < 32 && s.length() < 20; i++) {
    acc = (acc << 8) | h[i]; bits += 8;
    while (bits >= 5 && s.length() < 20) { s += B32[(acc >> (bits - 5)) & 31]; bits -= 5; }
  }
  return s;
}

String idSign(const String& msg) {
  uint8_t h[32]; sha256(reinterpret_cast<const uint8_t*>(msg.c_str()), msg.length(), h);
  uint8_t der[MBEDTLS_ECDSA_MAX_LEN]; size_t dl = 0;
  if (mbedtls_pk_sign(&s_pk, MBEDTLS_MD_SHA256, h, 32, der, sizeof der, &dl, rng, nullptr) != 0) { return ""; }
  uint8_t raw[64];
  if (!derToRaw(der, dl, raw)) { return ""; }
  return b64u(raw, 64);
}

/// Kiểm chữ ký ECDSA P-256 / SHA-256 dạng IEEE P1363 (r||s, base64url) bằng khoá công khai SPKI (base64url) — dùng cho
/// lệnh ký của server và chữ ký đăng nhập của PC admin (GatewayIdentity.Sign của GatewayApp).
bool verifySig(const String& spkiB64u, const String& msg, const String& sigB64u) {
  auto sig = fromB64u(sigB64u);
  auto spki = fromB64u(spkiB64u);
  if (sig.size() != 64 || spki.empty()) { return false; }
  mbedtls_pk_context pk; mbedtls_pk_init(&pk);
  const auto freePk = defer([&] { mbedtls_pk_free(&pk); });
  bool ok = false;
  if (mbedtls_pk_parse_public_key(&pk, spki.data(), spki.size()) == 0 && mbedtls_pk_can_do(&pk, MBEDTLS_PK_ECKEY)) {
    uint8_t h[32]; sha256(reinterpret_cast<const uint8_t*>(msg.c_str()), msg.length(), h);
    uint8_t der[80]; const size_t dl = rawToDer(sig.data(), der);
    ok = mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, h, 32, der, dl) == 0;
  }
  return ok;
}

constexpr const char* kSigTail = ",\"sig\":\"";   // đuôi chữ ký / HMAC trong gói JSON đã ký
constexpr const char* kMacTail = ",\"mac\":\"";
bool verifySigned(const char* domain, const String& raw, const String& mqttId, const String& keyB64u, String& unsignedOut) {
  const int i = raw.lastIndexOf(kSigTail);
  if (i < 0 || !raw.endsWith("\"}")) { return false; }
  String json = strRange(raw, 0, i) + "}";
  // flawfinder: ignore — chuỗi hằng / chuỗi ArduinoJson luôn kết thúc \0
  if (!verifySig(keyB64u, String(domain) + "|" + mqttId + "|" + json, raw.substring(static_cast<unsigned>(i) + static_cast<unsigned>(strlen(kSigTail)), raw.length() - 2))) { return false; }
  unsignedOut = std::move(json);
  return true;
}

// ---- Lệnh nhanh: HMAC thay vì kiểm ECDSA mỗi lệnh ----
// Kiểm chữ ký ECDSA P-256 bằng phần mềm mất ~228 ms / lệnh trên ESP32-S3 (đo 2026-11-28, ack.t[0]) — gần nửa thời gian bấm nút → nút đổi.
// Server gửi thêm "mac" = HMAC-SHA256(K, "cmd1|<mqttId>|<json không có mac>"), K = HMAC-SHA256(Z, "plciot-cmdmac1|<mqttId>"),
// Z = ECDH(khoá danh tính board, khoá lệnh server) — chỉ server (khoá riêng lệnh) và ĐÚNG board này (khoá riêng danh tính) tính được.
// Board tính Z MỘT LẦN (cache theo khoá server + mqttId), mỗi lệnh chỉ còn HMAC (< 1 ms). "sig" vẫn ký trên chuỗi CÓ mac → firmware/
// GatewayApp cũ kiểm sig như trước (bỏ qua mac). mac thiếu/sai → kiểm sig như cũ (không có đường nào yếu hơn trước).
namespace {
String s_macFor;            // keyB64u + "|" + mqttId của khoá đang cache
uint8_t s_macK[32];
bool s_macReady = false;

bool hmac256(const uint8_t* key, size_t kl, const uint8_t* msg, size_t ml, uint8_t out[32]) {
  const mbedtls_md_info_t* md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  return md && mbedtls_md_hmac(md, key, kl, msg, ml, out) == 0;
}

bool deriveMacKey(const String& keyB64u, const String& mqttId) {
  String tag = keyB64u + "|" + mqttId;
  if (s_macReady && s_macFor == tag) { return true; }
  s_macReady = false;
  auto spki = fromB64u(keyB64u);
  if (spki.empty() || !mbedtls_pk_can_do(&s_pk, MBEDTLS_PK_ECKEY)) { return false; }
  mbedtls_pk_context peer; mbedtls_pk_init(&peer);
  mbedtls_ecp_group grp; mbedtls_ecp_group_init(&grp);
  mbedtls_mpi d, z, d2; mbedtls_mpi_init(&d); mbedtls_mpi_init(&z); mbedtls_mpi_init(&d2);
  mbedtls_ecp_point qMe, qPeer; mbedtls_ecp_point_init(&qMe); mbedtls_ecp_point_init(&qPeer);
  mbedtls_ecp_group g2; mbedtls_ecp_group_init(&g2);
  uint8_t zb[32] = {};
  const auto cleanup = defer([&] {
    mbedtls_platform_zeroize(zb, sizeof zb);   // bí mật chung ECDH: xoá chắc chắn (memset có thể bị trình biên dịch bỏ)
    mbedtls_pk_free(&peer); mbedtls_ecp_group_free(&grp); mbedtls_ecp_group_free(&g2);
    mbedtls_mpi_free(&d); mbedtls_mpi_free(&z); mbedtls_mpi_free(&d2);
    mbedtls_ecp_point_free(&qMe); mbedtls_ecp_point_free(&qPeer);
  });
  bool ok = false;
  if (mbedtls_pk_parse_public_key(&peer, spki.data(), spki.size()) == 0 && mbedtls_pk_can_do(&peer, MBEDTLS_PK_ECKEY)
      && mbedtls_ecp_export(mbedtls_pk_ec(s_pk), &grp, &d, &qMe) == 0
      && mbedtls_ecp_export(mbedtls_pk_ec(peer), &g2, &d2, &qPeer) == 0
      && g2.id == grp.id && grp.id == MBEDTLS_ECP_DP_SECP256R1
      && mbedtls_ecdh_compute_shared(&grp, &z, &qPeer, &d, rng, nullptr) == 0
      && mbedtls_mpi_write_binary(&z, zb, sizeof zb) == 0) {
    const String info = "plciot-cmdmac1|" + mqttId;
    ok = hmac256(zb, sizeof zb, reinterpret_cast<const uint8_t*>(info.c_str()), info.length(), s_macK);
  }
  if (ok) { s_macFor = std::move(tag); s_macReady = true; }
  return ok;
}

/// raw = {…,"mac":"M","sig":"S"} → json = {…} (không mac, không sig) nếu HMAC đúng.
bool verifyMac(const String& raw, const String& mqttId, const String& keyB64u, String& unsignedOut) {
  const int im = raw.lastIndexOf(kMacTail); const int is = raw.lastIndexOf(kSigTail);
  if (im < 0 || is <= im || !raw.endsWith("\"}")) { return false; }
  // flawfinder: ignore — chuỗi hằng / chuỗi ArduinoJson luôn kết thúc \0
  const int ms = im + static_cast<int>(strlen(kMacTail));
  if (is - 1 <= ms || raw.charAt(static_cast<unsigned>(is - 1)) != '"') { return false; }
  const String mac = strRange(raw, ms, is - 1);
  if (mac.indexOf('"') >= 0) { return false; }
  auto got = fromB64u(mac);
  if (got.size() != 32 || !deriveMacKey(keyB64u, mqttId)) { return false; }
  String json = strRange(raw, 0, im) + "}";
  const String msg = "cmd1|" + mqttId + "|" + json;
  uint8_t want[32];
  if (!hmac256(s_macK, sizeof s_macK, reinterpret_cast<const uint8_t*>(msg.c_str()), msg.length(), want)) { return false; }
  uint8_t diff = 0;
  for (size_t i = 0; i < 32; i++) { diff = static_cast<uint8_t>(diff | (want[i] ^ got[i]));   // so sánh thời gian hằng
  }
  if (diff) { return false; }
  unsignedOut = std::move(json);
  return true;
}
}  // namespace

void cmdMacWarmup(const String& mqttId, const String& keyB64u) { if (keyB64u.length() && mqttId.length()) { deriveMacKey(keyB64u, mqttId); } }

bool verifyCmd(const String& raw, const String& mqttId, const String& keyB64u, String& unsignedOut) {
  if (verifyMac(raw, mqttId, keyB64u, unsignedOut)) { return true;   // nhanh (< 1 ms)
  }
  return verifySigned("cmd1", raw, mqttId, keyB64u, unsignedOut);    // như cũ (~228 ms): server cũ / chưa có khoá board / mac sai
}

mbedtls_pk_context* idKey() { return &s_pk; }

/// Chứng chỉ TLS tự ký từ CHÍNH khoá danh tính: admin ghim khoá này, dấu nhận dạng = mã phần cứng (idHw, in ra cổng USB / tem).
/// Không cần CA: GatewayApp kiểm khoá công khai, không kiểm chuỗi chứng chỉ.
std::vector<uint8_t> tlsCertDer() {
  std::vector<uint8_t> out;
  mbedtls_x509write_cert crt; mbedtls_x509write_crt_init(&crt);
  const auto freeCrt = defer([&] { mbedtls_x509write_crt_free(&crt); });
  const String cn = "CN=plciot-" + idHw() + ",O=plciot";
  mbedtls_x509write_crt_set_subject_key(&crt, &s_pk);
  mbedtls_x509write_crt_set_issuer_key(&crt, &s_pk);
  mbedtls_x509write_crt_set_subject_name(&crt, cn.c_str());
  mbedtls_x509write_crt_set_issuer_name(&crt, cn.c_str());
  mbedtls_x509write_crt_set_version(&crt, MBEDTLS_X509_CRT_VERSION_3);
  mbedtls_x509write_crt_set_md_alg(&crt, MBEDTLS_MD_SHA256);
  uint8_t serial[8]; esp_fill_random(serial, sizeof serial); serial[0] &= 0x7f;
  mbedtls_x509write_crt_set_serial_raw(&crt, serial, sizeof serial);
  mbedtls_x509write_crt_set_validity(&crt, "20250101000000", "20991231235959");
  std::vector<uint8_t> buf(1024);   // một lần khi mở cổng HTTPS (heap, không giữ RAM tĩnh)
  const int n = mbedtls_x509write_crt_der(&crt, buf.data(), buf.size(), rng, nullptr);   // ghi vào CUỐI bộ đệm
  if (n > 0) { out.assign(buf.end() - n, buf.end());
  } else { logErr("Tạo chứng chỉ TLS lỗi %d", n); }
  return out;
}

String fingerprint() {
  const String raw = "mcu|" + ETH.macAddress() + "|" + g_cfg.device;
  String h = sha256Hex(reinterpret_cast<const uint8_t*>(raw.c_str()), raw.length()); h.toUpperCase();
  return h.substring(0, 4) + "-" + h.substring(4, 8);
}
