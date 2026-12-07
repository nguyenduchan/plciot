"""Thử SCRIPT LOGIC trên firmware THẬT chạy trong gw-sim (docs/GATEWAY-SCRIPT.md).

  py tools/script_logic_test.py        (cần gateway-mcu/build-sim/gw-sim.exe: .\\gateway-mcu\\build.ps1 -Sim)

Có một thiết bị Modbus TCP giả (mức bồn = thanh ghi 0 chỉ đọc; biến tần = thanh ghi 1, ghi được trong khoảng 0..50).
Kiểm: không mã duyệt bị chặn · script lỗi bị từ chối, giữ script cũ · DO theo DI · giới hạn min/max của thiết bị không vượt được ·
need / liên động của chương trình logic vẫn chặn script · lặp vô tận → dừng, đầu ra tắt · gỡ script → đầu ra tắt ·
board khởi động lại → script chạy lại.
"""
import json, os, socket, socketserver, ssl, struct, subprocess, sys, tempfile, threading, time, urllib.request, urllib.error

sys.stdout.reconfigure(encoding='utf-8')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, 'gateway-mcu', 'build-sim', 'gw-sim.exe')
API, HTTP, MB = 8480, 8481, 8482
fails = 0
regs = [10, 0]          # [0] mức bồn, [1] tần số biến tần
writes = []             # mọi lệnh ghi thiết bị giả nhận được


def ok(c, label, extra=''):
    global fails
    print(('ok   ' if c else 'FAIL ') + label + (f'  [{extra}]' if (extra and not c) else ''), flush=True)
    if not c: fails += 1


class Modbus(socketserver.BaseRequestHandler):
    def handle(self):
        s = self.request
        while True:
            try:
                h = s.recv(7)
            except OSError:
                return
            if len(h) < 7: return
            tid, pid, ln, unit = struct.unpack('>HHHB', h)
            pdu = s.recv(ln - 1)
            fc, addr = pdu[0], struct.unpack('>H', pdu[1:3])[0]
            if fc in (3, 4):
                n = struct.unpack('>H', pdu[3:5])[0]
                out = bytes([fc, n * 2]) + b''.join(struct.pack('>H', regs[addr + i]) for i in range(n))
            elif fc == 6:
                regs[addr] = struct.unpack('>H', pdu[3:5])[0]; writes.append((addr, regs[addr])); out = pdu
            else:
                out = bytes([fc | 0x80, 1])
            s.sendall(struct.pack('>HHHB', tid, 0, len(out) + 1, unit) + out)


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


mb = Server(('127.0.0.1', MB), Modbus)
threading.Thread(target=mb.serve_forever, daemon=True).start()

data = tempfile.mkdtemp(prefix='script-logic-')


def field(child, name, addr, access, **kw):
    return {'Child': child, 'Field': name, 'Address': addr, 'Access': access, 'DataType': 'UInt16', 'Protocol': 'ModbusTcp', 'Params': {'unit': '1'}, **kw}


with open(os.path.join(data, 'config.json'), 'w', encoding='utf-8') as fh:
    json.dump({'Config': {'ConfigSchema': 1, 'Site': 'tram', 'Device': 'wsh-script', 'Mobile': 'Off', 'PollMs': 500,
                          'Connections': [{'Protocol': 'ModbusTcp', 'Host': '127.0.0.1', 'Port': MB}],
                          'Pack': [field('bon', 'muc', 0, 'Read'), field('bien_tan', 'tan_so', 1, 'ReadWrite', Min=0, Max=50)]},
               'Fields': {}, 'Devices': {}}, fh)
DI = os.path.join(data, 'di.txt')


def setdi(mask): open(DI, 'w').write(f'0x{mask:02X}')


setdi(0)
env = dict(os.environ, SIM_DATA=data, SIM_API_PORT=str(API), SIM_HTTP_PORT=str(HTTP), SIM_WINDOW_SEC='600', SIM_RPC_TEST='1', SIM_MBS_PORT='8483')
logpath = os.path.join(data, 'sim.log')
log = open(logpath, 'w', encoding='utf-8', errors='replace')
CTX = ssl.create_default_context(); CTX.check_hostname = False; CTX.verify_mode = ssl.CERT_NONE


