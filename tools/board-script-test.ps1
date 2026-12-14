# Thu SCRIPT OFFLINE (Berry) phuc tap tren board Waveshare THAT, khi board dang chiu tai doc Modbus (xem board-load-ramp.ps1).
#   .\tools\board-script-test.ps1 -SimHost 192.168.1.7
# Dau vao: thanh ghi 90..97 cua cong 510 unit 1 trong bo gia lap co dinh -> board doc thanh field inp.a0..a7 (board-load-ramp.ps1 tu them).
# Dau ra: 8 DO cua board (co dinh 8DI/8DO). Script nap qua USB (api PUT /api/script, cap USB = co mat tai board), kiem tung kich ban:
# ghi thanh ghi -> cho DO doi -> do thoi gian tu luc ghi toi luc DO doi. In bang DAT / KHONG DAT + tong ket.
param([Parameter(Mandatory = $true)][string]$SimHost, [string]$Com = 'COM3', [int]$SimPort = 510)
. "$PSScriptRoot\board-lock-hold.ps1" -Owner loadtest-script -Purpose 'bai thu script 8 DO' -TtlMin 120

$ErrorActionPreference = 'Stop'
$src = @'
# stress 8 DO: dau vao inp.a0..a7 (thanh ghi 90..97)
var t3 = nil
var p4 = false
var s4 = false
var cnt5 = 0
var prev5 = nil
var st6 = 0
var t6 = 0
def v(i)
  return val("inp.a" + str(i))
end
def loop()
  var a0 = v(0)
  var a1 = v(1)
  var a2 = v(2)
  var a3 = v(3)
  var a4 = v(4)
  var a5 = v(5)
  # DO1: hysteresis 400..600 (mat so lieu: tat)
  if a0 == nil
    set_do(1, false)
  elif a0 > 600
    set_do(1, true)
  elif a0 < 400
    set_do(1, false)
  end
  # DO2: lien dong - chi bat khi a1 > 100 va DO1 dang tat
  set_do(2, a1 != nil && a1 > 100 && !get_do(1))
  # DO3: tre bat 3 giay, tat ngay khi a2 = 0
  if a2 != nil && a2 > 0
    if t3 == nil t3 = now() end
    if now() - t3 >= 3 set_do(3, true) end
  else
    t3 = nil
    set_do(3, false)
  end
  # DO4: xung 1,5 giay moi khi a3 chuyen tu 0 len > 0
  var hi4 = a3 != nil && a3 > 0
  if hi4 && !p4 do_pulse(4, 1500) end
  p4 = hi4
  var o4 = get_do(4)
  if o4 && !s4 log("P4 len " + str(now())) end   # dong KHAC nhau moi lan (nhat ky bo dong giong het dong truoc)
  s4 = o4
  # DO5: dem so lan a4 doi gia tri, bat khi le
  if a4 != nil
    if prev5 != nil && a4 != prev5 cnt5 += 1 end
    prev5 = a4
  end
  set_do(5, cnt5 % 2 == 1)
  # DO6 -> DO7: tuan tu khi a5 = 1 (DO6 2 giay, roi DO7 2 giay), a5 = 0 thi dua ve ban dau
  if a5 == nil || a5 == 0
    st6 = 0
    set_do(6, false)
    set_do(7, false)
  elif st6 == 0
    st6 = 1
    t6 = now()
    set_do(6, true)
  elif st6 == 1 && now() - t6 >= 2
    st6 = 2
    t6 = now()
    set_do(6, false)
    set_do(7, true)
  elif st6 == 2 && now() - t6 >= 2
    st6 = 3
    set_do(7, false)
  end
  # DO8: da so 2/3 (a0 > 600, a1 > 100, a2 > 0)
  var n = 0
  if a0 != nil && a0 > 600 n += 1 end
  if a1 != nil && a1 > 100 n += 1 end
  if a2 != nil && a2 > 0 n += 1 end
  set_do(8, n >= 2)
end
'@

