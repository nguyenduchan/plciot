# Thử phục hồi cloud qua 4G: đặt đường chỉ 4G, chờ nối, rồi gây sự cố (khởi động lại modem / ...) và đo bao lâu gói giám sát chạy lại.
#   .\tools\board-4g-recover.ps1                      # sự cố = modem.run restart
#   .\tools\board-4g-recover.ps1 -Fault apply         # modem.run apply (ghi lại cấu hình chuẩn xuống modem)
#   .\tools\board-4g-recover.ps1 -Restore              # xong đặt lại đường dwg
# In mỗi 5 giây: trạng thái Cloud + số gói giám sát đã gửi; log serial (bỏ dòng NVS lặp) lưu ở %TEMP%\4g-recover.log
param([string]$Com = 'COM3', [ValidateSet('restart', 'apply', 'reset')][string]$Fault = 'restart', [int]$WatchSec = 360, [switch]$Restore)
. "$PSScriptRoot\board-lock-hold.ps1" -Owner loadtest-4g -Purpose 'thu phuc hoi cloud 4G' -TtlMin 120

$ErrorActionPreference = 'Stop'
$sp = New-Object IO.Ports.SerialPort $Com, 115200
$sp.DtrEnable = $true; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 200
$sp.Open()
$log = New-Object Text.StringBuilder
function Pump { try { [void]$log.Append($sp.ReadExisting()) } catch { } }
function Send([string]$c, [int]$waitMs = 15000) {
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
function State { $r = Send '{"cmd":"api","Method":"GET","Path":"/api/state"}' 8000; if ($r -and $r.Body) { $r.Body } else { $null } }
function Line($tag) { $s = State; if ($s) { '{0} {1,-8} cloud={2,-10} sent={3} gapLast={4} up={5}s' -f (Get-Date).ToString('HH:mm:ss'), $tag, $s.Cloud, $s.Diag.Tele.Sent, $s.Diag.Tele.GapLastMs, $s.Diag.UptimeSec } else { (Get-Date).ToString('HH:mm:ss') + " $tag  (khong doc duoc state)" } }
try {
  $r = Send '{"cmd":"net.set","Route":"g"}' 20000; 'net.set g: ' + ($r | ConvertTo-Json -Compress)
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) { Start-Sleep -Seconds 5; $s = State; if ($s -and $s.Cloud -eq 'Connected') { $ok = $true } }
  if (-not $ok) { 'Cloud khong len qua 4G trong 150 s - dung'; return }
  Start-Sleep -Seconds 20; Line 'truoc'
  $t0 = Get-Date; $r = Send ('{"cmd":"modem.run","Op":"' + $Fault + '"}') 20000; 'modem.run ' + $Fault + ': ' + ($r | ConvertTo-Json -Compress)
  $sent0 = (State).Diag.Tele.Sent; $recovered = $null; $prev = $sent0
  while (((Get-Date) - $t0).TotalSeconds -lt $WatchSec) {
    Start-Sleep -Seconds 5; $s = State
    if ($s) {
      $d = [int]((Get-Date) - $t0).TotalSeconds
      '{0,4}s cloud={1,-12} sent={2} (+{3})' -f $d, $s.Cloud, $s.Diag.Tele.Sent, ($s.Diag.Tele.Sent - $prev)
      if (-not $recovered -and $s.Cloud -eq 'Connected' -and ($s.Diag.Tele.Sent - $sent0) -ge 10) { $recovered = $d }
      $prev = $s.Diag.Tele.Sent } else { '{0,4}s (state khong doc duoc)' -f [int]((Get-Date) - $t0).TotalSeconds }
  }
  if ($recovered) { "HOI PHUC sau $recovered s" } else { "KHONG hoi phuc trong $WatchSec s" }
  if ($Restore) { $r = Send '{"cmd":"net.set","Route":"dwg"}' 20000; 'net.set dwg: ' + ($r | ConvertTo-Json -Compress) }
} finally {
  Pump
  ($log.ToString() -split "`n" | ? { $_ -and $_ -notmatch 'Preferences.cpp|^@@' }) | Set-Content -Path (Join-Path $env:TEMP '4g-recover.log') -Encoding utf8
  $sp.Close()
}
