#pragma once
// Bản giả lập: bộ đếm 64 bit (micro giây) như esp_timer của ESP-IDF.
#include "Arduino.h"
inline int64_t esp_timer_get_time() { return static_cast<int64_t>(GetTickCount64()) * 1000; }