$sp = New-Object IO.Ports.SerialPort $Com, 115200
$sp.DtrEnable = $true; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 100; $sp.Open()
$script:log = New-Object Text.StringBuilder
function Pump { try { [void]$script:log.Append($sp.ReadExisting()) } catch { } }
function Send([string]$c, [int]$waitMs = 20000) {
  for ($try = 1; $try -le 4; $try++) {
    Pump; $mark = $script:log.Length
    $b = [Text.Encoding]::UTF8.GetBytes($c + "`n")
    for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 30 }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $waitMs) {
      Pump; $m = [regex]::Match($script:log.ToString($mark, $script:log.Length - $mark), '@@(\{.*\})\s*\r?\n')
      if ($m.Success -and $m.Groups[1].Value -notmatch 'bad_json') { return $m.Groups[1].Value | ConvertFrom-Json }
      if ($m.Success) { break }
      Start-Sleep -Milliseconds 5
    }
    Start-Sleep -Seconds 1
  }
  $null
}
function Api([string]$method, [string]$path, $body = $null, [int]$waitMs = 20000) {
  $o = [ordered]@{ cmd = 'api'; Method = $method; Path = $path }; if ($null -ne $body) { $o.Body = $body }
  $r = Send ($o | ConvertTo-Json -Depth 8 -Compress) $waitMs; if ($r) { $r.Body }
}
function DoStates { $d = (Api 'GET' '/api/state').Values; 1..8 | % { [int]$d."do$_.on" } }   # mang 8 so 0/1

# ghi thanh ghi 90+i (FC06) vao bo gia lap: dau vao cua script
function SimSet([int]$i, [int]$val) {
  $c = New-Object Net.Sockets.TcpClient($SimHost, $SimPort); $s = $c.GetStream()
  $addr = 90 + $i; $f = [byte[]](0, 1, 0, 0, 0, 6, 1, 6, ($addr -shr 8), ($addr -band 255), ($val -shr 8), ($val -band 255))
  $s.Write($f, 0, $f.Length); $buf = New-Object byte[] 12; [void]$s.Read($buf, 0, 12); $c.Close()
}
$results = @(); $fail = 0
# cho (toi da maxMs) toi khi DO[idx] = want; tra ms tu luc goi; -1 neu qua han
function WaitDo([int]$idx, [int]$want, [int]$maxMs) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $maxMs) { $st = DoStates; if ($st -and $st[$idx - 1] -eq $want) { return [int]$sw.ElapsedMilliseconds }; Start-Sleep -Milliseconds 100 }
  -1
}
function Check([string]$name, [int]$idx, [int]$want, [int]$maxMs) {
  $ms = WaitDo $idx $want ([int]($maxMs * 2.5))   # moi lan doc /api/state qua USB ~1 s: cua so rong, do tre chi mang tinh tham khao (sai so ~1 s)
  $ok = $ms -ge 0; if (-not $ok) { $script:fail++ }
  $script:results += [pscustomobject]@{ Ten = $name; DO = $idx; Muon = $want; Dat = $ok; Ms = $ms }
  '{0,-58} DO{1}={2}  {3}  {4}' -f $name, $idx, $want, $(if ($ok) { 'DAT' } else { 'KHONG DAT' }), $(if ($ok) { "$ms ms" } else { "qua $maxMs ms" })
}
function Hold([string]$name, [int]$idx, [int]$want, [int]$forMs) {   # DO phai GIU nguyen gia tri trong forMs (khong nhay)
  $sw = [Diagnostics.Stopwatch]::StartNew(); $ok = $true
  while ($sw.ElapsedMilliseconds -lt $forMs) { $st = DoStates; if ($st -and $st[$idx - 1] -ne $want) { $ok = $false; break }; Start-Sleep -Milliseconds 100 }
  if (-not $ok) { $script:fail++ }
  $script:results += [pscustomobject]@{ Ten = $name; DO = $idx; Muon = $want; Dat = $ok; Ms = $forMs }
  '{0,-58} DO{1} giu {2} {3} ms  {4}' -f $name, $idx, $want, $forMs, $(if ($ok) { 'DAT' } else { 'KHONG DAT' })
}

