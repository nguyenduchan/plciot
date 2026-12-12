#Requires -Version 5.1
<#
.SYNOPSIS
  Trạm xưởng: cấp chứng chỉ xuất xưởng cho board Waveshare đang cắm USB (docs/FACTORY-CERT.md).

  Đọc khoá công khai của board -> VPS ký bằng /root/.plciot/factory-sign.pem (PC không giữ khoá) và ghi sổ -> ghi chứng chỉ xuống board.
  Board phải đang chạy firmware từ mcu-0.7.0. Chạy lại cho cùng board thì cấp lại (ghi đè).

.EXAMPLE
  .\cloud\scripts\factory-provision.ps1 -Batch 2026-12 -Rev 1
  .\cloud\scripts\factory-provision.ps1 -Port COM3 -Batch 2026-12 -Flash gateway-mcu -Env waveshare-dev
#>
param(
  [string]$Port = '',
  [string]$Batch = (Get-Date -Format 'yyyy-MM'),
  [string]$Rev = '1',
  [string]$Model = 'ws-s3-8di8do',
  [string]$VpsHost = 'plciot-vps',
  [string]$Flash = '',                        # thư mục dự án firmware: nạp trước khi cấp chứng chỉ
  [string]$Env = 'waveshare-s3-eth-8di-8do'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

if (-not $Port) {
  $found = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.DeviceID -match 'VID_303A' -and $_.Name -match '\((COM\d+)\)' } | ForEach-Object { $null = $_.Name -match '\((COM\d+)\)'; $Matches[1] })
  if ($found.Count -ne 1) { throw "Cần đúng một board ESP32-S3 cắm USB (thấy $($found.Count)) - chỉ rõ bằng -Port COMx" }
  $Port = $found[0]
}

if ($Flash) {
  $env:PLATFORMIO_CORE_DIR = 'C:\pio'; $env:PLATFORMIO_OFFLINE = '1'; $env:PYTHONIOENCODING = 'utf-8'; $env:PYTHONUTF8 = '1'
  Remove-Item Env:MSYSTEM -ErrorAction SilentlyContinue
  cmd /c "C:\pio\penv\Scripts\pio.exe run -d $Flash -e $Env -t upload --upload-port $Port 2>&1" | Select-Object -Last 5
  if ($LASTEXITCODE) { throw 'Nạp firmware lỗi' }
  Start-Sleep -Seconds 8
}

function Invoke-Board([hashtable]$Command, [int]$WaitSec = 15) {
  $sp = New-Object System.IO.Ports.SerialPort $Port, 115200
  $sp.DtrEnable = $true; $sp.RtsEnable = $false; $sp.ReadTimeout = 500; $sp.Encoding = [Text.Encoding]::UTF8
  $sp.Open()
  try {
    Start-Sleep -Milliseconds 800
    $null = $sp.ReadExisting()
    $line = (ConvertTo-Json -Compress -Depth 5 $Command) + "`n"
    for ($i = 0; $i -lt $line.Length; $i += 48) {   # bộ đệm nhận của board nhỏ: gửi từng mẩu
      $sp.Write($line.Substring($i, [Math]::Min(48, $line.Length - $i))); Start-Sleep -Milliseconds 30
    }
    $buf = ''; $end = (Get-Date).AddSeconds($WaitSec)
    while ((Get-Date) -lt $end) {
      Start-Sleep -Milliseconds 200
      $buf += $sp.ReadExisting()
      $m = [regex]::Match($buf, '@@(\{.*\})\r?\n')
      if ($m.Success) { return ($m.Groups[1].Value | ConvertFrom-Json) }
    }
    throw "Board không trả lời lệnh $($Command.cmd) (firmware cũ hơn mcu-0.7.0?)"
  } finally { $sp.Close() }
}

$nonce = [guid]::NewGuid().ToString('N')
$info = $null
foreach ($try in 1..4) {   # board vừa nạp / vừa cắm còn đang khởi động thì chưa đọc cổng USB
  try { $info = Invoke-Board @{ cmd = 'factory.info'; Nonce = $nonce }; break } catch { if ($try -eq 4) { throw } ; Start-Sleep -Seconds 5 }
}
if (-not $info.Ok) { throw "factory.info: $($info.Err)" }
Write-Host "Board $($info.Hw) · MAC $($info.Mac) · $($info.Version)$(if ($info.HasCert) { ' · đã có chứng chỉ (cấp lại)' })"

$request = ConvertTo-Json -Compress @{ Nonce = $nonce; PubKey = $info.PubKey; Sig = $info.Sig; Hw = $info.Hw; Mac = $info.Mac; Model = $Model; Rev = $Rev; Batch = $Batch }
$id = [guid]::NewGuid().ToString('N').Substring(0, 12)
$tmp = "/tmp/fcert-$id"
$utf8 = New-Object Text.UTF8Encoding $false
$localInfo = Join-Path ([IO.Path]::GetTempPath()) "fcert-$id.json"
$localSh = Join-Path ([IO.Path]::GetTempPath()) "fcert-$id.sh"
$localOut = Join-Path ([IO.Path]::GetTempPath()) "fcert-$id.out.json"
$remote = @"
set -e
K=/root/.plciot/factory-sign.pem
[ -f "`$K" ] || { echo "Thiếu khoá `$K trên VPS"; exit 3; }
docker run --rm --network none --entrypoint node -e FACTORY_SIGN_KEY=/k/key.pem -v "`$K":/k/key.pem:ro -v $($tmp):/in -w /app plciot-app scripts/factory-cert.js sign /in/info.json > $tmp/fc.json
docker cp $tmp/fc.json plciot-app:/tmp/fc-$id.json
docker exec -w /app plciot-app node scripts/factory-cert.js register /tmp/fc-$id.json
docker exec plciot-app rm -f /tmp/fc-$id.json
"@
try {
  [IO.File]::WriteAllText($localInfo, $request, $utf8)
  [IO.File]::WriteAllText($localSh, ($remote -replace "`r", ''), $utf8)
  ssh -o BatchMode=yes $VpsHost "mkdir -p $tmp && chmod 700 $tmp"
  if ($LASTEXITCODE) { throw 'ssh lỗi' }
  scp -q $localInfo "${VpsHost}:$tmp/info.json"
  scp -q $localSh "${VpsHost}:$tmp/run.sh"
  if ($LASTEXITCODE) { throw 'scp lỗi' }
  ssh -o BatchMode=yes $VpsHost "bash $tmp/run.sh"
  if ($LASTEXITCODE) { throw "Ký trên VPS lỗi ($LASTEXITCODE)" }
  scp -q "${VpsHost}:$tmp/fc.json" $localOut
  if ($LASTEXITCODE) { throw 'scp lỗi' }
  $fc = Get-Content -Raw -Encoding UTF8 $localOut | ConvertFrom-Json
} finally {
  ssh -o BatchMode=yes $VpsHost "rm -rf $tmp" | Out-Null
  Remove-Item -Force -ErrorAction SilentlyContinue $localInfo, $localSh, $localOut
}

$set = Invoke-Board @{ cmd = 'factory.set'; Cert = @{ p = $fc.p; s = $fc.s } }
if (-not $set.Ok) { throw "factory.set: $($set.Err)" }
$check = Invoke-Board @{ cmd = 'factory.info'; Nonce = [guid]::NewGuid().ToString('N') }
if (-not $check.HasCert) { throw 'Board không lưu được chứng chỉ' }
Write-Host "XONG: $($info.Hw) đã có chứng chỉ (lô $Batch, đời $Rev)." -ForegroundColor Green
