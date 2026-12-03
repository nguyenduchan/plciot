#Requires -Version 5.1
<#
.SYNOPSIS
  Nạp khoá eSMS (gọi tự động / SMS) vào cloud/.env trên VPS rồi khởi động lại app.

.EXAMPLE
  .\cloud\scripts\set-esms-vps.ps1

.NOTES
  Bạn tự chạy và tự dán khoá: Secret nhập ẩn, đi qua stdin của SSH (không nằm trong lịch sử lệnh, không ghi file trên PC).
  Bật kênh SMS (đầu số cố định hoặc Brandname); có kịch bản gọi → bật thêm kênh gọi; tuỳ chọn bật đăng nhập bằng mã SMS.
  Bỏ trống = giữ nguyên. Trên VPS chỉ sửa các dòng tương ứng, có sao lưu .env.bak-esms-<giờ>. docs/ALERT-CALL-SMS.md.
#>
param(
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' })
)
$ErrorActionPreference = 'Stop'

$key = (Read-Host 'eSMS ApiKey').Trim()
$secure = Read-Host 'eSMS SecretKey (nhập ẩn)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $key -or -not $secret) { throw 'Thiếu ApiKey hoặc SecretKey.' }

$voice = (Read-Host 'ID kịch bản gọi tự động (Enter = chưa có)').Trim()
$brand = (Read-Host 'Brandname SMS đã duyệt (Enter = dùng SMS thường, đầu số cố định)').Trim()
$login = (Read-Host 'Bật đăng nhập bằng mã SMS cho mọi người? (c/k, Enter = k)').Trim()
$sandbox = (Read-Host 'Chạy thử: SMS không gửi thật, không tính tiền? (c/k, Enter = c)').Trim()
$only = (Read-Host 'Chỉ cho phép gateway (site/device, cách nhau dấu phẩy; * = mọi gateway; Enter = giữ nguyên)').Trim()

$lines = @("ALERT_ESMS_API_KEY=$key", "ALERT_ESMS_SECRET=$secret", "ALERT_ESMS_SANDBOX=$(if ($sandbox -eq 'k') { '0' } else { '1' })")
if ($voice) { $lines += "ALERT_ESMS_VOICE_TEMPLATE=$voice", 'ALERT_VOICE_PROVIDER=esms' }
$lines += 'ALERT_SMS_PROVIDER=esms'
if ($brand) { $lines += "ALERT_ESMS_BRANDNAME=$brand", 'ALERT_ESMS_SMS_TYPE=2' } else { $lines += 'ALERT_ESMS_SMS_TYPE=8' }
if ($login -eq 'c') { $lines += 'LOGIN_SMS_ENABLED=true' }
if ($only) { $lines += "ALERT_GATEWAYS=$($only -replace '\s', '')" }

$py = @'
import os, re, shutil, sys, time
path = os.environ.get('ES_ENV', '/root/plciot/cloud/.env')
rules = {
    'ALERT_ESMS_API_KEY': r'[A-Za-z0-9._-]{8,128}',
    'ALERT_ESMS_SECRET': r'[A-Za-z0-9._~/+=-]{8,256}',
    'ALERT_ESMS_SANDBOX': r'[01]',
    'ALERT_ESMS_VOICE_TEMPLATE': r'[A-Za-z0-9-]{1,64}',
    'ALERT_VOICE_PROVIDER': r'esms',
    'ALERT_SMS_PROVIDER': r'esms',
    'ALERT_ESMS_SMS_TYPE': r'[28]',
    'ALERT_ESMS_BRANDNAME': r'[A-Za-z0-9._-]{2,20}',
    'LOGIN_SMS_ENABLED': r'true',
    'ALERT_GATEWAYS': r'[A-Za-z0-9_.*/,-]{1,500}',
}
new = {}
for line in sys.stdin.buffer.read().decode('utf-8-sig').splitlines():
    line = line.strip().lstrip('﻿')
    if not line:
        continue
    k, _, v = line.partition('=')
    if k not in rules or not re.fullmatch(rules[k], v):
        sys.exit('Gia tri khong hop le: ' + k[:40])
    new[k] = v
if 'ALERT_ESMS_API_KEY' not in new or 'ALERT_ESMS_SECRET' not in new:
    sys.exit('Thieu khoa')
backup = path + '.bak-esms-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
with open(path, encoding='utf-8') as f:
    out = [l for l in f.read().splitlines() if l.partition('=')[0] not in new]
out += [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env (sao luu: ' + backup + ')')
'@
$check = "import('./src/alertProviders.js').then(m=>{const c=m.loadProviders();const n=(p)=>p?p.name:'TAT';console.log('KENH goi='+n(c.voice)+' sms='+n(c.sms))})"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$js64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($check))
$remote = "echo $b64 | base64 -d > /tmp/esms-env.py && python3 /tmp/esms-env.py; rc=`$?; rm -f /tmp/esms-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app 2>&1 | tail -3; sleep 8; docker exec plciot-app node -e `"`$(echo $js64 | base64 -d)`""
# PowerShell 5.1 làm mất dấu nháy kép khi truyền tham số cho exe: thoát chúng trước
$remote = $remote -replace '"', '\"'
$ErrorActionPreference = 'Continue'
($lines -join "`n") | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Nạp khoá thất bại ($LASTEXITCODE)" }
Write-Host 'Xong. Dòng "KENH ..." cho biết kênh nào đã bật.'
