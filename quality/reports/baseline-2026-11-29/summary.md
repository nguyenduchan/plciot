# Báo cáo cổng phát hành — baseline-2026-11-29

**KẾT QUẢ: ĐẠT ✅** (baseline vừa cập nhật)

| Bước | Kết quả | Ghi chú |
|---|---|---|
| Gitleaks | ĐẠT | gitleaks.log |
| Firmware: phân tích tĩnh (analyze.ps1) | ĐẠT | firmware-analyze.log |
| Firmware: build giả lập | ĐẠT | firmware-sim-build.log |
| Firmware: sanity/ổn định (sim/stability_test.py) | ĐẠT | firmware-stability.log |
| C#: build + analyzers | ĐẠT | csharp-build.log |
| C#: test Plciot.Scada.sln | ĐẠT | csharp-test-Plciot.Scada.log |
| C#: test GatewayApp.Tests.csproj | ĐẠT | csharp-test-GatewayApp.Tests.log |
| C#: test GatewayLicense.Tests.csproj | ĐẠT | csharp-test-GatewayLicense.Tests.log |
| Server/webapp: ESLint + Semgrep + Trivy (VPS) | ĐẠT | web-scan.log |
| Server: sanity (mọi smoke test, container cô lập) | ĐẠT | sanity-server.log |
| C# analyzers (.NET/Sonar/SCS) | ĐẠT | 0 lỗi (đánh giá lại từ csharp.json) |
| ESLint (+security, no-unsanitized) | ĐẠT | 0 lỗi (đánh giá lại từ eslint.json) |
| Semgrep (OWASP, nodejsscan, secrets) | ĐẠT | 0 lỗi (đánh giá lại từ semgrep.json) |
| Trivy image plciot-app | ĐẠT | 0 CVE có bản vá, 116 CVE chưa có bản vá (theo dõi), 0 secret |
| Trivy mã nguồn | ĐẠT | 0 CVE có bản vá, 0 CVE chưa có bản vá (theo dõi), 0 secret |
| Gitleaks (lịch sử git + file có thể commit) | ĐẠT | 0 phát hiện |

## Sanity server — test cách ly (hỏng từ trước, không chặn; xem quality/sanity-server.list)

- KNOWN_FAIL scripts/smoke-backfill.js
- KNOWN_FAIL scripts/smoke-control.js
- KNOWN_FAIL scripts/smoke-gateway-logic.js
- KNOWN_FAIL scripts/smoke-mqtt-id-lifecycle.js
- KNOWN_FAIL scripts/smoke-sites.js
- KNOWN_FAIL ../../packages/security/test/smoke-security.js
- KNOWN_FAIL ../../packages/security/test/smoke-session.js

## Cảnh báo theo quy tắc (so với baseline)

### csharp: 1113 (baseline 1113)
- CA1707: 199 (baseline 199)
- CA1305: 138 (baseline 138)
- S6966: 108 (baseline 108)
- S108: 91 (baseline 91)
- S3358: 90 (baseline 90)
- S2681: 62 (baseline 62)
- S1244: 51 (baseline 51)
- CA1310: 35 (baseline 35)
- S2486: 25 (baseline 25)
- CA1861: 23 (baseline 23)
- CA1822: 16 (baseline 16)
- S2223: 16 (baseline 16)
- S2325: 15 (baseline 15)
- S2933: 14 (baseline 14)
- S3011: 12 (baseline 12)
- CA1805: 11 (baseline 11)
- S6561: 10 (baseline 10)
- CA1051: 9 (baseline 9)
- S1075: 9 (baseline 9)
- S927: 9 (baseline 9)
- CA1869: 8 (baseline 8)
- S1481: 8 (baseline 8)
- S3604: 8 (baseline 8)
- CA1866: 7 (baseline 7)
- S2696: 7 (baseline 7)
- S6610: 7 (baseline 7)
- S3903: 6 (baseline 6)
- CA1068: 5 (baseline 5)
- CA1720: 5 (baseline 5)
- S6608: 5 (baseline 5)
- CA1001: 4 (baseline 4)
- CA1050: 4 (baseline 4)
- CA1725: 4 (baseline 4)
- CA1806: 4 (baseline 4)
- CA1816: 4 (baseline 4)
- CS0108: 4 (baseline 4)
- S1121: 4 (baseline 4)
- S3218: 4 (baseline 4)
- S3267: 4 (baseline 4)
- S3881: 4 (baseline 4)

### eslint: 293 (baseline 293)
- no-unsanitized/property: 139 (baseline 139)
- security/detect-non-literal-fs-filename: 82 (baseline 82)
- no-unused-vars: 56 (baseline 56)
- no-useless-escape: 7 (baseline 7)
- security/detect-possible-timing-attacks: 4 (baseline 4)
- no-control-regex: 2 (baseline 2)
- security/detect-non-literal-regexp: 2 (baseline 2)
- parse: 1 (baseline 1)

### semgrep: 28 (baseline 28)
- regex_dos: 14 (baseline 14)
- node_insecure_random_generator: 5 (baseline 5)
- node_timing_attack: 4 (baseline 4)
- raw-html-format: 2 (baseline 2)
- direct-response-write: 1 (baseline 1)
- helmet_header_x_powered_by: 1 (baseline 1)
- node_sha1: 1 (baseline 1)

