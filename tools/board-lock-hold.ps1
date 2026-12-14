# Dot-source ở ĐẦU script dùng COM3:   . "$PSScriptRoot\board-lock-hold.ps1" -Owner loadtest-ramp -Purpose 'thang tai' [-TtlMin 120] [-WaitMin 2]
# Xin khoá board (tools/board-lock.ps1); board đang bị phiên khác giữ → in ai giữ rồi THOÁT, không đụng COM3 / firmware.
# Khoá tự trả khi script thoát (sự kiện PowerShell.Exiting); script chết đột ngột thì khoá hết hạn theo TtlMin.
param([Parameter(Mandatory)][string]$Owner, [string]$Purpose = 'usb', [int]$TtlMin = 120, [int]$WaitMin = 2, [string]$Com = 'COM3')
$bl = Join-Path $PSScriptRoot 'board-lock.ps1'
if (Test-Path $bl) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $bl -Acquire -Owner $Owner -Purpose $Purpose -TtlMin $TtlMin -WaitMin $WaitMin -Com $Com | Out-Host
  if ($LASTEXITCODE -ne 0) { Write-Host "[board-lock] Board dang duoc phien khac dung - script nay dung, khong dung vao COM3."; exit 2 }
  $script:BoardLockRelease = "& powershell -NoProfile -ExecutionPolicy Bypass -File `"$bl`" -Release -Owner $Owner -Com $Com | Out-Null"
  Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action ([scriptblock]::Create($script:BoardLockRelease)) | Out-Null
}
