# Chứng chỉ xuất xưởng cho board Waveshare

**Trạng thái: đã làm (2026-12-12), áp dụng cho MỌI board** — dự án đang phát triển, chưa có khách hàng nên không giữ ngoại lệ cho board cũ.
Server: `cloud/app/src/factoryCert.js`. Firmware từ `mcu-0.7.0`: `factory.cpp`, `serialcfg.cpp`. Trạm xưởng:
`cloud/scripts/factory-provision.ps1`.

## 1. Mục tiêu

Server phân biệt được board do mình sản xuất với máy lạ. Chứng chỉ chỉ nói "máy này là gì"; chủ trạm, site, gateway, `mqttId`
và mật khẩu MQTT vẫn cấp lúc đăng ký như hiện nay.

Hiện tại (`docs/BOARD-SECRETS.md`, `gateway-mcu/src/crypto.cpp`): board tự sinh khoá ECDSA P-256, mã phần cứng `hw` là băm của khoá
công khai, `POST /api/v1/gateway/register` chỉ kiểm tài khoản + chữ ký của khoá đó. Máy nào tự sinh khoá cũng đăng ký được.

Không nằm trong phạm vi: mTLS (đường WSS đi qua Cloudflare, chứng chỉ client không tới broker), cho board chưa có chủ nối MQTT,
suy bí mật từ MAC / chip ID.

## 2. Các hãng smart home làm thế nào

| Hệ | Cách làm |
|---|---|
| Matter (Apple, Google, Amazon, Samsung…) | Bắt buộc: mỗi thiết bị một Device Attestation Certificate nạp ở xưởng, chuỗi ký tới CA gốc được CSA công nhận |
| Apple HomeKit | Chip xác thực MFi hoặc token xác thực cấp cho từng thiết bị |
| Tuya | Mỗi thiết bị một cặp UUID + AuthKey (mua theo "license"), nạp ở xưởng |
| AWS IoT / Azure DPS (nền tảng nhiều hãng dùng) | Chứng chỉ thiết bị hoặc chứng chỉ "claim" nạp sẵn, đổi lấy danh tính chính thức khi kích hoạt |

Thiết kế ở đây cùng ý với Matter (chứng chỉ riêng từng máy, không chứa thông tin chủ), nhưng một cấp ký, không có CA trung gian.

## 3. Định dạng

```
fc = { "p": b64u(payload), "s": b64u(chữ ký) }
payload = {"v":1,"kid":"f1","pk":"<SPKI board, b64u>","mac":"AA:BB:…","model":"ws-s3-8di8do","rev":"1","batch":"2027-01","at":<ms>}
chữ ký  = ECDSA P-256 / SHA-256, dạng r||s, trên chuỗi "fcert1|" + p
```

- Ký trên đúng chuỗi `p` đã mã hoá, không phải trên JSON dựng lại.
- Chứng chỉ không phải bí mật. Người chép được nó vẫn không dùng được vì không có khoá riêng ứng với `pk`.
- `kid` chọn khoá công khai trong danh sách server tin (đổi khoá ký mà chứng chỉ cũ vẫn đúng).

## 4. Khoá ký

- `/root/.plciot/factory-sign.pem` trên VPS, ngoài repo và ngoài container app; ký trong container dùng một lần
  `--network none`, khoá gắn chỉ đọc (như `cloud/scripts/sign-fw-vps.ps1`).
- Khoá riêng này **tách** khỏi khoá ký firmware và khoá ký GatewayApp.
- Giữ một bản sao ngoại tuyến. Lộ khoá: đổi `kid`, bỏ khoá cũ khỏi danh sách tin, board đã ghi trong sổ (mục 6) vẫn được nhận.
- Server chỉ giữ khoá công khai.

## 5. Quy trình ở xưởng

Script mới `cloud/scripts/factory-provision.ps1 -Port COM3 -Batch 2027-01 -Rev 1`:

1. Nạp firmware qua USB.
2. Gửi `{"cmd":"factory.info","Nonce":"…"}` → board trả `PubKey`, `Mac`, `Hw`, chữ ký trên `factory|<nonce>`.
3. Kiểm chữ ký (đúng là board đang cắm giữ khoá riêng), dựng `payload`, ký trên VPS.
4. Ghi sổ trên server, rồi gửi `{"cmd":"factory.set","Cert":{…}}` xuống board.
5. Đọc lại, in một dòng kết quả (hw, MAC, lô).

Thay đổi ở `gateway-mcu/src/serialcfg.cpp`:

