#Requires -Version 5.1
<#
.SYNOPSIS
  Nạp khoá nhà cung cấp gọi / SMS khác (Stringee, SpeedSMS) vào cloud/.env trên VPS, khởi động lại app và gửi thử một SMS.

.EXAMPLE
  .\cloud\scripts\set-provider-vps.ps1 -Provider stringee
  .\cloud\scripts\set-provider-vps.ps1 -Provider speedsms
  .\cloud\scripts\set-provider-vps.ps1 -Provider stringee-sms
  .\cloud\scripts\set-provider-vps.ps1 -Provider speedsms -Activate     # chuyển kênh SMS của hệ thống sang nhà cung cấp này

.NOTES
  Bạn tự chạy và tự dán khoá: khoá bí mật nhập ẩn, đi qua stdin của SSH (không nằm trong lịch sử lệnh, không ghi file trên PC).
  Trên VPS chỉ sửa các dòng tương ứng, có sao lưu .env.bak-provider-<giờ>. docs/ALERT-CALL-SMS.md.
#>
param(
  [Parameter(Mandatory = $true)] [ValidateSet('stringee', 'speedsms', 'stringee-sms')] [string] $Provider,
  [switch] $Activate,   # SMS: không có cờ này thì chỉ lưu khoá và gửi thử, kênh SMS đang chạy giữ nguyên
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' })
)
$ErrorActionPreference = 'Stop'

