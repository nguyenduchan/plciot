# Cài đặt board Waveshare bằng điện thoại (kỹ thuật viên, không cần laptop)

Hai tầng tách biệt:

| Ai | Ở đâu | Làm gì |
|---|---|---|
| Kỹ sư (bạn) | **GatewayAdmin → 📚 Thiết bị mẫu** | Khai báo bảng thanh ghi MỘT LẦN cho mỗi model (FC, địa chỉ, kiểu, thứ tự byte, hệ số, đơn vị, hiện/ẩn, đọc thử) → lưu lên server |
| Kỹ thuật viên lắp tủ | Trình duyệt điện thoại → `https://<IP board>/m` | Cổng RS485 (baud, khung, chu kỳ) · thêm thiết bị = chọn loại + Slave ID + tên · đặt tên DI/DO · đọc/ghi thử |

Kỹ thuật viên không bao giờ thấy địa chỉ hex, mã lệnh hay kiểu dữ liệu.

## Luồng

```
GatewayAdmin ──PUT /api/v1/radmin/templates/:id (ký khoá máy)──▶ server: bảng device_templates
board ──GET /api/v1/device-templates?since=<rev> (304 nếu không đổi)──▶ /tpl.json trên flash
điện thoại ──https://<IP>/m──▶ board: /api/m/*  ──▶ chép field vào cấu hình board (ApiConfig, như GatewayApp)
```

- Board tải lại danh sách mỗi lần kỹ thuật viên mở "Thêm thiết bị" → kỹ sư sửa mẫu là thấy ngay. Mất mạng → dùng bản đã lưu.
- Thiết bị đã thêm KHÔNG phụ thuộc server: cấu hình nằm trên board (Pack/Fields/Devices, `Devices.<child>.Model` = mã mẫu).
  Sửa mẫu không đổi thiết bị đang chạy; bấm **Sửa → Lưu** trên điện thoại để áp mẫu mới (giữ child → khoá MQTT, lịch sử không đổi).
- Xoá mẫu trên GatewayAdmin = ẩn khỏi danh sách (lưu lại để dùng lại).
- Mẫu khởi đầu (nháp, kiểm lại theo tài liệu hãng): `tools/GatewayAdmin/templates/*.json` → nút **⇩ Nhập JSON**.

## Tìm board (không cần biết IP)

- **Nhấn BOOT → board phát Wi-Fi cài đặt `PLCIOT-xxxx`** (mở, 192.168.4.1) suốt cửa sổ BOOT 10 phút và khi còn KTV đăng nhập; board vẫn giữ Wi-Fi/dây đang dùng (AP+STA).
  DNS của hotspot trả mọi tên về board (captive portal) → điện thoại tự bật cửa sổ "đăng nhập mạng" (captive.apple.com / Android) và hiện THẲNG trang cài đặt:
  với máy nối hotspot, board phục vụ trang + `/api/m/*` qua **HTTP** (cửa sổ đó không mở được HTTPS tự ký, không chuyển sang trình duyệt). Trong LAN vẫn bắt buộc HTTPS.
  Hết lắp đặt → tắt hotspot; mất điện có lại KHÔNG phát (`mobileApWanted`, `wifi.cpp`). Board không có Wi-Fi nối mà không dây → hotspot như cũ (cài Wi-Fi bằng GatewayApp).
- **Webapp chủ trạm**: board báo địa chỉ LAN trong gói `config` (`lan: {wifi, eth, setup}`, gửi lại khi IP đổi) → server `gateway_clients.lan` (v11) →
  Cài đặt → Gateway: "Trong mạng nội bộ: Wi-Fi … · dây …" + nút **📱 Mở cài đặt tại chỗ** (`https://<IP>/m`). Trình duyệt không tự quét LAN được (Private Network Access, mixed content, chứng chỉ tự ký).
- Tab "Tài khoản" trên trang điện thoại hiện địa chỉ board trong mạng để lần sau vào thẳng.

## Đăng nhập + bảo mật

- Chỉ qua **HTTPS** (chứng chỉ tự ký của board → trình duyệt cảnh báo một lần, bấm *Nâng cao → Tiếp tục*). Cổng 80: trang trạng thái có nút
  "📱 Cài đặt bằng điện thoại" dẫn sang HTTPS; `/api/m/*` qua cổng 80 bị từ chối.
