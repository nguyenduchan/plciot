# Thu tai board Waveshare TANG DAN, dua tren bo gia lap CO DINH (tools/modbus-sim-service.ps1 -Install) chay tren PC nay.
#   .\tools\board-load-ramp.ps1 -SimHost 192.168.1.7              # chay het cac bac, dung o bac dau tien co canh bao health
#   .\tools\board-load-ramp.ps1 -SimHost 192.168.1.7 -From 3 -Restore   # bat dau tu bac 3, xong nap lai cau hinh goc
# Moi bac: nap cau hinh (USB, lenh api) -> doi on dinh -> do chu ky doc (Diag.Poll), RAM, do tre lenh dieu khien (POST /api/write),
# va bat moi dong "Suc khoe: <loai> <warn|crit|ok>" board in ra cong COM. Bac DAT = khong co warn/crit, doc duoc 100% nhom, tai < 80 %.
# Ket qua cuoi: bac cao nhat dat + bac dau tien that (neu co). Can: board dang ket noi COM, bo gia lap dang chay, PC va board cung mang.
param(
  [Parameter(Mandatory = $true)][string]$SimHost,                      # IP cua PC nay, board nhin thay duoc (vd 192.168.1.7)
  [string]$Com = 'COM3', [int]$PollMs = 1000, [int]$SettleSec = 70,     # health lay mau moi 30 s -> cho >= 2 lan
  [int]$From = 1, [switch]$Restore, [switch]$Route4G,   # -Route4G: cloud chi qua 4G (net.set g) trong luc thu; Wi-Fi/day chi con de doc Modbus
  [switch]$Peak,         # + pha DINH diem: dong thoi ghi dieu khien, doc trang thai, TLS/HTTP tu PC, ghi dau vao lien tuc, OTA lap lai, nap lai cau hinh, KHOI DONG LAI KET NOI TLS cloud
  [int]$PeakSec = 300, [string]$BoardIp = '192.168.1.14',
  [switch]$WithScript,   # nap script Berry 8 DO (tools/stress8do.be) truoc khi do: tai nang = doc Modbus + script + cloud
  [switch]$WithOta,      # trong luc do, tai thu firmware qua MQTT (dev.otadry) va do goi giam sat / lenh dieu khien TRONG luc tai
  [int]$CtlMaxMs = 1500, [int]$OtaMaxSec = 900,   # 4G: ~4 KB/s => 1,9 MB ~ 8 phut # lenh dieu khien (USB->ghi Modbus xong) lon nhat cho phep
  [switch]$NoTele, [switch]$Continue, [int]$MaxLate = 1, [switch]$OtaTimeFree, [switch]$Fast, [switch]$Quick, [int]$UsbLineMax = 32000, [int]$FastGroups = 0, [int]$FastHosts = 6, [int]$OtaWindowSec = 180, [switch]$Only,                            # -Only: chi chay bac -From (de nap san mot muc tai roi thu tiep, vd script)
                           # -Continue: khong dung o bac khong dat, chay het cac bac (lay bang day du)
                                           # bo qua dieu kien goi giam sat 1 s/lan

  [string]$Backup = (Join-Path $env:USERPROFILE '.plciot\board-config-backup.json'))
. "$PSScriptRoot\board-lock-hold.ps1" -Owner loadtest-ramp -Purpose 'thang tai board-load-ramp' -TtlMin 120
$ErrorActionPreference = 'Stop'
# Bac tai: cong:so_unit (cong khop modbus-sim-service.ps1). 50 ms/unit tren RS485 9600 baud, 40 ms/unit 19200.
$stages = @(
  @('502:4'), @('502:8','503:4'), @('502:10','503:8','504:4'), @('502:12','503:10','504:6','510:1','511:1'),
  @('502:12','503:12','504:8','510:1','511:1','512:1','513:1'),
  @('502:12','503:12','504:8','510:1','511:1','512:1','513:1','520:8'),
  @('502:12','503:12','504:8','510:1','511:1','512:1','513:1','520:20'),
  @('502:16','503:12','504:8','510:1','511:1','512:1','513:1','520:32'))
