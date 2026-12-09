"""Thử tự động phần modem 4G USR-DR502 của board Waveshare (gateway-mcu/src/modem.cpp) trên bản giả lập gw-sim + modem giả.

  python tools/modem_test.py            (cần gateway-mcu/build-sim/gw-sim.exe: .\\gateway-mcu\\build.ps1 -Sim)

MODEM_TEST_NET=1: thử thêm đường dữ liệu 4G tới broker thật (cần Internet).
Chỉ chứng minh firmware làm đúng theo tài liệu hãng — KHÔNG chứng minh modem thật trả lời như vậy (docs/MODEM-4G.md).
"""
import json, os, shutil, socket, ssl, subprocess, sys, tempfile, time, urllib.request, urllib.error
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dr502_sim import DEFAULTS, Modem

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
           SIM_WINDOW_SEC='600', SIM_RPC_TEST='1', SIM_RS485_FMT='1')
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

    # modem có sẵn cài đặt lạ: khung 9600 8-E-1, khoá cấu hình (mật khẩu mặc định), chế độ HTTPD, nhịp tim ra cổng nối tiếp, máy chủ dự phòng,
    # MQTT (chỉ phần mềm hãng đặt được, không có lệnh AT) → board dò ra khung, đăng nhập, khôi phục gốc rồi đặt cấu hình chuẩn
    for k, v in {'UART': '9600,8,1,EVEN,RS485', 'SAFEATEN': 'ON', 'WKMOD': 'HTTPD', 'HEARTTP': 'COM', 'SOCKABKEN': 'ON'}.items(): modem.saved[k] = modem.run[k] = v
    modem.uart = modem.saved['UART']; modem.hidden['MQTTEN'] = 'ON'
    st, j = put({**base, 'User': 'u1', 'Pass': 'bimat', 'Auth': 1})
    ok(j.get('Ok'), 'bật modem')
    m = until(lambda x: not x['Busy'] and x.get('Info'), 180, 'apply')
    s = modem.saved
    ok(s['WKMOD'] == 'NET' and s['APN'] == 'v-internet,u1,bimat,1' and s['SOCKAEN'] == 'OFF' and s['NATEN'] == 'OFF' and s['RSTIM'] == '0' and modem.saves == 1,
       f'cấu hình xuống modem và lưu một lần: {s["APN"]}, saves={modem.saves}, err={m.get("Err")}')
    ok(modem.clears == 1 and modem.hidden['MQTTEN'] == 'OFF', f'modem lạ (9600 8-E-1, khoá mật khẩu mặc định) → dò ra, đăng nhập, khôi phục gốc: clears={modem.clears}')
    ok(s['UART'] == '115200,8,1,NONE,RS485' and s['SAFEATEN'] == 'OFF' and s['HEARTEN'] == 'OFF' and s['SOCKABKEN'] == 'OFF' and s['CACHEN'] == 'OFF'
       and s['UARTFT'] == '10' and s['REGEN'] == 'OFF', f'cấu hình chuẩn: {s["UART"]} SAFEATEN={s["SAFEATEN"]} HEARTEN={s["HEARTEN"]} UARTFT={s["UARTFT"]}')
    ok(s['CMDPW'] != 'usr.cn#' and len(s['CMDPW']) == 10 and s['CMDPW'] not in json.dumps(m), 'mật khẩu lệnh AT riêng của board (không phải usr.cn#), không hiện ra trang')
    ok(m.get('Info', {}).get('Std') is True, 'trang hiện "Cấu hình chuẩn: đã đặt"')
    modem.stray = b''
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
    n0 = modem.lines.count('AT+CLEAR')
    st, j = req('POST', '/api/m/modem/run', {'Op': 'AT+CLEAR'})
    ok(st == 409 and modem.lines.count('AT+CLEAR') == n0, 'không gửi được lệnh tuỳ ý')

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
    ok(not any(k in x for x in modem.lines for k in ('CUSD', 'CNMP')), 'không dùng lệnh ngoài tài liệu')
    ok(modem.lines.count('AT+CLEAR') == 1, 'chỉ khôi phục gốc một lần (lần đầu gặp modem)')

    # thay modem khác (IMEI khác) đang có cài đặt lạ → board tự khôi phục gốc + cấu hình lại
    c0 = modem.clears; modem.imei = '864333040799999'
    modem.saved['HEARTEN'] = modem.run['HEARTEN'] = 'ON'
    run('info')
    m = until(lambda x: modem.clears > c0 and not x['Busy'] and x.get('Info', {}).get('Std'), 120, 'đổi modem')
    ok(modem.clears == c0 + 1 and modem.saved['HEARTEN'] == 'OFF' and m['Info'].get('Imei') == modem.imei, f'thay modem khác → khôi phục gốc + cấu hình lại: clears={modem.clears}')
    c0 = modem.clears
    m = run('reset', 120)
    ok(modem.clears == c0 + 1 and not m.get('Err') and m.get('Clears', 0) >= 1, f'nút Khôi phục gốc modem: {m.get("Err")}')
    # modem khoá cấu hình bằng mật khẩu riêng → báo rõ cách gỡ (nút Reload)
    modem.saved['SAFEATEN'] = modem.run['SAFEATEN'] = 'ON'; modem.hidden['LOGINPW'] = 'khac'
    m = run('reset', 120)
    ok('Reload' in m.get('Err', '') and modem.clears == c0 + 1, f'khoá mật khẩu riêng → không khôi phục gốc được, báo nút Reload: {m.get("Err")}')
    modem.saved['SAFEATEN'] = modem.run['SAFEATEN'] = 'OFF'; modem.hidden['LOGINPW'] = 'usr_cn'
    m = run('apply', 120)
    ok(not m.get('Err') and m.get('Info', {}).get('Std'), 'gỡ khoá → cấu hình lại được')
    # nút Reload trên modem (khôi phục gốc bằng tay, cùng IMEI): mật khẩu lệnh về usr.cn# → board nhận ra, đặt lại cấu hình chuẩn (không cần AT+CLEAR)
    c0 = modem.clears; modem.saved = dict(DEFAULTS); modem.reboot(False); modem.down_until = 0
    run('info')
    m = until(lambda x: modem.saved['HEARTEN'] == 'OFF' and modem.saved['CMDPW'] != 'usr.cn#' and not x['Busy'], 90, 'sau nút Reload')
    ok(modem.saved['HEARTEN'] == 'OFF' and modem.saved['NATEN'] == 'OFF' and modem.clears == c0, 'bấm nút Reload trên modem → board tự cấu hình lại')
    modem.stray = b''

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

    saves = modem.saves; clr = modem.lines.count('AT+CLEAR')
    proc.kill(); proc.wait(); log.close(); time.sleep(1)
    start('sim2.log')
    open(os.path.join(data, 'boot.txt'), 'w').close(); time.sleep(1.5)
    TOKEN = req('POST', '/api/m/login', {'Name': 'Anh Tư'}, token='')[1].get('Token', '')
    m = until(lambda x: not x['Busy'] and x.get('Info'), 40, 'sau khởi động lại')
    ok(m.get('Enabled') and m.get('Info', {}).get('Lte') and modem.saves == saves, 'board khởi động lại: giữ cài đặt, đọc lại SIM, không ghi lại flash modem')
    ok(modem.lines.count('AT+CLEAR') == clr, 'board khởi động lại: nhớ modem đã chuẩn, không khôi phục gốc lại')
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

    # ---- 4G làm đường dữ liệu: socket A trong suốt tới broker, TLS chạy trên board qua cầu nội bộ
    proc.kill(); proc.wait(); log.close(); time.sleep(1)
    host = 'plc-mqtt.dieukhientudong.net'
    net = bool(os.environ.get('MODEM_TEST_NET'))        # MODEM_TEST_NET=1: chuyển tiếp TCP thật tới broker (tài khoản giả → bị từ chối)
    modem.forward = net
    with open(os.path.join(data, 'config.json'), 'w', encoding='utf-8') as fh:
        json.dump({'Config': {'ConfigSchema': 1, 'Site': 'factory1', 'Device': 'wsh-test', 'Mobile': 'Auto', 'PollMs': 1000, 'Pack': [], 'Connections': [],
                              'CloudApiUrl': 'https://plc.dieukhientudong.net' if net else 'http://127.0.0.1:9', 'MqttId': '0123456789abcdef', 'CloudHost': host, 'CloudUser': 'khong-co-that',
                              'CloudWsHost': host, 'CloudWsPort': 443, 'CloudWsPath': '/mqtt'}, 'Fields': {}, 'Devices': {}}, fh)
    try: os.remove(os.path.join(data, 'modem.json'))
    except OSError: pass
    start('sim4.log')
    open(os.path.join(data, 'boot.txt'), 'w').close(); time.sleep(1.5)
    TOKEN = req('POST', '/api/m/login', {'Name': 'Anh Tư'}, token='')[1].get('Token', '')
    st, j = put({**base, 'Data': 3})
    ok(st == 400, f'từ chối: đường dữ liệu không hợp lệ — {j.get("Msg")}')
    modem.tx = {'A': b'', 'B': b''}
    st, j = put({**base, 'Data': 2})
    ok(j.get('Ok'), f'bật 4G làm đường dữ liệu: {j.get("Msg")}')
    m = until(lambda x: x.get('Linked'), 60, 'mở đường dữ liệu')
    s = modem.saved
    ok(s['SOCKA'] == f'TCP,{host},443' and s['SOCKB'] == 'TCP,plc.dieukhientudong.net,443' and s['SOCKBEN'] == 'ON' and s['SDPEN'] == 'ON'
       and s['SOCKAEN'] == 'ON' and s['HEARTEN'] == 'OFF' and s['REGEN'] == 'OFF' and s['CACHEN'] == 'OFF'
       and s['UART'].endswith(',RS485'), f'socket A tới broker, B tới API, chung cổng bằng khung phân phối, giữ chế độ RS485: {s["SOCKA"]} {s["SOCKB"]} {s["UART"]}')
    ok(m.get('Linked') and m.get('Data') == 2, 'cầu 4G mở')
    t0 = time.time()
    while host.encode() not in modem.tx['A'] and time.time() - t0 < 40: time.sleep(0.5)
    ok(modem.tx['A'][:1] == b'\x16' and host.encode() in modem.tx['A'] and not modem.bad, 'board gửi TLS ClientHello có SNI = tên miền qua socket A, khung đúng tổng kiểm')
    if net:
        def logged(t):
            with open(os.path.join(data, 'sim4.log'), encoding='utf-8', errors='replace') as fh: return t in fh.read()
        t0 = time.time()
        while not logged('Cloud từ chối') and time.time() - t0 < 60: time.sleep(1)
        ok(logged('Cloud từ chối'), 'TLS (chứng chỉ thật) + WebSocket + MQTT đi trọn qua cầu; broker từ chối tài khoản giả')
        # HTTPS qua socket B: tải thư viện thiết bị mẫu bằng tài khoản giả → server thật trả lời (từ chối), không tạo gì trên server
        st, j = req('POST', '/api/m/catalog', {})
        t0 = time.time()
        while b'plc.dieukhientudong.net' not in modem.tx['B'] and time.time() - t0 < 20: time.sleep(0.5)
        ok(modem.tx['B'][:1] == b'' and b'plc.dieukhientudong.net' in modem.tx['B'] and md().get('RxBytes', 0) > 3000 and not logged('HTTPS https://plc.dieukhientudong.net/api/v1/gateway/device-templates lỗi'),
           f'HTTPS (chứng chỉ thật) đi qua socket B song song MQTT, nhận được trả lời: {st} {str(j)[:200]}')
    m = run('info')
    ok(not m.get('Err') and m.get('Info', {}).get('Lte'), 'đang mở đường dữ liệu vẫn đọc được thông tin SIM')
    ok(until(lambda x: x.get('Linked'), 60, 'mở lại').get('Linked'), '…rồi tự mở lại đường dữ liệu')
    if net:   # dự phòng: Wi-Fi/dây nối cloud hỏng liên tiếp (tài khoản giả) → tự chuyển 4G
        with open(os.path.join(data, 'sim4.log'), encoding='utf-8', errors='replace') as fh: mark = len(fh.read())
        def after():
            with open(os.path.join(data, 'sim4.log'), encoding='utf-8', errors='replace') as fh: return fh.read()[mark:]
        put({**base, 'Data': 1})
        t0 = time.time()
        while 'chuyển sang đường Wi-Fi/dây' not in after() and time.time() - t0 < 30: time.sleep(1)
        ok('chuyển sang đường Wi-Fi/dây' in after(), 'dự phòng: còn Wi-Fi/dây thì đi Wi-Fi/dây')
        t0 = time.time()
        while 'chuyển sang đường 4G' not in after() and time.time() - t0 < 150: time.sleep(1)
        ok('chuyển sang đường 4G' in after(), 'dự phòng: Wi-Fi/dây hỏng liên tiếp → chuyển 4G')
    put({**base, 'Data': 0}); until(lambda x: not x['Busy'] and x.get('Info'), 40, 'tắt đường dữ liệu')
    ok(modem.saved['SOCKAEN'] == 'OFF' and modem.saved['SOCKBEN'] == 'OFF' and modem.saved['SDPEN'] == 'OFF' and not md().get('Linked'), 'tắt đường dữ liệu → tắt socket A, B và khung phân phối')
finally:
    if proc: proc.kill()
    if log: log.close()
    if fails: print('Nhật ký board:', data)
    else: shutil.rmtree(data, ignore_errors=True)
print('KẾT QUẢ:', 'OK' if not fails else f'{fails} lỗi')
sys.exit(1 if fails else 0)
