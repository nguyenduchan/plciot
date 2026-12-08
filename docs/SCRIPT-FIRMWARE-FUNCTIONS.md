# Hàm cơ bản trong firmware (C++) — dùng chung cho script Berry và lớp xử lý logic

**Trạng thái (2026-12-08): ĐỢT 1 đã viết mã, chưa phát hành firmware, chưa thử trên board.** Đợt 2, 3 còn là đề xuất. Quy tắc nền: script chỉ làm
logic tầng cao, mọi việc với phần cứng ở firmware (`docs/GATEWAY-SCRIPT.md`).

## Một lớp hàm, nhiều nơi gọi
```
MQTT cmd · API LAN · Modbus TCP slave · chương trình logic (offline.cpp) · script Berry · telemetry / cảnh báo
                                   │
                    lớp hàm chung (C++): đọc điểm / đề nghị ghi / sự kiện
                                   │
                   DI · DO (TCA9554) · RS485 / Modbus TCP · RTC · flash
```
Đường ghi DO đã gom về một trọng tài trong `io.cpp`; hàm ghi TCA9554 không còn gọi được từ file khác:

| Hàm | Dùng cho |
|---|---|
| `DoBatch::request(chân, bật)` + `commit()` | chương trình logic, hẹn giờ, logic mất mạng, script: xét từng chân, ghi một lần |
| `doRequestMask(mặt nạ)` | lệnh tay (cloud, API LAN, Modbus slave): được cả hoặc không đổi gì |
| `doPulse(chân, ms)` | bật rồi tự tắt |
| `ioDoForce(mặt nạ)` | KHÔNG qua trọng tài: chỉ tắt hết trước khi khởi động lại, và máy giả lập |

Trọng tài xét: chế độ an toàn → thời gian tối thiểu bật/tắt → điều kiện và liên động; trả mã `DoWhy`. Lệnh tắt chỉ bị thời gian tối thiểu.
Khoá thiết bị, lease và việc ai nhường ai (script nhường tay / hẹn giờ / tự động) vẫn do nguồn gọi quyết trước khi đề nghị, như trước.

Khác hành vi cũ: hai chân liên động cùng được hẹn bật một phút nay chỉ một chân bật (trước đây cả hai bật); tự tắt xét từng chân, chân
chưa đủ thời gian tối thiểu không giữ chân khác lại.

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

## Đã làm ở đợt 1
Mọi hàm đợt 1 trong bảng trên (cùng `do_ok`, `now_ms`), cờ năng lực `script2`. Giới hạn đã chọn: `di_ms` / `do_ms` dừng ở 20 ngày;
xung 50 ms .. 1 giờ, chỉ phát từ trạng thái tắt, bắt đầu trễ tới 0,5 giây (nhịp áp đề nghị của script); `di_falls` được giữ qua lần khởi động
lại có chủ đích như `di_rises`. Lệnh phát xung từ cloud / webapp chưa làm.
