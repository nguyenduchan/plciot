#Requires -Version 5.1
<#
.SYNOPSIS
  CỔNG PHÁT HÀNH — phải ĐẠT trước khi tạo phiên bản chính thức cho người dùng (firmware, gateway C#, server, webapp).
.DESCRIPTION
  Chạy toàn bộ công cụ quét + sanity test, lưu báo cáo vào quality/reports/<Version>/ (commit cùng bản phát hành).
    1. Gitleaks         lịch sử git + thư mục làm việc (PC)                                   — secret → CHẶN
    2. Firmware         gateway-mcu/analyze.ps1 (g++ -Werror, -fanalyzer, Cppcheck, clang-tidy, Flawfinder, cpplint)
                        + sim/stability_test.py (treo, rò bộ nhớ, crash, khôi phục)          — không đạt → CHẶN
    3. C#               dotnet build mọi dự án (.NET Analyzers + SonarAnalyzer + SecurityCodeScan; .editorconfig: error = CHẶN)
                        + dotnet test (scada, GatewayApp.Tests, GatewayLicense.Tests)
    4. Server + webapp  snapshot mã → VPS: ESLint + Semgrep + Trivy (quality/scan-web-vps.sh)
                        + sanity server: mọi smoke test (quality/sanity-server.sh, container cô lập không mạng)
    5. quality/gate_eval.py: lỗi bảo mật/bug, secret, CVE HIGH/CRITICAL có bản vá, cảnh báo TĂNG so với quality/baseline/*.json → KHÔNG ĐẠT
  Chính sách đầy đủ: docs/CODE-QUALITY-GATE.md
.EXAMPLE
  .\quality\release-gate.ps1 -Version fw-0.4.35            # đủ bước
  .\quality\release-gate.ps1 -Version web-2026.12.01 -Skip firmware
  .\quality\release-gate.ps1 -Version baseline-init -UpdateBaseline   # lần đầu / sau khi giảm cảnh báo (review diff baseline!)
#>
param(
  [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z0-9._-]+$')] [string] $Version,
  [string[]] $Skip = @(),   # gitleaks, firmware, csharp, web, sanity-server, full-sanity (danh sách, ngăn bởi dấu phẩy)
  [switch] $UpdateBaseline,
  [string] $Vps = 'plciot-vps',
  [string] $Board = ''   # cổng USB board Waveshare dev (vd COM3): full sanity kiểm cả web của board
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false   # đọc đúng tên file tiếng Việt từ git
$Skip = @($Skip | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$bad = $Skip | Where-Object { $_ -notin 'gitleaks', 'firmware', 'csharp', 'web', 'sanity-server', 'full-sanity' }
if ($bad) { throw "-Skip không hợp lệ: $bad" }
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
$out = Join-Path $root "quality\reports\$Version"
if (Test-Path $out) { throw "Đã có báo cáo $out — dùng Version khác (báo cáo phát hành không ghi đè)." }
New-Item -ItemType Directory -Force $out | Out-Null
$steps = [ordered]@{}
function Step([string] $name, [string] $log, [scriptblock] $body) {
  Write-Host "== $name" -ForegroundColor Cyan
  $logPath = Join-Path $out $log
  $ErrorActionPreference = 'Continue'   # PS 5.1: stderr của lệnh native qua 2>&1 không được thành lỗi dừng script
  $global:LASTEXITCODE = 0
  try { $lines = @(& $body 2>&1 | ForEach-Object { "$_" }); $code = $LASTEXITCODE }
  catch { $lines = @("$_"); $code = 99 }
  $lines | Set-Content $logPath -Encoding utf8
  $lines | Select-Object -Last 3 | Write-Host
  $steps[$name] = @{ exit = [int]$code; log = $log }
}
function Write-List([string] $path) {   # danh sách file cho tar: UTF-8 KHÔNG BOM (PS 5.1 -Encoding utf8 thêm BOM)
  [IO.File]::WriteAllLines($path, [string[]]@($input), (New-Object Text.UTF8Encoding $false))
}
function Skipped([string] $name, [string] $why) { $steps[$name] = @{ skip = $why } }
$git = (git rev-parse --short HEAD) + $(if (git status --porcelain) { '+dirty' } else { '' })
"version=$Version`ncommit=$git`ndate=$(Get-Date -Format o)`nhost=$env:COMPUTERNAME" | Set-Content (Join-Path $out 'meta.txt') -Encoding utf8

# ---- 1. Gitleaks
if ($Skip -notcontains 'gitleaks') {
  $gl = (Get-Command gitleaks -ErrorAction SilentlyContinue).Source
  if (-not $gl) { $gl = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gitleaks*\gitleaks.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName }
  if (-not $gl) { throw 'Thiếu gitleaks (winget install Gitleaks.Gitleaks)' }
  # lịch sử git + các file CÓ THỂ commit (đang theo dõi + mới chưa bị .gitignore) — file bị ignore (.env, data/, bin/) không vào repo
  $glDir = Join-Path $env:TEMP "gl-tree-$PID"; $glLst = Join-Path $env:TEMP "gl-$PID.lst"
  Step 'Gitleaks' 'gitleaks.log' {
    & $gl git --config .gitleaks.toml --redact --no-banner --report-format json --report-path (Join-Path $out 'gitleaks-git.raw.json') . ; $a = $LASTEXITCODE
    git -c core.quotepath=false ls-files -co --exclude-standard | Where-Object { $_ -notmatch '^quality/reports/' -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Write-List $glLst
    New-Item -ItemType Directory -Force $glDir | Out-Null
    tar -cf "$glDir.tar" -T $glLst; tar -xf "$glDir.tar" -C $glDir; Remove-Item "$glDir.tar"
    & $gl dir --config .gitleaks.toml --redact --no-banner --report-format json --report-path (Join-Path $out 'gitleaks-dir.raw.json') $glDir ; $b = $LASTEXITCODE
    $global:LASTEXITCODE = [int]($a -ne 0 -or $b -ne 0)
  }
  Remove-Item $glDir -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item $glLst -ErrorAction SilentlyContinue
} else { Skipped 'Gitleaks' 'bỏ qua theo -Skip' }

# ---- 2. Firmware
if ($Skip -notcontains 'firmware') {
  Step 'Firmware: phân tích tĩnh (analyze.ps1)' 'firmware-analyze.log' { powershell -NoProfile -ExecutionPolicy Bypass -File gateway-mcu\analyze.ps1 }
  Step 'Firmware: build giả lập' 'firmware-sim-build.log' { powershell -NoProfile -ExecutionPolicy Bypass -File gateway-mcu\build.ps1 -Sim }
  Step 'Firmware: sanity/ổn định (sim/stability_test.py)' 'firmware-stability.log' { $env:PYTHONUTF8 = '1'; python gateway-mcu\sim\stability_test.py }
} else { Skipped 'Firmware' 'bỏ qua theo -Skip' }

# ---- 3. C#
if ($Skip -notcontains 'csharp') {
  $projs = 'scada\Plciot.Scada.sln', 'tools\GatewayApp\GatewayApp.csproj', 'tools\GatewayAdmin\GatewayAdmin.csproj',
           'tools\GatewayApp.Tests\GatewayApp.Tests.csproj', 'tools\GatewayLicense\GatewayLicense.csproj',
           'tools\GatewayLicense.Tests\GatewayLicense.Tests.csproj', 'tools\GatewayProvisioner\GatewayProvisioner.csproj',
           'tools\PlcSim\PlcSim.csproj', 'tools\CsMqttsE2e\CsMqttsE2e.csproj', 'tools\CsUiQrE2e\CsUiQrE2e.csproj'
  $raw = Join-Path $out 'csharp-build.raw.txt'
  Step 'C#: build + analyzers' 'csharp-build.log' {
    $bad = 0
    foreach ($p in $projs) {
      $o = dotnet build $p -c Debug --no-incremental -nologo -v:q -clp:NoSummary -p:OutDir="$env:TEMP\qg-cs-$PID\" 2>&1
      if ($LASTEXITCODE -ne 0) { $bad++; "BUILD HỎNG: $p" }
      $o | Add-Content $raw -Encoding utf8
    }
    $global:LASTEXITCODE = $bad
  }
  foreach ($t in 'scada\Plciot.Scada.sln', 'tools\GatewayApp.Tests\GatewayApp.Tests.csproj', 'tools\GatewayLicense.Tests\GatewayLicense.Tests.csproj') {
    $n = Split-Path $t -Leaf
    Step "C#: test $n" "csharp-test-$($n -replace '\.(sln|csproj)$','').log" { dotnet test $t -c Debug -nologo -v:q --logger 'console;verbosity=minimal' }
  }
  Remove-Item "$env:TEMP\qg-cs-$PID" -Recurse -Force -ErrorAction SilentlyContinue
} else { Skipped 'C#' 'bỏ qua theo -Skip' }

# ---- 4. Server + webapp trên VPS
if ($Skip -notcontains 'web' -or $Skip -notcontains 'sanity-server') {
  $id = "qg-$Version-$PID"; $tgz = Join-Path $env:TEMP "$id.tgz"; $lst = Join-Path $env:TEMP "$id.lst"
  git -c core.quotepath=false ls-files -co --exclude-standard cloud/app/src cloud/app/scripts cloud/app/config cloud/app/package.json cloud/app/package-lock.json packages/security webapp solutions quality |
    Where-Object { $_ -notmatch '^quality/reports/' } | Write-List $lst
  tar -czf $tgz -T $lst; if ($LASTEXITCODE) { throw 'tar lỗi' }
  scp -q $tgz "${Vps}:/tmp/$id.tgz"; if ($LASTEXITCODE) { throw 'scp lỗi' }
  ssh $Vps "mkdir -p /tmp/$id && tar -xzf /tmp/$id.tgz -C /tmp/$id && rm /tmp/$id.tgz"
  if ($Skip -notcontains 'web') {
    Step 'Server/webapp: ESLint + Semgrep + Trivy (VPS)' 'web-scan.log' { ssh $Vps "sh /tmp/$id/quality/scan-web-vps.sh /tmp/$id" }
    foreach ($f in 'eslint', 'semgrep', 'trivy-image', 'trivy-fs') {
      scp -q "${Vps}:/tmp/$id/reports/$f.json" (Join-Path $out "$f.raw.json")
      if ($LASTEXITCODE) { $steps["Báo cáo $f"] = @{ exit = 1; log = 'web-scan.log' } }
    }
  } else { Skipped 'Server/webapp scan' 'bỏ qua theo -Skip' }
  if ($Skip -notcontains 'sanity-server') {
    Step 'Server: sanity (mọi smoke test, container cô lập)' 'sanity-server.log' {
      ssh $Vps "sh /tmp/$id/quality/sanity-server.sh /tmp/$id"; $rc = $LASTEXITCODE
      scp -q "${Vps}:/tmp/$id/reports/sanity-server.json" (Join-Path $out 'sanity-server.json')
      scp -q "${Vps}:/tmp/$id/reports/sanity-server.log" (Join-Path $out 'sanity-server-detail.log')
      $global:LASTEXITCODE = $rc
    }
  } else { Skipped 'Server sanity' 'bỏ qua theo -Skip' }
  ssh $Vps "rm -rf /tmp/$id"
  Remove-Item $tgz, $lst -ErrorAction SilentlyContinue
} else { Skipped 'Server/webapp' 'bỏ qua theo -Skip' }

# ---- 4b. Full sanity: thao tác như người dùng thật trên server ĐANG CHẠY (deploy bản phát hành trước) — docs/FULL-SANITY.md
if ($Skip -notcontains 'full-sanity') {
  Step 'Full sanity: giao diện webapp + board (tools/full_sanity.py)' 'full-sanity.log' { $env:PYTHONUTF8 = '1'; $b = if ($Board) { @('--board', $Board) } else { @() }; python tools\full_sanity.py --out (Join-Path $out 'full-sanity') @b }
} else { Skipped 'Full sanity' 'bỏ qua theo -Skip' }

# ---- 5. Đánh giá
$steps | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $out 'steps.json') -Encoding utf8
$env:PYTHONUTF8 = '1'
$ea = @((Join-Path $out '.')); if ($UpdateBaseline) { $ea += '--update-baseline' }
python quality\gate_eval.py @ea
$rc = $LASTEXITCODE
Write-Host "Báo cáo: quality\reports\$Version\summary.md (commit cùng bản phát hành)"
exit $rc
