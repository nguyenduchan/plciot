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
  7. rules      quy tắc riêng công cụ có sẵn không kiểm (docs/CODING-STANDARD-MCU.md §7 Soft AUTOSAR, §8 chống treo/crash):
                R1 cấm portMAX_DELAY · R2 lấy mutex phải có hạn chờ · R3 vòng chờ ngoại vi phải có giới hạn · R4 không báo sống watchdog
                trong vòng không có hạn · R5 không exceptions · R6 không RTTI · R7 giữ [[nodiscard]] + cờ build · R8 mọi task có watchdog ·
                R9 hộp cát Berry (ngân sách lệnh, trần bộ nhớ, module chặn tắt) · R10 API RS485/Modbus nhận Span. Miễn một dòng có lý do:
                "// analyze-ok(Rn): <lý do>" ngay trên dòng đó.
  Chỉ tính phát hiện nằm trong src/ và mã chủ của máy ảo Berry (packages/script-engine/src/script_host.*) — thư viện ngoài (ArduinoJson,
  PubSubClient, mbedtls, mã gốc Berry) không chặn.
  Phân tích trên bản giả lập (-DGW_SIM); phần #ifndef GW_SIM được biên dịch thật (pio run, build_src_flags) kiểm cảnh báo.
  Cài công cụ (một lần): winget install Cppcheck.Cppcheck (hoặc MinGW WinLibs có sẵn) · python -m pip install --user clang-tidy flawfinder cpplint
  Chưa có trên Windows: Infer (Meta), SonarQube — chạy ở CI Linux khi có (docs/CODING-STANDARD-MCU.md).
.EXAMPLE
  .\analyze.ps1                 # tất cả
  .\analyze.ps1 -Only clang-tidy,flawfinder
  .\analyze.ps1 -Only rules        # nhanh (vài giây): quy tắc chống treo / Soft AUTOSAR
