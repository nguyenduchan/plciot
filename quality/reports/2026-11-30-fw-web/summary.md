# Báo cáo cổng phát hành — 2026-11-30-fw-web

**KẾT QUẢ: ĐẠT ✅**

| Bước | Kết quả | Ghi chú |
|---|---|---|
| Gitleaks | ĐẠT | gitleaks.log |
| Firmware: phân tích tĩnh (analyze.ps1) | ĐẠT | firmware-analyze.log |
| Firmware: build giả lập | ĐẠT | firmware-sim-build.log |
| Firmware: sanity/ổn định (sim/stability_test.py) | ĐẠT | firmware-stability.log |
| C# | BỎ QUA | bỏ qua theo -Skip |
| Server/webapp: ESLint + Semgrep + Trivy (VPS) | ĐẠT | web-scan.log |
| Server: sanity (mọi smoke test, container cô lập) | ĐẠT | sanity-server.log |
| ESLint (+security, no-unsanitized) | ĐẠT | 0 lỗi, 293 cảnh báo |
| Semgrep (OWASP, nodejsscan, secrets) | ĐẠT | 0 ERROR, 28 khác |
| Trivy image plciot-app | ĐẠT | 0 CVE có bản vá, 116 CVE chưa có bản vá (theo dõi), 0 secret, 0 misconfig |
| Trivy mã nguồn | ĐẠT | 0 CVE có bản vá, 0 CVE chưa có bản vá (theo dõi), 0 secret, 0 misconfig |
| Gitleaks (lịch sử git + file có thể commit) | ĐẠT | 0 phát hiện |

## Cảnh báo theo quy tắc (so với baseline)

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
- helmet_header_x_powered_by: 1 (baseline 1)
- direct-response-write: 1 (baseline 1)
- node_sha1: 1 (baseline 1)

