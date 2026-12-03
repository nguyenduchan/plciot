#Requires -Version 5.1
<#
.SYNOPSIS
  Nạp khoá đăng nhập Google / Facebook vào cloud/.env trên VPS rồi khởi động lại app.

.EXAMPLE
  .\cloud\scripts\set-oauth-vps.ps1 google
  .\cloud\scripts\set-oauth-vps.ps1 facebook

.NOTES
  Bạn tự chạy và tự dán khoá: Secret nhập ẩn, đi qua stdin của SSH (không nằm trong lịch sử lệnh, không ghi file trên PC).
  Trên VPS chỉ sửa đúng 2 dòng LOGIN_*, có sao lưu .env.bak-oauth-<giờ>.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('google', 'facebook')][string] $Provider,
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' })
)
$ErrorActionPreference = 'Stop'
$keys = if ($Provider -eq 'google') { 'LOGIN_GOOGLE_CLIENT_ID', 'LOGIN_GOOGLE_CLIENT_SECRET' } else { 'LOGIN_FACEBOOK_APP_ID', 'LOGIN_FACEBOOK_APP_SECRET' }

$id = (Read-Host "$($keys[0])").Trim()
$secure = Read-Host "$($keys[1]) (nhập ẩn)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $id -or -not $secret) { throw 'Thiếu ID hoặc Secret.' }

$py = @'
import os, re, shutil, sys, time
path = os.environ.get('OA_ENV', '/root/plciot/cloud/.env')
allowed = {'LOGIN_GOOGLE_CLIENT_ID', 'LOGIN_GOOGLE_CLIENT_SECRET', 'LOGIN_FACEBOOK_APP_ID', 'LOGIN_FACEBOOK_APP_SECRET'}
new = {}
for line in sys.stdin.buffer.read().decode('utf-8-sig').splitlines():
    line = line.strip().lstrip('﻿')
    if not line:
        continue
    k, _, v = line.partition('=')
    if k not in allowed or not re.fullmatch(r'[A-Za-z0-9._~/+=-]{4,256}', v):
        sys.exit('Gia tri khong hop le: ' + k[:40])
    new[k] = v
if len(new) != 2:
    sys.exit('Thieu gia tri')
backup = path + '.bak-oauth-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
with open(path, encoding='utf-8') as f:
    out = [l for l in f.read().splitlines() if l.partition('=')[0] not in new]
out += [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env (sao luu: ' + backup + ')')
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$remote = "echo $b64 | base64 -d > /tmp/oauth-env.py && python3 /tmp/oauth-env.py; rc=`$?; rm -f /tmp/oauth-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app 2>&1 | tail -3; sleep 8; curl -s http://127.0.0.1:3080/api/login/easy/config; echo"
$ErrorActionPreference = 'Continue'
"$($keys[0])=$id`n$($keys[1])=$secret" | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Nạp khoá thất bại ($LASTEXITCODE)" }
Write-Host "Xong. Dòng cuối phải có `"$Provider`":true."
