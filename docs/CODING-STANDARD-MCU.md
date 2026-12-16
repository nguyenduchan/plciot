# Quy tắc mã nguồn — firmware board Waveshare (gateway-mcu, C++ trên ESP32-S3)

Bộ quy tắc: **CERT C++** (áp dụng đầy đủ những gì công cụ kiểm được) + **MISRA C++ chọn lọc** (nhóm Required/Mandatory về chuyển kiểu, khởi tạo, hành vi không xác định) + **AUTOSAR C++14** (phần tương ứng các nhóm kiểm của clang-tidy) + nguyên tắc **Embedded C++**. Tuân thủ do CÔNG CỤ quyết định (mục 1), không do review thủ công.

**Vì sao MISRA C++ mà không phải MISRA C** (dù firmware ít `class`): mã được biên dịch như C++ và dùng nhiều tính năng chỉ C++ mới có — tham chiếu, `namespace`, template (`idx`, `defer`), lambda + `std::function` (hàng đợi tác vụ), RAII (`Lock`, `MqLock`, `std::unique_ptr`), `String` / `std::vector` / `std::map`, `enum class`, `constexpr`. MISRA C chỉ định nghĩa cho ngôn ngữ C: phần lớn quy tắc không nói gì về các tính năng trên, một số còn mâu thuẫn (vd. MISRA C cấm cấp phát động hoàn toàn và không có khái niệm ép kiểu C++). Chuẩn đúng là **MISRA C++:2023** (theo C++17, đã gộp các quy tắc AUTOSAR C++14) — áp dụng chọn lọc như mục 1–3. Có ít `class` không đổi điều này: "C++ theo phong cách thủ tục" vẫn là C++.

## 1. Cổng phân tích tĩnh CHÍNH THỨC — `.\gateway-mcu\analyze.ps1`

Tuân thủ quy tắc được quyết định bằng **công cụ**, không bằng review thủ công. `analyze.ps1` phải **ĐẠT (0 phát hiện trong `src/`)** trước khi phát hành firmware lên VPS; không bắt buộc cho từng commit. Toàn bộ là công cụ miễn phí:

| # | Công cụ | Bắt gì | Cấu hình |
|---|---|---|---|
| 1 | **g++** cờ nghiêm ngặt + `-Werror` | chuyển kiểu thu hẹp / đổi dấu, ép kiểu C, shadow, chuỗi định dạng sai kiểu, virtual dtor… (phần MISRA/AUTOSAR trình biên dịch kiểm được) | `-Wall -Wextra -Wshadow -Wconversion -Wsign-conversion -Wold-style-cast -Wnull-dereference -Wformat=2 -Wdouble-promotion -Wcast-qual -Wduplicated-cond -Wlogical-op -Wnon-virtual-dtor -Woverloaded-virtual -Wmissing-declarations` |
| 2 | **GCC Static Analyzer** (`-fanalyzer -O1`) | double-free, use-after-free, rò bộ nhớ, null, tràn bộ đệm | trong `analyze.ps1` |
| 3 | **Cppcheck** `--check-level=exhaustive` + addon `threadsafety`, `misc` | lỗi logic, biến chưa khởi tạo, an toàn đa luồng (biến tĩnh cục bộ, hàm MT-unsafe) | trong `analyze.ps1` |
| 4 | **clang-tidy**: CERT C++ (`cert-*`), **Clang Static Analyzer** (`clang-analyzer-*`, phân tích theo nhánh rẽ), nhóm tương ứng AUTOSAR C++14 / MISRA C++, `bugprone-*`, `performance-*` | xem ánh xạ quy tắc ↔ nhóm kiểm trong `gateway-mcu/.clang-tidy` | `gateway-mcu/.clang-tidy` (`WarningsAsErrors: '*'`) |
| 5 | **Flawfinder** | hàm C nguy hiểm theo CWE (buffer, format string, getenv…) | mục đã xem xét: `// flawfinder: ignore — <lý do>` ngay dòng trên |
| 6 | **cpplint** (`runtime/*`, `readability/casting`) | kiểu số không cố định kích thước (`long`), ép kiểu | KHÔNG dùng phần phong cách Google |

