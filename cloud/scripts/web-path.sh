#!/bin/bash
# Chạy TRÊN VPS (ssh plciot-vps): đổi đường vào webapp. Lúc bị tấn công:  bash cloud/scripts/web-path.sh cf --now
#   status | direct | cf [--now] | apply        (docs/WEB-DIRECT.md)
exec docker exec plciot-app node scripts/web-path.js "$@"
