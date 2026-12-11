# Truyền tin qua modem 4G (Waveshare → USR-DR502 → VPS)

Tài liệu mô tả **từng lớp đóng gói / mở gói** và **từng bước bắt tay** khi board Waveshare đưa dữ liệu lên cloud bằng modem 4G.
Phần cấu hình, trạng thái thử nghiệm: `docs/MODEM-4G.md`. Mã: `gateway-mcu/src/modem.cpp`, `ws.cpp`, hằng số `consts.h` (mục MODEM).

> **Mức chắc chắn.** Các mục *Lớp 1–5* và *Khung phân phối socket* lấy trực tiếp từ mã và đã kiểm trên modem thật (09/12/2026).
> Các mục đánh dấu **[suy ra]** là hiểu biết về giao thức / cấu hình hạ tầng, **chưa bắt gói để đối chiếu**.
> Không có bản PDF của hãng USR trong repo; tên "Socket Distribution Protocol" (`AT+SDPEN`) là chỗ cần tra khi đối chiếu.

---

## 1. Tổng quan

```
 ESP32 (board)                                    modem DR502                      Internet               VPS
┌──────────────────────────┐   RS485 115200    ┌───────────────┐   LTE/TCP      ┌────────────┐      ┌──────────────┐
│ JSON → MQTT → WebSocket  │ ═══ khung phân ═══│ socket A ─────┼─────────────▶  │ Cloudflare │ ───▶ │ HAProxy :9002│
│      → TLS               │     phối socket   │ socket B ─────┼──┐             │ (kết thúc  │ tunnel│ → Mosquitto  │
│ HTTPS (esp_http_client)  │                   └───────────────┘  └──────────▶  │  TLS)      │      │ → app Node   │
└──────────────────────────┘                                                    └────────────┘      └──────────────┘
```

Nguyên tắc cốt lõi:

1. **Modem chỉ chuyển byte.** Không có khoá, chứng chỉ, chữ ký hay logic nào ở modem. TLS, kiểm CA, kiểm tên miền, chữ ký lệnh server **đều ở board**, giống hệt khi đi Wi-Fi / dây.
2. **Hai đường chung một cổng RS485**: socket A (MQTT/WSS tới broker) và socket B (HTTPS tới máy chủ API), phân biệt bằng khung phân phối socket.
3. **Server không biết board đi đường nào** — không đổi gì ở phía VPS.

| Thành phần | Chế độ / giá trị |
|---|---|
| Chế độ làm việc modem | `WKMOD=NET` (truyền thẳng TCP). Không dùng chế độ HTTPD, không dùng chế độ MQTT của modem (nếu dùng thì TLS và khoá sẽ phải nằm ở modem). |
| Giao thức chia socket | `SDPEN=ON` (Socket Distribution) |
| Socket A | `TCP,<broker MQTT>,443` (WSS) |
| Socket B | `TCP,<máy chủ API>,443` (HTTPS) |
| Cổng nối tiếp | `UART=115200,8,1,NONE,RS485` |

---

## 2. Các lớp đóng gói (chiều lên: board → VPS)

Ví dụ xuyên suốt: telemetry lên topic `gw/ab12cd34ef56a1b2/telemetry`, payload JSON ~70 byte.

| Lớp | Nơi xử lý | Thêm vào | Ghi chú |
|---|---|---|---|
| 1. Ứng dụng | board | JSON `{"schema":2,"ts":…,"w":60000,"d":{…}}` | Lệnh từ server có thêm `id`, `ts`, chữ ký (`cmd1`) |
| 2. MQTT | board (PubSubClient) | Header PUBLISH + topic | |
| 3. WebSocket | board (`ws.cpp`) | Frame có mask | RFC 6455 |
| 4. TLS | board (mbedTLS) | Record TLS | Kiểm CA + tên miền |
| 5. Khung phân phối | board ↔ modem | Đầu gói + độ dài + socket + tổng | Chỉ tồn tại trên dây RS485 |
| 6. TCP/IP | modem → mạng | IP + TCP | Board không đếm lớp này |

### 2.1 Lớp 1 — payload ứng dụng

Chỉ có payload, không header. Quy ước toàn dự án (xem `docs/PROTOCOL.md`): topic một dạng `gw/<mqttId>/<kind>` với `kind` là `telemetry`, `status`, `ack`, `fwq`, `cmd1`, …; telemetry một shape `schema:2`.

### 2.2 Lớp 2 — MQTT (PubSubClient)

