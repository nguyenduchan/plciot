#!/bin/bash
# Khởi động máy chủ ở chế độ LAN (DEPLOY_MODE=lan, docs/LAN-ONLY.md): cùng docker-compose.yml, Caddyfile.lan, KHÔNG chạy cloudflared.
#   bash scripts/up-lan.sh [docker compose up args...]      (chạy trong cloud/)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "thiếu cloud/.env" >&2; exit 1; }
# đọc từng khoá (không `source` cả .env: giá trị có thể chứa ký tự đặc biệt)
val() { grep -E "^$1=" .env | tail -n1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^["'\'']//; s/["'\'']$//' || true; }
[ "$(val DEPLOY_MODE)" = "lan" ] || { echo "cloud/.env phải đặt DEPLOY_MODE=lan" >&2; exit 1; }
for k in TUNNEL_TOKEN CF_API_TOKEN WEB_DIRECT_IP MQTT_PUBLIC_WSS; do
  [ -z "$(val "$k")" ] || { echo "DEPLOY_MODE=lan không dùng đường vào Internet — bỏ $k khỏi cloud/.env" >&2; exit 1; }
done
[ -f lan-certs/lan.crt ] && [ -f lan-certs/lan.key ] || { echo "chưa có chứng chỉ LAN — chạy: bash scripts/lan-pki.sh <tên miền> <IP máy chủ>" >&2; exit 1; }
export CADDYFILE=Caddyfile.lan
exec docker compose up -d --scale tunnel=0 "$@"
