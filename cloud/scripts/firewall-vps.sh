#!/bin/bash
# Lớp bảo vệ ở nhân Linux trước Docker/HAProxy: SYN flood + giới hạn kết nối mới theo IP.
# Chạy bằng root trên VPS. Docker bỏ qua UFW nên luật đặt ở chuỗi DOCKER-USER. Idempotent.
set -eu
sysctl -w net.ipv4.tcp_syncookies=1 net.ipv4.tcp_max_syn_backlog=4096 net.ipv4.tcp_synack_retries=3 >/dev/null

add() { iptables -C DOCKER-USER "$@" 2>/dev/null || iptables -I DOCKER-USER "$@"; }

# DEPLOY_MODE=lan (docs/LAN-ONLY.md): chỉ LAN_CIDRS được vào 443 / MQTTS; mọi nguồn khác DROP ở nhân (lớp ngoài cùng, trước HAProxy/Caddy).
if [ "${DEPLOY_MODE:-vps}" = "lan" ]; then
  LAN="${LAN_CIDRS:-10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8,169.254.0.0/16}"
  for port in "${PUB_PORT_MQTTS:-48263}" 80 443; do
    # `add` chèn lên ĐẦU chuỗi: chèn DROP trước, các RETURN (cho phép LAN) sau để nằm trên DROP
    add -p tcp -m conntrack --ctorigdstport "$port" --ctstate NEW -j DROP
    for c in $(printf '%s' "$LAN" | tr ',' ' '); do add -p tcp -s "$c" -m conntrack --ctorigdstport "$port" --ctstate NEW -j RETURN; done
  done
  echo "OK (LAN): chỉ $LAN vào 80/443/${PUB_PORT_MQTTS:-48263}."
  exit 0
fi

for port in "${PUB_PORT_MQTT:-38417}" "${PUB_PORT_MQTTS:-48263}" "${PUB_PORT_WS:-36921}" 443; do
  # lưới thô ở nhân, rộng hơn HAProxy (60/phút): >120 kết nối MỚI / phút / IP / cổng thì drop
  add -p tcp -m conntrack --ctorigdstport "$port" --ctstate NEW \
      -m hashlimit --hashlimit-name "mqtt_$port" --hashlimit-mode srcip \
      --hashlimit-above 120/minute --hashlimit-burst 40 --hashlimit-htable-expire 120000 -j DROP
  # tối đa 100 kết nối đồng thời / IP / cổng (CGNAT: nâng nếu cần)
  add -p tcp -m conntrack --ctorigdstport "$port" --ctstate NEW \
      -m connlimit --connlimit-above 100 --connlimit-mask 32 -j DROP
done
echo "OK. Lưu bền vững: apt install iptables-persistent && netfilter-persistent save"
