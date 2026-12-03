// Thử luật tự nối lại Wi-Fi trên PC:  g++ -std=gnu++17 -Isrc test/wifi_rejoin_test.cpp -o build-sim/wifi_rejoin_test && build-sim/wifi_rejoin_test
#include "wifi_rejoin.h"
#include <cstdio>
#include <vector>

namespace {
int s_bad = 0;
void check(bool ok, const char* what) { std::printf("%s %s\n", ok ? "ĐẠT " : "LỖI ", what); if (!ok) { s_bad++; } }
struct Event { uint32_t sec; WifiAct act; };
/// Chạy mỗi giây trong `secs` giây, trả các hành động.
std::vector<Event> run(WifiRejoin& r, WifiRejoinIn in, uint32_t& now, uint32_t secs) {
  std::vector<Event> out;
  for (uint32_t s = 0; s < secs; s++, now += 1000U) {
    in.now = now;
    const WifiAct a = r.tick(in);
    if (a != WifiAct::None) { out.push_back({s, a}); }
  }
  return out;
}
size_t count(const std::vector<Event>& v, WifiAct a) { size_t n = 0; for (const auto& e : v) { if (e.act == a) { n++; } } return n; }
}  // namespace

int main() {
  WifiRejoinIn up; up.saved = true; up.staUp = true;
  WifiRejoinIn down = up; down.staUp = false;
  for (const uint32_t start : {0U, 0xFFFFF000U}) {   // lần hai: millis() tràn số giữa chừng
    WifiRejoin r; uint32_t now = start;
    check(run(r, up, now, 3600).empty(), "đang nối + cloud ổn: không làm gì");
    const auto d = run(r, down, now, 600);
    check(d.size() >= 5U && d[0].sec == 45U && d[1].sec == 105U && d[2].sec == 225U && d[3].sec == 345U, "mất Wi-Fi: thử ở 45 s, 105 s, rồi mỗi 120 s");
    check(d[0].act == WifiAct::Rejoin && d[1].act == WifiAct::Rejoin && d[2].act == WifiAct::RestartRadio, "lần thứ ba khởi động lại radio");
    check(count(d, WifiAct::Reboot) == 0U, "không được phép thì không khởi động lại");
    check(run(r, up, now, 60).empty(), "nối lại được: thôi thử");
    const auto d2 = run(r, down, now, 60);
    check(d2.size() == 1U && d2[0].sec == 45U, "đợt mất mới: đếm lại từ đầu");
  }
  {
    WifiRejoin r; uint32_t now = 1000;
    run(r, up, now, 10);
    WifiRejoinIn d = down; d.canReboot = true;
    const auto e = run(r, d, now, 24U * 3600U);
    check(count(e, WifiAct::Reboot) == 1U, "mất cả ngày: khởi động lại đúng một lần");
    check(e.back().act != WifiAct::Reboot && e.size() > 500U, "sau đó vẫn tiếp tục thử nối");
  }
  {
    WifiRejoin r; uint32_t now = 1000;   // vừa khởi động, chưa từng nối được (router còn tắt)
    WifiRejoinIn d = down; d.canReboot = true;
    check(count(run(r, d, now, 24U * 3600U), WifiAct::Reboot) == 0U, "chưa từng nối được: không khởi động lại vòng vòng");
  }
  {
    WifiRejoin r; uint32_t now = 1000;
    WifiRejoinIn s = up; s.cloudStale = true;
    const auto e = run(r, s, now, 3600);
    check(e.size() == 3U && e[0].sec == 300U && e[1].sec - e[0].sec >= 600U && e[2].sec - e[1].sec >= 1200U, "nối ảo: 5 phút, rồi 10, 20 phút");
    run(r, down, now, 5);   // lần nối lại làm Wi-Fi rớt vài giây: không được đặt lại độ giãn
    const auto e2 = run(r, s, now, 1799);
    check(e2.empty(), "sau khi nối lại vẫn mất cloud: giữ độ giãn (30 phút)");
    run(r, up, now, 5);
    const auto e3 = run(r, s, now, 400);
    check(e3.size() == 1U && e3[0].sec == 300U, "cloud nối được rồi mất: lại bắt đầu từ 5 phút");
  }
  {
    WifiRejoin r; uint32_t now = 1000;
    WifiRejoinIn t = down; t.techBusy = true;
    const auto e = run(r, t, now, 900);
    check(count(e, WifiAct::RestartRadio) == 0U && e.size() >= 2U && e[1].sec - e[0].sec == 180U, "đang lắp đặt: thử thưa, không tắt radio");
  }
  {
    WifiRejoin r; uint32_t now = 1000;
    WifiRejoinIn n = down; n.saved = false;
    check(run(r, n, now, 3600).empty(), "chưa lưu mạng nào: không làm gì");
  }
  std::printf(s_bad ? "KHÔNG ĐẠT: %d\n" : "ĐẠT tất cả%.0d\n", s_bad);
  return s_bad ? 1 : 0;
}