```
byte 0     : 0x30                    PUBLISH, QoS 0 (QoS 1: 0x32)
byte 1..4  : remaining length        1–4 byte, mã hoá độ dài biến đổi
2 byte     : độ dài topic
N byte     : topic  "gw/ab12cd34ef56a1b2/telemetry"
2 byte     : packet id               chỉ khi QoS 1
còn lại    : payload JSON            (lớp 1)
```

Gói điều khiển (CONNECT, SUBSCRIBE, PINGREQ…) có cấu trúc riêng nhưng cùng được bọc ở lớp 3.

### 2.3 Lớp 3 — WebSocket (`ws.cpp`)

**Bắt tay một lần khi mở kết nối** (HTTP/1.1 trong lòng TLS):

```
GET /mqtt HTTP/1.1
Host: plc-mqtt.dieukhientudong.net
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: <16 byte ngẫu nhiên, base64>
Sec-WebSocket-Version: 13
Sec-WebSocket-Protocol: mqtt
User-Agent: plciot-gw/<FW_VERSION>
```

Server trả `101 Switching Protocols` kèm `Sec-WebSocket-Accept = base64(SHA-1(key + GUID))`. Board tự tính lại và so; sai thì đóng kết nối.

**Mỗi gói MQTT nằm trong một frame:**

```
byte 0 : 0x82                 FIN = 1, opcode 2 (nhị phân)
byte 1 : 0x80 | độ dài        bit mask LUÔN bật khi client gửi
         độ dài ≥ 126  → thêm 2 byte
         độ dài ≥ 65536 → thêm 8 byte
4 byte : khoá mask ngẫu nhiên (esp_fill_random, mỗi frame một khoá)
n byte : dữ liệu = gói MQTT (lớp 2), mỗi byte XOR với mask[i mod 4]
```

Frame từ server gửi xuống **không mask**; board coi frame có mask từ server là lỗi giao thức và đóng kết nối.

### 2.4 Lớp 4 — TLS

Do mbedTLS trên board (ESP-IDF), không phải modem.

- **Bắt tay** (xem mục 4): ClientHello có SNI = tên miền; board kiểm chuỗi chứng chỉ bằng **bộ CA của ESP-IDF** và so tên miền. **Không ghim chứng chỉ** (khác đường MQTTS cổng 48263 của gateway PC).
- **Record dữ liệu** [suy ra theo TLS 1.2/1.3]: 5 byte header (kiểu `0x17`, phiên bản, độ dài) + dữ liệu mã hoá + thẻ xác thực.
- Đây là điểm mấu chốt: từ lớp này trở đi **modem chỉ thấy byte đã mã hoá**.

### 2.5 Lớp 5 — khung phân phối socket (RS485)

```
board → modem:  55 FD AA | dài(2) | socket | 00 | n byte dữ liệu | tổng
modem → board:  AA FD 55 | dài(2) | socket | cờ | n byte dữ liệu  | tổng
```

| Trường | Ý nghĩa |
|---|---|
| Đầu gói | `55 FD AA` (xuống modem) / `AA FD 55` (lên board) |
| Dài (2 byte, big-endian) | `n + 2` (tính cả byte socket và byte cờ) |
| Socket | `0x61` = A (broker MQTT), `0x62` = B (API HTTPS). Khung báo lỗi có thể ghi `00` = của khung vừa phát |
| Cờ | Chiều xuống: `00`. Chiều lên: **bit 7 = modem báo lỗi** (dữ liệu là mã lỗi, không phải dữ liệu mạng) |
| Tổng | Cộng các byte từ trường *socket* đến hết dữ liệu, lấy 8 bit thấp |

Overhead 8 byte mỗi khung (`kModemFrameOverhead`). Dữ liệu xuống modem cắt thành khung **≤ 512 byte** (`kModemBridgeChunk`), tổng khung ≤ 520 byte, **cách nhau 80 ms**. Phía nhận, một khung có thể dài **vài kB** (modem gộp nhiều dữ liệu vào một khung) — bộ phân tích (`Parser`) chuyển dữ liệu ngay khi đang đọc và đối chiếu tổng ở cuối khung.

**Mã lỗi modem** (khi cờ bit 7 bật, byte dữ liệu là mã):

| Mã | Nghĩa | Board xử lý |
|---|---|---|
| `00` | sai đầu gói | phát lại khung vừa gửi |
| `01` | sai độ dài | phát lại |
| `02` | sai tham số | phát lại |
| `04` | sai tổng kiểm — khung hỏng trên dây, **chưa gửi lên mạng** | phát lại đúng khung đó |
| `10` | socket chưa nối | đóng phiên đó, nối lại |

