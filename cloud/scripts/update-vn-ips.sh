#!/usr/bin/env bash
# Cổng THẲNG (mqtts 48263-48278) chỉ nhận IP Việt Nam. Chạy TRÊN VPS: tải bảng cấp phát IP của APNIC, lọc VN, đưa vào HAProxy rồi
# khởi động lại HAProxy (mọi gateway nối lại sau vài giây). Đường Cloudflare (wss) không lọc. Chạy lại vài tháng một lần để cập nhật.
#   bash cloud/scripts/update-vn-ips.sh          # bật / cập nhật
#   bash cloud/scripts/update-vn-ips.sh --off    # tắt lọc (nhận mọi nguồn)
set -euo pipefail
URL=https://ftp.apnic.net/stats/apnic/delegated-apnic-latest
C=plciot-haproxy
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
if [ "${1:-}" = "--off" ]; then
  docker exec -u root "$C" rm -f /persist/vn.lst
else
  curl -fsS --max-time 60 "$URL" -o "$tmp/apnic.txt"
  awk -F'|' '
    function ip(n) { return int(n/16777216)%256 "." int(n/65536)%256 "." int(n/256)%256 "." n%256 }
    $2=="VN" && $3=="ipv4" { split($4,o,"."); n=o[1]*16777216+o[2]*65536+o[3]*256+o[4]; c=$5
      while (c>0) { b=1; len=32; while (n%(b*2)==0 && b*2<=c) { b*=2; len-- }; print ip(n) "/" len; n+=b; c-=b } }
    $2=="VN" && $3=="ipv6" { print $4 "/" $5 }
  ' "$tmp/apnic.txt" > "$tmp/vn.lst"
  n=$(wc -l < "$tmp/vn.lst")
  # tải hỏng / định dạng đổi → giữ danh sách cũ, không khoá nhầm cả nước
  [ "$n" -ge 500 ] || { echo "Chỉ lọc được $n dải — bất thường, KHÔNG đổi gì" >&2; exit 1; }
  docker cp "$tmp/vn.lst" "$C:/persist/vn.lst"
  echo "Đã nạp $n dải IP Việt Nam"
fi
docker restart "$C" >/dev/null
sleep 3; docker ps --filter "name=$C" --format '{{.Names}} {{.Status}}'
