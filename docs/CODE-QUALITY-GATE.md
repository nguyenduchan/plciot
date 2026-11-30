# Cổng chất lượng mã & quy tắc phát hành

Mọi phiên bản **chính thức cho người dùng** (firmware Waveshare, GatewayApp/GatewayAdmin, server, webapp) phải qua
**`quality/release-gate.ps1`** và ĐẠT. Việc kiểm coding rule do **công cụ** quyết định — không thay bằng review tay / AI review.
Báo cáo của từng bản phát hành được **lưu trong mã nguồn**: `quality/reports/<phiên bản>/report.html` (HTML, commit cùng bản phát hành).

```powershell
.\quality\release-gate.ps1 -Version fw-0.4.35          # đủ bước (≈ 20–30 phút)
.\quality\release-gate.ps1 -Version web-2026.12.01 -Skip firmware
.\quality\release-gate.ps1 -Version base-2026.12 -UpdateBaseline   # đặt lại baseline (review diff quality/baseline/*.json!)
```

## Công cụ (miễn phí)

| Thành phần | Công cụ | Chạy ở |
|---|---|---|
| Firmware C++ (`gateway-mcu/`) | g++ `-Werror` cờ nghiêm ngặt, GCC `-fanalyzer`, Cppcheck (exhaustive + threadsafety/misc), clang-tidy (CERT C++, Clang Static Analyzer, nhóm AUTOSAR/MISRA), Flawfinder, cpplint — `gateway-mcu/analyze.ps1` (chi tiết `docs/CODING-STANDARD-MCU.md`) | PC |
| C# (`scada/`, `tools/`) | .NET Analyzers (`AnalysisLevel=latest`, `AnalysisMode=Recommended`), SonarAnalyzer.CSharp, SecurityCodeScan — `Directory.Build.props` + `.editorconfig` | PC |
| Server + webapp (JS) | ESLint 9 + eslint-plugin-security + eslint-plugin-no-unsanitized (`quality/eslint.config.js`), Semgrep (`p/owasp-top-ten`, `p/javascript`, `p/nodejsscan`, `p/secrets`) | VPS, container dùng một lần (`quality/scan-web-vps.sh`) |
| Thư viện / image | Trivy: image `plciot-app` đang chạy (OS + node + Go binary) và `package-lock.json` (CVE, secret, misconfig) | VPS |
| Secret | Gitleaks: toàn bộ lịch sử git + thư mục làm việc (`.gitleaks.toml`) | PC |
| SonarQube CE | Tuỳ chọn — chưa bật (VPS 2 GB RAM không đủ chạy cùng hệ thống thật). Analyzer Sonar cho C# đã chạy trong build. | — |

Phiên bản công cụ được **ghim** (trong `scan-web-vps.sh`, `Directory.Build.props`, `analyze.ps1`). Nâng phiên bản = thay đổi có review, chạy lại cổng.

## Chính sách chặn

| Mức | Gồm | Xử lý |
|---|---|---|
| **CHẶN** | C#: quy tắc `.editorconfig` mức `error` (toàn bộ nhóm Security, SCS*, lỗ hổng Sonar, bug Sonar đã chọn) · ESLint `error` (bug + bảo mật: eval, ReDoS, Buffer…) · Semgrep `ERROR` · Gitleaks bất kỳ · Trivy secret · CVE **HIGH/CRITICAL đã có bản vá** · firmware `analyze.ps1` không đạt · test / sanity không đạt | Phải sửa. Ngoại lệ chỉ khi là báo nhầm, ghi **ngay tại dòng** kèm lý do (`#pragma warning disable X // lý do`, `// eslint-disable-next-line X -- lý do`, `// nosemgrep: <id> -- lý do`, `// NOLINT(x)`). |
| **KHÔNG TĂNG** | Cảnh báo phong cách / code smell (C# warning, ESLint warn, Semgrep WARNING/INFO) — đếm theo từng quy tắc | `quality/baseline/{csharp,eslint,semgrep}.json`. Số của bất kỳ quy tắc nào tăng → CHẶN. Giảm được → chạy `-UpdateBaseline` để khoá mức mới. |
| **THEO DÕI** | CVE chưa có bản vá (thường là gói Debian) | Ghi trong báo cáo; build lại image (có `apt-get upgrade`) khi bản vá ra. |

Ngoại lệ không được làm ở cấp thư mục/toàn cục, trừ hai chỗ đã ghi lý do: `tools/PlcSim` (SCS0005 — Random tạo nhiễu giả lập) và
nhóm script dev/test (không áp quy tắc bảo mật ESLint, vẫn áp quy tắc bug).

## Sanity test (bất biến thiết kế)

| Chương trình | Bộ test | Kiểm |
|---|---|---|
| Firmware | `gateway-mcu/sim/stability_test.py` (bản giả lập biên dịch từ chính `src/`) | không tác vụ treo > 15 s, watchdog cứng/mềm khởi động lại, không rò bộ nhớ, chịu slowloris/đồng thời, idle ít CPU, **cập nhật firmware tự quay về** (bản mới không nối được server trong hạn / khởi động lại liên tục → quay về; cấu hình MQTTS của bản cũ còn nguyên; bản khoẻ được xác nhận) |
| Server | `quality/sanity-server.list` → `quality/sanity-server.sh`: MỌI smoke test chạy hết (không dừng ở lỗi đầu) trên mã snapshot, container `--network none`, không docker.sock, `MQTT_CONFIG_DIR` tạm → không đụng broker/ACL/DB thật | bảo mật phiên/step-up, ghép cặp + mqttId, lệnh ký, duyệt logic / OTA của chủ trạm, giấy phép theo gateway, no-code, cài đặt hiện trường, DB chỉ thêm cột (`smoke-db-compat`), hợp đồng UI/telemetry |
| C# | `scada/tests/Plciot.Scada.Tests`, `tools/GatewayApp.Tests`, `tools/GatewayLicense.Tests` (xunit) | binding gói, cấu hình/migration, sao lưu, cập nhật + rollback, giấy phép |

Thêm tính năng có quy tắc thiết kế mới → thêm test vào đúng bộ (smoke mới thì thêm dòng vào `quality/sanity-server.list`).

## Báo cáo lưu trong repo

`quality/reports/<phiên bản>/`:

- **`report.html` — báo cáo chính, BẮT BUỘC dạng HTML** (tự chứa, mở thẳng bằng trình duyệt, sáng/tối): tổng quan, các bước, mục chặn, cảnh báo theo quy tắc so với baseline, chi tiết từng công cụ (`quality/report_html.py`)
- `summary.md` — bản tóm tắt dạng văn bản (cùng nội dung chính)
- `meta.txt` — commit, thời điểm, máy chạy
- `steps.json` + `*.log` — từng bước (firmware, test, sanity)
- `csharp.json`, `eslint.json`, `semgrep.json`, `trivy-image.json`, `trivy-fs.json`, `gitleaks.json` — phát hiện đã rút gọn (không chứa giá trị secret)
- `sanity-server.json` — từng smoke test ĐẠT/KHÔNG ĐẠT

Báo cáo không bị ghi đè (cùng tên phiên bản → script dừng).

## Image server

`cloud/app/Dockerfile` hai tầng: trình biên dịch/npm/curl chỉ ở tầng build; image chạy thật chỉ có node, mosquitto (`mosquitto_passwd`), git,
docker CLI tĩnh (HUP broker) — **không** kèm docker compose (deploy-từ-web `DEPLOY_ENABLED` đang tắt). Thư viện cài bằng `npm ci`
theo `package-lock.json` (đúng bản Trivy đã quét).