# Su kien DO trong nhat ky script cua board (30 dong cuoi, dau thoi gian gio dia phuong cua board = gio PC): {t giay trong ngay, d so DO, k on|off|pulse, raw}
function NowSecs { $d = Get-Date; $d.Hour * 3600 + $d.Minute * 60 + $d.Second }
function LogSince([int]$since) {
  $g = Api 'GET' '/api/script'; $out = @()
  foreach ($l in @($g.Log)) {
    $p = ("$l" -split '\s+')
    if ($p.Count -ge 3 -and $p[0] -match '^(\d\d):(\d\d):(\d\d)$' -and $p[1] -match '^DO(\d)$') {
      $t = [int]$p[0].Substring(0, 2) * 3600 + [int]$p[0].Substring(3, 2) * 60 + [int]$p[0].Substring(6, 2); $d = [int]$p[1].Substring(2)
      if ($t -lt $since) { continue }
      $k = if ("$l" -match 'xung') { 'pulse' } elseif ($p[-1].StartsWith('B')) { 'on' } else { 'off' }
      $out += [pscustomobject]@{ t = $t; d = $d; k = $k; raw = "$l" } } }
  $out }
function LogLinesSince([int]$since, [string]$pat) {
  $g = Api 'GET' '/api/script'; $n = 0
  foreach ($l in @($g.Log)) { $p = ("$l" -split '\s+'); if ($p[0] -match '^\d\d:\d\d:\d\d$' -and ([int]$p[0].Substring(0, 2) * 3600 + [int]$p[0].Substring(3, 2) * 60 + [int]$p[0].Substring(6, 2)) -ge $since -and "$l" -match $pat) { $n++ } }
  $n }
function Expect([string]$name, [bool]$ok, [string]$detail) {
  if (-not $ok) { $script:fail++ }
  $script:results += [pscustomobject]@{ Ten = $name; DO = 0; Muon = 0; Dat = $ok; Ms = 0 }
  '{0,-58} {1}  {2}' -f $name, $(if ($ok) { 'DAT' } else { 'KHONG DAT' }), $detail }

# --- nap script ---
$cur = Api 'GET' '/api/script'
$put = Api 'PUT' '/api/script' ([ordered]@{ Src = $src; Name = 'stress8do'; Ver = 1 }) 30000
if (-not $put -or -not $put.Ok) { "Nap script LOI: $($put | ConvertTo-Json -Compress)"; $sp.Close(); exit 1 }
"Da nap script ($($src.Length) byte), rev $($put.Rev)"
Start-Sleep -Seconds 4
0..7 | % { SimSet $_ 0 }; Start-Sleep -Seconds 4
$g = Api 'GET' '/api/script'; "Trang thai script: $($g.State) loi='$($g.Err)' tick $($g.TickMs) ms (lon nhat $($g.MaxTickMs)) bo nho $($g.Mem)/$($g.MemCap)"

