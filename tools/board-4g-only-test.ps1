# Thu cai dat "CHI 4G" tren board Waveshare tu PC (USB COM + Wi-Fi cai dat), roi kiem tra board co len cloud bang 4G khong.
#   1. Mo COM, gui dev.boot (nhu nhan BOOT) -> board phat Wi-Fi cai dat PLCIOT-xxxx.
#   2. PC noi vao PLCIOT-xxxx, dang nhap trang /m, doc cai dat modem, PUT /api/m/modem Enabled=true Route="g" (giu APN/tai khoan dang co).
#   3. POST /api/m/finish -> board chay binh thuong.
#   4. PC noi lai Wi-Fi cu (luon chay, ke ca khi loi).
#   5. Doi board bao: "Cloud: duong noi ... -> 4G" va "Da noi cloud ... qua 4G" tren serial; in ket qua DAT / KHONG DAT.
# Log: tools\setup-probe-logs\4g-only-<gio>.log (PC + board xen ke). PC mat internet ~1-2 phut luc cai dat.
# Can firmware ban dev (co dev.boot / modem.status). Tham so: -Apn chi can khi board chua co APN.
param(
  [string]$Com = 'COM3',
  [string]$Apn = '',
  [int]$WaitCloudSec = 240,
  [int]$BootWaitSec = 45,
  [switch]$StayJoined,   # chi nhan BOOT + noi PC vao Wi-Fi cai dat roi DUNG (de mo http://192.168.4.1/m bang trinh duyet); chay lai voi -Restore de tra Wi-Fi
  [switch]$Restore,
  [string]$LogDir = (Join-Path $PSScriptRoot 'setup-probe-logs')
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = Join-Path $LogDir ("4g-only-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$global:serialAll = ''
$sp = $null; $apSsid = ''; $prevProfile = ''; $ifName = ''; $setupOk = $false
function L([string]$m) { $line = '{0} {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $m; Add-Content -Path $log -Value $line -Encoding UTF8; Write-Output $line }
function Pump {
  if ($null -eq $sp -or -not $sp.IsOpen) { return }
  $t = ''; try { $t = $sp.ReadExisting() } catch { }
  if ($t) {
    $global:serialAll += $t
    if ($global:serialAll.Length -gt 300000) { $global:serialAll = $global:serialAll.Substring($global:serialAll.Length - 150000) }
    foreach ($ln in ($t -split "`r?`n")) { if ($ln.Trim()) { Add-Content -Path $log -Value ('{0} [board] {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $ln.TrimEnd()) -Encoding UTF8 } }
  }
}
function WaitSerial([string]$rx, [int]$sec) {
  $end = (Get-Date).AddSeconds($sec)
  while ((Get-Date) -lt $end) { Pump; if ($global:serialAll -match $rx) { return $true }; Start-Sleep -Milliseconds 300 }
  return $false
}
function SerialSend([string]$json) {
  $b = [Text.Encoding]::UTF8.GetBytes($json + "`n")
  for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 40 }
}
function Http([string]$method, [string]$path, [string]$body, [string]$token) {
  $a = @{ Uri = "http://192.168.4.1$path"; Method = $method; UseBasicParsing = $true; TimeoutSec = 30 }
  if ($token) { $a.Headers = @{ Authorization = "Bearer $token" } }
  if ($body) { $a.Body = [Text.Encoding]::UTF8.GetBytes($body); $a.ContentType = 'application/json' }
  try { $r = Invoke-WebRequest @a; return @{ code = [int]$r.StatusCode; body = [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) } }
  catch {
    $resp = $_.Exception.Response
    if ($resp) { $sr = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8); return @{ code = [int]$resp.StatusCode; body = $sr.ReadToEnd() } }
    return @{ code = 0; body = $_.Exception.Message }
  }
}
function Short([string]$s, [int]$n = 500) { if ($null -eq $s) { return '' }; if ($s.Length -gt $n) { return $s.Substring(0, $n) + '...' }; return $s }

$stateFile = Join-Path $env:TEMP 'plciot-prev-wifi.txt'
if ($Restore) {
  $ad = Get-NetAdapter | Where-Object { $_.InterfaceDescription -match 'Wi-?Fi|Wireless|802\.11|WLAN' } | Select-Object -First 1
  $prev = (Get-Content $stateFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($prev) { netsh wlan set profileparameter name="$prev" connectionmode=auto | Out-Null; netsh wlan connect name="$prev" interface="$($ad.Name)" }
  Get-NetAdapter | Out-Null; Get-ChildItem Env:TEMP | Out-Null
  netsh wlan show profiles | Select-String 'PLCIOT-' | ForEach-Object { $n = ($_ -split ':')[1].Trim(); netsh wlan delete profile name="$n" | Out-Null }
  return
}
try {
  L "=== board-4g-only-test (log: $log) ==="
  $ad = Get-NetAdapter | Where-Object { $_.InterfaceDescription -match 'Wi-?Fi|Wireless|802\.11|WLAN' -and $_.Status -ne 'Not Present' } | Select-Object -First 1
  if (-not $ad) { L 'LOI: PC khong co card Wi-Fi.'; return }
  $ifName = $ad.Name
  $cur = netsh wlan show interfaces | Out-String
  if ($cur -match '(?m)^\s*Profile\s*:\s*(.+?)\s*$') { $prevProfile = $Matches[1] } elseif ($cur -match '(?m)^\s*SSID\s*:\s*(.+?)\s*$') { $prevProfile = $Matches[1] }
  L "Wi-Fi hien tai cua PC (se noi lai cuoi): '$prevProfile'"

  # --- 1. COM + dev.boot
  $sp = New-Object IO.Ports.SerialPort $Com, 115200, 'None', 8, 'One'
  $sp.DtrEnable = $true; $sp.RtsEnable = $false; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 100
  try { $sp.Open() } catch { L "LOI mo $Com : $($_.Exception.Message)"; return }
  Start-Sleep -Seconds 6; Pump
  if ($global:serialAll -match 'GPIO isr service already installed') {
    L "Board dang khoi dong lai - cho toi $BootWaitSec giay"
    [void](WaitSerial 'nh.n BOOT' $BootWaitSec); Start-Sleep -Seconds 3; Pump
  }
  SerialSend '{"cmd":"dev.boot","Ms":200}'; L 'Da gui dev.boot (nhan BOOT ao)'
  [void](WaitSerial 'PLCIOT-[0-9A-Fa-f]{4}' 10)
  if ($global:serialAll -match '(PLCIOT-[0-9A-Fa-f]{4})') { $apSsid = $Matches[1] }
  for ($k = 0; $k -lt 4 -and -not $apSsid; $k++) {
    netsh wlan show networks mode=bssid interface="$ifName" | Out-String | ForEach-Object { if ($_ -match '(PLCIOT-[0-9A-Fa-f]{4})') { $script:apSsid = $Matches[1] } }
    if (-not $apSsid) { Start-Sleep -Seconds 3 }
  }
  if (-not $apSsid) { L 'LOI: board khong phat Wi-Fi cai dat.'; return }
  L "Wi-Fi cai dat: $apSsid"

  # --- 2. Noi PC vao hotspot
  $xml = "<?xml version=`"1.0`"?><WLANProfile xmlns=`"http://www.microsoft.com/networking/WLAN/profile/v1`"><name>$apSsid</name><SSIDConfig><SSID><name>$apSsid</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>manual</connectionMode><MSM><security><authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption></security></MSM></WLANProfile>"
  $xf = Join-Path $env:TEMP "$apSsid.xml"; Set-Content -Path $xf -Value $xml -Encoding UTF8
  netsh wlan add profile filename="$xf" interface="$ifName" | Out-Null
  netsh wlan show networks mode=bssid interface="$ifName" | Out-Null; Start-Sleep -Seconds 3
  [void](netsh wlan connect name="$apSsid" ssid="$apSsid" interface="$ifName")
  $apIp = $null
  for ($i = 0; $i -lt 40; $i++) {
    Pump
    $ip = Get-NetIPAddress -InterfaceAlias $ifName -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -like '192.168.4.*' } | Select-Object -First 1
    if ($ip) { $apIp = $ip.IPAddress; break }
    Start-Sleep -Milliseconds 700
  }
  if (-not $apIp) { L 'LOI: PC khong nhan IP 192.168.4.x.'; return }
  L "PC da noi $apSsid (IP $apIp)"
  if ($StayJoined) { Set-Content $stateFile $prevProfile; if ($prevProfile) { netsh wlan set profileparameter name="$prevProfile" connectionmode=manual | Out-Null }; L 'StayJoined: mo http://192.168.4.1/m. Xong chay lai voi -Restore.'; $script:keep = $true; return }

  # --- 3. Dang nhap + doc modem + dat CHI 4G
  $r = Http 'POST' '/api/m/login' '{"Name":"4g-only-test"}' $null
  $tok = ''; try { $tok = ($r.body | ConvertFrom-Json).Token } catch { }
  if (-not $tok) { L ("LOI: khong lay duoc phien: {0} {1}" -f $r.code, (Short $r.body 200)); return }
  $r = Http 'GET' '/api/m/state' $null $tok
  $m = $null; try { $m = ($r.body | ConvertFrom-Json).Modem } catch { }
  if ($null -eq $m) { L ("LOI: khong doc duoc Modem tu /api/m/state: " + (Short $r.body 300)); return }
  L ("Modem hien tai: Enabled={0} Route='{1}' Apn='{2}' Baud={3}" -f $m.Enabled, $m.Route, $m.Apn, $m.Baud)
  $apn = if ($Apn) { $Apn } else { [string]$m.Apn }
  if (-not $apn) { L 'LOI: board chua co APN - chay lai voi -Apn v-internet (Viettel)'; return }
  $body = @{ Enabled = $true; Route = 'g'; Apn = $apn; User = [string]$m.User; Auth = [int]$m.Auth; Baud = [int]$m.Baud; CheckHours = [int]$m.CheckHours } | ConvertTo-Json -Compress
  $r = Http 'PUT' '/api/m/modem' $body $tok
  L ("PUT /api/m/modem Route=g -> {0} {1}" -f $r.code, (Short $r.body 300))
  if ($r.code -ne 200) { return }
  $r = Http 'GET' '/api/m/state' $null $tok
  try { $m2 = ($r.body | ConvertFrom-Json).Modem; L ("Sau khi luu: Enabled={0} Route='{1}'" -f $m2.Enabled, $m2.Route) } catch { }
  if ($m2 -and ($m2.Route -ne 'g' -or -not $m2.Enabled)) { L 'KHONG DAT: board khong luu Route=g / Enabled'; return }

  # --- 4. Chay binh thuong
  $r = Http 'POST' '/api/m/finish' '{}' $tok
  L ("POST /api/m/finish -> {0} {1}" -f $r.code, (Short $r.body 200))
  $setupOk = ($r.code -eq 200)
} catch {
  L ("NGOAI LE: " + $_.Exception.Message)
} finally {
  if ($script:keep) { try { if ($sp -and $sp.IsOpen) { $sp.Close() } } catch { } } else {
  # --- 5. Noi lai Wi-Fi cu cua PC
  Pump
  L 'Noi lai Wi-Fi cu cua PC...'
  if ($prevProfile) { [void](netsh wlan connect name="$prevProfile" interface="$ifName") }
  $net = $false
  for ($i = 0; $i -lt 40; $i++) { if (Test-Connection -ComputerName 1.1.1.1 -Count 1 -Quiet) { $net = $true; break }; Start-Sleep -Seconds 1 }
  L ("PC co lai internet: {0}" -f $net)
  if ($apSsid) { netsh wlan delete profile name="$apSsid" interface="$ifName" | Out-Null }

  # --- 6. Kiem tra: board len cloud bang 4G?
  if ($setupOk -and $sp -and $sp.IsOpen) {
    L "Cho board len cloud qua 4G (toi da $WaitCloudSec giay; modem cau hinh mat 1-3 phut)..."
    $via4g = WaitSerial 'Đã nối cloud.*qua 4G|Đã nối cloud THẲNG.*qua 4G' $WaitCloudSec
    Pump
    SerialSend '{"cmd":"modem.status"}'; Start-Sleep -Seconds 2; Pump
    $routeLine = ([regex]::Matches($global:serialAll, 'Cloud: đường nối[^\r\n]*') | Select-Object -Last 1).Value
    $wifiAfter = $global:serialAll -match 'Đã nối cloud wss://[^\r\n]*qua Wi-Fi/dây' -and $global:serialAll.LastIndexOf('qua Wi-Fi/dây') -gt $global:serialAll.LastIndexOf('qua 4G')
    L ("Dong doi duong cuoi: {0}" -f $routeLine)
    if ($via4g -and -not $wifiAfter) { L 'KET QUA: DAT - board len cloud bang 4G. Webapp phai hien "4G" (bam F5 neu van cu).' }
    elseif ($via4g) { L 'KET QUA: KHONG DAT - board len 4G roi quay lai Wi-Fi (4G hong, tu lui duong).' }
    else { L 'KET QUA: KHONG DAT - board chua len cloud bang 4G. Xem dong "Cloud:" / "Modem:" trong log de biet vi sao.' }
  }
  try { if ($sp -and $sp.IsOpen) { $sp.Close() } } catch { }
  L "=== xong. Log: $log ==="
}
}
