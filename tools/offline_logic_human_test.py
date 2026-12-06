"""Thử như NGƯỜI THẬT: logic offline của board Waveshare (firmware THẬT chạy trên gw-sim) — chủ trạm duyệt, kỹ thuật viên bật công tắc, mất mạng.

  py tools/offline_logic_human_test.py        (cần gateway-mcu/build-sim/gw-sim.exe: .\\gateway-mcu\\build.ps1 -Sim)

Câu chuyện: trạm bơm nước. DI1 = công tắc "bơm giếng", DI2 = công tắc "bơm tăng áp", DI3 = phao giếng (có nước). DO1 = bơm giếng, DO2 = bơm tăng áp.
Admin soạn chương trình trên webapp → chủ trạm duyệt → server gửi rpc PUT /api/offline kèm mã duyệt (ở đây /sim/rpc đóng vai relay).
Board được cài cloud nhưng KHÔNG nối được (cổng đóng) = mất mạng → chạy logic offline sau DelaySec.
Kiểm: không mã duyệt bị chặn · Rev cũ bị 409 · chương trình sai bị từ chối · bơm giếng chỉ chạy khi có phao (hold) · liên động hai chiều · DO ngoài chương trình giữ nguyên ·
giữ chương trình sau khi board khởi động lại (đọc lại /api/offline).
"""
import json, os, shutil, socket, ssl, subprocess, sys, tempfile, time, urllib.request, urllib.error

sys.stdout.reconfigure(encoding='utf-8')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, 'gateway-mcu', 'build-sim', 'gw-sim.exe')
API, HTTP = 8470, 8471
fails = 0


def ok(c, label, extra=''):
    global fails
    print(('ok   ' if c else 'FAIL ') + label + (f'  [{extra}]' if (extra and not c) else ''), flush=True)
    if not c: fails += 1


data = tempfile.mkdtemp(prefix='offline-human-')
with open(os.path.join(data, 'config.json'), 'w', encoding='utf-8') as fh:
    json.dump({'Config': {'ConfigSchema': 1, 'Site': 'tram-bom', 'Device': 'wsh-bom', 'Mobile': 'Control', 'PollMs': 1000, 'Pack': [], 'Connections': [],
               'CloudHost': '127.0.0.1', 'CloudPort': 1, 'MqttId': 'a1b2c3d4e5f60718', 'CloudUser': 'u', 'CloudPassword': 'p'}, 'Fields': {}, 'Devices': {}}, fh)
DI = os.path.join(data, 'di.txt')


def setdi(mask): open(DI, 'w').write(f'0x{mask:02X}')


setdi(0)
env = dict(os.environ, SIM_DATA=data, SIM_API_PORT=str(API), SIM_HTTP_PORT=str(HTTP), SIM_WINDOW_SEC='600', SIM_RPC_TEST='1')
log = open(os.path.join(data, 'sim.log'), 'w', encoding='utf-8', errors='replace')
CTX = ssl.create_default_context(); CTX.check_hostname = False; CTX.verify_mode = ssl.CERT_NONE


