/**
 * Update log của các bản firmware ký TRƯỚC khi manifest có trường `changes` (ghi lại từ ghi chú phát hành + git log).
 * Bản mới KHÔNG sửa file này: khai khi ký (sign-mcu-firmware.js / sign-fw-vps.ps1: -Added, -Fixed) → nằm trong manifest.
 */
const e = (added = [], fixed = []) => ({ added, fixed });

export const FW_CHANGELOG = {
  'mcu-0.3.8': e(['Cập nhật firmware có chủ trạm duyệt (chữ ký, cửa sổ 15 phút)', 'Tự quay về bản cũ khi bản mới lỗi, tắt đầu ra trước khi khởi động lại', 'Nhật ký sự kiện + cảnh báo bảo mật', 'Logic khi mất mạng theo từng DO']),
  'mcu-0.4.7-dev': e(['Bản HỎNG có chủ đích (không nối cloud) để thử tự quay về — không cài']),
  'mcu-0.4.8-dev': e(['Bản thử cập nhật qua internet sau khi đổi ID gateway theo phần cứng']),
  'mcu-0.4.9-dev': e(['Cập nhật qua internet hoặc qua gateway PC (LAN) khi board là slave']),
  'mcu-0.4.10-dev': e(['Nhận lệnh cho phép cập nhật qua gateway PC'], ['DNS lỗi khi Wi-Fi và Ethernet cùng dải mạng']),
  'mcu-0.4.11-dev': e(['Bản thử cập nhật qua Wi-Fi khi vẫn cắm dây Ethernet vào PC']),
  'mcu-0.4.13-dev': e(['Ghi rõ lỗi HTTPS trong nhật ký'], ['Tải firmware lỗi thì tự thử lại mỗi phút']),
  'mcu-0.4.14-dev': e(['Bản thử đường cập nhật qua gateway PC']),
  'mcu-0.4.15-dev': e(['Bản thử kiểm lại cập nhật qua internet']),
  'mcu-0.4.16-dev': e(['Tải firmware qua MQTT khi HTTPS hỏng', 'Lấy giờ từ server qua MQTT', 'Khởi động lại board từ xa', 'Chuyển sang khoá ký dev trên VPS']),
  'mcu-0.4.18-dev': e([], ['Sửa DNS']),
  'mcu-0.4.19-dev': e(['Bản thử cập nhật qua internet']),
  'mcu-0.4.20-dev': e(['Bản HỎNG có chủ đích (không nối cloud) để thử tự quay về — không cài']),
  'mcu-0.4.21-dev': e(['Tự chọn đường Internet (tự động / Wi-Fi / Ethernet)'], ['Dùng DNS của mạng, bỏ DNS cố định 8.8.8.8']),
  'mcu-0.4.22-dev': e(['Bản thử cập nhật chỉ qua Wi-Fi']),
  'mcu-0.4.23-dev': e(['Đo độ trễ lệnh trên board']),
  'mcu-0.4.24-dev': e(['Lệnh điều khiển nhanh (kiểm HMAC)'], ['Hoãn đồng bộ cấu hình khi đang điều khiển']),
  'mcu-0.4.25-dev': e(['Lệnh điều khiển nhanh (HMAC)'], ['Tắt ngủ Wi-Fi để lệnh tới nhanh', 'Hoãn đồng bộ khi đang điều khiển']),
  'mcu-0.4.26-dev': e(['Quản lý giờ khi mất mạng, đặt giờ từ PC quản trị qua LAN']),
  'mcu-0.4.27-dev': e([], ['Mất internet không còn làm treo board (giới hạn chờ TCP 5 s, HTTPS 10 s)']),
  'mcu-0.4.28-dev': e(['Trang cài đặt trên điện thoại cho kỹ thuật viên', 'Thư viện thiết bị mẫu RS485', 'Nút Chạy / Dừng', 'Sửa cấu hình qua internet']),
  'mcu-0.4.29-dev': e(['Nhấn BOOT: board phát Wi-Fi cài đặt và tự mở trang cài đặt', 'Webapp hiện địa chỉ LAN của board'], ['Mất điện có lại thì chạy bình thường']),
  'mcu-0.4.30-dev': e(['Webapp hiện "Đang cập nhật" / "Đang khởi động lại"'], ['Wi-Fi cài đặt mở thẳng trang trên iPhone / Android']),
  'mcu-0.4.31-dev': e(['Nút "Chạy bình thường" kết thúc cài đặt'], ['Hộp xác nhận hiện được trong cửa sổ đăng nhập mạng']),
  'mcu-0.4.32-dev': e(['Chủ trạm kết thúc cài đặt tại chỗ từ webapp'], ['"Chạy bình thường" không khoá trang, nhấn BOOT vào lại được']),
  'mcu-0.4.33-dev': e(['Watchdog riêng từng task (15 giây)'], ['Vòng chính không còn bị chặn', 'Khởi động lại khi thiếu RAM', 'DNS có hạn chờ']),
  'mcu-0.4.34-dev': e(['Hàng đợi tác vụ, watchdog cứng + mềm', 'Giảm tải CPU, chạy 160 MHz'], ['Chuẩn hoá mã nguồn theo CERT / MISRA chọn lọc']),
  'mcu-0.4.35-dev': e(['Cảm biến ngoài dải hợp lệ coi như mất số liệu: logic về an toàn và báo chủ trạm'], ['Nhịp điều khiển không cấp phát bộ nhớ động', 'Kiểm chữ ký ở bản dev']),
  'mcu-0.5.0-dev': e(['Kết nối cloud chỉ qua WSS (kiểm chứng chỉ và tên miền)'], ['Nối lại có trễ ngẫu nhiên, tránh dồn dập vào server']),
  'mcu-0.5.2-dev': e(['Tắt được modem 4G'], ['Board tự khởi động lại khi tải thư viện mẫu trên trang cài đặt']),
  'mcu-0.6.2-dev': e(['Script logic Berry (chủ trạm duyệt mới nạp)'], ['Hẹn giờ chỉ giữ đầu ra trong giờ hẹn']),
  'mcu-0.6.3-dev': e([], ['now() của script không còn quay về 0 sau 49 ngày']),
  'mcu-0.6.5-dev': e(['Đi mạng 4G qua modem trên RS485', 'Tải firmware nền, vẫn giám sát và điều khiển', 'Script: sườn DI, xung DO, tuổi / chất lượng số liệu'], ['Chống mất gói trên đường 4G', 'Crash do tràn stack cổng RS485']),
  'mcu-0.6.6-dev': e(['Thanh tiến độ cập nhật trên webapp', 'Huỷ cập nhật giữa chừng', 'Báo phiên bản ngay khi nối server']),
  'mcu-0.6.7-dev': e(['Báo lý do rớt mạng', 'Keep-alive 75 / 50 giây'], ['Chống treo (khoá chờ có hạn)', 'Vòng đọc thiết bị không cấp phát bộ nhớ động', 'Bản mới được xác nhận cả khi board chưa có thiết bị']),
  'mcu-0.6.8': e(['Đo dung lượng theo đường mạng 4G / Ethernet / Wi-Fi']),
};