Cài một lần: Cppcheck (có sẵn trong MinGW WinLibs, hoặc `winget install Cppcheck.Cppcheck`) · `python -m pip install --user clang-tidy flawfinder cpplint`. Tự sửa hàng loạt bằng clang-tidy: `bash gateway-mcu/tidy.sh src/x.cpp -- --fix`.

Phân tích chạy trên bản giả lập (`-DGW_SIM`, MinGW). Phần `#ifndef GW_SIM` (Wi-Fi, OTA phân vùng, heap_caps…) được kiểm bởi build thật: `pio run` bật cùng bộ cờ cảnh báo qua `build_src_flags` — log build không được có cảnh báo nào ở `src/`.

**Chưa tích hợp (không có bản Windows / cần máy chủ):** Facebook **Infer** (race condition trên RTOS) và **SonarQube** — thêm khi có CI Linux; chạy `analyze.ps1` tương đương trên CI là đủ cho cổng hiện tại.

## 2. Quy tắc viết mã

| Quy tắc | Cách làm trong dự án |
|---|---|
| Không ép kiểu kiểu C | `static_cast` / `reinterpret_cast` (chỉ với con trỏ của C API). `const_cast` chỉ khi API của thư viện thiếu `const`, có chú thích. |
| Chuyển kiểu thu hẹp / đổi dấu phải tường minh | `lo8()` `hi8()` `lo16()` để tách byte khung Modbus. `idx(container, i)` để truy cập bằng chỉ số `int`. `strFrom()` `strRange()` để cắt `String` theo kết quả `indexOf` (chỉ số âm → chuỗi rỗng, không đọc ngoài chuỗi). |
| Mọi biến thành viên có giá trị khởi tạo | `uint32_t last = 0;` … (cppcheck `uninitMemberVar`). |
| Sở hữu tài nguyên bằng RAII | Đối tượng sở hữu duy nhất: `std::unique_ptr` (vd. `HttpServer::impl_`). Context của C API (mbedtls): `auto g = defer([&]{ mbedtls_*_free(...); });` — giải phóng trên mọi đường `return`. Không `new`/`delete` trần. |
| Con trỏ thô chỉ là KHÔNG sở hữu, luôn kiểm null | `q_`/`r_` (yêu cầu đang xử lý), `user_data` của callback C, kết quả tra cứu (`fout()`) — kiểm `nullptr` trước khi dùng. |
| Xoá bí mật chắc chắn | `mbedtls_platform_zeroize` (không dùng `memset` — trình biên dịch có thể bỏ, CERT MSC06). |
| Hàm chuỗi C an toàn | `snprintf` (không dùng `sprintf`/`strcpy`/`strcat`); `strtol`/`strtoll` (không dùng `atoi`/`atoll` — CERT ERR34). |
| Mảng | `std::array` cho mảng cố định cục bộ; `.data()`/`.size()` khi gọi API C. |
| Không exceptions, không RTTI | `-fno-exceptions` cho `src/`; framework đã `-fno-rtti`. Lỗi cấp phát → abort → panic → board tự khởi động lại (watchdog / chế độ an toàn lo phần sau). `new (std::nothrow)` + kiểm null khi cần xử lý thiếu RAM. |
| `const` khi có thể | Tham chiếu / biến không sửa → `const` (cppcheck `constVariable*`). |
| Một câu lệnh mỗi nhánh `if` trên một dòng | Không viết `if (a) x; if (b) y;` trên cùng dòng (`-Wmisleading-indentation`). |

## 3. Đồng thời (CERT CON) — mô hình thread

- **Main thread (`loop()`) là nơi DUY NHẤT chạy logic / đổi trạng thái**, theo hàng đợi tác vụ (`actions.cpp`). Thread khác chỉ chờ I/O rồi đẩy phần xử lý vào hàng đợi (`actRun` / `actPost`).
- Dữ liệu dùng chung giữa thread: bảo vệ bằng mutex (khoá có hạn giờ khi có thể) hoặc chỉ đổi trên main. `String` của `g_cfg` / `g_status` chỉ đọc dưới `Lock` (`engineStatus()`), không bao giờ đọc trần từ thread khác.
- Thứ tự khoá: `BusLock` → `Lock` → `IoLock`; khoá MQTT luôn là khoá trong cùng. Main không bao giờ lấy `BusLock` hay khoá API.
- Không thao tác chặn nào quá **15 s** (watchdog mềm từng thread; ngoại lệ `cloud` 30 s vì một lời gọi `connect()` TLS đã dài tới ~15 s, và `dns` 25 s). Main còn được Task WDT cứng canh (10 s).

