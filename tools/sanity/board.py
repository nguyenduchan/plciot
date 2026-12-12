"""Điều kiện phía board Waveshare: nói chuyện qua cáp USB (bản firmware dev) — bấm BOOT ảo, đọc IP."""
import json, subprocess

_PS = r'''
$p = New-Object System.IO.Ports.SerialPort '{port}',115200
$p.DtrEnable=$true; $p.RtsEnable=$false; $p.Encoding=[Text.Encoding]::UTF8; $p.Open()
Start-Sleep -Milliseconds 1500; $null = $p.ReadExisting()
$p.Write('{line}' + "`n")
$out=''; $end=(Get-Date).AddSeconds(12)
while ((Get-Date) -lt $end) {{ $out += $p.ReadExisting(); if ($out -match '@@\{{.*\}}\r?\n') {{ break }}; Start-Sleep -Milliseconds 200 }}
$p.Close(); $out
'''


def command(port, obj):
    """Gửi một lệnh JSON, trả phản hồi "@@{…}" (None nếu board không trả lời)."""
    line = json.dumps(obj, separators=(',', ':'))
    r = subprocess.run(['powershell', '-NoProfile', '-Command', _PS.format(port=port, line=line)], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    for row in r.stdout.splitlines():
        if '@@{' in row:
            try:
                return json.loads(row[row.index('@@{') + 2:])
            except ValueError:
                pass
    return None


def press_boot(port):
    r = command(port, {'cmd': 'dev.boot', 'Ms': 300})
    if not r or not r.get('Ok'):
        raise RuntimeError(f'board không nhận lệnh BOOT ảo qua {port} (cần firmware dev): {r}')


def address(port):
    r = command(port, {'cmd': 'info'})
    return (r or {}).get('Wifi', {}).get('Ip') or None
