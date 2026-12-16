#!/bin/sh
# Chứng chỉ cho cổng MQTTS :8883.
# Ưu tiên chứng chỉ Let's Encrypt của Caddy (volume caddy-data).
# Nếu chưa có (DNS chưa trỏ / chưa bật Caddy) → tạo self-signed để SCADA/gateway
# vẫn nối mqtts:// thẳng IP VPS (C# dùng CloudPinSha256).
set -eu
DOMAIN="${MQTT_DOMAIN:?MQTT_DOMAIN chưa đặt}"
PEM=/tmp/mqtt.pem
PERSIST=/persist/mqtt.pem   # self-signed được giữ trong volume để KHÔNG đổi dấu vân tay (CloudPinSha256) mỗi lần tạo lại container

build_from_caddy() {
  crt=$(ls /caddy/caddy/certificates/*/"$DOMAIN"/"$DOMAIN".crt 2>/dev/null | head -n1 || true)
  key=${crt%.crt}.key
  [ -n "$crt" ] && [ -f "$key" ] || return 1
  umask 077
  cat "$crt" "$key" > "$PEM.new"
  if [ -f "$PEM" ] && cmp -s "$PEM" "$PEM.new"; then rm -f "$PEM.new"; return 2; fi
  mv "$PEM.new" "$PEM"
  echo "HAProxy MQTTS: dùng chứng chỉ Caddy của $DOMAIN"
  return 0
}

build_self_signed() {
  echo "HAProxy MQTTS: chưa có chứng chỉ Caddy — tạo self-signed cho $DOMAIN (test mqtts thẳng VPS)" >&2
  command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null
  san="DNS:${DOMAIN}"
  if [ -n "${MQTT_PUBLIC_IP:-}" ]; then
    san="${san},IP:${MQTT_PUBLIC_IP}"
  fi
  umask 077
  openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
    -keyout /tmp/mqtt.key -out /tmp/mqtt.crt \
    -subj "/CN=${DOMAIN}" \
    -addext "subjectAltName=${san}"
  cat /tmp/mqtt.crt /tmp/mqtt.key > "$PEM"
  chmod 600 "$PEM"
  mkdir -p /persist 2>/dev/null && cp "$PEM" "$PERSIST" 2>/dev/null || true
  # In SHA-256 (hex) để ghim trên SCADA CloudPinSha256
  openssl x509 -in /tmp/mqtt.crt -outform DER 2>/dev/null | sha256sum | awk '{print "CloudPinSha256="$1}'
}

# DEPLOY_MODE=lan (docs/LAN-ONLY.md): chứng chỉ do CA nội bộ ký (scripts/lan-pki.sh), không Let's Encrypt / self-signed tự sinh.
# Thiếu thì DỪNG (không âm thầm phát chứng chỉ khác — board ghim vân tay của chứng chỉ LAN).
build_from_lan() {
  [ -f /lan-certs/lan.crt ] && [ -f /lan-certs/lan.key ] || { echo "HAProxy: DEPLOY_MODE=lan nhưng thiếu cloud/lan-certs/lan.crt|lan.key — chạy cloud/scripts/lan-pki.sh" >&2; exit 1; }
  umask 077
  cat /lan-certs/lan.crt /lan-certs/lan.key > "$PEM"
  echo "HAProxy MQTTS: dùng chứng chỉ LAN (vân tay SHA-256: $(openssl x509 -in /lan-certs/lan.crt -outform DER 2>/dev/null | sha256sum | awk '{print $1}'))"
}

ensure_pem() {
  if [ "${DEPLOY_MODE:-vps}" = "lan" ]; then command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null 2>&1 || true; build_from_lan; return 0; fi
  set +e
  build_from_caddy
  rc=$?
  set -e
  if [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]; then
    return 0
  fi
  if [ -f "$PEM" ]; then
    return 0
  fi
  if [ -f "$PERSIST" ]; then
    cp "$PERSIST" "$PEM" && echo "HAProxy MQTTS: dùng lại chứng chỉ self-signed đã lưu (giữ nguyên CloudPinSha256)"
    return 0
  fi
  build_self_signed
}

ensure_pem

# Chứng chỉ DỰ PHÒNG (chỉ khi đang dùng self-signed): tạo sẵn một lần, giữ trong volume, KHÔNG phục vụ. Dấu vân tay của nó được
# ghim sẵn trên mọi gateway (MQTT_PUBLIC_PIN_SHA256="<đang dùng>,<dự phòng>") → khi chứng chỉ đang dùng hết hạn / phải thay,
# chỉ cần đưa bản dự phòng lên (docs/MQTT-CERT-ROTATION.md), gateway nối lại ngay, không phải đăng ký lại hay cập nhật tay.
NEXT=/persist/mqtt-next.pem
ensure_next() {
  [ -f "$PERSIST" ] && cmp -s "$PERSIST" "$PEM" || return 0
  command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null 2>&1 || return 0
  if [ ! -f "$NEXT" ]; then
    san="DNS:${DOMAIN}"
    [ -n "${MQTT_PUBLIC_IP:-}" ] && san="${san},IP:${MQTT_PUBLIC_IP}"
    umask 077
    openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes -keyout /tmp/next.key -out /tmp/next.crt \
      -subj "/CN=${DOMAIN}" -addext "subjectAltName=${san}" 2>/dev/null || return 0
    cat /tmp/next.crt /tmp/next.key > "$NEXT" && chmod 600 "$NEXT"
    rm -f /tmp/next.key /tmp/next.crt
    echo "HAProxy MQTTS: đã tạo chứng chỉ dự phòng $NEXT (chưa phục vụ)"
  fi
  cur=$(openssl x509 -in "$PEM" -outform DER 2>/dev/null | sha256sum | awk '{print $1}')
  nxt=$(openssl x509 -in "$NEXT" -outform DER 2>/dev/null | sha256sum | awk '{print $1}')
  echo "MQTT_PUBLIC_PIN_SHA256=${cur},${nxt}   (đang dùng, dự phòng — đặt vào cloud/.env)"
}
ensure_next || true

# Chia nhóm Mosquitto (MQTT_SHARDS, "auto" = số core − MQTT_RESERVE_CORES; phải khớp config/mqtt-entrypoint.sh):
# mỗi nhóm k ≥ 1 có cổng mqtts nghe :8883+k (công khai = cổng gốc + k) và wss ở đường dẫn /mqtt-k, sinh tự động vào /tmp/haproxy.shards.cfg.
# Nhóm 0 dùng cấu hình tĩnh trong haproxy.cfg (như trước). Nhóm ≥ 1 chỉ có kênh mã hoá (không có mqtt/ws thuần).
SHARDS_CFG=/tmp/haproxy.shards.cfg
: > "$SHARDS_CFG"
# IP được vào cổng thẳng: danh sách Việt Nam nếu đã nạp (scripts/update-vn-ips.sh), chưa có thì nhận mọi nguồn (không khoá nhầm).
if [ "${DEPLOY_MODE:-vps}" = "lan" ]; then
  # Chế độ lan: danh sách cho phép = LAN_CIDRS (mặc định các dải IP riêng). Từ chối chạy nếu có dải công cộng / 0.0.0.0/0.
  LANL="${LAN_CIDRS:-10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8,169.254.0.0/16}"
  : > /tmp/vn.lst
  for c in $(printf '%s' "$LANL" | tr ',' ' '); do
    case "$c" in
      10.*|192.168.*|127.*|169.254.*|fc*|fd*|fe8*|fe9*|fea*|feb*|::1*) echo "$c" >> /tmp/vn.lst ;;
      172.1[6-9].*|172.2[0-9].*|172.3[01].*) echo "$c" >> /tmp/vn.lst ;;
      *) echo "HAProxy: DEPLOY_MODE=lan — LAN_CIDRS có dải không phải IP riêng: $c" >&2; exit 1 ;;
    esac
  done
  echo "HAProxy: chế độ LAN — cổng mqtts chỉ nhận $(wc -l < /tmp/vn.lst) dải LAN_CIDRS"
elif [ -s /persist/vn.lst ]; then cp /persist/vn.lst /tmp/vn.lst; echo "HAProxy: cổng mqtts chỉ nhận IP Việt Nam ($(wc -l < /tmp/vn.lst) dải)"
else printf '0.0.0.0/0\n::/0\n' > /tmp/vn.lst; echo "HAProxy: chưa có danh sách IP Việt Nam — cổng mqtts nhận mọi nguồn"; fi
N="${MQTT_SHARDS:-1}"
if [ "$N" = "auto" ]; then N=$(( $(nproc 2>/dev/null || echo 1) - ${MQTT_RESERVE_CORES:-1} )); fi
case "$N" in ''|*[!0-9]*) N=1 ;; esac
[ "$N" -ge 1 ] || N=1
[ "$N" -le 16 ] || N=16
# MQTT_LEGACY_SHARDS = số nhóm TRƯỚC KHI giảm (vd. từng chạy 2 nhóm, nay 1 → đặt 2): các cổng mqtts của nhóm đã bỏ vẫn mở và trỏ về nhóm 0.
LEGACY="${MQTT_LEGACY_SHARDS:-0}"
case "$LEGACY" in ''|*[!0-9]*) LEGACY=0 ;; esac
[ "$LEGACY" -le 16 ] || LEGACY=16
# Luật của cổng thẳng — PHẢI giống frontend mqtt_tls trong haproxy.cfg.
direct_rules() {
cat <<'RULES'
    tcp-request connection accept if { src -f /usr/local/etc/haproxy/trusted.lst }
    tcp-request connection reject unless { src -f /tmp/vn.lst }   # cổng thẳng: chỉ IP Việt Nam (scripts/update-vn-ips.sh)
    acl known src_get_gpc0(t_known) gt 0                          # IP từng đăng nhập MQTT thành công (7 ngày)
    acl banned src_get_gpc0(t_ban) gt 0
    tcp-request connection reject if !known banned
    tcp-request connection track-sc0 src table t_direct
    tcp-request connection track-sc1 src table t_known
    # IP lạ dội > 600 kết nối/phút → khoá 10 phút (lần bị từ chối không gia hạn khoá)
    tcp-request connection track-sc2 src table t_ban if !known { sc0_conn_rate gt 600 }
    tcp-request connection sc-inc-gpc0(2) if !known { sc0_conn_rate gt 600 }
    tcp-request connection reject if !known { sc0_conn_rate gt 600 }
    # IP lạ: giới hạn chặt hơn, và chỉ được vào khi cổng còn rộng — phần trên 1700 dành cho IP đã biết
    tcp-request connection reject if !known { fe_conn gt 1700 }
    tcp-request connection reject if !known { sc0_conn_cur gt 60 }
    tcp-request connection reject if !known { sc0_conn_rate gt 120 }
    tcp-request connection reject if !known { sc0_bytes_in_rate gt 262144 }
    # IP đã biết: nới vì nhiều board 4G có thể chung một IP nhà mạng (CGNAT)
    tcp-request connection reject if { sc0_conn_cur gt 500 }
    tcp-request connection reject if { sc0_conn_rate gt 600 }
    tcp-request connection reject if { sc0_bytes_in_rate gt 2097152 }
    tcp-request inspect-delay 5s
    tcp-request content accept if { req.len ge 14 } { req.payload(0,1),hex -m str 10 }
    tcp-request content reject
RULES
}
learn_rules() {
cat <<'LEARN'
    # CONNACK thành công (0x20 … mã 0) → ghi IP là đã biết; sai mật khẩu thì không
    tcp-response inspect-delay 10s
    tcp-response content sc-inc-gpc0(1) if { res.payload(0,1),hex -m str 20 } { res.payload(3,1),hex -m str 00 }
    tcp-response content accept if { res.len ge 4 }
LEARN
}
k=1
while [ "$k" -lt 16 ]; do
  # backend wss luôn được khai báo cho k=1..15 (haproxy.cfg có use_backend tĩnh cho /mqtt-k); nhóm chưa dùng thì disabled → 503
  if [ "$k" -lt "$N" ]; then ws_state="check inter 5s"; else ws_state="disabled"; fi
  cat >> "$SHARDS_CFG" <<EOF

backend mqtt_ws_secure_$k
    mode http
    server mqtt mqtt:$((9002 + 10 * k)) resolvers docker init-addr libc,none $ws_state
EOF
  if [ "$k" -lt "$N" ]; then
    cat >> "$SHARDS_CFG" <<EOF

backend mqtt_tcp_secure_$k
    server mqtt mqtt:$((1884 + 10 * k)) resolvers docker init-addr libc,none check inter 5s
$(learn_rules)

frontend mqtt_tls_$k
    bind :$((8883 + k)) ssl crt /tmp/mqtt.pem alpn mqtt
    mode tcp
    maxconn 2500
$(direct_rules)
    default_backend mqtt_tcp_secure_$k
EOF
  elif [ "$k" -lt "$LEGACY" ]; then
    # Cổng của nhóm đã BỎ (giảm MQTT_SHARDS): gateway cũ còn cấu hình cổng gốc + k vẫn nối được, về broker nhóm 0.
    # Tài khoản MQTT của mọi gateway đều có trong passwd nhóm 0 nên không phải cấp lại cấu hình.
    cat >> "$SHARDS_CFG" <<EOF

frontend mqtt_tls_legacy_$k
    bind :$((8883 + k)) ssl crt /tmp/mqtt.pem alpn mqtt
    mode tcp
    maxconn 2500
$(direct_rules)
    default_backend mqtt_tcp_secure
EOF
  fi
  k=$((k + 1))
done
echo "HAProxy: $N nhóm Mosquitto (nhóm >= 1: mqtts :8884.. và wss /mqtt-k); cổng nhóm cũ giữ lại tới nhóm $LEGACY"

# Chỉ kiểm tra cấu hình (không chạy): HAPROXY_CHECK_ONLY=1 → dùng khi kiểm thử/triển khai thử
if [ -n "${HAPROXY_CHECK_ONLY:-}" ]; then
  exec haproxy -c -f /usr/local/etc/haproxy/haproxy.cfg -f "$SHARDS_CFG"
fi

haproxy -W -db -f /usr/local/etc/haproxy/haproxy.cfg -f "$SHARDS_CFG" &
pid=$!
trap 'kill -TERM $pid' TERM INT
(
  while sleep 43200; do
    set +e
    build_from_caddy
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      kill -USR2 $pid 2>/dev/null || true
    fi
  done
) &
wait $pid