## 4. Tiết kiệm CPU / điện

- Thread rảnh phải **ngủ chờ sự kiện**, không quét: ngắt GPIO (nút BOOT, 8 DI), `ulTaskNotifyTake`, `select()` trên socket MQTT. Khi mọi task cùng ngủ, idle task cho CPU nghỉ (`WAITI`).
- Không `delay()` ngắn trong vòng lặp vô hạn trừ khi đang có việc (bám thời gian thật như lọc rung DI).
- CPU 160 MHz (`kCpuMhz`).
- Kiểm tra: phần `idle` của `sim/stability_test.py` (CPU lúc rảnh < 1 % một lõi PC trên bản giả lập).

## 5a. Chất lượng mã kiểu PLC + AUTOSAR "mềm" (tham khảo, không bắt buộc tuân thủ toàn phần)

Áp **chất lượng mã nguồn** của thiết bị điều khiển công nghiệp, KHÔNG tổ chức lại thành chương trình PLC (không vòng quét/ảnh I/Q,
không task điều khiển riêng): mọi logic vẫn chạy theo hàng đợi trên main (mục 3).

| Nguồn tham khảo | Áp dụng trong firmware | Kiểm bằng |
|---|---|---|
| IEC 61508-3 / PLCopen Coding Guidelines: **không cấp phát động trong vòng điều khiển** | Nhịp điều khiển `ioTick()` (TCA9554 + an toàn + chương trình logic, mỗi `kIoTickMs`) dùng bộ đệm tĩnh dùng lại (`s_tickPol`, `s_tickFs`… gán đè giữ dung lượng — cấp phát lúc khởi tạo / lúc nạp chương trình), ghi chú trạng thái qua `setNote()` (bộ đệm cố định) | `src/heapmon.cpp` đếm cấp phát của main trong nhịp (`--wrap=malloc/calloc/realloc` trên board, thay `operator new` trên giả lập) → `GET /api/state` `Diag.CtlHeap`; test `ctlheap` của `sim/stability_test.py` đòi **0** ở trạng thái ổn định |
| Nguyên tắc **an toàn khi lỗi** (de-energize to trip) | DO tắt khi khởi động, chế độ an toàn sau khởi động lại bất thường, mất số liệu → TẮT / điều kiện không thoả, mất người điều khiển → chính sách từng DO | test ổn định + smoke logic |
| **NAMUR NE43** (4–20 mA: < 3,6 mA / > 21 mA = lỗi cảm biến) | `Params.vmin` / `Params.vmax` của field (đơn vị kỹ thuật sau Scale): đọc ra ngoài dải → `engineValue()` trả "không có số liệu" → ngưỡng TẮT, Need không thoả (NeedHold tự tắt), follow = 0; ghi `sensor_fault` / `sensor_ok` vào nhật ký + báo chủ trạm | `Diag.SensorFaults` |
| **NAMUR NE107** (trạng thái chẩn đoán) | Chẩn đoán gom về `Diag`: lỗi (TCA9554 không trả lời, cảm biến ngoài dải), kiểm tra chức năng (thử mất mạng), ngoài thông số (logic chặn/tự tắt — `s_guardWhy`), cần bảo trì (khởi động lại bất thường, RAM thấp) — nền cho tab Chẩn đoán trên webapp | — |
| AUTOSAR Classic (phân lớp, **chỉ quy ước đặt chỗ**) | MCAL/IoHwAb = `io.cpp` (TCA9554, GPIO, lọc rung DI), `modbus.cpp`; dịch vụ: WdgM ≈ `wdt.cpp`, Dem ≈ `evLog` + `Diag`, NvM ≈ `store.cpp`; ứng dụng = `offline.cpp` (logic), `engine.cpp` (đọc thiết bị); "RTE" = hàng đợi main + các hàm truy cập (`ioDo()`, `engineValue()`) — không gọi chéo phần cứng từ lớp ứng dụng | review khi thêm module |