function Read-Secret([string] $Prompt) {
  $secure = Read-Host "$Prompt (nhập ẩn)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

if ($Provider -eq 'stringee') {
  $sid = (Read-Host 'Stringee API Key SID (SK...)').Trim()
  $secret = Read-Secret 'Stringee API Key Secret'
  $from = (Read-Host 'Đầu số gọi ra (dạng 84...; Enter = chưa có số, chỉ lưu và kiểm tra khoá)').Trim() -replace '[\s+]', ''
  if (-not $sid -or -not $secret) { throw 'Thiếu khoá.' }
  $lines = @("ALERT_STRINGEE_KEY_SID=$sid", "ALERT_STRINGEE_KEY_SECRET=$secret")
  if ($from) {
    if ($from -notmatch '^\d{8,15}$') { throw 'Đầu số không hợp lệ.' }
    if ($from -match '^(0|84)[35789]\d{8}$') { throw 'Đây là số di động. Cần đầu số do Stringee cấp; chưa có thì chạy lại và bấm Enter.' }
    $channels = (Read-Host 'Số cuộc gọi đồng thời của gói (Enter = 4)').Trim()
    if (-not $channels) { $channels = '4' }
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $eventKey = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
    $lines += @("ALERT_STRINGEE_FROM=$from", "ALERT_STRINGEE_EVENT_KEY=$eventKey", "ALERT_VOICE_CHANNELS=$channels", 'ALERT_VOICE_PROVIDER=stringee', 'ALERT_OTP_CHANNEL=voice')
  }
} elseif ($Provider -eq 'speedsms') {
  $token = Read-Secret 'SpeedSMS access token'
  $type = (Read-Host 'Loại SMS (2 = CSKH, 3 = Brandname riêng, 4 = Brandname mặc định Notify, 5 = app Android, 6 = đầu số cố định; Enter = 4)').Trim()
  if (-not $type) { $type = '4' }
  $sender = (Read-Host 'Sender (Brandname đã đăng ký / deviceId Android; Enter = trống)').Trim()
  if (-not $token) { throw 'Thiếu token.' }
  $lines = @("ALERT_SPEEDSMS_TOKEN=$token", "ALERT_SPEEDSMS_TYPE=$type", "ALERT_SPEEDSMS_SENDER=$sender")
  if ($Activate) { $lines += 'ALERT_SMS_PROVIDER=speedsms' }
} else {
  $sid = (Read-Host 'Stringee API Key SID (SK...)').Trim()
  $secret = Read-Secret 'Stringee API Key Secret'
  $brand = (Read-Host 'Brandname SMS đã đăng ký với Stringee').Trim()
  if (-not $sid -or -not $secret -or -not $brand) { throw 'Thiếu khoá hoặc Brandname (Stringee chỉ gửi SMS bằng Brandname).' }
  $lines = @("ALERT_STRINGEE_KEY_SID=$sid", "ALERT_STRINGEE_KEY_SECRET=$secret", "ALERT_STRINGEE_BRANDNAME=$brand")
  if ($Activate) { $lines += 'ALERT_SMS_PROVIDER=stringee' }
}
$smsName = @{ speedsms = 'speedsms'; 'stringee-sms' = 'stringee' }[$Provider]
$testPhone = ''
if ($smsName) {
  $testPhone = (Read-Host 'Số của bạn để gửi thử một SMS có tính phí (dạng 09...; Enter = không gửi)').Trim()
  if ($testPhone -and $testPhone -notmatch '^0[35789]\d{8}$') { throw 'Số di động không hợp lệ.' }
}

$py = @'
import os, re, shutil, sys, time
path = os.environ.get('ES_ENV', '/root/plciot/cloud/.env')
rules = {
    'ALERT_STRINGEE_KEY_SID': r'SK[A-Za-z0-9._-]{6,128}',
    'ALERT_STRINGEE_KEY_SECRET': r'[A-Za-z0-9._~/+=-]{8,256}',
    'ALERT_STRINGEE_FROM': r'\d{8,15}',
    'ALERT_STRINGEE_EVENT_KEY': r'[0-9a-f]{48}',
    'ALERT_VOICE_CHANNELS': r'\d{1,3}',
    'ALERT_VOICE_PROVIDER': r'stringee',
    'ALERT_OTP_CHANNEL': r'voice',
    'ALERT_SPEEDSMS_TOKEN': r'[A-Za-z0-9._~/+=-]{8,256}',
    'ALERT_SPEEDSMS_TYPE': r'[23456]',
    'ALERT_STRINGEE_BRANDNAME': r'[A-Za-z0-9._ -]{1,11}',
    'ALERT_SPEEDSMS_SENDER': r'[A-Za-z0-9._ -]{0,32}',
    'ALERT_SMS_PROVIDER': r'speedsms|stringee',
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
if not new:
    sys.exit('Khong co gi de ghi')
with open(path, encoding='utf-8') as f:
    old = f.read().splitlines()
# giu khoa su kien cu: Event URL da khai tren Stringee khong phai sua lai
for l in old:
    k, _, v = l.partition('=')
    if k == 'ALERT_STRINGEE_EVENT_KEY' and k in new and re.fullmatch(rules[k], v):
        new[k] = v
backup = path + '.bak-provider-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
out = [l for l in old if l.partition('=')[0] not in new] + [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env (sao luu: ' + backup + ')')
if 'ALERT_STRINGEE_EVENT_KEY' in new:
    print('Khai Event URL cua dau so tren trang Stringee:')
    print('  https://plc.dieukhientudong.net/api/alerts/cb/stringee/event/' + new['ALERT_STRINGEE_EVENT_KEY'])
'@
$check = "import('./src/alertProviders.js').then(m=>{const c=m.loadProviders();const n=(p)=>p?p.name:'TAT';console.log('KENH goi='+n(c.voice)+' sms='+n(c.sms)+' zalo='+n(c.zalo))})"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$js64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($check))
$remote = "echo $b64 | base64 -d > /tmp/provider-env.py && python3 /tmp/provider-env.py; rc=`$?; rm -f /tmp/provider-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app 2>&1 | tail -3; sleep 8; docker exec plciot-app node -e `"`$(echo $js64 | base64 -d)`""
# PowerShell 5.1 làm mất dấu nháy kép khi truyền tham số cho exe: thoát chúng trước
$remote = $remote -replace '"', '\"'
$ErrorActionPreference = 'Continue'
($lines -join "`n") | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Nạp khoá thất bại ($LASTEXITCODE)" }
Write-Host 'Xong. Dòng "KENH ..." cho biết kênh nào đang bật cho hệ thống.'
if ($Provider -like 'stringee*') {
  # gọi một API chỉ đọc (nhật ký cuộc gọi) để biết khoá có đúng không; không in khoá, không tốn tiền
  $verify = "import('./src/alertProviders.js').then(async m=>{const t=m.stringeeToken(process.env.ALERT_STRINGEE_KEY_SID,process.env.ALERT_STRINGEE_KEY_SECRET);const r=await fetch('https://api.stringee.com/v1/call/log?limit=1',{headers:{'X-STRINGEE-AUTH':t},signal:AbortSignal.timeout(12000)});const b=await r.json().catch(()=>({}));console.log('KIEM TRA KHOA Stringee: HTTP',r.status,'r='+b.r,String(b.message||b.msg||'').slice(0,80))}).catch(e=>console.log('KIEM TRA KHOA loi',e.name))"
  $v64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($verify))
  $cmd = "docker exec plciot-app node -e `"`$(echo $v64 | base64 -d)`"" -replace '"', '\"'
  & ssh -o BatchMode=yes $Target $cmd
  Write-Host 'r=0 là khoá đúng.'
}
if ($testPhone) {
  $code = Get-Random -Minimum 100000 -Maximum 999999
  $send = "import('./src/alertProviders.js').then(async m=>{const p=m.loadProviders({...process.env,ALERT_SMS_PROVIDER:'$smsName',ALERT_VOICE_PROVIDER:'',ALERT_ZALO_PROVIDER:''}).sms;if(!p){console.log('thieu cau hinh');return}const r=await p.send({phone:'$testPhone',text:'[GUI THU] Tin thu he thong canh bao. Ma thu $code.',requestId:'t$code'});console.log('GUI THU ma=$code',r.state,r.error||'',r.ref||'')})"
  $s64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($send))
  $cmd = "docker exec plciot-app node -e `"`$(echo $s64 | base64 -d)`"" -replace '"', '\"'
  & ssh -o BatchMode=yes $Target $cmd
  Write-Host 'accepted = nhà cung cấp đã nhận yêu cầu; hãy xem điện thoại để biết tin có tới.'
}
