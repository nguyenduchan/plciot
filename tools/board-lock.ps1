# Khoa dung chung cho board Waveshare (COM + board + nap firmware): nhieu phien/Task cung may KHONG duoc cung luc nap firmware,
# chay thang tai, hay mo COM. Moi viec dung COM3 phai lay khoa truoc, tra khoa sau (docs/BOARD-LOCK.md).
#   .\tools\board-lock.ps1 -Status
#   .\tools\board-lock.ps1 -Acquire -Owner loadtest -Purpose loadtest -TtlMin 120 [-WaitMin 30] [-Fw mcu-0.7.27-dev]
#   .\tools\board-lock.ps1 -Renew   -Owner loadtest -TtlMin 120
#   .\tools\board-lock.ps1 -Release -Owner loadtest        (-Force: go khoa cua phien khac, chi khi chac no da chet)
# Ma thoat: 0 = ok, 2 = board dang bi phien khac giu (in ra ai giu, de lam gi, het han luc nao).
# Khoa het han theo TTL (mac dinh 60 phut) nen phien chet khong giu mai; chu khoa cung Owner thi Acquire = gia han.
param(
  [switch]$Acquire, [switch]$Release, [switch]$Renew, [switch]$Status, [switch]$Force,
  [string]$Com = 'COM3', [string]$Owner = '', [string]$Purpose = '', [string]$Fw = '',
  [int]$TtlMin = 60, [int]$WaitMin = 0
)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'plciot-board-lock'
New-Item -ItemType Directory -Force $dir | Out-Null
$file = Join-Path $dir "board-$Com.json"

function Read-Lock {
  if (-not [IO.File]::Exists($file)) { return $null }
  try { $o = [IO.File]::ReadAllText($file) | ConvertFrom-Json; $o.Since = ([DateTime]$o.Since).ToUniversalTime(); $o.Expires = ([DateTime]$o.Expires).ToUniversalTime(); return $o } catch { return $null }   # ConvertFrom-Json doi chuoi ISO thanh gio local: dua ve UTC
}
function Show-Lock($l) {
  if (-not $l) { Write-Host "${Com}: RANH (khong ai giu khoa)"; return }
  $left = [Math]::Round(([DateTime]$l.Expires - [DateTime]::UtcNow).TotalMinutes, 1)
  Write-Host ("{0}: DANG GIU boi '{1}' - {2}{3} - tu {4:HH:mm:ss}Z, het han sau {5} phut" -f $Com, $l.Owner, $l.Purpose, $(if ($l.Fw) { " ($($l.Fw))" } else { '' }), [DateTime]$l.Since, $left)
}
function Try-Take {
  $now = [DateTime]::UtcNow
  $obj = [ordered]@{ Owner = $Owner; Purpose = $Purpose; Fw = $Fw; Pid = $PID; Since = $now.ToString('o'); Expires = $now.AddMinutes($TtlMin).ToString('o') }
  $json = $obj | ConvertTo-Json
  $cur = Read-Lock
  if ($cur) {
    $expired = ([DateTime]$cur.Expires) -le $now
    if ($cur.Owner -eq $Owner) { $obj.Since = ([DateTime]$cur.Since).ToString("o"); [IO.File]::WriteAllText($file, ($obj | ConvertTo-Json)); return $true }   # cung chu: gia han
    if (-not $expired) { return $false }
    Write-Host "Khoa cu cua '$($cur.Owner)' da het han - tiep quan."
    Remove-Item -Force $file -ErrorAction SilentlyContinue
  }
  try {
    $fs = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)   # nguyen tu: hai phien cung lay thi mot ben that bai
    try { $b = [Text.Encoding]::UTF8.GetBytes($json); $fs.Write($b, 0, $b.Length) } finally { $fs.Close() }
    return $true
  } catch { return $false }
}

if ($Status -or (-not ($Acquire -or $Release -or $Renew))) { Show-Lock (Read-Lock); exit 0 }
if (-not $Owner) { Write-Error 'Can -Owner (ten phien / viec, vd. loadtest, flash:<ten>)'; exit 1 }

if ($Release) {
  $cur = Read-Lock
  if (-not $cur) { Write-Host "${Com}: da ranh"; exit 0 }
  if ($cur.Owner -ne $Owner -and -not $Force) { Show-Lock $cur; Write-Host "Khong phai khoa cua '$Owner' - khong go (dung -Force neu phien do da chet)."; exit 2 }
  Remove-Item -Force $file; Write-Host "${Com}: da tra khoa ($($cur.Owner))"; exit 0
}
if ($Renew) {
  $cur = Read-Lock
  if (-not $cur -or $cur.Owner -ne $Owner) { Show-Lock $cur; Write-Host "Khong giu khoa de gia han."; exit 2 }
  $cur.Since = ([DateTime]$cur.Since).ToString("o"); $cur.Expires = [DateTime]::UtcNow.AddMinutes($TtlMin).ToString("o"); [IO.File]::WriteAllText($file, ($cur | ConvertTo-Json)); Write-Host "${Com}: da gia han $TtlMin phut"; exit 0
}
# -Acquire
if (-not $Purpose) { $Purpose = 'usb' }
$deadline = [DateTime]::UtcNow.AddMinutes($WaitMin)
$told = $false
while ($true) {
  if (Try-Take) { Write-Host "${Com}: '$Owner' da lay khoa ($Purpose, $TtlMin phut)"; exit 0 }
  if ([DateTime]::UtcNow -ge $deadline) { Show-Lock (Read-Lock); Write-Host "Board dang ban - khong nap/chay duoc luc nay. Cho phien kia xong (hoac dat -WaitMin de cho)."; exit 2 }
  if (-not $told) { Show-Lock (Read-Lock); Write-Host "Dang cho toi $WaitMin phut..."; $told = $true }
  Start-Sleep -Seconds 5
}