Còn cấp phát trong nhịp — có chủ đích, ghi rõ: đường **sự kiện** (logic chặn / tự tắt / hẹn giờ đúng phút: dựng chuỗi lý do, ghi nhật ký),
lệnh tới đầu ra field (`s_fq`), và lúc nạp / đổi chương trình. Số đo chuẩn là của **board** (String Arduino luôn cấp phát; String giả lập là `std::string` có SSO).

### Nhật ký lỗi nghiêm trọng + crash (để sửa sau)

- `logErr(...)` (src/errlog.cpp) — CHỈ lỗi cần kỹ sư sửa: crash, watchdog / khởi động lại bất thường, RAM thấp, hàng đợi tràn, tác vụ main
  quá lâu, phần cứng không trả lời (TCA9554, W5500, RTC, LittleFS), TLS / khoá danh tính, ghi DO thất bại. Lỗi do môi trường (Modbus, mạng,
  DNS, HTTPS) dùng `logf` — không lưu. Lưu `/errors.log` (2 × 16 KB), cùng nội dung trong 10 phút chỉ tăng số lần. Đọc: `GET /api/errors`
  (LAN, hoặc GatewayAdmin qua relay).
- Crash: ESP-IDF ghi core dump vào phân vùng `coredump` (64 KB); lần khởi động sau board ghi tóm tắt vào `/errors.log`
  (`CRASH task … PC … backtrace … elf <8 ký tự>`) + sự kiện `crash` báo chủ trạm, rồi xoá core dump.
- Giải mã: cần `firmware.elf` ĐÚNG bản (8 ký tự `elf` khớp mã SHA-256 ELF) — giữ `.pio/build/<env>/firmware.elf` của mỗi bản phát hành.
  `xtensa-esp32s3-elf-addr2line -pfiaC -e firmware.elf <PC> <backtrace…>` (toolchain trong `C:\pio\packages\toolchain-xtensa-esp-elf\bin`).

## 5. Thông số

Mọi số cố định (chân, cổng, URL server, timeout, chu kỳ, giới hạn, stack) nằm trong `src/consts.h`. Không viết số "ma thuật" trong mã.

## 6. Chưa tuân thủ — có chủ đích (ghi rõ để không bị hiểu nhầm)