### 2.6 Lớp 6 — TCP/IP trong modem

Modem bóc khung phân phối, nhét `n` byte vào socket TCP tương ứng; phần IP (20 B) + TCP (20 B) do modem tạo. Board **không thấy** phần này, nên bộ đếm data ghi nhận được cộng thêm ~10 % bù (`OVERHEAD = 1.1` trong `webapp/sim-4g.js`) và cho phép chủ trạm hiệu chỉnh theo số nhà mạng báo.

### 2.7 Ví dụ kích thước (ước tính, chưa đo trên đường thật)

| Lớp | Thêm | Tích luỹ |
|---|---|---|
| JSON payload | — | ~70 B |
| MQTT (header 4 B + topic ~33 B) | ~37 B | ~107 B |
| WebSocket (client, mask) | 6 B | ~113 B |
| TLS record | ~29 B | ~142 B |
| Khung phân phối | 8 B | ~150 B trên RS485 |
| IP + TCP | ~40 B | ~190 B trên đường 4G |

---

## 3. Chiều xuống (VPS → board): mở gói

Ngược lại hoàn toàn:

1. App Node publish MQTT lên `gw/<mqttId>/cmd1` (hoặc `fw`, `rpc`…). Mosquitto đóng thành frame WebSocket **không mask**.
2. Cloudflare mã hoá TLS, gửi xuống modem qua TCP.
3. Modem nhận byte TCP, bọc thành `AA FD 55 | dài | socket | cờ | dữ liệu | tổng`, đẩy xuống RS485.
4. Board: `Parser` bóc từng byte → ghép dữ liệu theo socket → đưa vào TLS (giải mã) → WebSocket (bóc frame) → PubSubClient (gói MQTT) → xử lý JSON.
5. Lệnh điều khiển còn phải qua kiểm của board: **chữ ký server** (`cmd1`, khoá gắn `mqttId`), **`ts` còn tươi** (`CmdMaxAgeSec`), **`id` chưa thấy** trong 5 phút (chống phát lại, `checkReplay`).

---

## 4. Bắt tay: ai nói chuyện với ai

**Modem không bắt tay TLS với Cloudflare.** Modem chỉ lo mạng và mở TCP; mọi bắt tay ứng dụng do board làm xuyên qua modem.

### 4.1 Việc của modem (mỗi lần khởi động / mất mạng)

1. Nhận SIM trong khe (`SIMSWITCH=0,0`), đăng ký LTE.
2. Vào APN (`v-internet`), có địa chỉ IP.
3. Phân giải tên socket A, B qua DNS nhà mạng **[suy ra]**; tên trỏ vào địa chỉ biên của Cloudflare.
4. Mở TCP tới IP đó cổng 443 (socket A, B). Kiểu nối `LONG` (giữ dài), rớt thì nối lại sau tối thiểu 10 s (`SOCKRSTIM=10`, modem không cho ngắn hơn).
5. Khi TCP thông, chép byte hai chiều giữa socket và RS485.

Các tính năng tự chèn của modem **bị tắt** vì làm hỏng luồng TLS: `REGEN` (gói đăng ký), `HEARTEN` (nhịp tim, xuất xưởng đang bật), `CACHEN` đều `OFF`; `NATEN`, `RSTIM` tắt.

### 4.2 Việc của board (xuyên qua modem)

```
board                       modem                  Cloudflare           VPS
  │  (cầu cục bộ 127.0.0.1:18883)                       │                │
  │── ClientHello (SNI) ───▶ ═══ TCP ═══════════════▶  │                │
  │◀── ServerHello + chứng chỉ ◀═══════════════════     │                │
  │  kiểm CA + tên miền                                 │                │
  │── Finished ─────────────▶ ═══════════════════▶      │                │
  │── GET /mqtt  Upgrade: websocket ─▶ (trong TLS) ─▶   │── tunnel ────▶ │ HAProxy → Mosquitto
  │◀── 101 Switching Protocols ◀                         │                │
  │── MQTT CONNECT ──────────▶                           │                │
  │◀── CONNACK ◀                                         │                │
  │── SUBSCRIBE gw/<id>/cmd1,… ▶                         │                │
  │── PUBLISH status "online" ─▶                         │                │
```

Hệ quả: Cloudflare chỉ thấy một client TLS bình thường; modem không biết nội dung; việc chứng chỉ sai hay đúng do board quyết định.

