#Requires -Version 5.1
<#
.SYNOPSIS
  CỔNG PHÂN TÍCH TĨNH CHÍNH THỨC của firmware Waveshare (miễn phí, không công cụ bản quyền). Phải ĐẠT trước khi phát hành firmware lên VPS, không bắt buộc cho từng commit.
.DESCRIPTION
  1. compile    g++ cờ nghiêm ngặt + -Werror (chuyển kiểu, ép kiểu C, shadow, format…)          — MISRA/AUTOSAR phần trình biên dịch kiểm được
  2. fanalyzer  GCC Static Analyzer (-fanalyzer -O1): double-free, use-after-free, rò, null, tràn bộ đệm
  3. cppcheck   --check-level=exhaustive + addon threadsafety, misc
  4. clang-tidy cấu hình .clang-tidy: CERT C++ (cert-*), Clang Static Analyzer (clang-analyzer-*), nhóm AUTOSAR/MISRA, bugprone, performance
  5. flawfinder lỗ hổng bảo mật theo CWE (mọi mức; mục đã xem xét ghi "// flawfinder: ignore — <lý do>")
  6. cpplint    nhóm runtime/* + readability/casting (kiểu số cố định, ép kiểu…) — KHÔNG dùng phần phong cách Google
  Chỉ tính phát hiện nằm trong src/ (thư viện ngoài: ArduinoJson, PubSubClient, mbedtls — không chặn).
  Phân tích trên bản giả lập (-DGW_SIM); phần #ifndef GW_SIM được biên dịch thật (pio run, build_src_flags) kiểm cảnh báo.
  Cài công cụ (một lần): winget install Cppcheck.Cppcheck (hoặc MinGW WinLibs có sẵn) · python -m pip install --user clang-tidy flawfinder cpplint
  Chưa có trên Windows: Infer (Meta), SonarQube — chạy ở CI Linux khi có (docs/CODING-STANDARD-MCU.md).
.EXAMPLE
  .\analyze.ps1                 # tất cả
  .\analyze.ps1 -Only clang-tidy,flawfinder
#>
param([string[]] $Only = @(), [string] $Gxx = '')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
if (-not $Gxx) { $c = Get-Command g++ -ErrorAction SilentlyContinue; if ($c) { $Gxx = $c.Source } else { throw 'Không thấy g++ (MinGW).' } }
$py = Join-Path $env:APPDATA 'Python\Python312\Scripts'
function Tool([string] $name) {
  $c = Get-Command $name -ErrorAction SilentlyContinue; if ($c) { return $c.Source }
  $p = Join-Path $py "$name.exe"; if (Test-Path $p) { return $p }
  return $null
}
function Find-Lib([string] $name) {
  Get-ChildItem (Join-Path $root '.pio\libdeps') -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName "$name\src" } | Where-Object { Test-Path $_ } | Select-Object -First 1
}
$aj = Find-Lib 'ArduinoJson'; $ps = Find-Lib 'PubSubClient'
if (-not $aj -or -not $ps) { throw 'Chưa có ArduinoJson/PubSubClient trong .pio\libdeps — chạy .\build.ps1 (pio) một lần.' }
$mb = Join-Path $root 'sim\third_party\mbedtls\include'
$defs = @('-DGW_SIM', '-D_WIN32_WINNT=0x0601', '-DARDUINO=10800', '-D__USE_MINGW_ANSI_STDIO=1', '-DARDUINOJSON_ENABLE_ARDUINO_STRING=1',
          '-DARDUINOJSON_ENABLE_ARDUINO_STREAM=1', '-DARDUINOJSON_ENABLE_ARDUINO_PRINT=1', '-DARDUINOJSON_ENABLE_PROGMEM=0',
          '-DMBEDTLS_USER_CONFIG_FILE=<sim_mbedtls_config.h>')
$inc = @("-isystem$root\sim\include", "-isystem$mb", "-isystem$aj", "-isystem$ps", "-isystem$root\..\packages\script-engine\src")
$warn = @('-Wall', '-Wextra', '-Wshadow', '-Wconversion', '-Wsign-conversion', '-Wold-style-cast', '-Wnull-dereference', '-Wformat=2',
          '-Wdouble-promotion', '-Wcast-qual', '-Wduplicated-cond', '-Wlogical-op', '-Wnon-virtual-dtor', '-Woverloaded-virtual',
          '-Wmissing-declarations')
$srcs = Get-ChildItem "$root\src\*.cpp"
$failed = New-Object System.Collections.Generic.List[string]
function Want([string] $n) { return ($Only.Count -eq 0) -or ($Only -contains $n) }
function Report([string] $n, [string[]] $lines) {
  $own = @($lines | Where-Object { "$_" -match '^(\.[\\/])?src[\\/]|[\\/]gateway-mcu[\\/]src[\\/]' } | Sort-Object -Unique)
  if ($own.Count) { $failed.Add($n); Write-Host "LỖI  $n — $($own.Count) phát hiện" -ForegroundColor Red; $own | Select-Object -First 60 | ForEach-Object { Write-Host "  $_" } }
  else { Write-Host "ĐẠT  $n" -ForegroundColor Green }
}
$ErrorActionPreference = 'Continue'

if (Want 'compile') {
  $out = foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -fsyntax-only @defs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  # lượt 2: cờ của bản DEV (FW_DEV_PUBKEY*, FW_CHANNEL) — các nhánh #ifdef chỉ có ở bản dev cũng phải biên dịch sạch
  $devDefs = @('-DFW_CHANNEL=\"dev\"', '-DFW_DEV_PUBKEY=\"x\"', '-DFW_DEV_PUBKEY2=\"y\"')   # PS 5.1: \" mới tới được g++ thành dấu nháy
  $out += foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -fsyntax-only @defs @devDefs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  Report 'compile' @($out | Where-Object { $_ -match ': (warning|error):' })
}
if (Want 'fanalyzer') {
  $out = foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -O1 -fanalyzer -c -o NUL @defs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  Report 'fanalyzer' @($out | Where-Object { $_ -match ': (warning|error):' })
}
if (Want 'cppcheck') {
  $cc = Tool 'cppcheck'
  if (-not $cc) { $failed.Add('cppcheck'); Write-Host 'LỖI  cppcheck — chưa cài' -ForegroundColor Red }
  else {
    $ad = Join-Path (Split-Path (Split-Path $cc)) 'share\Cppcheck\addons'
    $addons = @(); foreach ($a in 'threadsafety', 'misc') { $p = Join-Path $ad "$a.py"; if (Test-Path $p) { $addons += "--addon=$p" } }
    # tắt có lý do (docs/CODING-STANDARD-MCU.md): badBitmaskCheck = báo nhầm toán tử | (giá trị mặc định) của ArduinoJson;
    # useStlAlgorithm = gợi ý style; misc-implicitlyVirtual = trái AUTOSAR A10-3-1 (chỉ dùng override, không lặp virtual)
    $out = & $cc --enable=warning,style,performance,portability --check-level=exhaustive --inline-suppr --std=c++17 --language=c++ @addons `
      --suppress=missingIncludeSystem --suppress=unusedFunction --suppress=checkersReport --suppress=badBitmaskCheck --suppress=useStlAlgorithm `
      --suppress=misc-implicitlyVirtual -DGW_SIM -I "$root\src" "$root\src" 2>&1 | ForEach-Object { "$_" }
    Report 'cppcheck' @($out | Where-Object { $_ -match ': (error|warning|style|performance|portability):' })
  }
}
if (Want 'clang-tidy') {
  $ct = Tool 'clang-tidy'
  if (-not $ct) { $failed.Add('clang-tidy'); Write-Host 'LỖI  clang-tidy — chưa cài (python -m pip install --user clang-tidy)' -ForegroundColor Red }
  else {
    $mw = Split-Path (Split-Path $Gxx)
    $out = & $ct ($srcs | ForEach-Object FullName) --quiet -- --target=x86_64-w64-mingw32 "--sysroot=$mw" -std=gnu++17 -fno-exceptions @defs @inc 2>&1 | ForEach-Object { "$_" }
    Report 'clang-tidy' @($out | Where-Object { $_ -match ': (warning|error):' })
  }
}
if (Want 'flawfinder') {
  $ff = Tool 'flawfinder'
  if (-not $ff) { $failed.Add('flawfinder'); Write-Host 'LỖI  flawfinder — chưa cài (python -m pip install --user flawfinder)' -ForegroundColor Red }
  else {
    $env:PYTHONUTF8 = '1'
    $files = Get-ChildItem "$root\src\*.cpp", "$root\src\*.h" | ForEach-Object { 'src/' + $_.Name }
    $out = & $ff --minlevel=1 --columns --dataonly --singleline $files 2>&1 | ForEach-Object { "$_" }
    Report 'flawfinder' @($out | Where-Object { $_ -match '^src/.*\[\d\]' })
  }
}
if (Want 'cpplint') {
  $cl = Tool 'cpplint'
  if (-not $cl) { $failed.Add('cpplint'); Write-Host 'LỖI  cpplint — chưa cài (python -m pip install --user cpplint)' -ForegroundColor Red }
  else {
    $env:PYTHONUTF8 = '1'
    $files = Get-ChildItem "$root\src\*.cpp", "$root\src\*.h" | ForEach-Object { 'src/' + $_.Name }
    # runtime/references tắt: quy tắc Google cũ cấm tham số ra kiểu tham chiếu — trái C++ Core Guidelines / AUTOSAR (ưu tiên tham chiếu)
    $out = & $cl --quiet '--filter=-,+runtime,-runtime/references,+readability/casting' $files 2>&1 | ForEach-Object { "$_" }
    Report 'cpplint' @($out | Where-Object { $_ -match '^src/.*\[[a-z/_]+\] \[\d\]' })
  }
}
if ($failed.Count) { Write-Host "KHÔNG ĐẠT: $($failed -join ', ')" -ForegroundColor Red; exit 1 }
Write-Host 'ĐẠT: mọi công cụ phân tích tĩnh không còn phát hiện nào trong src/' -ForegroundColor Green
