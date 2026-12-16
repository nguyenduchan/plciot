# Nap CA noi bo (LAN only, docs/LAN-ONLY.md) vao board qua USB: HTTPS toi may chu LAN chi tin CA nay.
#   .\tools\board-set-ca.ps1 -Ca cloud\lan-certs\lan-ca.crt            nap CA
#   .\tools\board-set-ca.ps1 -Clear                                    xoa CA (ve bo CA cong cong cua VPS)
# Chi nap duoc tai cho (cap USB); khong co duong tu xa. CA duoc giu khi doi chu / reset board.
param([string]$Ca = '', [switch]$Clear, [string]$Com = 'COM3')
$ErrorActionPreference = 'Stop'
if ($Clear) { $pem = '' }
elseif ($Ca) { $pem = ([IO.File]::ReadAllText((Resolve-Path $Ca)) -replace "`r", '').Trim() }
else { throw 'Cho -Ca <file .crt> hoac -Clear' }
$cmd = @{ cmd = 'api'; Method = 'PUT'; Path = '/api/cloud-ca'; Body = @{ Ca = $pem } } | ConvertTo-Json -Compress -Depth 4
& "$PSScriptRoot\board-usb.ps1" -Com $Com $cmd
