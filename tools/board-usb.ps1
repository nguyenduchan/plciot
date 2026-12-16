# Gui mot hoac nhieu lenh JSON qua USB COM toi board, in cac dong tra loi "@@{...}".
#   .\tools\board-usb.ps1 '{"cmd":"info"}' '{"cmd":"api","Method":"GET","Path":"/api/state"}'
#   .\tools\board-usb.ps1 -File cfg.json     (moi dong mot lenh)
param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Cmd = @(), [string]$File = '', [string]$Com = 'COM3', [int]$WaitSec = 20)
$ErrorActionPreference = 'Stop'
# Khoa board dung chung (tools\board-lock.ps1): phien dang giu khoa (nap FW / thu tai) dat $env:PLCIOT_BOARD_OWNER = <Owner cua no> de dung lai khoa; khong dat thi lay khoa ngan roi tra.
$lockScript = Join-Path $PSScriptRoot 'board-lock.ps1'
$lockOwner = if ($env:PLCIOT_BOARD_OWNER) { $env:PLCIOT_BOARD_OWNER } else { "usb:$PID" }
& $lockScript -Acquire -Owner $lockOwner -Purpose usb -TtlMin 10 -WaitMin 15 -Com $Com
if ($LASTEXITCODE -ne 0) { throw 'Board dang bi phien khac giu (tools\board-lock.ps1 -Status) - khong mo COM.' }
$ownLock = -not $env:PLCIOT_BOARD_OWNER
$sp = New-Object IO.Ports.SerialPort $Com, 115200
$sp.DtrEnable = $true; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 200
try { $sp.Open() } catch { if ($ownLock) { & $lockScript -Release -Owner $lockOwner -Com $Com | Out-Null }; throw }
try {
  Start-Sleep -Milliseconds 300; $null = $sp.ReadExisting()
  foreach ($c in $Cmd) {
    $b = [Text.Encoding]::UTF8.GetBytes($c + "`n")
    for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 30 }
    $end = (Get-Date).AddSeconds($WaitSec); $buf = ''; $m = $null
    while ((Get-Date) -lt $end) {
      try { $buf += $sp.ReadExisting() } catch { }
      $m = [regex]::Match($buf, '@@(\{.*\})\s*\r?\n')
      if ($m.Success) { Write-Output $m.Groups[1].Value; break }
      Start-Sleep -Milliseconds 100
    }
    if (-not ($m -and $m.Success)) { Write-Output '{"Ok":false,"Err":"no_reply"}' }
  }
} finally { $sp.Close(); if ($ownLock) { & $lockScript -Release -Owner $lockOwner -Com $Com | Out-Null } }
