#!/bin/sh
# Đổi LAN_CIDRS ("a,b,c") thành danh sách cách nhau bằng dấu cách cho matcher remote_ip của Caddyfile.lan, rồi chạy Caddy.
# Chế độ vps dùng Caddyfile.web (không đọc biến này) — script giữ nguyên hành vi cũ.
LAN_CIDRS="${LAN_CIDRS:-10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8,169.254.0.0/16}"
LAN_CIDRS_CADDY=$(printf '%s' "$LAN_CIDRS" | tr ',' ' ')
export LAN_CIDRS_CADDY
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
