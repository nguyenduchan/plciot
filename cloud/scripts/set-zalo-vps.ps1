#Requires -Version 5.1
<#
.SYNOPSIS
  Bật Zalo ZNS (qua eSMS) trong cloud/.env trên VPS rồi khởi động lại app.

.EXAMPLE
  .\cloud\scripts\set-zalo-vps.ps1
  .\cloud\scripts\set-zalo-vps.ps1 -Off

.NOTES
  Khoá eSMS nạp trước bằng set-esms-vps.ps1 (dùng chung). Ở đây chỉ nhập OA ID và ID mẫu (không phải bí mật).
  Bỏ trống mẫu mã xác thực = giữ nguyên. Trên VPS chỉ sửa các dòng tương ứng, có sao lưu .env.bak-zalo-<giờ>.
  Các bước đăng ký OA / mẫu: docs/ALERT-CALL-SMS.md §Zalo.
#>
param(
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' }),
  [switch] $Off
)
$ErrorActionPreference = 'Stop'

if ($Off) {
  $lines = @('ALERT_ZALO_PROVIDER=')
} else {
  $oa = (Read-Host 'Zalo OA ID').Trim()
  $template = (Read-Host 'ID mẫu ZNS cảnh báo').Trim()
  $otp = (Read-Host 'ID mẫu ZNS mã xác thực (Enter = chưa có, mã vẫn đi SMS)').Trim()
  $sandbox = (Read-Host 'Chạy thử: Zalo không gửi thật, không tính tiền? (c/k, Enter = c)').Trim()
  if ($oa -notmatch '^\d{5,32}$') { throw 'OA ID phải là dãy số.' }
  if ($template -notmatch '^\d{1,20}$' -or ($otp -and $otp -notmatch '^\d{1,20}$')) { throw 'ID mẫu phải là dãy số.' }
  $lines = @('ALERT_ZALO_PROVIDER=esms', "ALERT_ZALO_OA_ID=$oa", "ALERT_ZALO_TEMPLATE=$template", "ALERT_ZALO_SANDBOX=$(if ($sandbox -eq 'k') { '0' } else { '1' })")
  if ($otp) { $lines += "ALERT_ZALO_OTP_TEMPLATE=$otp" }
}

$py = @'
import os, re, shutil, sys, time
path = os.environ.get('ES_ENV', '/root/plciot/cloud/.env')
rules = {
    'ALERT_ZALO_PROVIDER': r'(esms)?',
    'ALERT_ZALO_OA_ID': r'\d{5,32}',
    'ALERT_ZALO_TEMPLATE': r'\d{1,20}',
    'ALERT_ZALO_OTP_TEMPLATE': r'\d{1,20}',
    'ALERT_ZALO_SANDBOX': r'[01]',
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
if 'ALERT_ZALO_PROVIDER' not in new:
    sys.exit('Thieu cau hinh')
with open(path, encoding='utf-8') as f:
    old = f.read().splitlines()
if new['ALERT_ZALO_PROVIDER'] and not all(any(l.startswith(k + '=') and l.partition('=')[2].strip() for l in old) for k in ('ALERT_ESMS_API_KEY', 'ALERT_ESMS_SECRET')):
    sys.exit('Chua co khoa eSMS: chay set-esms-vps.ps1 truoc')
backup = path + '.bak-zalo-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
out = [l for l in old if l.partition('=')[0] not in new] + [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env (sao luu: ' + backup + ')')
'@
$check = "import('./src/alertProviders.js').then(m=>{const c=m.loadProviders();const n=(p)=>p?p.name:'TAT';console.log('KENH goi='+n(c.voice)+' sms='+n(c.sms)+' zalo='+n(c.zalo))})"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$js64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($check))
$remote = "echo $b64 | base64 -d > /tmp/zalo-env.py && python3 /tmp/zalo-env.py; rc=`$?; rm -f /tmp/zalo-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app 2>&1 | tail -3; sleep 8; docker exec plciot-app node -e `"`$(echo $js64 | base64 -d)`""
# PowerShell 5.1 làm mất dấu nháy kép khi truyền tham số cho exe: thoát chúng trước
$remote = $remote -replace '"', '\"'
$ErrorActionPreference = 'Continue'
($lines -join "`n") | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Cấu hình Zalo thất bại ($LASTEXITCODE)" }
Write-Host 'Xong. Dòng "KENH ..." cho biết kênh nào đã bật.'
