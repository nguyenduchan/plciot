#Requires -Version 5.1
<#
.SYNOPSIS
  Nạp token Cloudflare (quyền DNS Edit + Zone Read) vào cloud/.env trên VPS rồi khởi động lại app + Caddy (docs/WEB-DIRECT.md).

.EXAMPLE
  .\cloud\scripts\set-cf-token-vps.ps1            # dán token (gõ ẩn)
  .\cloud\scripts\set-cf-token-vps.ps1 -Clipboard # lấy token từ clipboard (nút Copy của Cloudflare)

.NOTES
  Token chuyển qua SSH bằng stdin (không nằm trong lịch sử lệnh); được kiểm bằng /user/tokens/verify trước khi ghi.
  Có sao lưu .env.bak-cf-<giờ>. Ghi CF_API_TOKEN và WEB_DIRECT_IP (nếu chưa có).
#>
param(
  [string] $Target = $(if ($env:PLCIOT_VPS) { $env:PLCIOT_VPS } else { 'plciot-vps' }),
  [string] $DirectIp = '14.225.224.218',
  [switch] $Clipboard
)
$ErrorActionPreference = 'Stop'

if ($Clipboard) { $token = (Get-Clipboard -Raw).Trim() }
else {
  $secure = Read-Host 'Token Cloudflare' -AsSecureString
  $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()
}
if ($token -notmatch '^[A-Za-z0-9_-]{30,80}$') { throw 'Token không đúng dạng (cfut_… / chuỗi 40 ký tự)' }

$py = @'
import json, os, shutil, sys, time, urllib.request
path = os.environ.get('ES_ENV', '/root/plciot/cloud/.env')
ip = sys.argv[1]
token = sys.stdin.buffer.read().decode('utf-8-sig').strip().lstrip(chr(0xfeff))
req = urllib.request.Request('https://api.cloudflare.com/client/v4/user/tokens/verify', headers={'Authorization': 'Bearer ' + token})
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        ok = json.load(r)['result']['status'] == 'active'
except Exception as e:
    sys.exit('Cloudflare khong nhan token: ' + type(e).__name__)
if not ok:
    sys.exit('Token khong hoat dong')
with open(path, encoding='utf-8') as f:
    old = f.read().splitlines()
backup = path + '.bak-cf-' + time.strftime('%Y%m%d-%H%M%S')
shutil.copy2(path, backup)
os.chmod(backup, 0o600)
new = {'CF_API_TOKEN': token}
have_ip = any(l.partition('=')[0] == 'WEB_DIRECT_IP' and l.partition('=')[2].strip() for l in old)
if not have_ip:
    new['WEB_DIRECT_IP'] = ip
out = [l for l in old if l.partition('=')[0] not in new] + [k + '=' + v for k, v in new.items()]
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print('Da ghi .env (sao luu: ' + backup + ')')
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($py -replace "`r", '')))
$remote = "echo $b64 | base64 -d > /tmp/cf-env.py && python3 /tmp/cf-env.py $DirectIp; rc=`$?; rm -f /tmp/cf-env.py; [ `$rc = 0 ] || exit `$rc; cd /root/plciot/cloud && docker compose up -d app caddy 2>&1 | tail -4"
$ErrorActionPreference = 'Continue'
$token | & ssh -o BatchMode=yes $Target $remote
if ($LASTEXITCODE -ne 0) { throw "Nạp token thất bại ($LASTEXITCODE)" }
Write-Host 'Xong. Caddy sẽ xin chứng chỉ (vài chục giây). Xem: ssh plciot-vps docker logs --tail 20 plciot-caddy'
