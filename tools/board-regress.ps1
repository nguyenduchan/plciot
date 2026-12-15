# Bai hoi quy co dinh tren board that (cau hinh toi da da chot): chay sau MOI lan sua firmware.
#   Wi-Fi/day : bac 6 (44 nhom, 88 field)  + script Berry 8DI/8DO + OTA + -Peak
#   4G        : bac 3 (22 nhom, 44 field)  + script + OTA
# Dieu kien dat: health sach, doc du nhom, tai < 80 %, goi giam sat >= 0.95/s (tre <= 1 lan), dieu khien <= 1500 ms, OTA SHA khop.
# Can: mo phong Modbus (PlciotModbusSim) dang chay, board nap xong firmware, COM3 ranh. Dung: .\tools\board-regress.ps1 [-Skip4G] [-NoPeak]
param([string]$SimHost = '192.168.1.7', [switch]$Skip4G, [switch]$NoPeak, [int]$PeakSec = 300)
$ramp = Join-Path $PSScriptRoot 'board-load-ramp.ps1'
$fail = @()
$peak = if ($NoPeak) { @() } else { @('-Peak', '-PeakSec', $PeakSec) }
Write-Host '== Wi-Fi/day: bac 6 + script + OTA' -ForegroundColor Cyan
$o = & powershell -ExecutionPolicy Bypass -File $ramp -SimHost $SimHost -WithScript -WithOta -From 6 -Only @peak 2>&1 | Tee-Object -Variable w
$w | Out-Host; if (-not ($w -match 'Bac cao nhat DAT: 6')) { $fail += 'wifi' }
if (-not $Skip4G) {
  Write-Host '== 4G: bac 3 + script + OTA' -ForegroundColor Cyan
  $g = & powershell -ExecutionPolicy Bypass -File $ramp -SimHost $SimHost -Route4G -WithScript -WithOta -From 3 -Only 2>&1 | Tee-Object -Variable g2
  $g2 | Out-Host; if (-not ($g2 -match 'Bac cao nhat DAT: 3')) { $fail += '4g' }
}
if ($fail) { Write-Host ('HOI QUY KHONG DAT: ' + ($fail -join ', ')) -ForegroundColor Red; exit 1 }
Write-Host 'HOI QUY DAT' -ForegroundColor Green
