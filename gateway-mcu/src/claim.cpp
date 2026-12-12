// Kích hoạt board CHƯA CÓ CHỦ, kể cả khi người cài đang nối hotspot (điện thoại không có internet) — docs/MOBILE-SETUP.md, "Kích hoạt".
//   (1) Mã lấy trước trên webapp (24 giờ): gõ vào trang của board, board LƯU lại, lên mạng thì tự đổi mã lấy token và đăng ký.
//   (2) Link / QR do board tự tạo (không cần mạng): link chỉ chứa `claim`; `deviceCode` board giữ. Lên mạng board gửi yêu cầu lên server, người
//       cầm link đăng nhập webapp bấm Duyệt, board hỏi poll rồi đăng ký. Link sống tới khi board có chủ hoặc bị xoá cấu hình.
// Token của hai đường này chỉ đăng ký được board chưa thuộc ai (server kiểm).
// Chạy trên thread cloud (claimTick); trang /m (thread lan) chỉ đọc trạng thái / lưu mã dưới Lock.
#include "gw.h"
#include <esp_random.h>
#ifndef GW_SIM
#include <qrcode.h>
#endif

namespace {
bool s_loaded = false, s_posted = false;
String s_dc, s_claim, s_code, s_msg, s_token, s_user;
int64_t s_uid = 0;
uint32_t s_next = 0, s_fastUntil = 0;
std::vector<String> s_qr;   // mỗi dòng một chuỗi '0'/'1' (rỗng: bản giả lập — trang chỉ hiện link)

void loadOnce() {   // gọi khi đang giữ Lock
  if (s_loaded) { return; }
  s_loaded = true;
  s_dc = secretGet("claim_dc"); s_claim = secretGet("claim_key"); s_code = secretGet("claim_code");
}

String apiRoot() {
  String base; { const Lock l; base = g_cfg.apiUrl.length() ? g_cfg.apiUrl : String(SERVER_API_URL); }
  while (base.endsWith("/")) { base.remove(base.length() - 1); }
  return base;
}

String randomKey(size_t n) {
  uint8_t r[32]; esp_fill_random(r, sizeof r);
  return b64u(r, n > sizeof r ? sizeof r : n);
}

void buildQr(const String& url) {   // gọi khi đang giữ Lock
  if (!s_qr.empty()) { return; }
#ifndef GW_SIM
  esp_qrcode_config_t cfg = ESP_QRCODE_CONFIG_DEFAULT();
  cfg.display_func = [](esp_qrcode_handle_t q) {
    const int n = esp_qrcode_get_size(q);
    for (int y = 0; y < n; y++) {
      String row; row.reserve(static_cast<unsigned>(n));
      for (int x = 0; x < n; x++) { row += esp_qrcode_get_module(q, x, y) ? '1' : '0'; }
      s_qr.push_back(row);
    }
  };
  if (esp_qrcode_generate(&cfg, url.c_str()) != ESP_OK) { s_qr.clear(); }
#else
  (void)url;
#endif
}

void say(const String& m) { const Lock l; s_msg = m; }

/// Đăng ký bằng token vừa nhận. Giữ khoá API để không chạy chồng với yêu cầu trang /m; đang bận thì giữ token, lượt sau làm.
void finishRegister() {
  if (!apiTryTake()) { return; }
  JsonDocument l; l["Token"] = s_token; l["Uid"] = s_uid; l["User"] = s_user;
  String lj, msg; serializeJson(l, lj);
  const bool ok = cloudAction("register", "", lj, msg);
  s_token = "";
  evLog("claim_register", "Board tự gắn vào tài khoản \"" + s_user + "\": " + msg, true);
  say(msg);
  if (ok) { g_rev++; } else { s_posted = false; }
  apiGive();
}

/// Trả lời "approved" của server (login/code hoặc login/poll) → nhớ token, đăng ký ngay.
void gotToken(const JsonDocument& r) {
  s_token = String(r["token"] | ""); s_uid = r["uid"] | INT64_C(0); s_user = String(r["user"] | "");
  if (s_token.length()) { finishRegister(); }
}

void redeemCode(const String& code) {
  String resp;
  const int st = httpsPost("/api/v1/gateway/login/code", "{\"code\":\"" + code + "\"}", resp);
  if (st < 0 || st == 429) { return; }   // chưa tới được server: giữ mã, lượt sau thử lại
  JsonDocument r; deserializeJson(r, resp);
  secretSet("claim_code", "");
  { const Lock l; s_code = ""; }
  if (st == 200 && String(r["status"] | "") == "approved") { gotToken(r); return; }
  say("Mã kích hoạt sai, đã dùng hoặc hết hạn — lấy mã mới trên webapp.");
}

void claimStep(const String& dc, const String& claim) {
  String resp;
  if (!s_posted) {
    if (!timeSynced()) { String dummy; httpsPost("/api/v1/gateway/login/start", "{}", dummy); }   // lấy giờ từ header Date
    const int64_t ts = nowMs();
    JsonDocument b; b["deviceCode"] = dc; b["claim"] = claim; b["pubkey"] = idPublicKey(); b["ts"] = ts;
    b["sig"] = idSign("claim|" + claim + "|" + String(ts));
    String req; serializeJson(b, req);
    s_posted = httpsPost("/api/v1/gateway/login/claim", req, resp) == 200;
    return;
  }
  const int st = httpsPost("/api/v1/gateway/login/poll", "{\"deviceCode\":\"" + dc + "\"}", resp);
  if (st == 404 || st == 410) { s_posted = false; return; }   // server không còn yêu cầu: gửi lại
  JsonDocument r; deserializeJson(r, resp);
  if (st == 200 && String(r["status"] | "") == "approved") { gotToken(r); }
}
}  // namespace

