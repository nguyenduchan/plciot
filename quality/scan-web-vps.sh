#!/bin/sh
# Quét server + webapp trên VPS trong CONTAINER DÙNG MỘT LẦN (không đụng thư mục / container đang chạy thật).
# Gọi bởi quality/release-gate.ps1:  sh scan-web-vps.sh <thư mục mã đã giải nén>   → JSON trong <thư mục>/reports/
#   ESLint   (+ eslint-plugin-security, eslint-plugin-no-unsanitized) — bug + bảo mật JS (image plciot-app có sẵn Node)
#   Semgrep  (p/owasp-top-ten, p/javascript, p/nodejsscan, p/secrets) — OWASP Top 10, injection, XSS, secret trong mã
#   Trivy    image plciot-app:latest + package-lock — CVE thư viện / hệ điều hành trong image đang chạy thật
set -e
W="$1"; [ -d "$W" ] || { echo "thiếu thư mục mã"; exit 2; }
mkdir -p "$W/reports"
ESLINT_V=9.17.0; NODE_IMG=node:20-bookworm-slim; SEMGREP_IMG=semgrep/semgrep:1.97.0; TRIVY_IMG=aquasec/trivy:0.58.1

echo "== ESLint"
docker run --rm --entrypoint sh -v "$W":/w -w /w "$NODE_IMG" -c "
  npm i --silent --no-audit --no-fund --prefix /w/quality eslint@$ESLINT_V @eslint/js@$ESLINT_V eslint-plugin-security@3.0.1 eslint-plugin-no-unsanitized@4.1.2 globals@15.14.0 >/dev/null 2>&1
  /w/quality/node_modules/.bin/eslint -c quality/eslint.config.js -f json -o reports/eslint.json cloud/app/src cloud/app/scripts packages/security/src packages/security/client webapp || true
  chmod a+r reports/eslint.json"

echo "== Semgrep"
docker run --rm -v "$W":/src -w /src "$SEMGREP_IMG" semgrep scan --metrics=off --quiet \
  --config p/owasp-top-ten --config p/javascript --config p/nodejsscan --config p/secrets \
  --exclude node_modules --exclude vendor --exclude '*.min.js' --exclude data \
  --json -o reports/semgrep.json cloud/app/src packages/security webapp || true

echo "== Trivy (image đang chạy + package-lock)"
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v plciot-trivy-cache:/root/.cache -v "$W":/src "$TRIVY_IMG" \
  image --quiet --scanners vuln --severity HIGH,CRITICAL --format json -o /src/reports/trivy-image.json plciot-app:latest || true
docker run --rm -v plciot-trivy-cache:/root/.cache -v "$W":/src "$TRIVY_IMG" \
  fs --quiet --scanners vuln,secret,misconfig --severity HIGH,CRITICAL --format json -o /src/reports/trivy-fs.json \
  --skip-dirs /src/webapp/vendor --skip-dirs /src/quality/node_modules --skip-dirs /src/reports /src || true
ls -la "$W/reports"
