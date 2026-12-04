#Requires -Version 5.1
<#
.SYNOPSIS
  Nạp token bot Telegram (cảnh báo) vào cloud/.env trên VPS rồi khởi động lại app.

.EXAMPLE
  .\cloud\scripts\set-telegram-vps.ps1
  .\cloud\scripts\set-telegram-vps.ps1 -Off

.NOTES
  Token lấy ở @BotFather, gõ ẩn, chuyển qua SSH bằng stdin (không nằm trong lịch sử lệnh). Token được kiểm bằng getMe trước khi ghi.
  Một token chỉ một tiến trình được long polling. Có sao lưu .env.bak-tg-<giờ>. docs/ALERT-CALL-SMS.md §Telegram.
#>
param(
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' }),
  [switch] $Off
)
$ErrorActionPreference = 'Stop'

$token = ''
if (-not $Off) {
  $secure = Read-Host 'Token bot Telegram (từ @BotFather)' -AsSecureString
  $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()
  if ($token -notmatch '^\d{5,15}:[A-Za-z0-9_-]{30,64}$') { throw 'Token không đúng dạng 123456789:AA…' }
}

$py = @'
import json, os, re, shutil, sys, time, urllib.request
path = os.environ.get('ES_ENV', '/root/plciot/cloud/.env')
token = sys.stdin.buffer.read().decode('utf-8-sig').strip().lstrip(chr(0xfeff))
name = ''
if token:
    if not re.fullmatch(r'\d{5,15}:[A-Za-z0-9_-]{30,64}', token):
        sys.exit('Token khong hop le')
    try:
        with urllib.request.urlopen('https://api.telegram.org/bot' + token + '/getMe', timeout=15) as r:
            name = json.load(r)['result']['username']
    except Exception as e:
        sys.exit('Telegram khong nhan token: ' + type(e).__name__)
new = {'TELEGRAM_BOT_TOKEN': token, 'TELEGRAM_BOT_USERNAME': name, 'TELEGRAM_BOT_POLLING': 'true' if token else ''}
with open(path, encoding='utf-8') as f:
    old = f.read().splitlines()
backup = path + '.bak-tg-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
out = [l for l in old if l.partition('=')[0] not in new] + [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env, bot: ' + ('@' + name if name else 'TAT') + ' (sao luu: ' + backup + ')')
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$remote = "echo $b64 | base64 -d > /tmp/tg-env.py && python3 /tmp/tg-env.py; rc=`$?; rm -f /tmp/tg-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app 2>&1 | tail -3"
$ErrorActionPreference = 'Continue'
$token | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Cấu hình Telegram thất bại ($LASTEXITCODE)" }
Write-Host 'Xong. Chưa deploy code Telegram thì chạy tiếp: .\cloud\scripts\sync-vps.ps1 -Build'