- Thêm hai lệnh trên, có cả ở bản phát hành.
- `factory.set` từ chối chứng chỉ có `pk` khác khoá của board.
- Giới hạn một dòng hiện là 512 byte, lệnh `factory.set` cỡ 420–500 byte → nâng lên 1024 (đặt trong `consts.h`).
- Lưu ở NVS `gw`, khoá `fcert`, không mã hoá.

## 6. Server

Bảng mới (chỉ thêm, tăng `DB_SCHEMA_VERSION` một đơn vị):

```sql
CREATE TABLE IF NOT EXISTS factory_boards (
  hw TEXT PRIMARY KEY, pubkey TEXT NOT NULL, mac TEXT, model TEXT, rev TEXT, batch TEXT,
  cert TEXT NOT NULL, created_at INTEGER NOT NULL
);
```

- Module `cloud/app/src/factoryCert.js`: kiểm chứng chỉ, ghi sổ, tra cứu.
- `register` / `rebind`: nhận thêm trường tuỳ chọn `fc`. Hợp lệ khi chữ ký đúng **và** `pk` trùng `pubkey` đang đăng ký.
- `POST /api/v1/gateway/factory-cert` (`pubkey`, `ts`, chữ ký trên `fcert|<ts>`): trả lại chứng chỉ có trong sổ, cho board mất NVS.
  Có rate-limit.
- Trang quản trị, thẻ gateway: "Chính hãng · lô … " hoặc "Không có chứng chỉ". Board mất trộm vẫn khoá bằng `blocked_hw` như cũ.

Chính sách `FACTORY_CERT` trong `.env`:

| Giá trị | Hành vi |
|---|---|
| `require` (mặc định) | `register` / `rebind` chỉ nhận máy gửi chứng chỉ đúng, đã có trong sổ, hoặc có `hw` trong `FACTORY_CERT_ALLOW` |
| `log` | chỉ ghi nhận đúng / sai / thiếu, không từ chối |
| `off` | bỏ qua |

`require` không dựa vào việc máy tự khai là board hay PC, vì máy giả khai gì cũng được. Hệ quả: **gateway PC đăng ký mới cũng bị
từ chối** (`factory_cert_required`), muốn cho phép thì thêm `hw` của nó vào `FACTORY_CERT_ALLOW`. Gateway đang nối không bị ảnh
hưởng; `enroll` / `config` không kiểm chứng chỉ.

## 7. Khoá danh tính sống qua `erase_flash` (chỉ board mới)

Hiện `erase_flash` làm mất khoá, board thành máy khác (và board bị báo mất thoát được `blocked_hw`).

Đổi trong `cryptoBegin()`: khi NVS không có `gw_key` (và không phải trường hợp bản mã không giải được), suy khoá riêng từ khối HMAC
eFuse thay vì sinh ngẫu nhiên:

```
d = HMAC_eFuse("plciot-identity1" || i), i = 0,1,… tới khi 0 < d < n
```

- Vẫn lưu `d` vào `gw_key` (mã hoá như cũ) để firmware cũ đọc được khi quay về.
- Board đang chạy đã có `gw_key` → không đổi gì, `hw` giữ nguyên.
- Không tạo / dùng được khoá eFuse, hoặc bản giả lập → sinh ngẫu nhiên như cũ.
- Mức bảo vệ không đổi: chưa bật Secure Boot thì firmware tự viết vẫn dùng được khoá của chính board đó.

## 8. Giới hạn

- Chặn được: board nhái chạy đúng firmware của mình, chép flash sang chip khác, máy lạ tự đăng ký (khi bật `require`).
- Không chặn được: người dùng chính board thật rồi nạp firmware riêng (cần Secure Boot + Flash Encryption).
- Sổ xuất xưởng tin vào người chạy script: ai ký được trên VPS thì tạo được board "chính hãng".

## 9. Cấp chứng chỉ cho một board

```
.\cloud\scripts\factory-provision.ps1 -Batch 2026-12 -Rev 1
```

Board mới chưa có firmware: thêm `-Flash gateway-mcu`. Khoá công khai tương ứng khoá trên VPS nằm ở `TRUSTED_KEYS` trong
`factoryCert.js`. Test server: `node scripts/smoke-factory-cert.js`.

Chưa làm: in QR trên vỏ để khách quét nhận board (cần mã nhận ngẫu nhiên, biết `hw` không được là đủ); hiện `hw` được cho phép
riêng trên trang quản trị thay vì `.env`.
