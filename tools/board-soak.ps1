# Chay on dinh dai han: lay /api/state moi 30 s, ghi CSV + tom tat (khoi dong lai, RAM thap nhat, socket, chu ky doc, khoang im lon nhat cua task, goi giam sat).
# Dung sau khi da nap cau hinh max (board-load-ramp.ps1 -Fast -FastGroups N -Only). Giu khoa COM3 suot thoi gian chay (board-lock-hold.ps1).
param([int]$Minutes = 20, [string]$Com = 'COM3', [string]$Csv = (Join-Path $env:TEMP 'board-soak.csv'))
. "$PSScriptRoot\board-lock-hold.ps1" -Owner loadtest-soak -Purpose 'chay on dinh dai han' -TtlMin ($Minutes + 10)
$sp = New-Object IO.Ports.SerialPort $Com, 115200; $sp.DtrEnable = $true; $sp.ReadTimeout = 100; $sp.WriteTimeout = 5000; $sp.Open()
function Q([string]$c) { [void]$sp.ReadExisting(); try { $b = [Text.Encoding]::UTF8.GetBytes($c + "`n"); $sp.Write($b, 0, $b.Length) } catch { return $null }
  $t = ''; $w = Get-Date; while (((Get-Date) - $w).TotalSeconds -lt 15) { $t += $sp.ReadExisting(); if ($t -match '@@\{.*\}\s*\r?\n') { break }; Start-Sleep -Milliseconds 100 }
  $m = ($t -split "`n" | ? { $_ -match '^@@' } | select -First 1); if ($m) { try { ($m.Substring(2) | ConvertFrom-Json).Body } catch { $null } } }
't,uptime,boot,heapFree,heapMin,sockOpen,sockMax,cycMs,pollOk,pollAct,teleSent,teleLate,maxGapTask,maxGapMs,cloud' | Set-Content $Csv -Encoding utf8
$t0 = Get-Date; $rows = @(); $lastUp = 0; $reboots = 0
while (((Get-Date) - $t0).TotalMinutes -lt $Minutes) {
  $s = Q '{"cmd":"api","Method":"GET","Path":"/api/state"}'
  if ($s) { $d = $s.Diag; if ([int]$d.UptimeSec -lt $lastUp) { $reboots++ }; $lastUp = [int]$d.UptimeSec
    $worst = ''; $wm = 0; foreach ($p in $d.Tasks.PSObject.Properties) { $r = if ($p.Value.LimitMs) { $p.Value.MaxGapMs / $p.Value.LimitMs } else { 0 }; if ($r -gt $wm) { $wm = $r; $worst = "$($p.Name):$($p.Value.MaxGapMs)/$($p.Value.LimitMs)" } }
    $row = [pscustomobject]@{ t = [int]((Get-Date) - $t0).TotalSeconds; up = $d.UptimeSec; boot = $d.Boot; hf = $d.HeapFree; hm = $d.HeapMin; so = $d.Sock.Open; sm = $d.Sock.Max; cyc = $d.Poll.CycMs; ok = $d.Poll.Ok; act = $d.Poll.Active; ts = $d.Tele.Sent; tl = $d.Tele.Late; wt = $worst; cl = $s.Cloud }
    $rows += $row; ($row.PSObject.Properties.Value -join ',') | Add-Content $Csv -Encoding utf8 } else { $rows += [pscustomobject]@{ t = [int]((Get-Date) - $t0).TotalSeconds; fail = 1 } }
  Start-Sleep -Seconds 30 }
$sp.Close()
$ok = $rows | ? { $_.hm }; $fails = ($rows | ? { $_.fail }).Count
"SOAK $Minutes phut: $($rows.Count) mau, $fails mau khong doc duoc, khoi dong lai: $reboots"
if ($ok) { "RAM trong thap nhat: $(($ok | % { [int]$_.hm } | Measure-Object -Minimum).Minimum) B | socket toi da: $(($ok | % { [int]$_.sm } | Measure-Object -Maximum).Maximum)/16 | chu ky doc lon nhat: $(($ok | % { [int]$_.cyc } | Measure-Object -Maximum).Maximum) ms | nhom doc duoc thap nhat: $(($ok | % { [int]$_.ok } | Measure-Object -Minimum).Minimum)/$($ok[-1].act)"
  $g = $ok | sort { [double](($_.wt -split ':')[1] -split '/')[0] } -Descending | select -First 1; "task im lau nhat: $($g.wt) | goi giam sat: $($ok[0].ts) -> $($ok[-1].ts) trong $($ok[-1].t) s | goi tre: $($ok[-1].tl)" }