### 4.3 Phía VPS **[suy ra, theo cấu hình dự án]**

Cloudflare kết thúc TLS → Cloudflare Tunnel (`cloudflared` trên VPS tự nối ra ngoài, không cần mở cổng) → HAProxy `:9002` → Mosquitto `:9002` (WebSocket) → app Node đăng ký `gw/+/+`.

---

## 5. Giới hạn của RS485 và cách board giữ đúng

RS485 bán song công, **không có điều khiển luồng**. Các quy tắc (mỗi cái đã từng gây lỗi thật):

| Quy tắc | Lý do |
|---|---|
| UART giao byte sớm (`setRxFIFOFull(16)`) | mặc định giao từng cụm ~120 byte → board tưởng dây im và phát chen vào |
| Chờ dây im 20 ms mới phát; không phát khi đang nhận dở khung | tránh đụng độ bán song công |
| Khung xuống ≤ 520 byte, cách 80 ms; `UARTFT=10`, `UARTFL=1024` | modem không có điều khiển luồng, tràn bộ đệm thì mất byte |
| Cầu không lấy khoá cấu hình chung mỗi vòng | luồng khác giữ khoá lâu thì cầu bỏ lỡ dữ liệu |
| MQTT đứng giữa một gói 11 s (`kMqttStallMs`) → đóng kết nối | để PubSubClient bỏ dở rồi đọc tiếp thì nó ghi tràn bộ đệm và board **crash** (đã xảy ra 09/12 khi tải firmware) |
| Mất byte ngoài khung / khung hỏng → **đóng cả hai phiên**, nối lại | luồng TLS đã thủng, để tiếp thì mã hoá hỏng |

Mất gói được xử lý theo từng mức: khung hỏng trên dây (mã `04`) thì phát lại đúng khung; mất byte giữa luồng thì đóng phiên và nối lại; tải firmware đứt giữa chừng thì tải tiếp đúng chỗ (mục 7).

---

## 6. Nối lại và dự phòng

| Tình huống | Hành vi |
|---|---|
| Sau khi board / modem khởi động | lần nối TLS đầu thường hỏng (modem còn phiên TCP cũ), lần sau được; lên cloud sau ~11–15 s |
| Nối cloud qua 4G hỏng 3 lần liền (chế độ *Dự phòng*) | chuyển sang 4G; mất hẳn rồi có lại thì quay về Wi-Fi/dây ngay; chuyển do nối hỏng thì 10 phút sau thử lại một lần |
| Nối cloud qua 4G hỏng 6 lần liền | khởi động lại modem (cách nhau ≥ 10 phút) |
| Mất kết nối MQTT | lùi dần ±50 % ngẫu nhiên; mất kết nối chờ 0–30 s, khởi động chờ 0–15 s (chống bão nối lại) |

**Thứ tự ưu tiên đường nối cloud** (`Route` trong `/api/m/modem`, người cài đặt chọn ở trang `/m`): chuỗi gồm `d` (dây), `w` (Wi-Fi), `g` (4G), mỗi đường một lần; `g` = chỉ 4G, `w` = chỉ Wi-Fi, `dwg` = dây → Wi-Fi → 4G. Board đi đường đầu tiên trong thứ tự đang có mạng; nối cloud hỏng 3 lần liên tiếp thì bỏ đường đó 10 phút (rồi thử lại đúng một lần) và sang đường kế — chỉ còn một đường thì không bỏ. Dây / Wi-Fi vừa lên phải ổn định 10 s mới chuyển sang. Đường 4G chỉ mở khi sắp tới lượt nối (modem nối socket tới server ngay khi mở, để rảnh quá ~10 s bị đóng). Đi 4G thì MQTT và HTTPS đều qua modem; Wi-Fi/dây vẫn dùng cho LAN. Cài đặt cũ chỉ có `Data` được đổi tự động: `0` → `dw`, `1` → `dwg`, `2` → `g` (`Data` còn lại là giá trị dẫn xuất: 0 không có `g`, 2 chỉ `g`, 1 còn lại).

**Lệnh từ webapp (Cài đặt → Data mạng):** server giữ lệnh `modem_at` / `modem_sms` và phát lại cùng `id` (ký lại, `ts` mới) mỗi 10 s tới 4 phút cho đến khi nhận ack hoặc kết quả (`simRelay.js`) — board đang rớt mạng đúng lúc bấm vẫn nhận được lệnh; board nhớ id đã làm nên không đọc modem / gửi SMS hai lần. Tin SMS trả lời có chữ Việt bị modem đổi sang GBK nên các chữ như ạ ợ ư mất từ modem; số liệu vẫn đúng.

