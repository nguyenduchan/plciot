"""MODEM USR-DR502 GIẢ trên "RS485" TCP của board giả lập (SIM_RS485_TCP) — theo tài liệu hãng, KHÔNG phải modem thật.

  python tools/dr502_sim.py --port 5487          rồi chạy gw-sim với SIM_RS485_TCP=127.0.0.1:5487, bật modem ở trang /m → tab 4G

Mô phỏng: bắt tay "+++" → "a" → "a" → "+ok", lệnh AT (có echo), AT+ENTM / AT+S (lưu + khởi động lại) / AT+Z (khởi động lại, bỏ thay đổi
chưa lưu) / AT+CLEAR (khôi phục gốc + khởi động lại), khoá cấu hình AT+SAFEATEN (đăng nhập AT+SIGNINAT, sai → "+CME ERROR: 73"),
chế độ SMS (byte trên dây → tin nhắn tới AT+DSTNUM, tin trả lời đẩy ra dây). Nội dung trả lời của tổng đài là BỊA để thử.
Lệch khung UART: gw-sim chạy với SIM_RS485_FMT=1 báo "<baud> <N|E|O>" ở đầu mỗi kết nối; khác AT+UART đang chạy của modem → mọi byte
hai chiều bị bỏ (như sai tốc độ / parity trên dây thật). MQTTEN là cài đặt "chỉ phần mềm hãng đặt được" (không có lệnh) — chỉ AT+CLEAR xoá.
Định dạng trả lời lấy theo ví dụ trong "4G CAT1 AT Command Manual"; modem thật có thể khác — kiểm lại khi có nguồn.
"""
import argparse, socket, threading, time

DEFAULTS = {'WKMOD': 'NET', 'APN': 'CMNET,,,0', 'SOCKAEN': 'ON', 'SOCKBEN': 'OFF', 'SOCKCEN': 'OFF', 'SOCKDEN': 'OFF', 'NATEN': 'ON',
            'RSTIM': '1800', 'UART': '115200,8,1,NONE,RS485', 'DSTNUM': '1008610010', 'SMSFLT': 'ON', 'VOLTEEN': 'OFF',
            'SOCKA': 'TCP,test.usr.cn,2317', 'SOCKASL': 'LONG', 'SOCKRSTIM': '60', 'UARTFT': '50', 'REGEN': 'OFF', 'HEARTEN': 'ON', 'SDPEN': 'OFF',
            'CACHEN': 'ON', 'SIMSWITCH': '1', 'SOCKB': 'TCP,test.usr.cn,2317', 'UARTFL': '1024',
            'SAFEATEN': 'OFF', 'CMDPW': 'usr.cn#', 'SOCKABKEN': 'OFF', 'SOCKBBKEN': 'OFF', 'HEARTTP': 'NET'}
HIDDEN = {'MQTTEN': 'OFF', 'LOGINPW': 'usr_cn'}   # không có lệnh AT đọc / ghi; LOGINPW = mật khẩu AT+SIGNINAT


