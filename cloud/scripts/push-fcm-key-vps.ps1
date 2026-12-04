# Dua khoa tai khoan dich vu Firebase len VPS (mot lan) de bat kenh "App Android". Khoa KHONG vao repo.
# Dung: .\cloud\scripts\push-fcm-key-vps.ps1 -KeyFile C:\duong\dan\khoa.json
param(
    [Parameter(Mandatory = $true)][string]$KeyFile,
    [string]$SshHost = 'plciot-vps'
)
$ErrorActionPreference = 'Stop'
$full = (Resolve-Path -LiteralPath $KeyFile).Path
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
if ($full.StartsWith($repo, [StringComparison]::OrdinalIgnoreCase)) { throw 'De tep khoa NGOAI thu muc du an roi chay lai.' }
$key = Get-Content -LiteralPath $full -Raw | ConvertFrom-Json
if ($key.type -ne 'service_account' -or -not $key.project_id -or -not $key.private_key) { throw 'Tep nay khong phai khoa tai khoan dich vu Firebase.' }
Write-Host "Du an Firebase: $($key.project_id)"

scp -q $full "${SshHost}:/root/plciot/cloud/app/data/fcm-sa.json"
if ($LASTEXITCODE -ne 0) { throw 'scp that bai' }
ssh $SshHost 'chmod 600 /root/plciot/cloud/app/data/fcm-sa.json && docker restart plciot-app >/dev/null && echo "Da dua khoa len va khoi dong lai app."'
if ($LASTEXITCODE -ne 0) { throw 'ssh that bai' }
