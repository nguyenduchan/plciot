# Đường link tới mọi màn hình

Mã: `webapp/deep-link.js` (nhớ đích trước khi đăng nhập), `webapp/router.js` (đi tới màn / ghi địa chỉ), `webapp/sw.js` (bấm thông báo), `appLink()` trong `cloud/app/src/webPush.js`.

Thanh địa chỉ luôn là link của màn đang xem. Mở link khi chưa đăng nhập: đăng nhập xong tới đúng màn (nhớ 15 phút).

## Người dùng — `index.html#/…`

| Link | Màn |
|---|---|
| `#/dash/<site>/<device>` | Tổng quan của gateway |
| `#/dash/<site>/<device>/<thiết bị con>/<field>` | Cuộn tới cảm biến |
| `#/alm/<site>/<device>/alerts\|events\|upd` | Thông báo: cảnh báo / sự kiện / cập nhật chờ duyệt |
| `#/chart/<site>/<device>/<thiết bị con>/<field>` | Biểu đồ lớn của cảm biến |
| `#/msg/<mã cảnh báo>` | Chi tiết một tin |
| `#/alert/<mã cảnh báo>` | Cảm biến của cảnh báo đó (`?goto=` của app Android) |
| `#/gwset/<site>/<device>/<mục>` | Cài đặt gateway: `info plan members logic firmware remote packets data lost remove` |
| `#/set/acct/<mục>` | Tài khoản: `support export account contact google telegram security site recovery history privacy pc alerts` |
| `#/set/ui/<mục>` | Giao diện: `color version icons` |
| `#/support`, `#/support/upgrade` | Chat |
| `#/add/<site>/<device>/<thiết bị con>` | Thêm / sửa thiết bị RS485 |
| `#/qr` | Quét mã QR |
| `#/transfer/<id>` | Duyệt chuyển gateway |
| `#/<tab của giải pháp>/<site>/<device>` | Tab riêng của giao diện giải pháp (cả `ctrl`, `conv`, `rep` ở chế độ pro) |

## Quản trị — `admin.html#<trang>…`

Phần sau `#` là trang đang xem trong thanh quản trị kèm tham số của nó, ví dụ `admin.html#admin?view=gateways&gw=site/device&tab=net`, `admin.html#admin-chat?uid=12&q=ten`, `admin.html#admin-system?t=…`.

## Thêm màn hình mới

Thêm một nhánh ở `go()` và ở `current()` (router.js), thêm vào bảng trên. Thông báo đẩy mới: `url: appLink(...)` tới đúng màn, không dùng `/`.
