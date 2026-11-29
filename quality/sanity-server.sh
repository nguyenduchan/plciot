#!/bin/sh
# SANITY TEST SERVER — chạy MỌI smoke test trong quality/sanity-server.list trên mã SNAPSHOT, trong CONTAINER DÙNG MỘT LẦN:
#   image plciot-app (node_modules đúng bản đang chạy) + mã từ snapshot đè lên /app/src, /app/scripts, /packages/security/{src,client,test},
#   webapp + solutions của snapshot. --network none, KHÔNG gắn docker.sock, KHÔNG gắn cloud/config, MQTT_CONFIG_DIR tạm
#   → test không thể đụng broker/ACL/DB thật (feedback: smoke test phải cô lập MQTT).
# Gọi bởi quality/release-gate.ps1:  sh sanity-server.sh <thư mục snapshot> [regex lọc tên test]   → reports/sanity-server.json + .log
# Khác scripts/test.js (dừng ở lỗi đầu): chạy hết, ghi từng test ĐẠT/KHÔNG ĐẠT.
set -e
W="$1"; F="${2:-.}"; [ -d "$W" ] || { echo "thiếu thư mục mã"; exit 2; }
mkdir -p "$W/reports"
docker run --rm --network none --entrypoint sh \
  -v "$W/cloud/app/src":/app/src:ro -v "$W/cloud/app/scripts":/app/scripts:ro -v "$W/cloud/app/config":/app/config:ro \
  -v "$W/packages/security/src":/packages/security/src:ro -v "$W/packages/security/client":/packages/security/client:ro \
  -v "$W/packages/security/test":/packages/security/test:ro \
  -v "$W/webapp":/webapp:ro -v "$W/webapp":/app/shell:ro -v "$W/solutions":/solutions:ro -v "$W/solutions":/app/solutions:ro \
  -v "$W/quality":/q:ro -v "$W/reports":/r \
  -e F="$F" -e MQTT_CONFIG_DIR=/tmp/mq-sanity -e MQTT_DOCKER_CONTAINER=sanity-none -e DATA_DIR=/tmp/data-sanity \
  -w /app plciot-app -c '
  mkdir -p /tmp/mq-sanity /tmp/data-sanity
  # test của packages/security tìm thư viện app ở ../../../cloud/app (bố cục repo) → /cloud/app = /app
  mkdir -p /cloud && ln -sfn /app /cloud/app
  pass=0; fail=0; known=0; first=1; : > /r/sanity-server.log
  printf "{\"tests\":[" > /r/sanity-server.json
  grep -v "^ *#" /q/sanity-server.list | tr -d "\r" | grep . | grep -E "$F" | sed "s/^? /?/" > /tmp/list
  for line in $(cat /tmp/list); do
    t=${line#\?}; q=0; [ "$t" = "$line" ] || q=1
    s=$(date +%s)
    if timeout 240 node "$t" > /tmp/cur.log 2>&1; then rc=0; pass=$((pass+1)); st=PASS
    else rc=$?; if [ $q -eq 1 ]; then known=$((known+1)); st=KNOWN_FAIL; else fail=$((fail+1)); st=FAIL; fi; fi
    [ $q -eq 1 ] && [ $rc -eq 0 ] && st=PASS_QUARANTINED
    echo "== $st $t (rc=$rc, $(( $(date +%s) - s ))s)" >> /r/sanity-server.log
    [ $rc -ne 0 ] && tail -60 /tmp/cur.log >> /r/sanity-server.log
    [ $first -eq 1 ] || printf "," >> /r/sanity-server.json; first=0
    printf "{\"test\":\"%s\",\"status\":\"%s\",\"rc\":%d}" "$t" "$st" "$rc" >> /r/sanity-server.json
    echo "$st $t"
  done
  printf "],\"passed\":%d,\"failed\":%d,\"quarantined_failing\":%d}\n" $pass $fail $known >> /r/sanity-server.json
  chmod a+r /r/sanity-server.*
  echo "sanity server: $pass đạt, $fail không đạt, $known cách ly (hỏng từ trước)"; [ $fail -eq 0 ]'