---

## 7. Hai tải đặc biệt

### 7.1 Tải firmware qua MQTT (đường 4G)

Board hỏi từng đoạn trên topic `fwq`, server trả trên `fw`:

```
board → gw/<id>/fwq  {"q":"info","ch":"dev"}
server → gw/<id>/fw  {"t":"info","version":…,"size":…,"sha256":…,"sig":…}
board → gw/<id>/fwq  {"q":"get","ch":…,"ver":…,"off":N,"n":3840}
server → gw/<id>/fw  {"t":"data","ver":…,"off":N,"z":"<base64>"}
```

- **Đoạn 3840 byte** trên 4G (8 KB trên Wi-Fi/dây): RS485 không có điều khiển luồng.
- Mất kết nối giữa chừng → hỏi lại `off` đã nhận, tải tiếp.
- Đo thật (09/12/2026): 1,8 MB mất ~620 s, SHA-256 khớp, đứt 2 lần và tải tiếp được.
- Server thấy mọi yêu cầu `get`, nên **tiến độ, tốc độ, huỷ giữa chừng** làm được ở server mà không cần firmware hỗ trợ (`docs/OTA-APPROVAL.md`).
- Board chỉ **cài** khi: chữ ký đúng + SHA-256 đúng + chủ trạm đã bấm duyệt (cửa sổ 15 phút, server tự gia hạn khi đang tải).

### 7.2 Lệnh AT và SMS (quản lý 4G)

Lệnh AT dùng **cùng cổng RS485** với đường dữ liệu, nên khi chạy:

1. Board đóng đường dữ liệu tạm thời, vào chế độ AT.
2. Chạy lệnh (AT chỉ đọc; SMS tới đầu số 3 chữ số, cần `WKMOD=SMS` rồi **luôn đặt lại `NET`**).
3. Mở lại đường dữ liệu; kết quả được gửi lên **sau khi nối lại** qua `fwq {"q":"sim",…}`.

→ Gateway **mất kết nối 4G từ vài chục giây (AT) đến 1–3 phút (SMS)**. Chi tiết an toàn (danh sách lệnh cho phép, giới hạn đầu số): `docs/MODEM-4G.md`.

---

## 8. Dung lượng

- Mức đo: ~135 byte/s ≈ 350 MB/tháng **chưa kể TCP/IP**, trên board thử có script đảo DO mỗi 5 s.
- Mỗi lần cập nhật firmware ≈ 2,6 MB.
- Modem **không có lệnh AT đọc số dư data của SIM**; số "đã dùng" trên webapp là byte board đếm theo ngày (đã gồm tiêu đề gói ước lượng, `docs/NET-USAGE.md`), hiệu chỉnh theo số nhà mạng báo (tab *Data mạng*).

---

## 9. Chẩn đoán nhanh

| Dấu hiệu | Nguyên nhân thường gặp |
|---|---|
| Log `Modem: khung dữ liệu hỏng (…)` | khung sai độ dài / mất đầu gói → board đóng phiên và nối lại |
| Log `Modem: mất N byte ngoài khung` | byte lạc ngoài khung; luồng TLS thủng, tự nối lại |
| Log `Modem: chưa gửi được qua 4G (socket…, mã …)` | modem báo lỗi (mã ở mục 2.5); mã `04` được phát lại |
| Lên cloud rất chậm sau khởi động | lần TLS đầu hỏng do phiên TCP cũ trên modem (bình thường, 11–15 s) |
| Ack lệnh có `replayed_cmd` | lệnh cùng `id` đến hai lần; board chặn bản sao (xem mục 10) |
| Nối cloud hỏng liên tục | SIM hết data / sóng yếu / APN sai; sau 6 lần modem tự khởi động lại |

---

## 10. Việc còn mở

- **Chưa bắt gói** để đối chiếu kích thước từng lớp và phần sau Cloudflare (các mục **[suy ra]**).
- **SMS hỏi nhà mạng chưa có trả lời trên board thật** (09/12/2026): hai lệnh `TK` / `KTTK` tới 191 nhận ack `replayed_cmd` và chưa thấy kết quả; cần log nối tiếp của board khi gửi lại.
- Chưa thử: chạy nhiều giờ, sóng yếu, đăng ký board mới qua 4G.
- `gateway-mcu\analyze.ps1` chưa chạy cho bản này (bắt buộc trước khi phát hành chính thức).
