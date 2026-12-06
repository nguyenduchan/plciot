"""Thử tự động phần modem 4G USR-DR502 của board Waveshare (gateway-mcu/src/modem.cpp) trên bản giả lập gw-sim + modem giả.

  python tools/modem_test.py            (cần gateway-mcu/build-sim/gw-sim.exe: .\\gateway-mcu\\build.ps1 -Sim)

Chỉ chứng minh firmware làm đúng theo tài liệu hãng — KHÔNG chứng minh modem thật trả lời như vậy (docs/MODEM-4G.md).
"""
import json, os, shutil, socket, ssl, subprocess, sys, tempfile, time, urllib.request, urllib.error
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dr502_sim import Modem

sys.stdout.reconfigure(encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, 'gateway-mcu', 'build-sim', 'gw-sim.exe')
API, HTTP, RS = 8470, 8471, 5487
fails = 0
TOKEN = ''


def ok(c, label):
    global fails
    print(('ok   ' if c else 'FAIL ') + label, flush=True)
    if not c: fails += 1


modem = Modem(); modem.serve(RS)
data = tempfile.mkdtemp(prefix='modem-')
with open(os.path.join(data, 'config.json'), 'w', encoding='utf-8') as fh:
    json.dump({'Config': {'ConfigSchema': 1, 'Site': 'factory1', 'Device': 'wsh-test', 'Mobile': 'Off', 'PollMs': 1000, 'Pack': [], 'Connections': [],
                          'CloudApiUrl': 'http://127.0.0.1:9'}, 'Fields': {}, 'Devices': {}}, fh)
with open(os.path.join(data, 'tpl.json'), 'w', encoding='utf-8') as fh:
    json.dump({'rev': 1, 'templates': [{'id': 'md02', 'name': 'Cảm biến', 'brand': 'x', 'model': 'x', 'icon': 'env', 'serial': {'baud': 9600, 'parity': 'None'},
               'test': ['t'], 'fields': [{'key': 't', 'label': 'Nhiệt độ', 'fc': 4, 'addr': 1, 'type': 'Int16', 'order': 'AB', 'scale': 10, 'unit': '°C',
                                          'access': 'r', 'kind': 'gauge', 'show': True}]}]}, fh)
env = dict(os.environ, SIM_DATA=data, SIM_API_PORT=str(API), SIM_HTTP_PORT=str(HTTP), SIM_MBS_PORT='5504', SIM_RS485_TCP=f'127.0.0.1:{RS}',
           SIM_WINDOW_SEC='600', SIM_RPC_TEST='1')
CTX = ssl.create_default_context(); CTX.check_hostname = False; CTX.verify_mode = ssl.CERT_NONE
proc = log = None


def start(name):
    global proc, log
    log = open(os.path.join(data, name), 'w', encoding='utf-8', errors='replace')
    proc = subprocess.Popen([EXE], env=env, cwd=data, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        try: socket.create_connection(('127.0.0.1', API), 1).close(); break
        except OSError: time.sleep(0.5)
    time.sleep(1)


def req(method, path, body=None, token=None):
    r = urllib.request.Request(f'https://127.0.0.1:{API}{path}', method=method, data=json.dumps(body).encode() if body is not None else None,
                               headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (TOKEN if token is None else token)})
    try:
        with urllib.request.urlopen(r, context=CTX, timeout=30) as resp: st, txt = resp.status, resp.read().decode('utf-8', 'backslashreplace')
    except urllib.error.HTTPError as e: st, txt = e.code, e.read().decode('utf-8', 'backslashreplace')
    try: return st, json.loads(txt)
    except ValueError: return st, {}


def md():
    return req('GET', '/api/m/state')[1].get('Modem', {})


def until(cond, sec, label):
    t0 = time.time(); m = {}
    while time.time() - t0 < sec:
        m = md()
        if m and cond(m): return m
        time.sleep(0.5)
    print('     quá hạn chờ', label, json.dumps(m, ensure_ascii=False)[:600])
    return m


def run(op, sec=90):
    """Xếp một việc (chờ nếu modem đang bận kiểm tra định kỳ) rồi chờ xong."""
    for _ in range(80):
        st, j = req('POST', '/api/m/modem/run', {'Op': op})
        if st != 409 or 'bận' not in j.get('Msg', ''): break
        time.sleep(0.5)
    if st != 200: return {'_st': st, **j}
    time.sleep(0.3)
    return until(lambda m: not m['Busy'], sec, op)


def put(body):
    for _ in range(80):
        st, j = req('PUT', '/api/m/modem', body)
        if 'đang bận' not in j.get('Msg', ''): return st, j
        time.sleep(0.5)
    return st, j