| Điểm | Lý do / kế hoạch |
|---|---|
| **Cấp phát động sau khởi tạo** (`String`, `std::vector`, `std::map`, `JsonDocument`, `std::function`) | Ngoài nhịp điều khiển và chu kỳ đọc (mục 5a, §7 — đã 0 cấp phát): API JSON / MQTT / telemetry / cấu hình xây trên các kiểu này; thay bằng ETL / bộ nhớ tĩnh là viết lại firmware. Giảm thiểu: JSON lớn cấp phát ở PSRAM 8 MB (`PsramAlloc`); watchdog RAM trong (`wdt:mem`, khởi động lại có kiểm soát khi thiếu RAM liên tục 60 s); test rò bộ nhớ (`stability_test.py leak`). |
| **`std::shared_ptr` thay mọi con trỏ thô** | Không áp dụng máy móc. Con trỏ **sở hữu** dùng `std::unique_ptr` (một chủ — không cần đếm tham chiếu, không tốn khối điều khiển); `std::shared_ptr` chỉ dùng khi thật sự chia sẻ sở hữu giữa thread (tác vụ trong hàng đợi main: `std::shared_ptr<Job>`). Con trỏ **không sở hữu** (callback C API, phần tử tra cứu) giữ thô + kiểm null — bọc vào `shared_ptr` sẽ sai ngữ nghĩa (giải phóng thứ mình không sở hữu). |
| cppcheck `useStlAlgorithm` | Gợi ý style (thay vòng lặp bằng `std::any_of`…), không phải lỗi. |
| cppcheck `badBitmaskCheck` | Báo nhầm với toán tử `\|` (giá trị mặc định) của ArduinoJson. |
| cppcheck `misc-implicitlyVirtual` | Đòi viết thêm `virtual` cạnh `override` — trái AUTOSAR A10-3-1 (chỉ dùng một trong virtual/override/final). |
| clang-tidy `bugprone-signed-bitwise` (AUTOSAR M5-0-21) | Công cụ báo cả `uint8_t`/`uint16_t` bị C++ tự nâng lên `int`; MISRA/AUTOSAR xét **kiểu gốc** (không dấu = hợp lệ). Mối nguy thật — `~` trên giá trị bị nâng ra số âm — đã bỏ hết bằng `inv8()` / `bit8()` (gw.h). |
| clang-tidy `bugprone-easily-swappable-parameters`, `clang-analyzer-optin.performance.Padding` | Gợi ý thiết kế API / bố cục struct, không phải lỗi. |
| cpplint `runtime/references` | Quy tắc Google cũ cấm tham số ra kiểu tham chiếu — trái C++ Core Guidelines / AUTOSAR (ưu tiên tham chiếu hơn con trỏ). |
| `// NOLINT(...)` có lý do tại chỗ | `cert-dcl50-cpp` (logf variadic, có `format(printf)`), `misc-const-correctness` (chữ ký callback do esp_http_client / PubSubClient quy định), `misc-no-recursion` (đường `/sim/rpc` chỉ ở bản giả lập), `misc-use-internal-linkage` (ghi đè hàm yếu của framework), `performance-no-int-to-ptr` (id thread ở bản giả lập), `cppcoreguidelines-pro-type-const-cast` (`Update.write` thiếu `const`), `cppcoreguidelines-no-malloc` (bộ cấp phát PSRAM của ArduinoJson; `heapmon.cpp` thay `operator new` để đếm), `bugprone-reserved-identifier` (`__wrap_malloc` — tên do linker quy định). |
| MISRA C++ đầy đủ | Bộ kiểm MISRA C++:2023 đầy đủ chỉ có ở công cụ thương mại; dự án áp phần kiểm được bằng g++ + clang-tidy (mục 1). Addon MISRA của Cppcheck là MISRA **C** 2012 — không dùng cho mã C++. |

## 7. Soft AUTOSAR — bốn nhóm quy tắc cốt lõi + tách lớp phần cứng

Tập con tinh gọn của AUTOSAR C++14 cho gateway chạy 24/7 trong tủ điện: không theo đủ hơn 340 quy tắc của ngành ô tô, chỉ siết bốn nhóm dưới đây, kiểm bằng công cụ miễn phí (g++, clang-tidy, Cppcheck) và đo trên board (`GET /api/state` → `Diag`). Rà ngày 10/12/2026.