'== DO1 hysteresis 400..600 =='
SimSet 0 700; Check 'a0=700 -> DO1 bat' 1 1 6000
SimSet 0 500; Hold 'a0=500 (trong vung tre) -> DO1 van bat' 1 1 3500
SimSet 0 300; Check 'a0=300 -> DO1 tat' 1 0 6000
'== DO2 lien dong voi DO1 =='
SimSet 1 200; Check 'a1=200, DO1 tat -> DO2 bat' 2 1 6000
SimSet 0 700; Check 'a0=700 (DO1 bat) -> DO2 bi chan, tat' 2 0 6000
SimSet 0 300; Check 'a0=300 (DO1 tat) -> DO2 bat lai' 2 1 6000
'== DO8 da so 2/3 =='
Check 'a1>100 chi mot dieu kien -> DO8 tat' 8 0 3000
SimSet 2 1;   Check 'a1>100 va a2>0 -> DO8 bat' 8 1 6000
'== DO3 tre bat 3 giay =='
Hold 'a2=1 vua dat: DO3 chua bat trong 1,5 s' 3 0 1500
Check 'a2=1 giu >= 3 s -> DO3 bat' 3 1 7000
SimSet 2 0; Check 'a2=0 -> DO3 tat ngay' 3 0 5000
SimSet 1 0
'== DO4 xung 1,5 s theo suon len =='
$t0 = NowSecs; SimSet 3 1; Start-Sleep -Seconds 8; $n1 = LogLinesSince ($t0 - 1) 'P4 len'
Expect 'a3 0->1: DO4 bat DUNG 1 lan (a3 giu 1 khong phat lai)' ($n1 -eq 1) "so lan DO4 len: $n1"
SimSet 3 0; Start-Sleep -Seconds 9; $t0 = NowSecs; SimSet 3 1; Start-Sleep -Seconds 9; $n2 = LogLinesSince ($t0 - 1) 'P4 len'
Expect 'a3 0->1 lan nua: DO4 bat them DUNG 1 lan' ($n2 -eq 1) "so lan DO4 len: $n2"
SimSet 3 0
'== DO5 dem so lan doi a4 (le = bat) =='
Start-Sleep -Seconds 3
SimSet 4 5;  Start-Sleep -Seconds 7; $b0 = (DoStates)[4]
SimSet 4 7;  Check 'a4 doi lan 1 -> DO5 dao trang thai' 5 (1 - $b0) 6000
SimSet 4 7;  Hold 'a4 giu nguyen -> DO5 khong doi' 5 (1 - $b0) 3000
SimSet 4 9;  Check 'a4 doi lan 2 -> DO5 dao lai' 5 $b0 6000
'== DO6 -> DO7 tuan tu =='
$t0 = NowSecs; SimSet 5 1; Start-Sleep -Seconds 10; $ev = @(LogSince ($t0 - 1) | ? { $_.d -in 6, 7 })
$on6 = @($ev | ? { $_.d -eq 6 -and $_.k -eq 'on' })[0]; $off6 = @($ev | ? { $_.d -eq 6 -and $_.k -eq 'off' })[0]; $on7 = @($ev | ? { $_.d -eq 7 -and $_.k -eq 'on' })[0]; $off7 = @($ev | ? { $_.d -eq 7 -and $_.k -eq 'off' })[0]
Expect 'a5=1: DO6 bat roi tat sau 2 s (+-1 s)' ($null -ne $on6 -and $null -ne $off6 -and [Math]::Abs($off6.t - $on6.t - 2) -le 1) (($ev | % raw) -join ' | ')
Expect 'DO7 bat cung luc DO6 tat, roi tat sau 2 s (+-1 s)' ($null -ne $on7 -and $null -ne $off7 -and $null -ne $off6 -and [Math]::Abs($on7.t - $off6.t) -le 1 -and [Math]::Abs($off7.t - $on7.t - 2) -le 1) ''
SimSet 5 0; Hold 'a5=0 -> DO6 tat' 6 0 1500
'== mat so lieu: dung bo gia lap cong 510 khong lam DO bat nham =='
$g = Api 'GET' '/api/script'; "Sau thu: trang thai script $($g.State) loi='$($g.Err)' tick $($g.TickMs) ms (lon nhat $($g.MaxTickMs)) bo nho dinh $($g.MemPeak)/$($g.MemCap)"
0..7 | % { SimSet $_ 0 }
if ($cur -and $cur.Src -ne $null -and $cur.Src.Length -eq 0) { $null = Api 'PUT' '/api/script' ([ordered]@{ Src = '' }) }   # truoc do khong co script: go script thu
'---'
'{0} kiem tra, {1} KHONG DAT' -f $results.Count, $fail
$ms = $results | ? { $_.Dat -and $_.Ms -gt 0 -and $_.Ten -notmatch 'giu' } | % Ms
if ($ms) { 'Do tre ghi thanh ghi -> DO doi (cho phep ~100 ms do doc USB): trung binh {0} ms, lon nhat {1} ms' -f [int](($ms | Measure-Object -Average).Average), ($ms | Measure-Object -Maximum).Maximum }
$sp.Close()
exit $(if ($fail) { 1 } else { 0 })