try:
    start('sim.log')
    st, j = req('POST', '/api/m/login', {'Name': 'Anh Tư'}, token='')
    TOKEN = j.get('Token', '')
    ok(st == 200 and TOKEN, 'đăng nhập KTV')
    m = md()
    ok(m.get('Enabled') is False and m.get('Apn') == 'v-internet' and m.get('Baud') == 115200 and m.get('SmsNumber') == '191', 'mặc định: tắt, APN v-internet, 115200, tổng đài 191')
    st, j = req('POST', '/api/m/modem/run', {'Op': 'balance'})
    ok(st == 409 and 'Chưa bật' in j.get('Msg', ''), 'chưa bật → không chạy việc')
    base = {'Enabled': True, 'Apn': 'v-internet', 'User': '', 'Pass': '', 'Auth': 0, 'Baud': 115200, 'CheckHours': 0}
    for bad, what in (({'Apn': 'v-internet,,,0'}, 'APN có dấu phẩy'), ({'Apn': 'a\r\nAT+CLEAR'}, 'APN chèn lệnh AT'), ({'Apn': ''}, 'APN trống'),
                      ({'Pass': 'a b'}, 'mật khẩu có khoảng trắng'), ({'Baud': 1234}, 'baud lạ'), ({'Auth': 5}, 'auth sai'), ({'CheckHours': 1}, 'tự kiểm tra quá dày')):
        st, j = put({**base, **bad})
        ok(st == 400 and not j.get('Ok'), f'từ chối: {what} — {j.get("Msg")}')
    st, j = req('POST', '/api/m/device', {'Template': 'md02', 'Unit': 1, 'Title': 'Nhiệt kho'})
    child = j.get('Child'); ok(j.get('Ok'), 'thêm thiết bị RS485 khi modem tắt')
    st, j = put(base)
    ok(st == 400 and 'cổng RS485 riêng' in j.get('Msg', ''), f'còn thiết bị RS485 → không bật được modem: {j.get("Msg")}')
    ok(req('POST', '/api/m/remove', {'Child': child})[1].get('Ok'), 'xoá thiết bị RS485')
    time.sleep(2); modem.stray = b''

    st, j = put({**base, 'User': 'u1', 'Pass': 'bimat', 'Auth': 1})
    ok(j.get('Ok'), 'bật modem')
    m = until(lambda x: not x['Busy'] and x.get('Info'), 40, 'apply')
    s = modem.saved
    ok(s['WKMOD'] == 'NET' and s['APN'] == 'v-internet,u1,bimat,1' and s['SOCKAEN'] == 'OFF' and s['NATEN'] == 'OFF' and s['RSTIM'] == '0' and modem.saves == 1,
       f'cấu hình xuống modem và lưu một lần: {s["APN"]}, saves={modem.saves}, err={m.get("Err")}')
    i = m.get('Info', {})
    ok(i.get('Lte') and i.get('Csq') == 23 and i.get('Dbm') == -67 and i.get('Number') == '84961234567' and i.get('Iccid') == '89840480001234567890'
       and i.get('Imei') == '864333040712457' and i.get('Ip') == '10.1.167.22' and i.get('Apn') == 'v-internet', f'đọc thông tin SIM: {i}')
    ok(m.get('HasPass') is True and 'bimat' not in json.dumps(m), 'mật khẩu APN không trả về')
    m = run('info')
    ok(modem.saves == 1 and not m.get('Err'), 'đọc lại: không ghi flash modem')
    put({**{k: v for k, v in base.items() if k != 'Pass'}, 'User': 'u1', 'Auth': 1}); until(lambda x: not x['Busy'] and x.get('Info'), 40, 'apply2')
    ok(modem.saved['APN'] == 'v-internet,u1,bimat,1', 'không gửi mật khẩu = giữ mật khẩu cũ')
    st, j = put(base); until(lambda x: not x['Busy'] and x.get('Info'), 40, 'apply3')
    ok(modem.saved['APN'] == 'v-internet,,,0', 'xoá tài khoản APN')

    st, j = req('POST', '/api/m/device', {'Template': 'md02', 'Unit': 1, 'Title': 'x'})
    ok(not j.get('Ok') and 'modem 4G' in j.get('Msg', ''), f'modem bật → không thêm được thiết bị RS485: {j.get("Msg")}')
    st, j = req('POST', '/api/m/probe', {'Template': 'md02', 'Unit': 1})
    ok(not j.get('Ok') and 'modem 4G' in j.get('Msg', '') and not modem.stray and not modem.sms, f'đọc thử RS485 không ghi gì ra dây của modem: {j.get("Msg")}')

    m = run('balance')
    q = {x['Id']: x for x in m.get('Queries', [])}
    ok(q['balance'].get('Text') == modem.replies['TK'] and not q['balance'].get('Err'), f'hỏi số dư: {q["balance"]}')
    ok(modem.sms == [('191', 'TK')], f'chỉ gửi đúng một tin "TK" tới 191: {modem.sms}')
    ok(modem.saved['WKMOD'] == 'NET' and not modem.at, 'hỏi xong: modem trở lại chế độ mạng, thoát lệnh AT')
    m = run('data')
    ok({x['Id']: x for x in m['Queries']}['data'].get('Text') == modem.replies['KTTK'] and modem.sms[-1] == ('191', 'KTTK'), 'hỏi dung lượng data (KTTK)')
    m = run('promo')
    p = {x['Id']: x for x in m['Queries']}['promo']
    ok(p.get('Err') and not p.get('Text') and modem.saved['WKMOD'] == 'NET', f'tổng đài không trả lời → báo lỗi, vẫn về chế độ mạng: {p.get("Err")}')
    st, j = req('POST', '/api/m/modem/run', {'Op': 'AT+CLEAR'})
    ok(st == 409 and 'AT+CLEAR' not in modem.lines, 'không gửi được lệnh tuỳ ý')

    modem.net = (None, 'LTE')
    m = run('info')
    ok(m['Info']['Lte'] and m['Info']['SysInfo'] == 'LTE', f'SYSINFO chỉ có tên mạng (không có số) vẫn nhận là 4G: {m["Info"].get("SysInfo")}')
    modem.net = (None, 'No Network')
    m = run('info')
    ok(not m['Info']['Lte'], 'SYSINFO "No Network" không có số → không phải 4G')
    modem.net = (4, 'LTE'); run('info')
    modem.net = (2, 'GSM/GPRS'); r0 = modem.restarts
    m = until(lambda x: x.get('Restarts', 0) >= 1, 60, 'khởi động lại khi không ở 4G')
    ok(m.get('Restarts', 0) >= 1 and 'AT+Z' in modem.lines and modem.restarts > r0, 'không ở 4G 3 lần liền → board khởi động lại modem (AT+Z)')
    modem.net = (4, 'LTE')
    m = until(lambda x: not x['Busy'] and x.get('Info', {}).get('Lte') and x.get('NonLte') == 0, 40, 'về LTE')
    ok(m.get('NonLte') == 0 and m['Info']['Lte'], 'về lại 4G → xoá bộ đếm')
    ok(not any(k in x for x in modem.lines for k in ('CUSD', 'CNMP', 'CLEAR')), 'không dùng lệnh ngoài tài liệu / không xoá modem')

    modem.dead = True
    m = run('info')
    ok('nguồn' in m.get('Err', '') and not m.get('Info'), f'modem mất nguồn → báo rõ: {m.get("Err")}')
    modem.dead = False
    m = run('info')
    ok(not m.get('Err') and m.get('Info', {}).get('Lte'), 'có nguồn lại → đọc được')

    st, j = req('POST', '/sim/rpc', {'m': 'PUT', 'p': '/api/m/modem', 'b': json.dumps(base), 'adm': 'PC kỹ sư'})
    st2, j2 = req('POST', '/sim/rpc', {'m': 'POST', 'p': '/api/m/modem/run', 'b': '{"Op":"balance"}', 'adm': 'PC kỹ sư'})
    ok(st == 403 and st2 == 403, 'từ xa (GatewayAdmin): không đổi được cài đặt modem, không gửi tin được')
    ok(req('GET', '/api/m/state', token='sai')[0] == 401, 'không có phiên → 401')

    saves = modem.saves
    proc.kill(); proc.wait(); log.close(); time.sleep(1)
    start('sim2.log')
    open(os.path.join(data, 'boot.txt'), 'w').close(); time.sleep(1.5)
    TOKEN = req('POST', '/api/m/login', {'Name': 'Anh Tư'}, token='')[1].get('Token', '')
    m = until(lambda x: not x['Busy'] and x.get('Info'), 40, 'sau khởi động lại')
    ok(m.get('Enabled') and m.get('Info', {}).get('Lte') and modem.saves == saves, 'board khởi động lại: giữ cài đặt, đọc lại SIM, không ghi lại flash modem')
    # board mất điện giữa lúc hỏi số dư: modem còn ở chế độ SMS → khởi động lại phải đưa về mạng
    modem.saved['WKMOD'] = modem.run['WKMOD'] = 'SMS'
    proc.kill(); proc.wait(); log.close(); time.sleep(1)
    start('sim3.log')
    t0 = time.time()
    while modem.saved['WKMOD'] != 'NET' and time.time() - t0 < 30: time.sleep(0.5)
    ok(modem.saved['WKMOD'] == 'NET', 'modem kẹt ở chế độ SMS → board đưa về chế độ mạng khi khởi động')
    open(os.path.join(data, 'boot.txt'), 'w').close(); time.sleep(1.5)
    TOKEN = req('POST', '/api/m/login', {'Name': 'Anh Tư'}, token='')[1].get('Token', '')
    st, j = put({**base, 'Enabled': False})
    ok(j.get('Ok'), 'tắt modem')
    time.sleep(2)
    st, j = req('POST', '/api/m/device', {'Template': 'md02', 'Unit': 1, 'Title': 'Nhiệt kho'})
    ok(j.get('Ok'), 'tắt modem → thêm lại được thiết bị RS485')
    time.sleep(3)
    ok(b'\x01\x04' in modem.stray, 'tắt modem → cổng RS485 trở lại Modbus (khung FC04 ra dây)')
finally:
    if proc: proc.kill()
    if log: log.close()
    if fails: print('Nhật ký board:', data)
    else: shutil.rmtree(data, ignore_errors=True)
print('KẾT QUẢ:', 'OK' if not fails else f'{fails} lỗi')
sys.exit(1 if fails else 0)