#>
param([string[]] $Only = @(), [string] $Gxx = '')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
if (-not $Gxx) { $c = Get-Command g++ -ErrorAction SilentlyContinue; if ($c) { $Gxx = $c.Source } else { throw 'Không thấy g++ (MinGW).' } }
# công cụ pip --user nằm ở %APPDATA%\Python\Python3xx\Scripts (mọi phiên bản Python); cppcheck đi kèm WinLibs (cùng thư mục bin với g++)
$pyDirs = @(Get-ChildItem (Join-Path $env:APPDATA 'Python') -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'Scripts' })
function Tool([string] $name) {
  $c = Get-Command $name -ErrorAction SilentlyContinue; if ($c) { return $c.Source }
  foreach ($d in @($pyDirs) + @(Split-Path $Gxx)) { $p = Join-Path $d "$name.exe"; if (Test-Path $p) { return $p } }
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
$se = Join-Path $root '..\packages\script-engine\src'
$shost = Join-Path $se 'script_host.c'                 # mã CHỦ của máy ảo Berry (dự án tự viết) — cùng quy tắc với src/
$Gcc = Join-Path (Split-Path $Gxx) 'gcc.exe'
$cwarn = @('-Wall', '-Wextra', '-Wshadow', '-Wconversion', '-Wsign-conversion', '-Wnull-dereference', '-Wformat=2', '-Wdouble-promotion',
           '-Wcast-qual', '-Wduplicated-cond', '-Wlogical-op', '-Wmissing-prototypes', '-Wstrict-prototypes')
$failed = New-Object System.Collections.Generic.List[string]
function Want([string] $n) { return ($Only.Count -eq 0) -or ($Only -contains $n) }
function Report([string] $n, [string[]] $lines) {
  $own = @($lines | Where-Object { "$_" -match '^(\.[\\/])?src[\\/]|[\\/]gateway-mcu[\\/]src[\\/]|script_host\.[ch]\b' } | Sort-Object -Unique)
  if ($own.Count) { $failed.Add($n); Write-Host "LỖI  $n — $($own.Count) phát hiện" -ForegroundColor Red; $own | Select-Object -First 200 | ForEach-Object { Write-Host "  $_" } }
  else { Write-Host "ĐẠT  $n" -ForegroundColor Green }
}
$ErrorActionPreference = 'Continue'

if (Want 'rules') {
  # QUY TẮC RIÊNG (docs/CODING-STANDARD-MCU.md §7–§8). Áp cho src/ + script_host.c (bỏ trang web nhúng *_page.h: đó là JavaScript).
  $hits = New-Object System.Collections.Generic.List[string]
  $ruleFiles = @(Get-ChildItem "$root\src\*.cpp", "$root\src\*.h" | Where-Object { $_.Name -notmatch '_page\.h$' }) + @(Get-Item $shost)
  $bound = 'millis\(\)|deadline|budget|guard|\w\s*<\s*[\w(]|\bkMax|Max(Ms|Bytes|Steps)\b'   # thời gian, hoặc phép so sánh "<" với giới hạn đếm
  foreach ($f in $ruleFiles) {
    $L = @(Get-Content -LiteralPath $f.FullName -Encoding UTF8)
    $rel = if ($f.FullName -like "$root\src\*") { 'src/' + $f.Name } else { 'script-engine/src/' + $f.Name }
    for ($i = 0; $i -lt $L.Count; $i++) {
      $raw = [string]$L[$i]; $above = if ($i -gt 0) { [string]$L[$i - 1] } else { '' }
      $code = ($raw -replace '"(?:[^"\\]|\\.)*"', '""') -replace '//.*$', ''   # bỏ chuỗi + chú thích dòng
      if ($code -match '^\s*(\*|/\*)') { continue }                            # trong khối chú thích
      $at = "${rel}:$($i + 1)"; $ok = $raw + ' ' + $above
      $rule = @()
      if ($code -match '\bportMAX_DELAY\b') { $rule += , @('R1', 'chờ vô hạn (portMAX_DELAY) — dùng lockTake / hạn chờ pdMS_TO_TICKS') }
      if ($code -match '\bxSemaphoreTake(Recursive)?\s*\(' -and $code -notmatch 'pdMS_TO_TICKS') { $rule += , @('R2', 'lấy mutex không có hạn chờ tường minh — dùng lockTake') }
      if ($code -match '\b(while|for)\s*\(' -and $code -match '\.available\(\)|rs485ModemRead\(' -and $code -notmatch $bound) { $rule += , @('R3', 'vòng chờ / đọc ngoại vi không có giới hạn (thời gian hoặc số byte) trong điều kiện vòng') }
      if ($code -match '\bwhile\s*\(' -and $code -match '\bwdtFeed' -and $code -notmatch $bound) { $rule += , @('R4', 'báo sống watchdog trong vòng không có hạn — watchdog không bao giờ bắt được vòng này') }
      if ($code -match '\bthrow\b|\btry\s*\{|\bcatch\s*\(') { $rule += , @('R5', 'exceptions bị cấm (-fno-exceptions)') }
      if ($code -match '\bdynamic_cast\b|\btypeid\b') { $rule += , @('R6', 'RTTI bị cấm (-fno-rtti)') }
      foreach ($r in $rule) { if ($ok -notmatch "analyze-ok\($($r[0])\)") { $hits.Add("$at`: $($r[0]) $($r[1])") } }
    }
  }
  # R7: lỗi Modbus / DO là kiểu [[nodiscard]]; cờ build của src/
  $gwh = Get-Content "$root\src\gw.h" -Raw -Encoding UTF8
  foreach ($t in 'MbErr', 'DoWhy') { if ($gwh -notmatch "enum class \[\[nodiscard\]\] $t\b") { $hits.Add("src/gw.h:1: R7 kiểu lỗi $t phải là [[nodiscard]] (Soft AUTOSAR §7)") } }
  $pio = Get-Content "$root\platformio.ini" -Raw
  foreach ($fl in '-fno-exceptions', '-fno-rtti', '-Werror=unused-result') { if ($pio -notmatch [regex]::Escape($fl)) { $hits.Add("platformio.ini:1: R7 build_src_flags thiếu $fl") } }
  # R8: mọi task FreeRTOS có watchdog (wdtArm, hoặc Task WDT cứng cho task giám sát)
  foreach ($f in Get-ChildItem "$root\src\*.cpp") {
    $txt = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8
    foreach ($m in [regex]::Matches($txt, 'xTaskCreate(?:PinnedToCore)?\(\s*(\w+)\s*,\s*"([^"]+)"')) {
      $fn = $m.Groups[1].Value; $tn = $m.Groups[2].Value
      $d = [regex]::Match($txt, "void\s+$fn\s*\(\s*void\s*\*[^)]*\)\s*\{")
      if (-not $d.Success) { $hits.Add("src/$($f.Name):1: R8 không tìm thấy thân task $fn (`"$tn`")"); continue }
      $body = $txt.Substring($d.Index, [Math]::Min(2500, $txt.Length - $d.Index))
      if ($body -notmatch 'wdtArm\(|esp_task_wdt_add\(') {
        $line = ($txt.Substring(0, $d.Index) -split "`n").Count
        $hits.Add("src/$($f.Name):$line`: R8 task `"$tn`" không được watchdog canh (wdtArm) — treo sẽ không ai phát hiện")
      }
    }
  }
  # R9: hộp cát Berry — script không được chặn, không ra ngoài, không chạy / cấp phát vô hạn
  $bc = Get-Content (Join-Path $se 'berry_conf.h') -Raw
  foreach ($mn in 'BE_USE_OS_MODULE', 'BE_USE_FILE_SYSTEM', 'BE_USE_TIME_MODULE', 'BE_USE_SYS_MODULE', 'BE_USE_DEBUG_MODULE', 'BE_USE_GC_MODULE',
                  'BE_USE_GLOBAL_MODULE', 'BE_USE_INTROSPECT_MODULE', 'BE_USE_SHARED_LIB') {
    if ($bc -notmatch "(?m)^#define\s+$mn\s+0\b") { $hits.Add("script-engine/src/berry_conf.h:1: R9 $mn phải = 0 (script không được chặn / ra ngoài hộp cát)") }
  }
  if ($bc -notmatch '(?m)^#define\s+BE_STACK_TOTAL_MAX\s+[1-9]') { $hits.Add('script-engine/src/berry_conf.h:1: R9 thiếu trần stack BE_STACK_TOTAL_MAX') }
  $sh = Get-Content $shost -Raw
  if ($sh -notmatch 'be_set_obs_hook\(' -or $sh -notmatch 'longjmp\(s_kill') { $hits.Add('script-engine/src/script_host.c:1: R9 thiếu ngân sách lệnh mỗi lượt (hook heartbeat + longjmp) — script lặp vô tận sẽ treo task') }
  if ($sh -notmatch 's_used > s_cap - n') { $hits.Add('script-engine/src/script_host.c:1: R9 thiếu trần bộ nhớ máy ảo (sh_mem_malloc phải từ chối khi vượt s_cap)') }
  $cst = Get-Content "$root\src\consts.h" -Raw
  if ($cst -notmatch 'kScriptMaxBeats\s*=\s*[1-9]' -or $cst -notmatch 'kScriptMemCap\s*=') { $hits.Add('src/consts.h:1: R9 thiếu kScriptMaxBeats / kScriptMemCap') }
  # R10: API RS485 / Modbus nhận Span (không cặp con trỏ trần + độ dài)
  $n = 0
  foreach ($ln in Get-Content "$root\src\gw.h" -Encoding UTF8) {
    $n++
    if ($ln -match '^\s*(\[\[nodiscard\]\]\s*)?[\w:<>]+\s+(mbRead|mbWrite|rs485ModemRead|rs485ModemWrite)\s*\(' -and ($ln -replace '//.*$', '') -match '\*') { $hits.Add("src/gw.h:$n`: R10 API RS485/Modbus phải nhận Span<T>, không con trỏ trần") }
  }
  if ($hits.Count) { $failed.Add('rules'); Write-Host "LỖI  rules — $($hits.Count) phát hiện" -ForegroundColor Red; $hits | ForEach-Object { Write-Host "  $_" } }
  else { Write-Host 'ĐẠT  rules' -ForegroundColor Green }
}

if (Want 'compile') {
  $out = foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -fno-rtti -fsyntax-only @defs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  # lượt 2: cờ của bản DEV (FW_DEV_PUBKEY*, FW_CHANNEL) — các nhánh #ifdef chỉ có ở bản dev cũng phải biên dịch sạch
  $devDefs = @('-DFW_CHANNEL=\"dev\"', '-DFW_DEV_PUBKEY=\"x\"', '-DFW_DEV_PUBKEY2=\"y\"')   # PS 5.1: \" mới tới được g++ thành dấu nháy
  $out += foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -fno-rtti -fsyntax-only @defs @devDefs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  $out += & $Gcc -std=gnu99 -fsyntax-only "-I$se" @cwarn $shost 2>&1 | ForEach-Object { "$_" }   # mã chủ máy ảo Berry (C)
  Report 'compile' @($out | Where-Object { $_ -match ': (warning|error):' })
}
if (Want 'fanalyzer') {
  $out = foreach ($f in $srcs) { & $Gxx -std=gnu++17 -fno-exceptions -O1 -fanalyzer -c -o NUL @defs @inc @warn $f.FullName 2>&1 | ForEach-Object { "$_" } }
  $out += & $Gcc -std=gnu99 -O1 -fanalyzer -c -o NUL "-I$se" @cwarn $shost 2>&1 | ForEach-Object { "$_" }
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
    $out += & $cc --enable=warning,style,performance,portability --check-level=exhaustive --inline-suppr --std=c99 --language=c `
      --suppress=missingIncludeSystem --suppress=unusedFunction --suppress=checkersReport -I $se $shost 2>&1 | ForEach-Object { "$_" }
    Report 'cppcheck' @($out | Where-Object { $_ -match ': (error|warning|style|performance|portability):' })
  }
}
if (Want 'clang-tidy') {
  $ct = Tool 'clang-tidy'
  if (-not $ct) { $failed.Add('clang-tidy'); Write-Host 'LỖI  clang-tidy — chưa cài (python -m pip install --user clang-tidy)' -ForegroundColor Red }
  else {
    $mw = Split-Path (Split-Path $Gxx)
    $out = & $ct ($srcs | ForEach-Object FullName) --quiet -- --target=x86_64-w64-mingw32 "--sysroot=$mw" -std=gnu++17 -fno-exceptions -fno-rtti -Wthread-safety @defs @inc 2>&1 | ForEach-Object { "$_" }
    $out += & $ct $shost --quiet "--config-file=$root\.clang-tidy" -- --target=x86_64-w64-mingw32 "--sysroot=$mw" -x c -std=gnu99 "-I$se" 2>&1 | ForEach-Object { "$_" }
    Report 'clang-tidy' @($out | Where-Object { $_ -match ': (warning|error):' })
  }
}
if (Want 'flawfinder') {
  $ff = Tool 'flawfinder'
  if (-not $ff) { $failed.Add('flawfinder'); Write-Host 'LỖI  flawfinder — chưa cài (python -m pip install --user flawfinder)' -ForegroundColor Red }
  else {
    $env:PYTHONUTF8 = '1'
    # *_page.h = trang web nhúng (HTML/JavaScript trong chuỗi C++): không phải mã C/C++ — Flawfinder hiểu nhầm (vd. openSheet( → open()
    $files = @(Get-ChildItem "$root\src\*.cpp", "$root\src\*.h" | Where-Object { $_.Name -notmatch '_page\.h$' } | ForEach-Object { 'src/' + $_.Name }) + @('../packages/script-engine/src/script_host.c', '../packages/script-engine/src/script_host.h')
    $out = & $ff --minlevel=1 --columns --dataonly --singleline $files 2>&1 | ForEach-Object { "$_" }
    Report 'flawfinder' @($out | Where-Object { $_ -match '^(src/|\.\./packages/script-engine/src/script_host).*\[\d\]' })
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
