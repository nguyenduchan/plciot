# Hàm cơ bản trong firmware (C++) — dùng chung cho script Berry và lớp xử lý logic

**Trạng thái: ĐỀ XUẤT (2026-12-08), chưa viết mã.** Quy tắc nền: script chỉ làm logic tầng cao, mọi việc với phần cứng ở firmware
(`docs/GATEWAY-SCRIPT.md`).

## Một lớp hàm, nhiều nơi gọi
```
MQTT cmd · API LAN · Modbus TCP slave · chương trình logic (offline.cpp) · script Berry · telemetry / cảnh báo
                                   │
                    lớp hàm chung (C++): đọc điểm / đề nghị ghi / sự kiện
                                   │
                   DI · DO (TCA9554) · RS485 / Modbus TCP · RTC · flash
```
Hiện nay chưa phải vậy: `ioSetDo` được gọi thẳng từ `offline.cpp`, `script.cpp`, `modbus.cpp` và đường ghi của engine, mỗi nơi tự xếp
các bước kiểm. Việc đầu tiên là gom về một hàm **`doRequest(chân, bật, nguồn) → mã lý do`** làm trọng tài duy nhất
(chế độ an toàn, khoá, lease, liên động, điều kiện, thời gian tối thiểu, ai được ưu tiên).

## Quy tắc cho mọi hàm
1. Không chặn: gọi là về ngay; việc có thời gian (phát xung, trễ) do bộ định thời của firmware làm.
2. Sự kiện biểu diễn bằng **bộ đếm chỉ tăng** hoặc mốc thời gian, không dùng cờ "đọc là xoá" (nhiều nơi cùng đọc).
3. Hàm ghi chỉ đề nghị, qua `doRequest` / `engineWrite`; trả được lý do bị chặn.
4. Script không được xoá bộ đếm dùng chung (số đếm còn là số liệu gửi cloud).
5. Mỗi hàm mới có bản tương ứng trong trình chạy testcase (`plc-script-test`) và bản giả lập.

## Danh sách
Cột "Có" = firmware đã có phần lõi. Đợt = thứ tự nên làm.

### Đầu vào số (DI)
| Hàm script | Ý nghĩa | Có | Đợt |
|---|---|---|---|
| `di(n)` | trạng thái đã lọc rung | ✔ `ioDi` (script dùng rồi) | – |
| `di_rises(n)` | số sườn lên (đếm xung) | ✔ `ioDiCount`, script chưa gọi được | 1 |
| `di_falls(n)` | số sườn xuống | chưa | 1 |
| `di_rose(n)`, `di_fell(n)` | có sườn từ lượt `loop()` trước | dựng trên hai bộ đếm trên | 1 |
| `di_ms(n)` | đã ở trạng thái hiện tại bao lâu | chưa | 1 |
| `di_freq(n)` | tần số xung (Hz) | chưa | 2 |
| `di_width(n)` | độ rộng xung gần nhất | chưa | 3 |

### Đầu ra số (DO)
| Hàm script | Ý nghĩa | Có | Đợt |
|---|---|---|---|
| `get_do(n)`, `set_do(n, bat)` | đọc / đề nghị bật tắt | ✔ | – |
| `do_why(n)` | lý do đề nghị bị chặn | một phần (chỉ hiện trên web) | 1 |
| `do_wait_ms(n)` | còn bao lâu mới được đổi | ✔ `ioDoWaitMs` | 1 |
| `do_ms(n)` | đã ở trạng thái hiện tại bao lâu | ✔ `ioDoLastChange` | 1 |
| `do_pulse(n, ms)` | bật rồi tự tắt | chưa | 1 |
| `do_on_delay(n, ms)`, `do_off_delay(n, ms)` | bật / tắt trễ, huỷ được | chưa | 2 |
| `do_blink(n, ms_bat, ms_tat)` | nhấp nháy | chưa | 2 |
| `do_ok()` | chip đầu ra còn trả lời | ✔ `ioDoOk` | 1 |
| `do_switches(n)` | số lần đóng cắt (hao mòn) | chưa | 3 |

### Thiết bị RS485 / Modbus TCP
| Hàm script | Ý nghĩa | Có | Đợt |
|---|---|---|---|
| `val(k)`, `set(k, v)` | đọc / đề nghị ghi | ✔ | – |
| `age(k)` | số liệu cũ bao nhiêu giây | ✔ `engineAgeMs` | 1 |
| `quality(k)` | tốt / cũ / ngoài dải / chưa đọc được | một phần | 1 |
| `write_state(k)` | đang chờ / đã ghi / lỗi | một phần (chỉ hiện trên web) | 2 |
| `avg(k, s)`, `vmin(k, s)`, `vmax(k, s)` | trung bình / nhỏ / lớn nhất trong cửa sổ | chưa | 3 |
| `rate(k)` | tốc độ thay đổi | chưa | 3 |

### Thời gian, lưu giữ, hệ thống
| Hàm script | Ý nghĩa | Có | Đợt |
|---|---|---|---|
| `now()`, `hour()`, `minute()`, `weekday()`, `online()`, `log()` | đã có | ✔ | – |
| `now_ms()` | mốc mili giây | ✔ `esp_timer` | 1 |
| `run_seconds(n)` | tổng thời gian DO đã chạy | chưa | 2 |
| `keep(ten, v)`, `kept(ten)` | giá trị còn sau khởi động lại | chưa | 2 |
| `safe_mode()`, `time_ok()` | trạng thái board | ✔ | 2 |
| `alarm(ma, noi_dung)` | gửi cảnh báo lên cloud | một phần (`evLog`) | 2 |

## Lớp MQTT ↔ phần cứng dùng gì
| Việc | Hàm chung |
|---|---|
| Lệnh điều khiển (`cmd`) bật / tắt | `doRequest`, `engineWrite` |
| Lệnh phát xung / bật có thời hạn | `do_pulse` (cần thêm kiểu lệnh ở server và webapp) |
| Telemetry: trạng thái, số đếm xung, tần số, giờ chạy | `ioDi`, `ioDo`, bộ đếm, `engineValue` |
| Cảnh báo | `quality`, `age`, `alarm` |

## Cần quyết trước khi làm
- **Tần số xung tối đa.** Đếm hiện dựa trên ngắt + lấy mẫu 2 ms + thời gian lọc rung đặt được; chưa đo giới hạn trên board.
  Xung nhanh cần bộ đếm phần cứng PCNT.
- **Bộ đếm khi mất điện.** Hiện chỉ giữ qua lần khởi động lại có chủ đích; mất điện là mất. Lưu định kỳ thì phải tính độ mòn flash.
- **Độ trễ đầu ra.** DO của script được áp theo nhịp 0,5 giây. `do_pulse` ngắn cần bộ định thời riêng.
- **Ai thắng** khi tay, hẹn giờ, logic mất mạng và script cùng muốn một DO: giữ thứ tự hiện tại (script nhường) khi gom vào `doRequest`.
- Thêm hàm = phát hành firmware mới; script dùng hàm mới phải kiểm năng lực của board (`script1`, `script2`, …).