def start():
    p = subprocess.Popen([EXE], env=env, cwd=data, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        try: socket.create_connection(('127.0.0.1', API), 1).close(); break
        except OSError: time.sleep(0.5)
    time.sleep(2)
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


def state():
    return rpc('GET', '/api/script')[1]


def put(src, name='thử', ver=1):
    return rpc('PUT', '/api/script', {'Rev': state().get('Rev', 0), 'Src': src, 'Name': name, 'Id': '1', 'Ver': ver}, appr='test#1')


def do_mask():
    j = rpc('GET', '/api/offline')[1]
    return sum(1 << (c['Ch'] - 1) for c in (j.get('Status') or {}).get('Ch', []) if c.get('Ch') and c.get('Out'))


def wait(pred, sec=10):
    t = time.time()
    while time.time() - t < sec:
        if pred(): return True
        time.sleep(0.4)
    return pred()


MAIN = '''
def loop()
  set_do(1, di(1))
  set_do(2, di(2))
  var muc = val("bon.muc")
  if muc == nil return end
  if muc > 80
    set("bien_tan.tan_so", 99)
  else
    set("bien_tan.tan_so", muc)
  end
end
'''

proc = start()
try:
    st = state()
    ok(st.get('State') == 'none' and any(f['Key'] == 'bien_tan.tan_so' and f.get('Max') == 50 for f in st.get('Fields', [])),
       'board báo chưa có script + giới hạn từng thiết bị', st)
    s, j = rpc('PUT', '/api/script', {'Rev': 0, 'Src': MAIN})
    ok(s == 403 and j.get('Err') == 'owner_approval_required', 'ghi từ xa không có mã duyệt → bị chặn', f'{s} {j}')
    s, j = put(MAIN)
    ok(s == 200 and j.get('Ok'), 'nạp script', f'{s} {j}')
    ok(wait(lambda: regs[1] == 10), 'ghi biến tần = mức bồn (10)', f'{regs} {state()}')
    setdi(0b01)
    ok(wait(lambda: do_mask() == 0b01), 'DI1 bật → DO1 bật', do_mask())
    regs[0] = 90
    time.sleep(4)
    ok(all(v <= 50 for a, v in writes if a == 1) and regs[1] == 10, 'script đòi ghi 99 (max 50) → thiết bị KHÔNG nhận', f'{writes}')
    ok(any('value_out_of_range' in l for l in state().get('Log', [])), 'có dòng nhật ký bị chặn vì ngoài khoảng', state().get('Log'))
    regs[0] = 30
    ok(wait(lambda: regs[1] == 30), 'về trong khoảng → ghi 30', regs)

    s, j = put('def loop( end', ver=2)
    ok(s == 400 and 'syntax_error' in str(j.get('Err')), 'script sai cú pháp → board từ chối', f'{s} {j}')
    st = state()
    ok(st.get('State') == 'running' and st.get('Ver') == 1, 'script cũ vẫn chạy', st.get('State'))

    # chương trình logic (lớp chặn) vẫn đứng trên script: DO2 cần DI3, không cùng DO1
    s, j = rpc('PUT', '/api/offline', {'Rev': 0, 'TzMin': 420, 'Do': [{'Ch': 2, 'Mode': 'hold', 'DelaySec': 60, 'Need': [{'Di': 3, 'Is': 1}], 'NeedHold': True, 'Block': [1]}]}, appr='test#2')
    ok(s == 200, 'đặt điều kiện + liên động cho DO2', f'{s} {j}')
    setdi(0b010)
    time.sleep(3)
    ok(do_mask() == 0, 'DI2 bật nhưng thiếu DI3 → script không bật được DO2', do_mask())
    setdi(0b110)
    ok(wait(lambda: do_mask() == 0b010), 'đủ điều kiện → DO2 bật', do_mask())
    setdi(0b111)
    time.sleep(3)
    ok(do_mask() == 0b010, 'liên động: DO2 đang bật thì script không bật được DO1', do_mask())
    setdi(0b011)
    ok(wait(lambda: do_mask() & 0b010 == 0), 'mất điều kiện → DO2 tự tắt', do_mask())
    rpc('PUT', '/api/offline', {'Rev': 1, 'TzMin': 420, 'Do': []}, appr='test#3')

    # hẹn giờ của chủ trạm: ngoài giờ hẹn script vẫn điều khiển; tới giờ hẹn thì bật và giữ, script nhường tới giờ tắt
    def hm(minutes): return time.strftime('%H:%M', time.gmtime(time.time() + (420 + minutes) * 60))
    def timer(rev, on, off, appr): return rpc('PUT', '/api/offline', {'Rev': rev, 'TzMin': 420, 'Do': [{'Ch': 1, 'Mode': 'hold', 'DelaySec': 60, 'Timer': [{'On': on, 'Off': off}]}]}, appr=appr)
    setdi(0)
    wait(lambda: do_mask() == 0)
    s, j = timer(2, hm(60), hm(62), 'test#4')
    ok(s == 200, 'đặt hẹn giờ của chủ trạm cho DO1', f'{s} {j}')
    setdi(0b001)
    ok(wait(lambda: do_mask() & 1), 'ngoài giờ hẹn → script vẫn điều khiển DO1', do_mask())
    setdi(0)
    ok(wait(lambda: do_mask() & 1 == 0), 'ngoài giờ hẹn → script tắt được DO1', do_mask())
    if time.time() % 60 > 50: time.sleep(62 - time.time() % 60)   # tránh đặt hẹn sát lúc đổi phút
    s, j = timer(3, hm(1), hm(2), 'test#5')
    ok(s == 200, 'đặt hẹn giờ bắt đầu ở phút kế tiếp', f'{s} {j}')
    ok(wait(lambda: do_mask() & 1, 75), 'tới giờ hẹn → DO1 bật dù script đòi tắt', do_mask())
    time.sleep(3)
    ok(do_mask() & 1 == 1, 'trong giờ hẹn → script nhường, DO1 giữ bật', do_mask())
    ok(wait(lambda: do_mask() & 1 == 0, 75), 'hết giờ hẹn → DO1 tắt', do_mask())
    setdi(0b001)
    ok(wait(lambda: do_mask() & 1), 'sau giờ hẹn → script điều khiển lại', do_mask())
    rpc('PUT', '/api/offline', {'Rev': 4, 'TzMin': 420, 'Do': []}, appr='test#6')

    setdi(0b001)
    wait(lambda: do_mask() & 1)
    s, j = put('def loop() set_do(1, true) if di(4) while true try while true end except .. end end end end', ver=3)
    ok(s == 200 and wait(lambda: do_mask() & 1), 'nạp script có bẫy lặp vô tận (chưa kích hoạt)', f'{s} {j}')
    setdi(0b1000)
    ok(wait(lambda: state().get('State') == 'fault'), 'kích hoạt lặp vô tận (kèm try/except) → script bị dừng', state().get('State'))
    ok('timeout' in state().get('Err', '') and wait(lambda: do_mask() == 0), 'đầu ra script đang bật được tắt', f'{do_mask()} {state().get("Err")}')
    ok(rpc('GET', '/api/state')[0] == 200, 'board vẫn phản hồi bình thường')

    s, j = put('def loop() set_do(3, true) end', ver=4)
    ok(s == 200 and wait(lambda: do_mask() == 0b100), 'nạp script khác sau lỗi → chạy', f'{s} {do_mask()}')
    proc.kill(); proc.wait(); time.sleep(1)
    proc = start()
    ok(state().get('State') == 'running' and wait(lambda: do_mask() == 0b100), 'khởi động lại board → script tự chạy lại', f'{state().get("State")} {do_mask()}')
    s, j = put('', ver=0)
    ok(s == 200 and wait(lambda: do_mask() == 0) and state().get('State') == 'none', 'gỡ script → đầu ra tắt', f'{s} {do_mask()}')
finally:
    proc.kill()
    mb.shutdown()
    log.close()

print(f'\n{"ĐẠT" if not fails else "KHÔNG ĐẠT"}: {fails} lỗi · nhật ký sim: {logpath}')
sys.exit(1 if fails else 0)