$fpd = 2
if ($Fast) {   # bo stage NHANH: 8 may Modbus TCP (cong 530-537, tra loi ~1 ms), 1 field / thiet bi — tim bug (socket, bo nho, task) thay vi mo phong RS485 sat thuc te
  $stages = @(1, 2, 4, 6, 8, 10, 12, 14) | % { $k = $_; ,@(530..(529 + $FastHosts) | % { "${_}:$k" }) }
}
if ($Fast -and $FastGroups -gt 0) {   # MOT bac duy nhat voi dung so nhom (chia deu cho 8 may): dung khi da uoc luong tai toi da, khong tang dan
  $per = [int][Math]::Floor($FastGroups / $FastHosts); $extra = $FastGroups % $FastHosts
  $stages = @(, @(530..(529 + $FastHosts) | % { $u = $per + $(if (($_ - 530) -lt $extra) { 1 } else { 0 }); "${_}:$u" }))
}
$ctlPort = $(if ($Fast) { '530' } else { '510' })   # ctl / inp dung chung may voi stage (khong them may thu 9: board chi co 8 khe ket noi)
$sp = New-Object IO.Ports.SerialPort $Com, 115200
$sp.DtrEnable = $true; $sp.Encoding = [Text.Encoding]::UTF8; $sp.ReadTimeout = 100; $sp.WriteTimeout = 5000; $sp.Open()
$script:log = New-Object Text.StringBuilder; $script:wFail = 0
function Pump { try { [void]$script:log.Append($sp.ReadExisting()) } catch { } }
function Send([string]$c, [int]$waitMs = 20000) {   # gui 1 dong, tra {thoi gian cho tra loi ms, noi dung}
  Pump; $mark = $script:log.Length
  $b = [Text.Encoding]::UTF8.GetBytes($c + "`n")
  try { for ($i = 0; $i -lt $b.Length; $i += 48) { $n = [Math]::Min(48, $b.Length - $i); $sp.Write($b, $i, $n); Start-Sleep -Milliseconds 30 } } catch { $script:wFail++; try { $sp.DiscardOutBuffer() } catch { }; return [pscustomobject]@{ Ms = 5000; Json = '' } }   # USB khong thoat byte > 5 s: dem de bao cao, khong dung thang
  $sw = [Diagnostics.Stopwatch]::StartNew(); $m = $null
  while ($sw.ElapsedMilliseconds -lt $waitMs) {
    Pump; $m = [regex]::Match($script:log.ToString($mark, $script:log.Length - $mark), '@@(\{.*\})\s*\r?\n')
    if ($m.Success) { return [pscustomobject]@{ Ms = $sw.ElapsedMilliseconds; Json = $m.Groups[1].Value } }
    Start-Sleep -Milliseconds 5
  }
  [pscustomobject]@{ Ms = $sw.ElapsedMilliseconds; Json = '' }
}
function SendRetry([string]$c, [int]$waitMs = 45000) {   # dong dai co the rot byte khi board dang in log: gui lai toi 4 lan
  for ($k = 1; $k -le 4; $k++) { $r = Send $c $waitMs; if ($r.Json -and $r.Json -notmatch 'bad_json') { return $r }; Start-Sleep -Seconds 2 }
  $r
}
function ApiGet([string]$path) { $r = Send ('{"cmd":"api","Method":"GET","Path":"' + $path + '"}') 15000; if ($r.Json) { try { ($r.Json | ConvertFrom-Json).Body } catch { $null } } }

if (-not (Test-Path $Backup)) {   # sao luu cau hinh goc 1 lan (chua khoa may: de NGOAI repo)
  New-Item -ItemType Directory -Force (Split-Path $Backup) | Out-Null
  $r = Send '{"cmd":"api","Method":"GET","Path":"/api/config"}' 20000
  [IO.File]::WriteAllText($Backup, $r.Json, (New-Object Text.UTF8Encoding $false)); "Da sao luu cau hinh goc: $Backup"
}
$orig = ([IO.File]::ReadAllText($Backup, [Text.Encoding]::UTF8) | ConvertFrom-Json).Body
$keep = @($orig.Config.Pack | ? { $_.Protocol -eq 'ModbusRtu' })   # giu DO cua board