| Nhóm | Áp dụng trong firmware | Kiểm bằng | Trạng thái |
|---|---|---|---|
| **1. Bộ nhớ tĩnh** — không cấp phát trong vòng lặp chu kỳ | Nhịp điều khiển `ioTick()`: bộ đệm dùng lại (§5a). Chu kỳ đọc RS485 / Modbus TCP (`engine.cpp`): **kế hoạch đọc** (ô giá trị, nhóm thanh ghi, chỉ mục key) dựng lại CHỈ khi cấu hình đổi (`g_packGen`), mỗi chu kỳ chỉ ghi số vào ô có sẵn; lỗi Modbus là mã `MbErr` (không `String`); lỗi lặp lại chỉ ghi nhật ký khi đổi / mỗi `kMbErrLogMs`. Hàng đợi main là **vòng đệm cố định** `kActQueueMax` ô (không `std::deque`); việc lặp theo chu kỳ dùng `ActJob` dựng một lần (`actRunJob`). Bộ đệm khung Modbus trên stack (`kMbFrameMax`). Main chốt kết quả (`applyCycle` → `cloudOnNewData`) KHÔNG dựng JSON: chỉ đánh dấu có telemetry mới (thread cloud dựng lúc gửi); cảnh báo ngưỡng so số với số theo danh sách dựng sẵn khi cấu hình đổi (`alert.cpp`); gói gửi bù chỉ dựng khi đang offline và tới mốc lưu (`backfillDue`). Chuỗi chỉ được dựng ở đường SỰ KIỆN (phát cảnh báo, NE43, lỗi đọc mới). | `Diag.CtlHeap.HeapAllocsLast` = 0 · `Diag.Poll.Heap` = 0 (thread poll một chu kỳ) · `Diag.Poll.ApplyHeap` = 0 (main chốt kết quả + cảnh báo ngưỡng) · test `ctlheap` + `pollheap` của `sim/stability_test.py` | Đạt cho mọi việc lặp theo chu kỳ (điều khiển, đọc, chốt, cảnh báo). **Ngoài phạm vi, có chủ đích (§6):** thread cloud (MQTT / HTTPS — dựng telemetry lúc gửi, lệnh, cấu hình) và API LAN vẫn dùng `String` / `JsonDocument`; JSON lớn ở PSRAM, watchdog RAM canh. |
| **2. An toàn kiểu + con trỏ** | Không con trỏ trần sở hữu bộ nhớ (`std::unique_ptr`; `new` chỉ trong `heapmon.cpp` và bộ cấp phát PSRAM, có NOLINT kèm lý do). Bộ đệm truyền bằng `Span<T>` (gw.h, tương đương `std::span`): API RS485 / Modbus nhận `Span`, bên nhận kiểm `size()` trước khi ghi. Không ép kiểu C. Khung Modbus TCP ngắn hơn 2 byte bị từ chối (trước đây đọc `resp[0]` chưa ghi). | `-Wold-style-cast -Wconversion -Wsign-conversion` · clang-tidy `cppcoreguidelines-pro-type-cstyle-cast`, `-owning-memory`, `-no-malloc` | Đạt (API cũ dạng `(T*, n)` ngoài RS485/Modbus đổi dần khi sửa tới). |
| **3. Tắt tính năng nặng** | `-fno-exceptions -fno-rtti` cho `src/` (framework đã `-fno-rtti`); lỗi cấp phát → abort → khởi động lại có kiểm soát. | `build_src_flags`, `analyze.ps1` | Đạt. |
| **4. Lỗi tường minh, bắt buộc kiểm** | Kiểu `[[nodiscard]]`: `MbErr` (mọi giao dịch Modbus / RS485), `DoWhy` (mọi đề nghị ghi DO). Hàm `[[nodiscard]]`: `rs485ModemOpen/Read/Write`, `DoBatch::commit`, `engineWrite`, `actRun` / `actPost` / `actRunJob` (false = tác vụ KHÔNG chạy). Mỗi chỗ gọi xử lý riêng: ghi UART / TCP hỏng → `TxFailed`; ghi khung xuống modem hỏng → đóng phiên, lỗi tại chỗ; chống phát lại của cài đặt từ xa chưa kiểm được → trả 503, không làm. | `-Werror=unused-result` (build lỗi ngay khi bỏ qua) · clang-tidy `bugprone-unused-return-value` | Đạt. |
| **Tách lớp phần cứng** | Lớp ứng dụng (`offline.cpp`, `script.cpp`, `engine.cpp`, `cloud.cpp`, `alert.cpp`, `backfill.cpp`) không gọi `Serial1`, `Wire`, GPIO, TCA9554: chỉ qua `ioDo()` / `DoBatch` / `mbRead` / `mbWrite` / `rs485Modem*` (§5a). | rà bằng grep khi thêm module | Đạt. |

## 8. Chống treo + crash: công cụ miễn phí và chốt chặn trong code

Rà ngày 10/12/2026 theo quy trình bốn giai đoạn (viết code → kiểm thử trên PC → chạy trên mạch → vận hành thực địa). Chỉ dùng công cụ miễn phí cho cả mục đích thương mại.