- **Nhấn nút BOOT** trên board (cửa sổ cài đặt 10 phút). **Board đã có chủ: mất điện có lại = chạy bình thường**, KHÔNG tự mở cửa sổ. **Board chưa có chủ** (chưa gắn tài khoản, chưa ghép PC quản trị — `apiUnclaimed`; đã khai thiết bị hay chưa không tính) mở 10 phút sau MỖI lần cấp điện.
- **Chủ trạm mở từ webapp** (từ `mcu-0.7.0`, thợ khỏi mở tủ): Cài đặt → Gateway → **🔧 Mở cài đặt tại chỗ (10 phút)** → `POST /api/v1/gateway/setup-begin` (cần Face ID/TOTP) → lệnh ký `{sys:"setup_begin"}`; board phải đang online. Phiên mở kiểu này cài thiết bị như thường nhưng **KHÔNG gắn sang tài khoản khác và không ghép PC** (phải nhấn BOOT). Giữ BOOT lúc cắm điện = chế độ nạp USB của chip (không chạy firmware) → nhập tên → **phiên kỹ thuật viên**
  (tối đa 3, rảnh 30 phút thì hết). Khác ghép PC: KHÔNG xoá dữ liệu chủ cũ, nhưng phạm vi hẹp — chỉ `/api/m/*`: cổng RS485, thiết bị RS485/DI/DO, đọc/ghi thử.
  Không thấy/đổi cloud, chương trình logic, PC quản trị, mạng, firmware, nhật ký (`/api/config`… trả 401).
- Mỗi lần kỹ thuật viên đăng nhập → cảnh báo đỏ về điện thoại chủ trạm (`sec.tech_login`); mọi thay đổi ghi nhật ký sự kiện kèm tên kỹ thuật viên.
- PC quản trị đã đăng nhập (token GatewayApp) cũng gọi được `/api/m/*`.
- Ghi thử đi qua đúng đường ghi thật: Min/Max, chỉ đọc, thời gian tối thiểu bật/tắt DO, chế độ an toàn, chương trình logic vẫn chặn.

## Gắn board vào tài khoản chủ trạm (tab "Tài khoản")

Giản lược "Đăng ký" của GatewayApp — điện thoại KHÔNG nhập mật khẩu:
1. KTV bấm **Lấy mã gắn tài khoản** → board gọi `POST /api/v1/gateway/login/start` (giữ `deviceCode` trong RAM), điện thoại chỉ thấy mã 8 số + link.
2. Chủ trạm mở link (`gateway-login.html?code=…`) — trên chính điện thoại KTV nếu đứng cạnh, hoặc nút "Gửi cho chủ trạm" — đăng nhập như thường
   (Face ID / TOTP) rồi **Duyệt**.
3. Board hỏi `login/poll` → token đăng ký 30 phút → tự ký `register|uid|ts` bằng khoá của board (giống GatewayApp đăng ký board) → server cấp tem +
   MQTT, bật cloud; thiết bị KTV đã cài hiện trên app chủ trạm. Board đang thuộc tài khoản khác → server tạo yêu cầu chuyển chủ (chủ cũ duyệt).
- Chỉ KTV tại chỗ (không qua GatewayAdmin). "▶ Chạy bình thường" khi chưa gắn tài khoản → hỏi lại.
- Cài đặt chuyên sâu (logic biên, cloud, mạng, cấu hình field tự do): GatewayApp (LAN) và GatewayAdmin (từ xa) như cũ.

## Kích hoạt board chưa có chủ (điện thoại không có internet)

Đang nối hotspot của board thì điện thoại không mở được trang nào khác, nên tab "Tài khoản" của board CHƯA CÓ CHỦ đưa hai cách làm được ngay:

1. **Mã lấy trước**: trên webapp (lúc còn mạng) vào **Cài đặt → Gateway → Thêm bộ điều khiển** → mã 8 số, một lần, 24 giờ. Gõ vào trang board;
   board lưu lại (NVS, mã hoá), lên mạng thì tự gửi `POST /api/v1/gateway/login/code` rồi đăng ký. Mất điện vẫn còn mã.
2. **QR / link của board**: board tự tạo `deviceCode` (chỉ nằm trong board) + `claim` (nằm trong link `…/gateway-login.html#claim=…`), không cần
   mạng. Lưu ảnh QR vào điện thoại (hoặc chép link, chụp màn hình), tự dùng hoặc gửi cho chủ. Lên mạng board gửi
   `POST /api/v1/gateway/login/claim` (ký bằng khoá board), chủ mở link, đăng nhập, bấm **Thêm vào tài khoản**; board hỏi `login/poll` rồi đăng ký.
   Link dùng được chừng nào board chưa có chủ (server giữ 30 ngày, board gửi lại mỗi lần khởi động); xoá cấu hình board (giữ BOOT 10 s) thì link cũ chết.

