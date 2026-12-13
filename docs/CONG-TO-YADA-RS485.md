# Công tơ YADA qua module Waveshare RS485 TO ETH (B)

Công tơ → RS485 → module → dây Ethernet cắm thẳng board Waveshare. Dò lại từ xa ngày 13/12/2026 như một thiết bị lạ (`docs/REMOTE-ADMIN.md`).

## Dò được gì

- Module: `192.168.10.10`, cổng 502 (Modbus TCP ↔ RTU, TCP Server) và 80 (trang cấu hình). Phía RS485: 9600 8-E-1.
- Công tơ: Modbus địa chỉ 1, chỉ FC03, một vùng 0–16 (tối đa 17 thanh ghi mỗi lần đọc).

| Thanh ghi | Kiểu | Chia cho | Thông số | Cơ sở |
|---|---|---|---|---|
| 6 | UInt16 | 10 | Điện áp (V) | đúng dải điện lưới |
| 7–8 | UInt32 | 1000 | Dòng điện (A) | U × I khớp công suất biểu kiến |
| 12 | UInt16 | 100 | Tần số (Hz) | đúng dải 50 Hz |
| 15–16 | UInt32 | 10 | Công suất biểu kiến (VA) | khớp U × I |
| 0–1, 2–3 | ? | ? | bộ đếm tăng chậm, có thể là điện năng | **chưa xác định** |
| 4–5, 9–11, 13–14 | ? | ? | đang bằng 0 (không tải) | **chưa xác định** |

Công suất, hệ số công suất, điện năng: cắm tải rồi dò lại, đối chiếu với màn hình công tơ. Chưa có tài liệu thanh ghi của hãng.

## Thêm trên webapp

Đã lưu thiết bị mẫu `cong-to-yada` trong thư viện. **＋ Thêm thiết bị qua Ethernet (Modbus TCP)** → IP module, cổng 502, Slave ID 1 → chọn **Thiết bị mẫu có sẵn**.
