# Thu trang cai dat dien thoai cua board Waveshare tu PC nay (khong can dien thoai).
#   1. Ghi Wi-Fi hien tai cua PC.
#   2. Mo COM (USB-C): board khoi dong lai, gui dev.boot (nhu nhan BOOT) -> board phat Wi-Fi cai dat PLCIOT-xxxx; ghi log serial cua board.
#   3. Noi PC vao PLCIOT-xxxx, goi tung API cua trang /m: trang, dang nhap, quet Wi-Fi, doc Wi-Fi, NOI WI-FI (-Ssid / -Pass).
#   4. Luon NOI LAI Wi-Fi cu cua PC (khoi finally) va ghi ket qua.
# Log: tools\setup-probe-logs\probe-<gio>.log (PC + board xen ke, co gio). Khong co -Pass thi buoc noi Wi-Fi dung mat khau SAI co chu dich
# (kiem duong loi: board bao gi, hotspot cai dat co bi ngat khi board thu noi khong).
# PC mat internet trong luc chay (~2-3 phut).
param(
  [string]$Ssid = 'Thanh Thao',
  [string]$Pass = '',
  [string]$Com = 'COM3',
  [string]$LogDir = (Join-Path $PSScriptRoot 'setup-probe-logs'),
  [int]$BootWaitSec = 45
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $LogDir ("probe-$stamp.log")
$global:serialAll = ''
$sp = $null; $apSsid = ''; $prevProfile = ''; $ifName = ''; $apJoined = $false
function L([string]$m) { $line = '{0} {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $m; Add-Content -Path $log -Value $line -Encoding UTF8; Write-Output $line }
function Pump {
  if ($null -eq $sp -or -not $sp.IsOpen) { return }
  $t = ''
  try { $t = $sp.ReadExisting() } catch { }
  if ($t) {
    $global:serialAll += $t
    if ($global:serialAll.Length -gt 200000) { $global:serialAll = $global:serialAll.Substring($global:serialAll.Length - 100000) }
    foreach ($ln in ($t -split "`r?`n")) { if ($ln.Trim()) { Add-Content -Path $log -Value ('{0} [board] {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $ln.TrimEnd()) -Encoding UTF8 } }
  }
}
function WaitSerial([string]$rx, [int]$sec) {
  $end = (Get-Date).AddSeconds($sec)
  while ((Get-Date) -lt $end) { Pump; if ($global:serialAll -match $rx) { return $true }; Start-Sleep -Milliseconds 200 }
  return $false
}
function SerialSend([string]$json) {
  $b = [Text.Encoding]::UTF8.GetBytes($json + "`n")
  for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 40 }
}
function Http([string]$method, [string]$path, [string]$body, [string]$token) {
  $args2 = @{ Uri = "http://192.168.4.1$path"; Method = $method; UseBasicParsing = $true; TimeoutSec = 30 }
  if ($token) { $args2.Headers = @{ Authorization = "Bearer $token" } }
  if ($body) { $args2.Body = [Text.Encoding]::UTF8.GetBytes($body); $args2.ContentType = 'application/json' }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $r = Invoke-WebRequest @args2
    $txt = [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray())
    return @{ code = [int]$r.StatusCode; body = $txt; ms = $sw.ElapsedMilliseconds }
  } catch {
    $resp = $_.Exception.Response
    if ($resp) { $sr = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8); return @{ code = [int]$resp.StatusCode; body = $sr.ReadToEnd(); ms = $sw.ElapsedMilliseconds } }
    return @{ code = 0; body = $_.Exception.Message; ms = $sw.ElapsedMilliseconds }
  }
}
function Short([string]$s, [int]$n = 600) { if ($null -eq $s) { return '' }; if ($s.Length -gt $n) { return $s.Substring(0, $n) + '...' }; return $s }

try {
  L "=== board-setup-probe bat dau (log: $log) ==="
  # --- 1. Wi-Fi hien tai cua PC
  $ad = Get-NetAdapter | Where-Object { $_.InterfaceDescription -match 'Wi-?Fi|Wireless|802\.11|WLAN' -and $_.Status -ne 'Not Present' } | Select-Object -First 1
  if (-not $ad) { L 'LOI: PC khong co card Wi-Fi - khong the noi vao hotspot cua board. Dung.'; return }
  $ifName = $ad.Name
  $cur = netsh wlan show interfaces | Out-String
  if ($cur -match '(?m)^\s*Profile\s*:\s*(.+?)\s*$') { $prevProfile = $Matches[1] }
  elseif ($cur -match '(?m)^\s*SSID\s*:\s*(.+?)\s*$') { $prevProfile = $Matches[1] }
  L "Card Wi-Fi: $ifName | Wi-Fi hien tai (se noi lai cuoi): '$prevProfile'"
  if (-not $prevProfile) { L 'CANH BAO: PC khong noi Wi-Fi nao luc dau (dang di bang day?) - se khong tu noi lai Wi-Fi.' }

  # --- 2. Mo COM + dev.boot
  $sp = New-Object IO.Ports.SerialPort $Com, 115200, 'None', 8, 'One'
  $sp.DtrEnable = $true; $sp.RtsEnable = $false; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 100
  try { $sp.Open() } catch { L "LOI mo $Com : $($_.Exception.Message) (cong dang bi chuong trinh khac giu?)"; return }
  L "Da mo $Com (co board khoi dong lai khong se biet sau 6 giay)"
  Start-Sleep -Seconds 6; Pump
  if ($global:serialAll -match 'GPIO isr service already installed') {
    L "Board DANG khoi dong lai - cho toi $BootWaitSec giay"
    $booted = WaitSerial 'nh.n BOOT' $BootWaitSec; L ("Board khoi dong xong: " + $booted); Start-Sleep -Seconds 3; Pump
  } else { L 'Board dang chay san (khong khoi dong lai)' }
  SerialSend '{"cmd":"dev.boot","Ms":200}'
  L 'Da gui dev.boot (nhan BOOT ao)'
  $got = WaitSerial 'PLCIOT-[0-9A-Fa-f]{4}' 8
  if ($global:serialAll -match '(PLCIOT-[0-9A-Fa-f]{4})') { $apSsid = $Matches[1] }
  if (-not $apSsid) {   # hotspot da bat san tu truoc (khong in lai dong log) -> tim bang cach quet Wi-Fi cua PC
    for ($k = 0; $k -lt 4 -and -not $apSsid; $k++) {
      netsh wlan show networks mode=bssid interface="$ifName" | Out-String | ForEach-Object { if ($_ -match '(PLCIOT-[0-9A-Fa-f]{4})') { $script:apSsid = $Matches[1] } }
      if (-not $apSsid) { Start-Sleep -Seconds 3 }
    }
  }
  L "Wi-Fi cai dat cua board: '$apSsid' (thay trong log serial: $got)"
  if (-not $apSsid) { L 'LOI: board khong phat Wi-Fi cai dat. Dung.'; return }

  # --- 3. Noi PC vao hotspot cua board
  $xml = "<?xml version=`"1.0`"?><WLANProfile xmlns=`"http://www.microsoft.com/networking/WLAN/profile/v1`"><name>$apSsid</name><SSIDConfig><SSID><name>$apSsid</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>manual</connectionMode><MSM><security><authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption></security></MSM></WLANProfile>"
  $xf = Join-Path $env:TEMP "$apSsid.xml"; Set-Content -Path $xf -Value $xml -Encoding UTF8
  netsh wlan add profile filename="$xf" interface="$ifName" | Out-Null
  netsh wlan show networks mode=bssid interface="$ifName" | Out-Null; Start-Sleep -Seconds 3
  L (netsh wlan connect name="$apSsid" ssid="$apSsid" interface="$ifName" | Out-String).Trim()
  $apIp = $null
  for ($i = 0; $i -lt 40; $i++) {
    Pump
    $ip = Get-NetIPAddress -InterfaceAlias $ifName -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -like '192.168.4.*' } | Select-Object -First 1
    if ($ip) { $apIp = $ip.IPAddress; break }
    Start-Sleep -Milliseconds 700
  }
  if (-not $apIp) { L 'LOI: PC khong nhan duoc IP 192.168.4.x tu board (Wi-Fi cai dat khong ket noi duoc).'; return }
  $apJoined = $true
  L "PC da noi $apSsid, IP $apIp"
  $p = Test-Connection -ComputerName 192.168.4.1 -Count 2 -Quiet; L "ping 192.168.4.1: $p"

  # --- 4. Goi API trang cai dat
  $r = Http 'GET' '/m' $null $null
  $new = $r.body -match 'wifiPick'; $hasLogin = $r.body -match 'doLogin'
  L ("GET /m -> {0} {1}B {2}ms | co wifiPick={3} co doLogin={4}" -f $r.code, $r.body.Length, $r.ms, $new, $hasLogin)
  $r = Http 'POST' '/api/m/login' '{"Name":"probe-pc"}' $null
  L ("POST /api/m/login -> {0} {1}ms {2}" -f $r.code, $r.ms, (Short $r.body 200))
  $tok = ''; try { $tok = ($r.body | ConvertFrom-Json).Token } catch { }
  if (-not $tok) { L 'LOI: khong lay duoc phien (cua so BOOT da dong?). Dung.'; return }
  Pump
  $r = Http 'GET' '/api/m/state' $null $tok
  L ("GET /api/m/state -> {0} {1}ms {2}" -f $r.code, $r.ms, (Short $r.body 400))
  $r = Http 'GET' '/api/m/wifi' $null $tok
  L ("GET /api/m/wifi -> {0} {1}ms {2}" -f $r.code, $r.ms, (Short $r.body 300))
  $r = Http 'GET' '/api/m/wifi/scan' $null $tok
  L ("GET /api/m/wifi/scan -> {0} {1}ms" -f $r.code, $r.ms)
  $target = $Ssid
  try {
    $list = $r.body | ConvertFrom-Json
    L ("  Thay {0} mang: {1}" -f @($list).Count, ((@($list) | ForEach-Object { '{0} ({1} dBm,{2})' -f $_.Ssid, $_.Rssi, $(if ($_.Open) { 'mo' } else { 'khoa' }) }) -join ' | '))
    $hit = @($list) | Where-Object { $_.Ssid -eq $Ssid } | Select-Object -First 1
    if (-not $hit) { $hit = @($list) | Where-Object { $_.Ssid -like 'Thanh*' } | Select-Object -First 1; if ($hit) { $target = $hit.Ssid; L ("  Ten '{0}' khong khop chinh xac, dung ten quet duoc: '{1}' (ma: {2})" -f $Ssid, $target, (($target.ToCharArray() | ForEach-Object { [int]$_ }) -join ',')) } }
    else { L ("  Tim thay '{0}' (ma ky tu: {1})" -f $target, (($target.ToCharArray() | ForEach-Object { [int]$_ }) -join ',')) }
  } catch { L ("  Khong doc duoc danh sach quet: " + $_.Exception.Message) }

  $usePass = $Pass; $neg = $false
  if (-not $usePass) { $usePass = 'probe-wrong-pass-1'; $neg = $true }
  L ("PUT /api/m/wifi Ssid='{0}' ({1}) - cho toi ~15 giay..." -f $target, $(if ($neg) { 'mat khau SAI co chu dich' } else { 'mat khau do ban cung cap' }))
  $body = (@{ Ssid = $target; Password = $usePass } | ConvertTo-Json -Compress)
  $r = Http 'PUT' '/api/m/wifi' $body $tok
  L ("PUT /api/m/wifi -> {0} {1}ms {2}" -f $r.code, $r.ms, (Short $r.body 400))
  Pump
  Start-Sleep -Seconds 2
  $p = Test-Connection -ComputerName 192.168.4.1 -Count 2 -Quiet
  $st = (netsh wlan show interfaces | Out-String)
  L ("Sau khi noi: ping 192.168.4.1 = {0}; PC van noi hotspot cai dat: {1}" -f $p, ($st -match [regex]::Escape($apSsid)))
  $r = Http 'GET' '/api/m/wifi' $null $tok
  L ("GET /api/m/wifi (sau) -> {0} {1}ms {2}" -f $r.code, $r.ms, (Short $r.body 300))
  Start-Sleep -Seconds 3; Pump
} catch {
  L ("NGOAI LE: " + $_.Exception.Message)
} finally {
  # --- 5. Luon noi lai Wi-Fi cu cua PC
  try { Pump; if ($sp -and $sp.IsOpen) { $sp.Close() } } catch { }
  L 'Noi lai Wi-Fi cu cua PC...'
  if ($prevProfile) { L (netsh wlan connect name="$prevProfile" interface="$ifName" | Out-String).Trim() }
  $net = $false
  for ($i = 0; $i -lt 40; $i++) { if (Test-Connection -ComputerName 1.1.1.1 -Count 1 -Quiet) { $net = $true; break }; Start-Sleep -Seconds 1 }
  L ("PC co lai internet: {0}" -f $net)
  if ($apSsid) { netsh wlan delete profile name="$apSsid" interface="$ifName" | Out-Null }
  L "=== xong. Log: $log ==="
}