Ba tình huống: **tự cài** (lấy mã trước, hoặc lưu QR); **kỹ thuật viên cài giúp** (gõ mã của chủ, hoặc gửi chủ ảnh QR); **cài sẵn rồi gửi khách**
(KHÔNG gắn vào tài khoản mình, in ảnh QR bỏ vào hộp — khách cấp điện rồi quét).

Bảo vệ: hai đường này không đòi Face ID / Authenticator vì token chỉ có quyền `gateway_claim` — đăng ký board **chưa thuộc ai**; board đã có chủ thì
server trả `already_owned`, không xem / chuyển được gateway nào. Ai thấy ảnh QR của board chưa có chủ đều nhận được nó (như mã dán trong hộp);
người cầm board nhấn BOOT và gắn bằng mã ghép thường để lấy lại. Link không hiện qua relay hay phiên chủ trạm mở từ webapp.
Trên webapp, mọi mã QR quét ở MỘT nút trên thanh trên cùng (`webapp/qr-scan.js`: camera, ảnh đã lưu, dán link) — tự phân biệt thêm bộ điều khiển, đăng nhập máy tính, duyệt gateway.
Test: `node cloud/app/scripts/smoke-activation.js`, `tools/mobile_setup_test.py`.

## GatewayAdmin cài cùng kỹ thuật viên (📱 Cài đặt hiện trường)

GatewayAdmin → chọn board → **📱 Cài đặt hiện trường** (`tools/GatewayAdmin/FieldSetupForm.cs`): thấy đúng những gì KTV đang cài (cổng, thiết bị RS485,
DI/DO + trạng thái, giá trị, KTV nào đang đăng nhập, ai sửa gần nhất) và sửa được — gọi cùng `/api/m/*` qua relay MQTT (chủ trạm phải bật
"Cho phép hỗ trợ từ xa"). Tự làm mới mỗi 4 giây.
- Từ xa được: xem, cổng RS485, thêm/sửa/xoá thiết bị RS485, đặt tên DI/DO, **đọc thử**. Chỉ tại chỗ: ghi thử, bật/tắt DO, hoàn tất, gắn tài khoản.
- Board chỉ cho sửa từ xa khi cài đặt hiện trường đang BẬT (đang lắp đặt); đã tắt → chỉ xem, nút **⏻ Bật cài đặt hiện trường** mở lại.
- Hai nơi sửa cùng lúc: mỗi lần lưu tăng `Rev` cấu hình; lưu với `Rev` cũ → 409 `rev_conflict` ("GatewayAdmin (PC kỹ sư) vừa sửa (…) — đã tải lại"),
  bên kia tải lại rồi làm lại. Điện thoại tự vẽ lại + báo "… vừa sửa: …" khi thấy `Rev` đổi; `LastChange` trong `/api/m/state`.
- Thêm loại thiết bị mới lên server: **📚 Thiết bị mẫu** (ở trên).

## Kết thúc cài đặt → chạy bình thường

- KTV bấm **▶ Chạy bình thường (kết thúc cài đặt)** (hộp xác nhận vẽ trong trang — cửa sổ "đăng nhập mạng" không hiện `confirm()`): giữ cấu hình đã lưu, bật lại vòng đọc,
  đóng cửa sổ BOOT, huỷ mọi phiên KTV → Wi-Fi cài đặt tắt sau vài giây. Trang KHÔNG bị khoá: **lần sau nhấn BOOT (hoặc mở từ webapp) là vào lại cài đặt** (không cần PC/GatewayAdmin).
- Đã nhấn BOOT mà không cài nữa → về bình thường bằng: **khởi động lại board** (mất điện có lại không tự mở cài đặt), hoặc chủ trạm bấm **⏹ Kết thúc cài đặt** trên webapp
  (Cài đặt → Gateway hiện "🔧 Đang cài đặt tại chỗ" khi board báo `lan.active`) → `POST /api/v1/gateway/setup-end` → lệnh ký `{sys:"setup_end"}` (không cần TOTP: chỉ thu hẹp quyền).
- **Khoá hẳn** trang điện thoại (BOOT cũng không mở) chỉ khi chủ/admin chủ động: PC quản trị `PUT /api/mobile {"Enabled":false}` hoặc GatewayAdmin → 📱 Cài đặt hiện trường → ⏻.
  Bật lại cùng chỗ đó. Bật/tắt ghi nhật ký sự kiện. Reset board (giữ BOOT 10 giây) KHÔNG đổi cờ này.

