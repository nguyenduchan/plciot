# Kịch bản thử "luôn có HAI đường tới server" trên board bench (docs/BOARD-PATH-TEST.md):
#   baseline     board nối Wi-Fi → phải đi đường THẲNG (MQTTS tới IP VPS)
#   dns          DNS hỏng (lệnh USB dev.dns) → vẫn phải nối được bằng đường thẳng (IP, không cần DNS)
#   direct-block chặn cổng MQTTS thẳng của IP board trên VPS → phải sang Cloudflare (WSS)
#   last-resort  đường thẳng đang bị hoãn + Cloudflare hỏng (dev.dns) → phải thử đường thẳng một lần và nối được
#   all          cả bốn, theo thứ tự trên
# Chỉ chạy trên board BENCH. Lấy khoá board (tools\board-lock.ps1) — phiên khác đang giữ thì thoát, không đụng COM3.
# Mọi thay đổi đều gỡ trong `finally` (dev.dns tắt, dev.direct bật, luật iptables gỡ); luật chặn còn tự hết sau 15 phút trên VPS.
# -DryRun: chỉ in việc sẽ làm, KHÔNG lấy khoá, KHÔNG mở COM, KHÔNG ssh.
param(
  [ValidateSet('baseline', 'dns', 'direct-block', 'last-resort', 'all')][string]$Scenario = 'all',
  [string]$Com = 'COM3', [string]$Site = 'u15', [string]$Device = 'g3th5ayf2ka',
  [string]$BoardIp = '',        # IP công cộng của board (cần cho direct-block / last-resort); lấy: ssh VPS, xem docs/BOARD-PATH-TEST.md
  [string]$Vps = 'plciot-vps', [int]$WaitSec = 150, [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$needIp = $Scenario -in 'direct-block', 'last-resort', 'all'
if ($needIp -and -not ($BoardIp -match '^\d{1,3}(\.\d{1,3}){3}$')) { throw 'Cần -BoardIp <IP công cộng của board> cho kịch bản này (cách tìm: docs/BOARD-PATH-TEST.md).' }
if ($BoardIp -in '0.0.0.0', '14.225.224.218', '127.0.0.1') { throw "BoardIp $BoardIp không hợp lệ (sẽ chặn nhầm chính VPS / mọi người)." }

$rule = "-s $BoardIp -p tcp -m conntrack --ctorigdstport 48263:48278 -j DROP"
function Step($t) { Write-Host ("[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss'), $t) }
function Ssh($c) { if ($DryRun) { Step "(dry) ssh ${Vps}: $c"; return '' } ; (& ssh -o BatchMode=yes $Vps $c 2>&1 | Out-String).Trim() }

if (-not $DryRun) { . "$PSScriptRoot\board-lock-hold.ps1" -Owner 'pathtest' -Purpose 'thu hai duong tho + Cloudflare' -TtlMin 45 -WaitMin 2 -Com $Com }

# ---------------------------------------------------------------- COM (giống board-4g-recover.ps1)
$sp = $null; $log = New-Object Text.StringBuilder
function Pump { if ($sp) { try { [void]$log.Append($sp.ReadExisting()) } catch { } } }
function Send([string]$c, [int]$waitMs = 15000) {
  if ($DryRun) { Step "(dry) USB: $c"; return $null }
  Pump; $mark = $log.Length
  $b = [Text.Encoding]::UTF8.GetBytes($c + "`n")
  for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 30 }
  $end = (Get-Date).AddMilliseconds($waitMs)
  while ((Get-Date) -lt $end) {
    Pump; $m = [regex]::Match($log.ToString($mark, $log.Length - $mark), '@@(\{.*\})\s*\r?\n')
    if ($m.Success) { try { return ($m.Groups[1].Value | ConvertFrom-Json) } catch { return $null } }
    Start-Sleep -Milliseconds 100 }
  $null
}
# ---------------------------------------------------------------- đường board đang đi (nhìn từ broker)
$haIp = ''; $tnIp = ''
function Load-Ips {
  $o = Ssh 'for n in plciot-haproxy plciot-tunnel; do echo "$n $(docker inspect $n --format "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}")"; done'
  foreach ($l in $o -split "`n") { $p = $l.Trim() -split ' '; if ($p[0] -eq 'plciot-haproxy') { $script:haIp = $p[1] } elseif ($p[0] -eq 'plciot-tunnel') { $script:tnIp = $p[1] } }
  if (-not $DryRun -and (-not $haIp -or -not $tnIp)) { throw 'Không đọc được IP container haproxy / tunnel trên VPS.' }
}
function Vps-Now { if ($DryRun) { '1970-01-01T00:00:00' } else { Ssh 'date -u +%Y-%m-%dT%H:%M:%S' } }
# Kết nối MỚI của board sau mốc $since (UTC ISO): trả 'direct' (qua HAProxy) | 'cloudflare' (qua tunnel) | $null
function Board-Path($since) {
  $o = Ssh "docker logs --since 10m plciot-mqtt 2>&1 | grep 'New client connected' | grep 'as scada-$Site-$Device'"
  $res = $null
  foreach ($l in $o -split "`n") {
    $m = [regex]::Match($l, '^(\S+): New client connected from ([\d.]+):\d+')
    if ($m.Success -and $m.Groups[1].Value -gt $since) { $res = if ($m.Groups[2].Value -eq $haIp) { 'direct' } elseif ($m.Groups[2].Value -eq $tnIp) { 'cloudflare' } else { 'khác:' + $m.Groups[2].Value } }
  }
  $res
}
function Wait-Path([string]$want, [string]$since, [int]$sec) {
  $t0 = Get-Date
  while (((Get-Date) - $t0).TotalSeconds -lt $sec) {
    if ($DryRun) { return @{ Path = $want; Secs = 0 } }
    $p = Board-Path $since
    if ($p -eq $want) { return @{ Path = $p; Secs = [int]((Get-Date) - $t0).TotalSeconds } }
    Pump; Start-Sleep -Seconds 5
  }
  @{ Path = (Board-Path $since); Secs = $sec }
}
function Block { Step "Chặn MQTTS thẳng của $BoardIp trên VPS (tự gỡ sau 15 phút)"; [void](Ssh "iptables -C DOCKER-USER $rule 2>/dev/null || iptables -I DOCKER-USER 1 $rule; nohup sh -c 'sleep 900; iptables -D DOCKER-USER $rule' >/dev/null 2>&1 &") }
function Unblock { Step "Gỡ chặn $BoardIp"; [void](Ssh "while iptables -C DOCKER-USER $rule 2>/dev/null; do iptables -D DOCKER-USER $rule; done; true") }

$results = New-Object Collections.Generic.List[object]
function Result($name, $pass, $detail) { if ($DryRun) { $pass = 'CHƯA CHẠY (dry-run)'; $detail = '' }; $results.Add([pscustomobject]@{ KichBan = $name; KetQua = $pass; ChiTiet = $detail }); Step ("{0}: {1} — {2}" -f $name, $pass, $detail) }
function Reconnect { [void](Send '{"cmd":"dev.direct","On":true}' 8000) }   # đặt cho phép đường thẳng + cloudRestart (nối lại ngay)

try {
  if (-not $DryRun) {
    $sp = New-Object IO.Ports.SerialPort $Com, 115200; $sp.DtrEnable = $true; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 200; $sp.Open()
  }
  Load-Ips
  Step "HAProxy=$haIp tunnel=$tnIp; board scada-$Site-$Device; kịch bản $Scenario"
  $run = { param($n) $Scenario -eq 'all' -or $Scenario -eq $n }

  if (& $run 'baseline') {
    [void](Send '{"cmd":"net.set","Route":"w"}' 20000); $t = Vps-Now; Reconnect
    $r = Wait-Path 'direct' $t $WaitSec
    Result 'baseline (Wi-Fi → đường thẳng)' $(if ($r.Path -eq 'direct') { 'ĐẠT' } else { 'HỎNG' }) "đường=$($r.Path) sau $($r.Secs) s"
  }
  if (& $run 'dns') {
    [void](Send '{"cmd":"dev.dns","Fail":true}' 8000); $t = Vps-Now; Reconnect; [void](Send '{"cmd":"dev.dns","Fail":true}' 8000)
    $r = Wait-Path 'direct' $t $WaitSec
    Result 'dns (DNS hỏng → vẫn đường thẳng)' $(if ($r.Path -eq 'direct') { 'ĐẠT' } else { 'HỎNG' }) "đường=$($r.Path) sau $($r.Secs) s"
    [void](Send '{"cmd":"dev.dns","Fail":false}' 8000)
  }
  if (& $run 'direct-block') {
    Block; $t = Vps-Now; Reconnect
    $r = Wait-Path 'cloudflare' $t ([Math]::Max($WaitSec, 300))
    $hoan = $log.ToString() -match 'đường thẳng tới VPS hỏng 3 lần'
    Result 'direct-block (chặn thẳng → Cloudflare)' $(if ($r.Path -eq 'cloudflare') { 'ĐẠT' } else { 'HỎNG' }) "đường=$($r.Path) sau $($r.Secs) s; log hoãn 30 phút: $hoan"
    Unblock
  }
  if (& $run 'last-resort') {
    $hoan = $Scenario -eq 'all' -and ($log.ToString() -match 'đường thẳng tới VPS hỏng 3 lần')
    if ($Scenario -ne 'all') { Step 'Chạy riêng: cần đường thẳng ĐANG bị hoãn (làm direct-block trước, trong 30 phút).' }
    [void](Send '{"cmd":"dev.dns","Fail":true}' 8000); $t = Vps-Now; Reconnect; [void](Send '{"cmd":"dev.dns","Fail":true}' 8000)
    $r = Wait-Path 'direct' $t $WaitSec
    $okLog = $log.ToString() -match 'thử đường thẳng tới VPS dù đang hoãn'
    $kq = if ($r.Path -eq 'direct' -and $okLog) { 'ĐẠT' } elseif ($r.Path -eq 'direct') { 'KHÔNG KẾT LUẬN (nối thẳng nhưng không có dòng log "dù đang hoãn": đường thẳng chưa bị hoãn?)' } else { 'HỎNG' }
    Result 'last-resort (hoãn + Cloudflare hỏng → thử thẳng)' $kq "đường=$($r.Path) sau $($r.Secs) s; hoãn trước đó=$hoan; log=$okLog"
    [void](Send '{"cmd":"dev.dns","Fail":false}' 8000)
  }
} finally {
  Step 'Dọn: dev.dns tắt, dev.direct bật, gỡ luật chặn'
  try { [void](Send '{"cmd":"dev.dns","Fail":false}' 5000); [void](Send '{"cmd":"dev.direct","On":true}' 5000) } catch { }
  try { if ($needIp) { Unblock } } catch { Write-Host "CẢNH BÁO: chưa gỡ được luật chặn — chạy: ssh $Vps `"iptables -D DOCKER-USER $rule`"" }
  if ($sp -and $sp.IsOpen) { Pump; $sp.Close() }
  $f = Join-Path $env:TEMP ("board-path-test-{0}.log" -f (Get-Date).ToString('yyyyMMdd-HHmmss'))
  if ($log.Length) { ($log.ToString() -split "`r?`n" | Where-Object { $_ -match 'Cloud|DNS|đường|Đã nối' }) | Set-Content -Path $f -Encoding UTF8; Step "Log board (Cloud/DNS): $f" }
}
$results | Format-Table -AutoSize -Wrap | Out-String -Width 200 | Write-Host
if (-not $DryRun -and ($results | Where-Object { $_.KetQua -eq 'HỎNG' })) { exit 1 }