function StageConfig($specs) {
  $pack = New-Object Collections.ArrayList; foreach ($k in $keep) { [void]$pack.Add($k) }
  foreach ($i in 3..8) { if (-not ($keep | ? { $_.Child -eq "do$i" })) { [void]$pack.Add([ordered]@{ Child = "do$i"; Field = 'on'; MqttKey = ''; Address = 19 + $i; Scale = 1; Protocol = 'ModbusRtu'; Access = 'ReadWrite'; DataType = 'UInt16'; WordSwap = $false; Enabled = $true; Min = 0; Max = 1; Params = [ordered]@{ unit = '0' } }) } }   # board co 8 DO co dinh: khai du de doc/dieu khien duoc DO3..DO8
  foreach ($s in $specs) {
    $port, $units = $s -split ':'
    for ($u = 1; $u -le [int]$units; $u++) { for ($i = 0; $i -lt $fpd; $i++) {
      [void]$pack.Add([ordered]@{ Child = "s${port}_$u"; Field = "r$i"; Address = $i; Scale = 1; Protocol = 'ModbusTcp'; Access = 'Read'; DataType = 'UInt16'; Enabled = $true; Min = 0; Max = 65535; Params = [ordered]@{ host = $SimHost; port = $port; unit = "$u"; fc = '3' } }) } }
  }
  [void]$pack.Add([ordered]@{ Child = 'ctl'; Field = 'w'; Address = 90; Scale = 1; Protocol = 'ModbusTcp'; Access = 'ReadWrite'; DataType = 'UInt16'; Enabled = $true; Min = 0; Max = 65535; Params = [ordered]@{ host = $SimHost; port = $ctlPort; unit = '1'; fc = '3' } })
  for ($i = 0; $i -lt 8; $i++) { [void]$pack.Add([ordered]@{ Child = 'inp'; Field = "a$i"; Address = 90 + $i; Scale = 1; Protocol = 'ModbusTcp'; Access = 'Read'; DataType = 'UInt16'; Enabled = $true; Min = 0; Max = 65535; Params = [ordered]@{ host = $SimHost; port = $ctlPort; unit = '1'; fc = '3' } }) }   # dau vao cho script offline: test ghi thanh ghi 90..97 cua cong 510
  $cfg = $orig.Config | ConvertTo-Json -Depth 10 | ConvertFrom-Json; $cfg.CloudIdleTelemetryMs = 0;   # 0 = luon gui theo CloudTelemetryMinMs (1 s), khong ha nhip 60 s khi khong ai xem
  $cfg.Pack = $pack.ToArray(); $cfg.PollMs = $PollMs
  [ordered]@{ cmd = 'api'; Method = 'PUT'; Path = '/api/config'; Body = @{ Config = $cfg } } | ConvertTo-Json -Depth 12 -Compress
}