## Định dạng mẫu (`cloud/app/src/deviceLibrary.js`)

```json
{ "id": "invt-gd20", "name": "Biến tần INVT GD20", "brand": "INVT", "model": "GD20", "icon": "vfd", "note": "",
  "serial": { "baud": 9600, "parity": "Even" }, "test": ["f", "a"],
  "fields": [ { "key": "f", "label": "Tần số ngõ ra", "access": "r", "fc": 3, "addr": 12288, "type": "UInt16", "order": "AB",
                "scale": 100, "unit": "Hz", "kind": "gauge", "min": 0, "max": 50, "show": true, "wfc": 16, "on": "", "off": "" } ] }
```

- `access` r / rw / w · `fc` 3 (holding) / 4 (input, chỉ đọc) · `addr` 0–65535 (địa chỉ PDU, 40001 → 0) · `type` UInt16 Int16 UInt32 Int32 Float32 Float64 Bool
- `order`: 16 bit AB / BA; 32–64 bit ABCD / CDAB (đảo word) / BADC (đảo byte) / DCBA · `scale` = hệ số CHIA (giá trị = thô ÷ scale)
- `wfc: 16` = luôn ghi bằng FC16 (thiết bị không nhận FC06); mặc định 1 word → FC06, nhiều word → FC16
- Nút Chạy/Dừng kiểu biến tần (chỉ `kind: toggle`, kiểu 1 thanh ghi): `von` / `voff` = số thô ghi khi Bật / Tắt (vd GD20 2000H: 1 / 5, thay cho 1 / 0);
  `raddr` = đọc trạng thái ở thanh ghi khác (vd 2100H) — có `raddr` thì field tự thành đọc-ghi; `ron` = số thô nghĩa là "đang bật" (mặc định = `von`), khác → 0.
  Board báo 1/0 cho webapp; ghi giá trị khác 0/1 bị chặn. Trên board: `Params.raddr/von/voff/ron`. GatewayApp/GatewayAdmin lưu từ trang Thiết bị vẫn GIỮ các
  khoá Params riêng này (và `Devices.<child>.Model`).
- `show` = dấu tích mặc định "hiện trên app chủ xưởng" (bỏ tích = không đọc, không tốn đường truyền) · `test` = tối đa 3 thông số hiện khi "Đọc thử"
- Trên board: `Params.vmin` / `Params.vmax` = **dải hợp lệ của cảm biến** (NAMUR NE43, đơn vị sau Scale; vd 4–20 mA thang 0–10 bar: vmin = -0.15, vmax = 10.6). Đọc ra ngoài dải = cảm biến hỏng / đứt dây → board coi như mất số liệu (logic về an toàn), ghi `sensor_fault` + báo chủ trạm, `Diag.SensorFaults`.
- Trên board: `Params.fc`, `Params.wfc`, `Params.bswap` của Pack (gateway PC giữ nguyên nhưng CHƯA dùng — chỉ firmware Waveshare đọc FC04/đảo byte/ép FC16).
  Vòng đọc tự gom thanh ghi gần nhau (≤ 8 word cách, ≤ 100 word/lần, tách FC03/FC04).

## Chủ gateway khai từng thanh ghi (webapp, không cần mẫu)

Board báo `Custom: true` ở `/api/m/state` → webapp (`board-add.js`) cho khai thiết bị theo từng thanh ghi: địa chỉ, FC, kiểu, thứ tự byte,
số chia, đọc / ghi, min–max hoặc giá trị Bật / Tắt. `POST /api/m/device` và `/api/m/probe` nhận `Custom` = một mẫu (cùng định dạng dưới đây,
tối đa `kCustomFieldsMax` = 40 dòng); `POST /api/m/regs {Child}` trả lại danh sách để sửa. Ghi thử đi đường lệnh bình thường
(`/api/control/cmd`), không mở `/api/m/write` từ xa. Board firmware cũ vẫn chọn theo thiết bị mẫu.

## Chống cài nhầm (trên trang điện thoại)

- Trùng Slave ID trên cùng cổng → viền đỏ + "Địa chỉ ID 1 đã dùng cho Quạt hút 1, vui lòng chọn số khác (gợi ý: ID 2)" (board kiểm lại, trả 409 + `Suggest`).
- Trùng kênh DO/DI giữa hai thiết bị → báo trùng.
- Mẫu có baud/khung khác cổng hiện tại → nhắc "mọi thiết bị trên cùng dây phải cùng tốc độ".
- Đọc thử lỗi → câu chẩn đoán: không trả lời (dây A+/B-, ID, baud), nhiễu/CRC (baud, parity, điện trở cuối), sai địa chỉ (mẫu không hợp model).