void claimSetCode(const String& code) {
  secretSet("claim_code", code);
  const Lock l;
  loadOnce();
  s_code = code; s_msg = ""; s_next = 0; s_fastUntil = millis() + kClaimFastMs;
}

void claimState(JsonObject a) {
  const String root = apiRoot();
  const Lock l;
  loadOnce();
  if (!s_dc.length() || !s_claim.length()) {
    s_dc = randomKey(32); s_claim = randomKey(16); s_posted = false; s_qr.clear();
    secretSet("claim_dc", s_dc); secretSet("claim_key", s_claim);
    s_next = 0;
  }
  if (!s_fastUntil) { s_fastUntil = millis() + kClaimFastMs; }
  const String url = root + "/gateway-login.html#claim=" + s_claim;
  buildQr(url);
  a["CodeSaved"] = s_code.length() > 0;
  a["Msg"] = s_msg;
  a["ClaimUrl"] = url;
  const JsonArray q = a["Qr"].to<JsonArray>();
  for (const String& row : s_qr) { q.add(row); }
}

void claimForget() {
  secretSet("claim_dc", ""); secretSet("claim_key", ""); secretSet("claim_code", "");
  const Lock l;
  s_loaded = true; s_dc = ""; s_claim = ""; s_code = ""; s_token = ""; s_posted = false; s_qr.clear();
}

void claimTick() {
  const uint32_t now = millis();
  if (s_next && static_cast<int32_t>(now - s_next) < 0) { return; }
  const bool fast = s_fastUntil && static_cast<int32_t>(s_fastUntil - now) > 0;
  s_next = (now + (fast ? kClaimPollMs : kClaimIdlePollMs)) | 1U;
  String dc, claim, code; bool owned = false;
  { const Lock l; loadOnce(); dc = s_dc; claim = s_claim; code = s_code; owned = g_cfg.mqttId.length() > 0; }
  if (!dc.length() && !code.length()) { return; }
  if (owned) { claimForget(); return; }   // đã có chủ: link / mã cũ bỏ
  if (g_locked || (!netUplink() && !cloudVia4g())) { s_next = (now + kClaimPollMs) | 1U; return; }
  if (s_token.length()) { finishRegister(); return; }
  if (code.length()) { redeemCode(code); return; }
  claimStep(dc, claim);
}
