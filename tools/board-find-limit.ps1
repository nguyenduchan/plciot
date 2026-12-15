# Tim so field TOI DA board chiu duoc (chia doi), bo gia lap NHANH (cong 530-537, PlciotModbusSimFast, can 128 unit/cong), gui giam sat 1 s.
#   -Mode wifi : dung o gioi han CPU  (chu ky doc >= 1 s hoac doc thieu nhom; BO QUA goi giam sat / health — chi xet CPU)
#   -Mode 4g   : dung o gioi han BANG THONG cau modem 4G (goi giam sat < 0,95/s hoac mat nhom doc)
# Moi lan thu = mot cau hinh co dinh (board-load-ramp.ps1 -Fast -FastGroups N -Only), khong tang dan. Ket qua: bang + file bao cao.
param([ValidateSet('wifi', '4g')][string]$Mode = 'wifi', [string]$SimHost = '192.168.1.7', [int]$Lo = 48, [int]$Hi = 1000, [int]$Step = 24, [switch]$WithScript)
$ramp = Join-Path $PSScriptRoot 'board-load-ramp.ps1'
$rows = @(); $pass = @(); $fail = @()
function Probe([int]$n) {
  $a = @('-ExecutionPolicy', 'Bypass', '-File', $ramp, '-SimHost', $SimHost, '-Fast', '-FastGroups', $n, '-From', 1, '-Only', '-MaxLate', 2, '-Continue', '-UsbLineMax', 400000)
  if ($Mode -eq '4g') { $a += '-Route4G' }
  if ($WithScript) { $a += '-WithScript' }
  $o = & powershell @a 2>&1 | Out-String
  $m = ($o -split "`n" | ? { $_ -match '^Bac 1: [0-9]* nhom' } | select -First 1)
  $ok = $false
  if ($m -match 'chu ky (\d+) ms') {   # tieu chi theo yeu cau: wifi CHI xet CPU (chu ky doc < 1 s, doc du nhom); 4g chi xet bang thong (goi giam sat >= 0,95/s, doc du nhom)
    $cyc = [int]$Matches[1]; $rd = [regex]::Match($m, 'doc (\d+)/(\d+)'); $full = $rd.Success -and $rd.Groups[1].Value -eq $rd.Groups[2].Value
    $tele = [regex]::Match($m, 'goi giam sat ([0-9.]+)/s'); $tr = if ($tele.Success) { [double]::Parse($tele.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture) } else { 0 }
    $ok = $full -and $(if ($Mode -eq 'wifi') { $cyc -lt 1000 } else { $tr -ge 0.95 })
  }
  [pscustomobject]@{ N = $n; Pass = $ok; Line = $(if ($m) { $m.Trim() } else { ($o -split "`n" | ? { $_ -match 'LOI|dung\.' } | select -First 1) }) }
}
$lo = $Lo; $hi = $Hi
$r = Probe $hi; $rows += $r; "[$Mode] $hi field: $(if ($r.Pass) { 'DAT' } else { 'KHONG DAT' })`n  $($r.Line)"
if ($r.Pass) { "Gioi han la tran firmware ($hi field)"; $lo = $hi } else {
  while (($hi - $lo) -gt $Step) {
    $mid = [int]([Math]::Floor(($lo + $hi) / 2)); $r = Probe $mid; $rows += $r
    "[$Mode] $mid field: $(if ($r.Pass) { 'DAT' } else { 'KHONG DAT' })`n  $($r.Line)"
    if ($r.Pass) { $lo = $mid } else { $hi = $mid }
  }
}
"=== [$Mode] Toi da dat: $lo field (khong dat o $hi) ==="
$rows | % { "{0,5} field  {1}" -f $_.N, $(if ($_.Pass) { 'DAT' } else { 'KHONG DAT' }) }