## Modem 4G (tab "4G")

Cấu hình USR-DR502 (SIM Viettel) trên cổng RS485: đường dữ liệu 4G (không / dự phòng / luôn), APN, tốc độ, đọc thông tin SIM, hỏi số dư qua SMS; modem dùng riêng cổng RS485.
`PUT /api/m/modem {…, Data}`, `POST /api/m/modem/run {Op}` chỉ tại chỗ; trạng thái ở `Modem` trong `/api/m/state`. Chi tiết, đấu dây, bước thử: [MODEM-4G.md](MODEM-4G.md).

## Giới hạn hiện tại

- Trang điện thoại: chỉ RS485 (Modbus RTU) và DI/DO của board. Modbus TCP thêm ở **webapp** (mỗi thiết bị một IP/cổng module riêng, tối đa 4 kết nối mở cùng lúc; mạng của board: `gateway-mcu/README.md`). Coil (FC01/05), mã lỗi dạng bitmask: chưa.
- Địa chỉ thanh ghi 0–65535 cho thiết bị Modbus (firmware, `ScadaConfig.Validate`, trang Thiết bị của GatewayApp); I/O board Unit 0 vẫn D0–D299.

## Thử

- Firmware (bản giả lập, không cần board): `.\gateway-mcu\build.ps1 -Sim` rồi `python tools\mobile_setup_test.py` (61 kiểm tra: HTTPS/cổng 80, BOOT, phạm vi phiên,
  tải mẫu/304/offline, GatewayAdmin qua relay + xung đột Rev, gắn tài khoản, FC03/04/06/16, CDAB, đảo byte, địa chỉ 0x3000, Chạy/Dừng ghi 1/5 + đọc 2100H, GatewayAdmin lưu cấu hình đầy đủ giữ thông số cloud, mất điện có lại không tự mở cửa sổ / nhấn BOOT mới mở, trùng ID/kênh, ẩn/hiện, DI/DO, chạy bình thường → BOOT vào lại, khoá hẳn do admin).
- Server: `node cloud/app/scripts/smoke-device-library.js`.
- Trọn vòng thật (2026-11-28, biến tần GD20 giả `python tools/gd20_sim.py --port 5490` + gw-sim `SIM_RS485_TCP=127.0.0.1:5490` nối VPS thật):
  GatewayAdmin `--templateput KQ.txt --file templates/invt-gd20.json` (qua bảng 📚) → board tải mẫu từ server → KTV (API của trang `/m`) đặt cổng 19200 8E1, đọc thử,
  thêm "Bơm cấp nước 1", ghi thử → lấy mã → chủ trạm Duyệt trên `gateway-login.html` → board tự đăng ký, nối MQTTS → webapp: Chạy (2000H=1), 35 Hz (2001H=3500),
  thấy tần số/dòng, Dừng (2000H=5) → chủ trạm bật Hỗ trợ từ xa → `GatewayAdmin --fieldtest` (xem REMOTE-ADMIN.md). Trình duyệt tích hợp của Claude không mở được
  HTTPS tự ký của board, nên bước KTV gọi đúng API của trang thay vì bấm trên trang.

## Khi board mất kết nối (cài đặt trên webapp)

Chủ trạm vẫn xem và lưu được cấu hình (`cloud/app/src/boardQueue.js`):

- Server giữ **bản lưu** trạng thái + thanh ghi mỗi lần đọc được board. Offline → webapp hiện bản lưu, ghi rõ giờ lưu; không có giá trị đo, không đọc / ghi thử.
- Lưu / xoá khi offline (hoặc board không trả lời) → **hàng chờ** trong DB (`board_cfg_ops`), tối đa 30 mục mỗi gateway, giữ 7 ngày. Lưu lần nữa cùng đích thì thay mục cũ.
- Board trở lại → server gửi lần lượt (và thử lại mỗi 60 s nếu còn mục chờ), ghi **Đã áp dụng / Không áp dụng được**, đẩy web push cho người lưu; webapp đang mở tự cập nhật mỗi 15 s.
- Cấu hình trên board đã đổi sau khi lưu (KTV sửa tại chỗ) → **không ghi đè**. Mất câu trả lời giữa chừng → so nội dung, đã có thì đánh dấu xong, không gửi lại.
- Lệnh **điều khiển** không bao giờ xếp hàng. Đổi chủ → người mới không thấy bản lưu / hàng chờ cũ và thay đổi cũ không được gửi.

Test: `node cloud/app/scripts/smoke-board-queue.js`.
