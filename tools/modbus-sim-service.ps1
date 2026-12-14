# Bo gia lap Modbus TCP / RS485-Ethernet CHAY THUONG TRUC tren PC nay (tool: tools/modbus_tcp_load_sim.py), de thu tu PC khac toi Waveshare.
#   .\tools\modbus-sim-service.ps1 -Install     # dang ky tac vu "PlciotModbusSim" (tu chay khi dang nhap Windows, tu chay lai khi chet) va chay ngay
#   .\tools\modbus-sim-service.ps1 -Status      # dang chay chua, cong nao dang mo, dia chi IP de nhap vao cau hinh board
#   .\tools\modbus-sim-service.ps1 -Uninstall   # dung + go tac vu
# Moi cong TCP = mot "may" (module RS485-Ethernet hoac thiet bi Modbus TCP) voi 10000 thanh ghi moi unit (doc duoc 0..9999, ghi duoc tu 90).
param([switch]$Install, [switch]$Uninstall, [switch]$Status)
$ErrorActionPreference = 'Stop'
$task = 'PlciotModbusSim'
$py = (Get-Command python).Source
$script = Join-Path $PSScriptRoot 'modbus_tcp_load_sim.py'
$specs = '502:rtu:9600:16', '503:rtu:19200:12', '504:rtu:9600:8', '510:tcp:3:1', '511:tcp:4:1', '512:tcp:3:1', '513:tcp:5:1', '520:tcp:3:32:8'
$ports = $specs | % { [int]($_ -split ':')[0] }

function Stop-Sim { Get-CimInstance Win32_Process -Filter "Name='python.exe'" | ? { $_.CommandLine -match 'modbus_tcp_load_sim' } | % { Stop-Process -Id $_.ProcessId -Force } }

if ($Uninstall) {
  try { Stop-ScheduledTask -TaskName $task -ErrorAction Stop } catch { }
  Stop-Sim
  try { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop; 'Da go tac vu.' } catch { 'Khong co tac vu.' }
  return
}
if ($Install) {
  $arg = '-NoProfile -WindowStyle Hidden -Command "$env:PYTHONIOENCODING=''utf-8''; & ''' + $py + ''' ''' + $script + ''' --regs 10000 ' + (($specs | % { "--spec $_" }) -join ' ') + ' *> ''' + (Join-Path $env:TEMP 'plciot-modbus-sim.log') + '''"'
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg -WorkingDirectory (Split-Path $PSScriptRoot)
  $trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $task -Action $act -Trigger $trg -Settings $set -Description 'Bo gia lap Modbus TCP cho thu tai Waveshare gateway' -Force | Out-Null
  try { Stop-ScheduledTask -TaskName $task -ErrorAction Stop } catch { }
  Stop-Sim; Start-Sleep -Seconds 1
  Start-ScheduledTask -TaskName $task
  Start-Sleep -Seconds 4
  $Status = $true
}
if ($Status) {
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  'Tac vu: ' + $(if ($t) { $t.State } else { 'chua dang ky (chay -Install)' })
  $open = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ? { $ports -contains $_.LocalPort } | % LocalPort | Sort-Object -Unique
  'Cong dang mo: ' + ($open -join ', ') + $(if (@($open).Count -lt $ports.Count) { '   (thieu: ' + (($ports | ? { $open -notcontains $_ }) -join ', ') + ')' } else { '' })
  'Nhap vao cau hinh board (Params.host) mot trong cac dia chi:'
  Get-NetIPAddress -AddressFamily IPv4 | ? { $_.IPAddress -notmatch '^(127|169\.254)\.' -and $_.InterfaceAlias -notmatch 'Loopback' } | % { '  ' + $_.IPAddress + '   (' + $_.InterfaceAlias + ')' }
  'Nhat ky: ' + (Join-Path $env:TEMP 'plciot-modbus-sim.log')
}