$wantRoute = if ($Route4G) { 'g' } else { 'dwg' }   # luon dat ro duong noi cloud: khong thi lan chay "Wi-Fi" van di tiep 4G cua lan truoc
for ($try = 1; $try -le 6; $try++) { $r = Send ('{"cmd":"net.set","Route":"' + $wantRoute + '"}') 15000; if ($r.Json -match '"Ok":true') { break }; Start-Sleep -Seconds 15 }   # modem bao ban thi cho roi dat lai
'net.set ' + $wantRoute + ': ' + $r.Json
$null = Send '{"cmd":"dev.pintele","On":true}' 8000   # server day nhip luu 60 s xuong khi nut lai: khong cho ha nhip goi giam sat
$rd = Send '{"cmd":"dev.direct","On":true}' 15000; 'dev.direct On (MQTTS THANG toi VPS, khong qua Cloudflare): ' + $rd.Json; Start-Sleep -Seconds 20
$best = 0; $failed = 0; $report = @()
for ($n = $From; $n -le $(if ($Only) { $From } else { $stages.Count }); $n++) {
  $specs = $stages[$n - 1]; $fpd = $(if ($Fast -or $n -ge 8) { 1 } else { 2 })   # bac 8: 1 field / thiet bi de dong lenh USB khong qua 32 KB
  $line = StageConfig $specs
  $groups = (($specs | % { [int](($_ -split ':')[1]) } | Measure-Object -Sum).Sum)
  if ($line.Length -gt $UsbLineMax) { "Bac ${n}: cau hinh $($line.Length) B > 32 KB (gioi han USB): dung."; break }
  $t0 = $script:log.Length
  "Bac ${n}: nap cau hinh ($($line.Length) B)..."
  $r = SendRetry $line $(if ($line.Length -gt 40000) { 150000 } else { 45000 })
  if (-not $r.Json -or $r.Json -notmatch '"Running":true') { "Bac ${n}: nap cau hinh LOI: $($r.Json)"; $failed = $n; break }
  if ($WithScript) {
    "Bac ${n}: nap script..."
    $sb = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'stress8do.be'), [Text.Encoding]::UTF8)   # KHONG dung Get-Content -Raw: ConvertTo-Json them ca thuoc tinh PS => 2 MB
    $rs = SendRetry (([ordered]@{ cmd = 'api'; Method = 'PUT'; Path = '/api/script'; Body = [ordered]@{ Src = $sb; Name = 'stress8do'; Ver = 1 } }) | ConvertTo-Json -Depth 6 -Compress) 45000
    if ($rs.Json -notmatch '"Ok":true') { "Bac ${n}: nap script LOI: $($rs.Json)"; $failed = $n; break }
  }
  "Bac ${n}: on dinh + do..."
  Start-Sleep -Seconds $(if ($Quick) { 10 } else { 35 }); Pump; $t0 = $script:log.Length; $tele0 = (ApiGet '/api/state').Diag.Tele; $teleT0 = Get-Date   # bo cua so health dau (nối may moi / chu ky dau sau khi nap cau hinh); chi xet tu day
  if (-not $Quick) { Start-Sleep -Seconds ($SettleSec - 35) }; Pump
  $cyc = @(); $act = 0; $ok = 0; $heap = 0; $heapMin = 0; $gaps = @{}
  1..3 | % { $d = (ApiGet '/api/state').Diag; $cyc += [int]$d.Poll.CycMs; if (($d.Poll.Active - $d.Poll.Ok) -le ($act - $ok) -or $act -eq 0) { $act = $d.Poll.Active; $ok = $d.Poll.Ok }; $heap = $d.HeapFree; $heapMin = $d.HeapMin
    foreach ($p in $d.Tasks.PSObject.Properties) { if ($p.Value.MaxGapMs -gt 2000) { $gaps[$p.Name] = $p.Value.MaxGapMs } }; Start-Sleep -Seconds 2 }
  $lat = @(); 1..12 | % { $w = Send ('{"cmd":"api","Method":"POST","Path":"/api/write","Body":{"Child":"ctl","Field":"w","Value":' + (200 + $_) + '}}') 8000
    if ($w.Json -match '"Ok":true') { $lat += $w.Ms }   # tu luc gui xong dong lenh toi luc co tra loi (ghi Modbus xong)
    Start-Sleep -Milliseconds 300 }
  $otaTxt = ''; $otaOk = $true; $otaLat = @()
  if ($WithOta) {
    $oT0 = $script:log.Length; $otTele0 = (ApiGet '/api/state').Diag.Tele; $oS = Get-Date
    'Bac ' + $n + ': tai thu firmware (OTA) trong luc do...'
    $null = Send '{"cmd":"dev.otadry"}' 8000
    $done = $false; $sw = [Diagnostics.Stopwatch]::StartNew(); $k = 0
    while ($sw.Elapsed.TotalSeconds -lt $(if ($OtaTimeFree) { $OtaWindowSec } else { $OtaMaxSec }) -and -not $done) {
      $w = Send ('{"cmd":"api","Method":"POST","Path":"/api/write","Body":{"Child":"ctl","Field":"w","Value":' + (400 + ($k++ % 50)) + '}}') 8000
      if ($w.Json -match '"Ok":true') { $otaLat += $w.Ms }
      Start-Sleep -Milliseconds 1500; Pump
      $done = $script:log.ToString($oT0, $script:log.Length - $oT0) -match 'Th\S+ t\S+i firmware [^\r\n]*SHA-256 (KH\S+|SAI)'
    }
    $otTele1 = (ApiGet '/api/state').Diag.Tele; $oSec = ((Get-Date) - $oS).TotalSeconds
    $oTxt = $script:log.ToString($oT0, $script:log.Length - $oT0)
    $om = [regex]::Match($oTxt, 'trong (\d+) s, SHA-256 (\S+)')
    $oRate = if ($otTele0 -and $otTele1 -and $oSec -gt 5) { ($otTele1.Sent - $otTele0.Sent) / $oSec } else { -1 }; $oLate = if ($otTele0 -and $otTele1) { $otTele1.Late - $otTele0.Late } else { 0 }
    $oLatMax = if ($otaLat.Count) { ($otaLat | Measure-Object -Maximum).Maximum } else { 99999 }
    $otaOk = (($om.Success -and $om.Groups[2].Value -like 'KH*') -or ($OtaTimeFree -and -not $om.Success)) -and ($NoTele -or ($oRate -ge 0.95 -and $oLate -le $MaxLate)) -and $oLatMax -le $CtlMaxMs
    $otaTxt = " | OTA: {0} {1} s, goi {2:N2}/s tre {3} lan, dieu khien lon nhat {4} ms" -f $(if ($om.Success) { $om.Groups[2].Value } else { 'KHONG XONG' }), $(if ($om.Success) { $om.Groups[1].Value } else { [int]$sw.Elapsed.TotalSeconds }), $oRate, $oLate, $oLatMax
  }
  Pump; $tele1 = (ApiGet '/api/state').Diag.Tele; $teleSec = ((Get-Date) - $teleT0).TotalSeconds
  $teleRate = if ($tele0 -and $tele1 -and $teleSec -gt 5) { ($tele1.Sent - $tele0.Sent) / $teleSec } else { -1 }; $teleLate = if ($tele0 -and $tele1) { $tele1.Late - $tele0.Late } else { 0 }
  $health = [regex]::Matches($script:log.ToString($t0, $script:log.Length - $t0), 'kho\S+: (\S+) (warn|crit) gi\S+ (\d+) \(\S+ (\d+)\)[^\r\n]{0,60}') | ? { [int]$_.Groups[3].Value -ge [int]$_.Groups[4].Value } | % { $_.Value } | Sort-Object -Unique   # chi tinh khi gia tri >= nguong (ha muc co tre khong tinh)
  $avg = [int](($cyc | Measure-Object -Average).Average); $load = [int](100 * $avg / $PollMs)
  $teleOk = $NoTele -or ($teleRate -ge 0.95 -and $teleLate -le $MaxLate)
  $latMax = if ($lat.Count) { ($lat | Measure-Object -Maximum).Maximum } else { 99999 }
  $pass = (-not $health) -and ($ok -eq $act) -and ($load -lt 80) -and $teleOk -and ($latMax -le $CtlMaxMs) -and $otaOk
  $latTxt = if ($lat.Count) { "{0}/{1} ms (trung binh/lon nhat, {2} lenh)" -f [int](($lat | Measure-Object -Average).Average), ($lat | Measure-Object -Maximum).Maximum, $lat.Count } else { 'KHONG ghi duoc' }
  $row = "Bac {0}: {1} nhom ({2} field) | chu ky {3} ms = tai {4} % | doc {5}/{6} | RAM trong {7} KB (thap nhat {8}) | lenh dieu khien {9} | goi giam sat {12:N2}/s tre {13} lan (khoang cach lon nhat {14} ms) | health: {10} => {11}" -f `
    $n, $groups, ($groups * $fpd), $avg, $load, $ok, $act, [int]($heap / 1024), [int]($heapMin / 1024), $latTxt, $(if ($health) { $health -join ' ; ' } else { 'sach' }), $(if ($pass) { 'DAT' } else { 'KHONG DAT' }), $teleRate, $teleLate, $tele1.GapMaxMs
  $pathM = [regex]::Matches($script:log.ToString($t0, $script:log.Length - $t0), 'Đã nối cloud (THẲNG|wss)[^\r\n]{0,60}'); $pathNow = if ($pathM.Count) { $pathM[$pathM.Count - 1].Groups[1].Value } else { '(giu ket noi tu truoc)' }
  $pathCf = [regex]::Matches($script:log.ToString($t0, $script:log.Length - $t0), 'Đã nối cloud wss').Count
  $otaTxt += " | duong cloud: $pathNow" + $(if ($pathCf) { " (CANH BAO: $pathCf lan qua Cloudflare)" } else { '' })
  $row += $otaTxt; $row; $report += $row

  if ($Peak) {
    "   -- PHA DINH ${PeakSec} s: doc + ghi + TLS/HTTP + OTA + nap cau hinh + khoi dong lai TLS cloud dong thoi --"
    $pj = Start-Process python -ArgumentList @('-I', (Join-Path $PSScriptRoot 'peak_load.py'), '--board', $BoardIp, '--sim', $SimHost, '--seconds', ($PeakSec + 5)) -RedirectStandardOutput (Join-Path $env:TEMP 'peak-load.json') -PassThru -WindowStyle Hidden
    Pump; $pT0 = $script:log.Length; $d0 = (ApiGet '/api/state').Diag; $up0 = [int]$d0.UptimeSec; $e0 = @((Send '{"cmd":"api","Method":"GET","Path":"/api/errors"}' 20000).Json | Select-String -Pattern '"t":' -AllMatches).Matches.Count
    $pStart = Get-Date; $pLat = @(); $bad = 0; $wins = 0; $recov = @(); $nCfg = 0; $nOta = 0; $nTls = 0; $lastS = $d0.Tele.Sent; $lastT = Get-Date; $nextCfg = 60; $nextOta = 40; $nextTls = 75; $restartAt = $null; $rcvT = $null; $routeNow = $wantRoute
    while (((Get-Date) - $pStart).TotalSeconds -lt $PeakSec) {
      $el = ((Get-Date) - $pStart).TotalSeconds
      $w = Send ('{"cmd":"api","Method":"POST","Path":"/api/write","Body":{"Child":"ctl","Field":"w","Value":' + (600 + ([int]$el % 90)) + '}}') 8000
      if ($w.Json -match '"Ok":true') { $pLat += $w.Ms }
      if ($el -ge $nextCfg) { $nextCfg += 90; $nCfg++; $null = SendRetry $line 45000 }                                   # nap lai cau hinh giua luc dang chay (tranh chap khoa cau hinh / cai dat)
      if ($el -ge $nextOta -and -not $restartAt) { $nextOta += 70; $nOta++; $null = Send '{"cmd":"dev.otadry"}' 8000 }  # tai thu firmware qua MQTT lap lai
      if ($el -ge $nextTls -and -not $restartAt) {                                                                          # khoi dong lai ket noi TLS cloud: doi duong mang cung loai = ngat + nut lai
        $nextTls += 100; $nTls++; $null = Send ('{"cmd":"net.set","Route":"' + $routeNow + '"}') 20000; $restartAt = Get-Date; $rcvT = $null
      }
      $d = (ApiGet '/api/state')
      if ($d) {
        $now = Get-Date; $dt = ($now - $lastT).TotalSeconds; $sent = $d.Diag.Tele.Sent
        if ($restartAt) {
          if ($d.Cloud -eq 'Connected' -and ($sent - $lastS) -ge 1) { $recov += [int](($now - $restartAt).TotalSeconds); $restartAt = $null; $lastS = $sent; $lastT = $now }
          elseif (($now - $restartAt).TotalSeconds -gt 180) { $recov += 999; $restartAt = $null; $lastS = $sent; $lastT = $now }
        } elseif ($dt -ge 4) {            # cua so 4 s+ ngoai luc khoi dong lai: phai nhan ~1 goi/s
          $wins++; if (($sent - $lastS) -lt [Math]::Floor($dt * 0.8)) { $bad++ }
          $lastS = $sent; $lastT = $now
        }
      }
      Start-Sleep -Milliseconds 700
    }
    $null = $pj.WaitForExit(30000)
    Pump; $d1 = (ApiGet '/api/state').Diag; $pj2 = (Get-Content (Join-Path $env:TEMP 'peak-load.json') -Raw -ErrorAction SilentlyContinue)
    $ev = [regex]::Matches($script:log.ToString($pT0, $script:log.Length - $pT0), 'kho\S+: (\S+) (warn|crit) gi\S+ (\d+) \(\S+ (\d+)\)[^\r\n]{0,60}') | ? { [int]$_.Groups[3].Value -ge [int]$_.Groups[4].Value }
    $worst = 0; $worstName = ''; $stk = 99999; $stkName = ''
    foreach ($tp in $d1.Tasks.PSObject.Properties) { $v = $tp.Value; if ($v.LimitMs -gt 0) { $rr = [int](100 * $v.MaxGapMs / $v.LimitMs); if ($rr -gt $worst) { $worst = $rr; $worstName = $tp.Name } }; if ($null -ne $v.StackFree -and $v.StackFree -lt $stk) { $stk = $v.StackFree; $stkName = $tp.Name } }
    $reb = ([int]$d1.UptimeSec -lt $up0)
    $lm = if ($pLat.Count) { ($pLat | Measure-Object -Maximum).Maximum } else { 99999 }; $la = if ($pLat.Count) { [int](($pLat | Measure-Object -Average).Average) } else { 0 }
    $rmax = if ($recov.Count) { ($recov | Measure-Object -Maximum).Maximum } else { 0 }
    $ppass = ($bad -eq 0) -and (-not $reb) -and (-not $ev) -and ($rmax -le 60) -and ($lm -le $CtlMaxMs) -and ($worst -lt 80) -and ($d1.HeapFree -ge 24576) -and ($stk -ge 512)
    $prow = "   Pha dinh: ket noi TLS khoi dong lai {0} lan, nut lai sau toi da {1} s | cua so 1 goi/s ngoai luc nut lai: {2}/{3} thieu | dieu khien {4}/{5} ms ({6} lenh) | nap cau hinh {7} lan, OTA {8} lan | task im lau nhat {9}% han ({10}) | stack trong thap nhat {11} B ({12}) | RAM trong {13} KB (thap nhat {14}) | khoi dong lai: {15} | suc khoe: {16} | PC tai: {17} | USB ghi ket {19} lan => {18}" -f $nTls, $rmax, $bad, $wins, $la, $lm, $pLat.Count, $nCfg, $nOta, $worst, $worstName, $stk, $stkName, [int]($d1.HeapFree / 1024), [int]($d1.HeapMin / 1024), $(if ($reb) { 'CO' } else { 'khong' }), $(if ($ev) { ($ev | % { $_.Value }) -join ' ; ' } else { 'sach' }), ($pj2 -replace '\s+', ' '), $(if ($ppass) { 'DAT' } else { 'KHONG DAT' }), $script:wFail
    $prow; $report += $prow
    if (-not $ppass -and $pass) { $pass = $false; if (-not $failed) { $failed = $n } }
  }
  Add-Content -Path (Join-Path $env:TEMP 'ramp-serial.log') -Encoding utf8 -Value ("=== Bac $n ===`n" + ((($script:log.ToString($t0, $script:log.Length - $t0)) -split "`n" | ? { $_ -and $_ -notmatch 'Preferences.cpp|^@@' }) -join "`n"))   # log serial (bo dong NVS lap) de tim nguyen nhan khi mot bac khong dat
  if ($gaps.Count) { '   task im > 2 s (toan thoi gian chay): ' + (($gaps.GetEnumerator() | % { "$($_.Key)=$($_.Value)ms" }) -join ', ') }
  if ($pass) { if (-not $failed) { $best = $n } } else { if (-not $failed) { $failed = $n }; if (-not $Continue) { break } }
}
'---'
"Bac cao nhat DAT: $best" + $(if ($failed) { " | bac dau tien khong dat: $failed" } else { '' })
if ($Restore) { $r = SendRetry (([ordered]@{ cmd = 'api'; Method = 'PUT'; Path = '/api/config'; Body = @{ Config = $orig.Config } }) | ConvertTo-Json -Depth 12 -Compress) 45000; 'Da nap lai cau hinh goc: ' + $(if ($r.Json -match '"Running":true') { 'OK' } else { 'LOI ' + $r.Json }) }
$sp.Close()
