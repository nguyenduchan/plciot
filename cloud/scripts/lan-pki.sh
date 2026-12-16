#!/bin/bash
# Tạo CA nội bộ + chứng chỉ lá cho máy chủ LAN (DEPLOY_MODE=lan, docs/LAN-ONLY.md §4). Chạy MỘT lần trên máy chủ LAN, trong cloud/.
#   bash scripts/lan-pki.sh <tên miền> <IP máy chủ> [số năm cert lá=2]
# Ví dụ: bash scripts/lan-pki.sh plc.dieukhientudong.net 192.168.10.5
# Kết quả trong cloud/lan-certs/ (KHÔNG commit, KHÔNG đưa lên VPS — .gitignore + sync-vps đã loại):
#   lan-ca.crt  CA gốc: cài vào điện thoại / PC (webapp cần HTTPS tin cậy để quét QR, PWA) và nạp vào board (CloudApiCa)
#   lan-ca.key  khoá riêng của CA (giữ kín; chmod 600). Thu hẹp: CA chỉ ký được cho tên miền + IP của site (name constraints)
#   lan.crt / lan.key  chứng chỉ lá cho Caddy (:443) và HAProxy (:48263)
# In vân tay SHA-256 của chứng chỉ lá → đặt vào cloud/.env: MQTT_PUBLIC_PIN_SHA256=<vân tay>[,<vân tay dự phòng>]
# Chạy lại với --rotate: ký cert lá mới bằng CA cũ, in CẢ vân tay cũ và mới (đặt cả hai vào MQTT_PUBLIC_PIN_SHA256 trước khi đổi
# cert, board nối lại ngay; xong bỏ vân tay cũ) — cùng cách docs/MQTT-CERT-ROTATION.md.
set -euo pipefail
ROTATE=0; ARGS=()
for a in "$@"; do [ "$a" = "--rotate" ] && ROTATE=1 || ARGS+=("$a"); done
DOMAIN="${ARGS[0]:?cần tên miền, vd plc.dieukhientudong.net}"
IP="${ARGS[1]:?cần IP máy chủ LAN, vd 192.168.10.5}"
YEARS="${ARGS[2]:-2}"
case "$IP" in 10.*|192.168.*|127.*|169.254.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) ;; *) echo "IP $IP không phải IP riêng — chế độ LAN chỉ cho mạng nội bộ" >&2; exit 1 ;; esac
command -v openssl >/dev/null || { echo "cần openssl" >&2; exit 1; }
cd "$(dirname "$0")/.."
D=lan-certs; mkdir -p "$D"; chmod 700 "$D"; umask 077
fp() { openssl x509 -in "$1" -outform DER | sha256sum | awk '{print $1}'; }

if [ ! -f "$D/lan-ca.key" ]; then
  [ "$ROTATE" = 1 ] && { echo "--rotate nhưng chưa có CA" >&2; exit 1; }
  cat > "$D/ca.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=plciot LAN CA ($DOMAIN)
[ext]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
nameConstraints=critical,permitted;DNS:$DOMAIN,permitted;IP:$IP/255.255.255.255
EOF
  openssl ecparam -name prime256v1 -genkey -noout -out "$D/lan-ca.key"
  openssl req -x509 -new -key "$D/lan-ca.key" -sha256 -days 3650 -config "$D/ca.cnf" -out "$D/lan-ca.crt"
  rm -f "$D/ca.cnf"
  echo "Đã tạo CA nội bộ (10 năm): $D/lan-ca.crt — cài file này vào điện thoại / PC"
fi

OLD=""
[ -f "$D/lan.crt" ] && OLD=$(fp "$D/lan.crt")
cat > "$D/leaf.cnf" <<EOF
[req]
distinguished_name=dn
req_extensions=ext
prompt=no
[dn]
CN=$DOMAIN
[ext]
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:$DOMAIN,IP:$IP
EOF
openssl ecparam -name prime256v1 -genkey -noout -out "$D/lan.key.new"
openssl req -new -key "$D/lan.key.new" -config "$D/leaf.cnf" -out "$D/lan.csr"
openssl x509 -req -in "$D/lan.csr" -CA "$D/lan-ca.crt" -CAkey "$D/lan-ca.key" -CAcreateserial -days $((YEARS * 365)) -sha256 \
  -extfile "$D/leaf.cnf" -extensions ext -out "$D/lan.crt.new" 2>/dev/null
mv "$D/lan.key.new" "$D/lan.key"; mv "$D/lan.crt.new" "$D/lan.crt"
rm -f "$D/lan.csr" "$D/leaf.cnf" "$D/lan-ca.srl"
chmod 600 "$D"/*.key; chmod 644 "$D"/*.crt
NEW=$(fp "$D/lan.crt")
echo "Chứng chỉ lá: $D/lan.crt (hạn $YEARS năm)"
if [ -n "$OLD" ] && [ "$OLD" != "$NEW" ]; then
  echo "MQTT_PUBLIC_PIN_SHA256=${NEW},${OLD}   (mới, cũ — đặt vào cloud/.env rồi khởi động lại; bỏ vân tay cũ sau khi board đã nối lại)"
else
  echo "MQTT_PUBLIC_PIN_SHA256=${NEW}   (đặt vào cloud/.env)"
fi
