# Full sanity

Dùng ứng dụng **như người dùng thật** (chạm, bấm, gõ) trên server đang chạy, để bắt lỗi ẩn mà test API không thấy.
Code chỉ dựng điều kiện (tài khoản thử, gateway ảo, phiên đăng nhập, BOOT ảo), hoặc kiểm việc người dùng không thể thao tác.

## Khi nào chạy

| Giai đoạn | Full sanity + coding rule |
|---|---|
| **develop** (hiện tại) | chỉ khi được yêu cầu |
| **product** | điều kiện chính để phát hành — `quality/release-gate.ps1` phải ĐẠT |

## Chạy

```powershell
$env:PYTHONUTF8=1; python tools\full_sanity.py --board COM3
```

| Tuỳ chọn | Tác dụng |
|---|---|
| `--board COM3` | thêm web của board Waveshare (board chạy firmware dev, cắm USB, cùng mạng với PC) |
| `--show` | mở cửa sổ trình duyệt để xem |
| `--only control,members,admin,board` | chạy vài nhóm |
| `--probe` | thêm lượt dò bảo mật qua API (không phiên, chéo tài khoản, dữ liệu rác) |

Cần: Python 3, Edge hoặc Chrome, `ssh plciot-vps`; cổng 8080 trống (đường hầm quản trị). Không cần cài thêm gói nào.

Kết quả: `quality/reports/full-sanity/<ngày-giờ>/report.md` + ảnh chụp bước hỏng. Mã thoát 0 = đạt.
Mỗi bước còn tự soi: lỗi JavaScript, HTTP ≥ 400, chữ rác (`undefined`, `NaN`…), tràn ngang, **chữ / ô / nút / biểu tượng đè nhau, chữ bị cắt hoặc tràn khỏi nút, phần tử bị co nhỏ hơn width / height / min-* khai trong CSS, nút dưới 26 px** (soi cả phần phải cuộn mới thấy). Tiếng ồn đã xem xét: `IGNORE` trong `tools/sanity/kit.py` (thêm mục phải ghi lý do).

## An toàn dữ liệu

- Tài khoản `zzsanity_*` + gateway ảo tạo lúc chạy, **xoá sạch** khi xong (`cloud/app/scripts/live-sanity.js`); sót từ lần trước cũng bị dọn.
- Quản trị: chỉ xem. Board thật: xem và gõ rồi không lưu; không điều khiển relay, không đổi cấu hình. Có kết thúc phiên cài đặt đang mở.

## Phạm vi

| Nhóm (`tools/sanity/`) | Kiểm |
|---|---|
| `scenarios_web.py` | Tổng quan, điều khiển (đạt / gateway im lặng), thông tin gateway, mọi mục Cài đặt, ngưỡng cảnh báo, mất / nối lại, thành viên (mời → xin vào → duyệt → gỡ), màn hình PC, màn hẹp 320 px |
| `scenarios_admin.py` | 5 mục menu, tìm khách hàng / gateway, các tab thẻ gateway, các tab Hệ thống |
| `scenarios_board.py` | trang chủ board, đăng nhập kỹ thuật viên, Wi-Fi, Tài khoản, 4G, Chạy bình thường |

**Chưa tự động** (kiểm tay trước khi phát hành): đăng ký / đăng nhập bằng mật khẩu, passkey, Telegram, Google trên trang thật;
bước quản trị cần passkey (ghi dữ liệu); thông báo đẩy tới điện thoại; app Android; GatewayApp; điều khiển relay thật.

Thêm / đổi màn hình → thêm kịch bản.