class Modem:
    def __init__(self):
        self.saved = dict(DEFAULTS); self.run = dict(DEFAULTS); self.hidden = dict(HIDDEN)
        self.uart = self.saved['UART']    # khung UART đang chạy (đổi khi khởi động lại)
        self.fmt = None                   # khung board báo (SIM_RS485_FMT); None = không báo → coi như khớp
        self.logged = False; self.clears = 0
        self.imei = '864333040712457'
        self.at = False; self.armed = 0.0; self.buf = b''; self.down_until = 0.0
        self.dead = False                 # mất nguồn / đứt dây
        self.net = (4, 'LTE')
        self.saves = 0; self.restarts = 0
        self.sms = []                     # (số, nội dung) đã gửi
        self.replies = {'TK': 'TK goc: 52000d, HSD: 31/12/2027.', 'KTTK': 'Goi ST120K: con 12,5 GB toc do cao.'}
        self.stray = b''                  # byte lạ ở chế độ mạng khi socket A tắt (vd. khung Modbus lọt vào modem)
        self.tx = {'A': b'', 'B': b''}    # byte board gửi qua socket A / B (đã bóc khung phân phối socket)
        self.sdp = b''; self.bad = 0
        self.wlock = threading.Lock()
        self.forward = False              # True: chuyển tiếp TCP thật tới địa chỉ SOCKA (cần Internet)
        self.up = {}
        self.lines = []                   # mọi lệnh AT đã nhận
        self.lock = threading.Lock(); self.conn = None

    def fmt_ok(self):
        if self.fmt is None: return True
        u = self.uart.split(',')
        return self.fmt == (int(u[0]), {'NONE': 'N', 'EVEN': 'E', 'ODD': 'O'}.get(u[3], '?'))

    def out(self, b):
        c = self.conn
        if c and not self.dead and self.fmt_ok():
            try: c.sendall(b if isinstance(b, bytes) else b.encode())
            except OSError: pass

    def reboot(self, save):
        if save: self.saved = dict(self.run); self.saves += 1
        else: self.run = dict(self.saved)
        self.restarts += 1; self.at = False; self.armed = 0; self.buf = b''; self.down_until = time.time() + 1.0
        self.uart = self.saved['UART']; self.logged = False

    def command(self, line):
        self.lines.append(line)
        echo = line + '\r\r\n'
        ok = lambda body='': self.out(echo + (f'\r\n{body}\r\n' if body else '') + '\r\nOK\r\n')
        cmd = line[3:]
        if line.startswith('AT+SIGNINAT='):
            pw = cmd.split('=', 1)[1]
            if self.logged: self.hidden['LOGINPW'] = pw; return ok()
            if pw == self.hidden['LOGINPW']: self.logged = True; return ok()
            return self.out(echo + '\r\n+CME ERROR: 73\r\n\r\nERROR\r\n')
        if self.run['SAFEATEN'] == 'ON' and not self.logged: return self.out(echo + '\r\n+CME ERROR: 73\r\n\r\nERROR\r\n')
        if line == 'AT': return ok()
        if not line.startswith('AT+'): return self.out(echo + '\r\nERROR\r\n')
        if cmd == 'ENTM': ok(); self.at = False; return
        if cmd == 'S': ok(); return self.reboot(True)
        if cmd == 'Z': ok(); return self.reboot(False)
        if cmd == 'CLEAR': ok(); self.clears += 1; self.saved = dict(DEFAULTS); self.hidden = dict(HIDDEN); return self.reboot(False)
        info = {'CSQ': '+CSQ: 23,99', 'SYSINFO': '+SYSINFO:' + (self.net[1] if self.net[0] is None else f'{self.net[0]},{self.net[1]}'), 'IMEI': '+IMEI:' + self.imei,
                'ICCID': '+ICCID:89840480001234567890', 'CNUM': '+CNUM: "","84961234567",129', 'VER': '+VER:V1.1.01.000000.0000',
                'CIP': '+CIP:10.1.167.22', 'CCLK': '+CCLK:"26/12/06,10:15:00+28"'}
        name = cmd.rstrip('?')
        info['SOCKBLK'] = '+SOCKBLK:' + ('Connected' if self.run['SOCKBEN'] == 'ON' else 'Disconnected')
        info['SOCKALK'] = '+SOCKALK:' + ('Connected' if self.run['SOCKAEN'] == 'ON' and 'LTE' in self.net[1] else 'Disconnected')
        if name in info: return ok(info[name])
        if name in self.run and (cmd == name or cmd == name + '?'): return ok(f'+{name}:{self.run[name]}')
        if '=' in cmd:
            k, v = cmd.split('=', 1)
            if k in self.run: self.run[k] = v; return ok()
        self.out(echo + '\r\n+CME ERROR: 58\r\n\r\nERROR\r\n')

    def feed(self, d):
        with self.lock:
            if self.dead or time.time() < self.down_until or not self.fmt_ok(): return
            if self.at:
                self.buf += d
                while b'\r\n' in self.buf and self.at:
                    line, self.buf = self.buf.split(b'\r\n', 1)
                    if line.strip(): self.command(line.decode('latin-1').strip())
                return
            if d == b'+++': self.armed = time.time(); self.out('a'); return
            if d == b'a' and time.time() - self.armed < 3: self.armed = 0; self.at = True; self.buf = b''; self.out('+ok'); return
            if self.run['WKMOD'] == 'SMS':
                text = d.decode('latin-1'); self.sms.append((self.run['DSTNUM'], text))
                r = self.replies.get(text)
                if r: threading.Timer(1.0, self.out, [r]).start()
            elif self.run['SDPEN'] == 'ON':
                self.sdp += d; self.parse_sdp()
            else:
                self.stray += d

    # giao thức phân phối socket: 55 FD AA | dài | socket | 00 | dữ liệu | tổng ; trả về: AA FD 55 ...
    def parse_sdp(self):
        while True:
            i = self.sdp.find(b'\x55\xfd\xaa')
            if i < 0: self.sdp = self.sdp[-2:]; return
            self.sdp = self.sdp[i:]
            if len(self.sdp) < 5: return
            n = int.from_bytes(self.sdp[3:5], 'big')
            if len(self.sdp) < 6 + n: return
            body, chk = self.sdp[5:5 + n], self.sdp[5 + n]
            self.sdp = self.sdp[6 + n:]
            if sum(body) & 0xFF != chk: self.bad += 1; continue
            if 6 + n + 2 > int(self.run['UARTFL']): self.bad += 1; continue
            sock, data = body[0], body[2:]
            key = 'A' if sock == 0x61 else 'B'
            self.tx[key] += data
            if self.forward: self.send_up(key, data)

    def frame(self, sock, data, flag=0):
        body = bytes([sock, flag]) + data
        return b'\xaa\xfd\x55' + len(body).to_bytes(2, 'big') + body + bytes([sum(body) & 0xFF])

    def send_up(self, key, d):
        sock = 0x61 if key == 'A' else 0x62
        try:
            if not self.up.get(key):
                _, host, port = self.run['SOCK' + key].split(',')
                s = socket.create_connection((host, int(port)), 10)
                s.settimeout(None)
                self.up[key] = s
                threading.Thread(target=self.read_up, args=(key, s), daemon=True).start()
            self.up[key].sendall(d)
        except OSError:
            self.up.pop(key, None)
            self.out(self.frame(sock, b'\x10', 0x80))

    def read_up(self, key, s):
        while True:
            try: d = s.recv(8000)      # modem thật gói được cả vài kB vào một khung
            except OSError: break
            if not d: break
            with self.wlock: self.out(self.frame(0x61 if key == 'A' else 0x62, d))
        if self.up.get(key) is s: self.up.pop(key, None)

    def serve(self, port):
        srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); srv.bind(('127.0.0.1', port)); srv.listen(2)

        def client(c):
            self.conn = c; self.fmt = None; head = b''; first = True
            while True:
                try: d = c.recv(512)
                except OSError: break
                if not d: break
                if first:                      # SIM_RS485_FMT=1: dòng FF FE "FMT <baud> <N|E|O>" LF ở đầu kết nối
                    head += d
                    if head[:2] == b'\xff\xfe'[:len(head[:2])] and b'\n' not in head: continue
                    first = False
                    if head[:2] == b'\xff\xfe':
                        line, d = head.split(b'\n', 1)
                        _, b, p = line[2:].decode().split()
                        self.fmt = (int(b), p)
                    else: d = head
                    if not d: continue
                self.feed(d)

        def accept():
            while True:
                c, _ = srv.accept()
                threading.Thread(target=client, args=(c,), daemon=True).start()
        threading.Thread(target=accept, daemon=True).start()


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--port', type=int, default=5487); a = ap.parse_args()
    m = Modem(); m.serve(a.port); print(f'DR502 giả tại 127.0.0.1:{a.port}', flush=True)
    seen = 0
    while True:
        time.sleep(0.5)
        for x in m.lines[seen:]: print('  AT:', x, flush=True)
        seen = len(m.lines)
