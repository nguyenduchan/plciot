#!/usr/bin/env bash
# clang-tidy (miễn phí, LLVM) cho firmware: CERT C++ + nhóm tương ứng AUTOSAR C++14 / MISRA C++ (hicpp, cppcoreguidelines, bugprone…).
# Cài: python -m pip install --user clang-tidy. Dùng: bash tidy.sh [file.cpp ...] [-- --fix]
# Phân tích trên bản giả lập (-DGW_SIM, MinGW); phần #ifndef GW_SIM chỉ được kiểm bằng build thật (xem docs/CODING-STANDARD-MCU.md).
set -e
cd "$(dirname "$0")"
CT=${CLANG_TIDY:-$(command -v clang-tidy || echo ~/AppData/Roaming/Python/Python312/Scripts/clang-tidy.exe)}
GXX=$(command -v g++); MW=$(dirname "$(dirname "$GXX")")
AJ=$(ls -d .pio/libdeps/*/ArduinoJson/src | head -1); PS=$(ls -d .pio/libdeps/*/PubSubClient/src | head -1)
FILES=(); EXTRA=()
seen=0
for a in "$@"; do if [ "$a" = "--" ]; then seen=1; continue; fi; if [ $seen = 1 ]; then EXTRA+=("$a"); else FILES+=("$a"); fi; done
[ ${#FILES[@]} -eq 0 ] && FILES=(src/*.cpp)
"$CT" "${FILES[@]}" "${EXTRA[@]}" --quiet -- --target=x86_64-w64-mingw32 --sysroot="$MW" -std=gnu++17 -fno-exceptions \
  -DGW_SIM -D_WIN32_WINNT=0x0601 -DARDUINO=10800 -D__USE_MINGW_ANSI_STDIO=1 -DARDUINOJSON_ENABLE_ARDUINO_STRING=1 \
  -DARDUINOJSON_ENABLE_ARDUINO_STREAM=1 -DARDUINOJSON_ENABLE_ARDUINO_PRINT=1 -DARDUINOJSON_ENABLE_PROGMEM=0 \
  '-DMBEDTLS_USER_CONFIG_FILE=<sim_mbedtls_config.h>' \
  -isystem sim/include -isystem sim/third_party/mbedtls/include -isystem "$AJ" -isystem "$PS"
