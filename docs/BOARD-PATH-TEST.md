# Thử "luôn có hai đường tới server" trên board bench

Kịch bản: `tools\board-path-test.ps1`. Chỉ chạy trên board **bench** (không phải board ngoài hiện trường), sau khi phiên khác nhả khoá COM3 (`docs/BOARD-LOCK.md`). Firmware phải có lệnh USB `dev.dns` (từ `mcu-0.7.29-dev`, chỉ bản dev).

## Bốn tình huống

| Kịch bản | Gây ra | Phải thấy |
|---|---|---|
| `baseline` | Board nối Wi-Fi, bình thường | Kết nối mới của board tới broker đi qua **HAProxy** (đường thẳng) |
| `dns` | `dev.dns Fail:true` — mọi TÊN không phân giải được, IP vẫn nối | Vẫn nối **đường thẳng** (đường thẳng dùng IP VPS, không cần DNS) — trước bản sửa, board kẹt ở bước DNS trước khi thử đường thẳng |
| `direct-block` | Chặn cổng MQTTS thẳng của IP board trên VPS (iptables, tự gỡ sau 15 phút) | Board sang **Cloudflare** (qua tunnel) sau 3 lần thẳng hỏng |
| `last-resort` | Đường thẳng đang bị hoãn 30 phút + DNS hỏng (Cloudflare không nối được) | Board **thử lại đường thẳng một lần** ("dù đang hoãn") và nối được |

`all` chạy cả bốn theo thứ tự trên (`last-resort` cần `direct-block` chạy ngay trước để đường thẳng đang bị hoãn).

## Chạy

```powershell
.\tools\board-path-test.ps1 -Scenario all -BoardIp <IP công cộng của board>
.\tools\board-path-test.ps1 -Scenario dns          # một tình huống, không cần -BoardIp
.\tools\board-path-test.ps1 -Scenario all -BoardIp 203.0.113.7 -DryRun   # chỉ in việc sẽ làm
```

Tìm IP công cộng của board (từ VPS, lúc board đang nối đường thẳng):

```bash
PID=$(docker inspect -f '{{.State.Pid}}' plciot-haproxy); nsenter -t $PID -n ss -tn state established '( sport = :48263 )'
```

Kiểm chỉ có board bench dùng IP đó — gateway khác cùng IP văn phòng cũng sẽ mất đường thẳng trong lúc chặn.

## An toàn

- Script lấy khoá COM3 (`board-lock-hold.ps1`); phiên khác đang giữ thì thoát, không đụng cổng.
- Mọi thay đổi gỡ trong `finally`: `dev.dns` tắt, `dev.direct` bật, luật iptables gỡ. Luật chặn còn tự hết sau 15 phút trên VPS kể cả khi PC chết giữa chừng. `dev.dns` mất khi board khởi động lại.
- Đường nào hiện ra là **nhìn từ broker**: kết nối mới của `scada-<site>-<device>` từ IP container HAProxy = thẳng, từ IP container tunnel = Cloudflare.
- Log board (dòng Cloud/DNS) lưu ở `%TEMP%\board-path-test-*.log`.
- Kết quả `HỎNG` thì script thoát mã 1. `KHÔNG KẾT LUẬN` ở `last-resort` nghĩa là board nối được thẳng nhưng không thấy dòng log "dù đang hoãn" (đường thẳng chưa bị hoãn) — chạy `all`, đừng chạy riêng.
- Chỉ khi cả bốn ĐẠT mới ký / phát hành bản firmware (chốt 2026-12-15: gateway phải cập nhật tay rất nguy hiểm).