| Giai đoạn | Công cụ / kỹ thuật | Trong dự án | Bắt được |
|---|---|---|---|
| Build | **Clang Thread Safety Analysis** (clang-tidy `-Wthread-safety`, check `clang-diagnostic-thread-safety*`) | Macro `GW_GUARDED_BY` / `GW_REQUIRES` / `GW_ACQUIRE` (gw.h, rỗng với GCC). Đã chú thích: hàng đợi main (`s_ring`, `s_head`, `s_count` ← `QLock`), hàng gửi MQTT (`s_qControl/Monitor/Bulk`, `s_txId`, `s_backfillWait` ← `OutLock`), lý do rớt của modem (← `MLock`), chỉ mục giá trị engine (`s_index` ← `Lock`). Khoá là mutex đệ quy (`reentrant_capability`). | đọc/ghi dữ liệu dùng chung mà quên khoá |
| Build | **Cppcheck** `--check-level=exhaustive` + addon `threadsafety` (kèm WinLibs) | `analyze.ps1` | vòng lặp không thoát, biến tĩnh dùng chung, hàm MT-unsafe, truy cập ngoài biên |
| Build | **GCC `-fanalyzer`** (WinLibs GCC 16) | `analyze.ps1` | null, use-after-free, double-free, rò tài nguyên |
| Build | **Clang Static Analyzer** (`clang-analyzer-*`) | `.clang-tidy` | lỗi theo nhánh rẽ (giá trị rác, null) |
| PC | Bản giả lập + `sim/stability_test.py` | `hang` (treo có chủ đích → watchdog → phục hồi), `blocking`, `slowloris`, `concurrent`, `leak`, `ctlheap` / `pollheap` | treo task, rò bộ nhớ, cấp phát trong vòng chu kỳ |
| Mạch thật | Cờ FreeRTOS / ESP-IDF đã bật sẵn trong framework (`sdkconfig`) | tràn stack (`CHECK_STACKOVERFLOW_CANARY` + `WATCHPOINT_END_OF_STACK`), mutex trả sai chủ (`CHECK_MUTEX_GIVEN_BY_OWNER`), `configASSERT` (`OPTIMIZATION_ASSERTIONS_ENABLE`), `HEAP_POISONING_LIGHT`, stack protector (`-fstack-protector`), watchdog ngắt 300 ms, Task WDT panic, brownout, core dump vào flash | crash có backtrace (errlog + core dump, §5a) |
| Thực địa | Watchdog mềm từng task (`wdt.cpp`, hạn ≤ 15 s, ghi tên task) + Task WDT cứng 10 s (main) | có từ trước | task treo → tự khởi động lại có tên task |
| Thực địa | **Khoá chờ CÓ HẠN** — không còn `portMAX_DELAY` | `lockTake(m, tên, hạn)` (gw.h): quá hạn → `lockStuck` ghi errlog tên khoá + task chờ + task đang giữ, rồi panic có core dump. Hạn: `kLockMaxMs` 12 s (khoá giữ ngắn), `kBusLockMaxMs` 30 s, `kMqLockMaxMs` 30 s, `kOtaLockMaxMs` 90 s. Khoá nhật ký lỗi chờ `kErrLockMs` rồi bỏ dòng (không treo người gọi). | khoá chết, task giữ khoá bị treo |
| Thực địa | **Vòng lặp có giới hạn** | xả byte cũ RS485 / Modbus TCP: tối đa `kMbFrameMax` byte; xả UART modem: tối đa `kModemDrainMaxMs` (trước đây báo sống watchdog ngay trong vòng → modem phát liên tục thì treo mà watchdog không bắt); cổng USB cấu hình: `kSerialCfgMaxBytes` mỗi lượt | ngoại vi đơ / phát liên tục |

**Không dùng (và lý do):**
- **Meta Infer (RacerD):** không có bản Windows; bản giả lập dùng Win32. Cần CI Linux + chuyển phần giả lập sang POSIX.
- **ThreadSanitizer:** không hỗ trợ Windows / MinGW. Cùng lý do trên.
- **Percepio Tracealyzer:** phần mềm thương mại.
- **SEGGER SystemView:** cần giấy phép khi dùng thương mại, và cần J-Link/RTT.

Thay thế cho hai công cụ cuối: chẩn đoán `Diag.Tasks` (lượt dài nhất, stack còn lại từng task), watchdog mềm có tên task, core dump.
