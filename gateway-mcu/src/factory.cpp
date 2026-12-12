// Chứng chỉ xuất xưởng (docs/FACTORY-CERT.md): { "p": b64u(JSON), "s": chữ ký } do khoá xuất xưởng trên VPS ký, lưu NVS "fcert".
// Không phải bí mật. Board không kiểm chữ ký (server kiểm) — chỉ nhận chứng chỉ ghi đúng khoá công khai của chính nó.
#include "gw.h"
#include <ArduinoJson.h>

namespace {
const char* const kKey = "fcert";
}

String factoryCertJson() { return secretGet(kKey); }

void factoryCertDrop() { secretSet(kKey, ""); }

String factoryCertSet(JsonVariantConst cert) {
  const String p = cert["p"] | "", s = cert["s"] | "";
  if (!p.length() || !s.length()) { return "bad_cert"; }
  const std::vector<uint8_t> raw = fromB64u(p);
  JsonDocument d;
  if (raw.empty() || deserializeJson(d, reinterpret_cast<const char*>(raw.data()), raw.size())) { return "bad_cert"; }
  const String pk = d["pk"] | "";
  if (pk != idPublicKey()) { return "not_my_key"; }
  JsonDocument out; out["p"] = p; out["s"] = s;
  String text; serializeJson(out, text);
  secretSet(kKey, text);
  return secretGet(kKey) == text ? String("") : String("save_failed");
}