def start():
    p = subprocess.Popen([EXE], env=env, cwd=data, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        try: socket.create_connection(('127.0.0.1', API), 1).close(); break
        except OSError: time.sleep(0.5)
    time.sleep(1)
    return p


def rpc(m, p, b=None, appr=''):
    body = {'m': m, 'p': p, 'b': json.dumps(b) if b is not None else '', 'adm': 'web:admin1'}
    if appr: body['appr'] = appr
    r = urllib.request.Request(f'https://127.0.0.1:{API}/sim/rpc', method='POST', data=json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(r, context=CTX, timeout=30) as resp: st, txt = resp.status, resp.read().decode('utf-8', 'backslashreplace')
    except urllib.error.HTTPError as e: st, txt = e.code, e.read().decode('utf-8', 'backslashreplace')
    try: return st, json.loads(txt)
    except ValueError: return st, {}


def doout():
    """Đầu ra DO1..8 thực (mặt nạ bit) đọc từ /api/offline."""
    st, j = rpc('GET', '/api/offline')
    chs = (j.get('Status') or {}).get('Ch') or j.get('Ch') or []
    return sum(1 << (c['Ch'] - 1) for c in chs if c.get('Out')), j


def wait(pred, sec=12):
    t = time.time()
    while time.time() - t < sec:
        v, j = doout()
        if pred(v): return True, v
        time.sleep(0.5)
    return False, doout()[0]


# Chương trình admin soạn (tương đương DSL):  do1: need di3=1, hold | block do2 | maxon 30m | offline 3s: follow di1
#                                              do2: block do1 | offline 3s: follow di2
PROGRAM = {'TzMin': 420, 'Do': [
    {'Ch': 1, 'Mode': 'follow', 'Di': 1, 'DelaySec': 3, 'Need': [{'Di': 3, 'Is': 1}], 'NeedHold': True, 'Block': [2], 'MaxOnSec': 1800},
    {'Ch': 2, 'Mode': 'follow', 'Di': 2, 'DelaySec': 3, 'Block': [1]},
]}

proc = start()
try:
    st, j = rpc('GET', '/api/offline')
    ok(st == 200 and j.get('Ok'), 'chủ trạm/admin đọc được chương trình hiện tại (trống)', st)
    rev = j.get('Rev', 0)

    st, j = rpc('PUT', '/api/offline', {'Rev': rev, **PROGRAM})
    ok(st == 403 and j.get('Err') == 'owner_approval_required', 'admin tự ghi, KHÔNG có mã chủ trạm duyệt → bị chặn', f'{st} {j}')
    bad = {'TzMin': 420, 'Do': [{'Ch': 1, 'Mode': 'follow', 'Di': 9, 'DelaySec': 3}]}
    st, j = rpc('PUT', '/api/offline', {'Rev': rev, **bad}, appr='owner1#1')
    ok(st == 400 and not j.get('Ok'), 'chương trình sai (DI9) dù đã duyệt → board từ chối, không áp dụng', f'{st} {j}')
    st, j = rpc('PUT', '/api/offline', {'Rev': rev + 99, **PROGRAM}, appr='owner1#1')
    ok(st == 409 and j.get('Err') == 'rev_conflict', 'Rev cũ (KTV vừa sửa tại chỗ) → 409 rev_conflict, không ghi đè', f'{st} {j}')
    st, j = rpc('PUT', '/api/offline', {'Rev': rev, **PROGRAM}, appr='owner1#1')
    ok(st == 200 and j.get('Ok'), 'chủ trạm duyệt → board nhận chương trình', f'{st} {j}')

    # Ngày thường: chủ trạm bật công tắc DI1 nhưng phao giếng cạn (DI3=0) → bơm giếng KHÔNG chạy
    setdi(0b001)
    time.sleep(6)
    v, _ = doout()
    ok(v == 0, 'công tắc bơm giếng BẬT nhưng phao giếng cạn → DO1 vẫn tắt (điều kiện need)', f'DO=0x{v:02X}')
    # Có nước giếng → bơm giếng chạy
    setdi(0b101)
    r, v = wait(lambda m: m & 1)
    ok(r, 'phao giếng có nước (DI3=1) → DO1 bật', f'DO=0x{v:02X}')
    # Bấm thêm công tắc tăng áp khi bơm giếng đang chạy → liên động chặn
    setdi(0b111)
    time.sleep(6)
    v, _ = doout()
    ok(v & 1 and not v & 2, 'bơm giếng đang chạy → bơm tăng áp bị liên động chặn (DO2 tắt)', f'DO=0x{v:02X}')
    # Phao giếng cạn giữa chừng (hold): bơm giếng phải TẮT ngay
    setdi(0b011)
    r, v = wait(lambda m: not m & 1)
    ok(r, 'phao giếng cạn khi đang chạy (hold) → DO1 tự tắt', f'DO=0x{v:02X}')
    r, v = wait(lambda m: m & 2)
    ok(r, 'bơm giếng đã tắt → bơm tăng áp (công tắc DI2 đang bật) được chạy', f'DO=0x{v:02X}')
    # Tắt hết
    setdi(0)
    r, v = wait(lambda m: m == 0)
    ok(r, 'tắt hết công tắc → mọi DO tắt', f'DO=0x{v:02X}')

    # Mất điện có lại: chương trình còn nguyên
    proc.terminate(); proc.wait(10)
    setdi(0b101)
    proc = start()
    st, j = rpc('GET', '/api/offline')
    ok(st == 200 and len(j.get('Do') or []) == 2 and j.get('Rev', 0) > rev, 'board khởi động lại: chương trình đã duyệt vẫn còn', f'{st} rev={j.get("Rev")}')
    r, v = wait(lambda m: m & 1, 15)
    ok(r, 'sau khi có điện lại, mất mạng + phao có nước → bơm giếng chạy theo chương trình đã lưu', f'DO=0x{v:02X}')
finally:
    proc.terminate()
    try: proc.wait(10)
    except Exception: proc.kill()
    log.close()
    if fails: print(open(os.path.join(data, 'sim.log'), encoding='utf-8', errors='replace').read()[-3000:])
    shutil.rmtree(data, ignore_errors=True)
print('\nTẤT CẢ OK' if not fails else f'\n{fails} FAIL')
sys.exit(1 if fails else 0)
