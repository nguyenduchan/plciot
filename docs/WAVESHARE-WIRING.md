# Đấu dây board Waveshare ESP32-S3-(POE-)ETH-8DI-8DO

Nguồn: sơ đồ trên trang sản phẩm Waveshare
([DO](https://www.waveshare.com/img/devkit/accBoard/ESP32-S3-POE-ETH-8DI-8DO/ESP32-S3-POE-ETH-8DI-8DO-details-10.jpg),
[DI](https://www.waveshare.com/img/devkit/accBoard/ESP32-S3-POE-ETH-8DI-8DO/ESP32-S3-POE-ETH-8DI-8DO-details-9.jpg)).
Ảnh của bản POE. Ví dụ dưới đây dùng một nguồn 24V cho cả board và tải.

## Nguồn board

Domino ghi `7~36V`: **+24V → `+`**, **0V → `−`**.

## Ngõ ra DO (dãy `COM, DGND, DO8..DO1`)

DO **kích âm** (sink, kiểu NPN): bật thì DOx kéo xuống 0V, tắt thì hở mạch. Dải 5~40V, tối đa 500 mA mỗi kênh.

| Chân | Nối |
|---|---|
| `COM` | +24V (điểm chung diode dập, **không phải 0V**) |
| `DGND` | 0V của nguồn tải |
| `DOx` | đầu âm của tải; đầu kia của tải vào +24V |

```
COM  ───────────────────────┐
                            │
DGND ─────── (0V) ─┤├─ (+24V) ●
                            │
DOx  ─────────[ Tải ]───────┘
```

- **Không nối `COM` vào 0V**: tải hút liên tục ở mọi kênh (đã gặp 28/11/2026).
- Module relay: phải là loại kích mức thấp và nhận được tín hiệu 24V.
- Thiết bị cần tín hiệu +24V (kích dương): phải qua relay trung gian.

## Ngõ vào DI (dãy `COM, DGND, DI8..DI1`)

Opto hai chiều, 5~36V.

| Kiểu | `COM` | `DGND` | `DIx` |
|---|---|---|---|
| Tiếp điểm khô (nút, công tắc) | để trống | dây chung tiếp điểm | đầu còn lại của tiếp điểm |
| Kích âm (cảm biến NPN) | +24V | để trống | kéo xuống 0V |
| Kích dương (cảm biến PNP) | 0V | để trống | đưa +24V vào |

### DI kích âm (NPN)

Công tắc hoặc kéo xuống 0V:

```
+24V ───────── COM
DI1  ───────── công tắc ───────── 0V
DGND            (để trống)
```

Cảm biến tiệm cận NPN 3 dây (màu dây theo chuẩn thông dụng, kiểm lại nhãn cảm biến):

```
+24V ──┬─────────────── COM
       └── nâu  ┌─────────┐
                │ NPN     ├── đen ── DI1
0V ──────── xanh└─────────┘
```

Khi dùng nguồn ngoài, tín hiệu vào `DIx` phải cùng một nguồn với `COM`, nếu không mạch không kín.
`DGND` là mass của nguồn cách ly có sẵn trên board, chỉ dùng cho tiếp điểm khô.
