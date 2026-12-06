"""MODEM USR-DR502 GIẢ trên "RS485" TCP của board giả lập (SIM_RS485_TCP) — theo tài liệu hãng, KHÔNG phải modem thật.

  python tools/dr502_sim.py --port 5487          rồi chạy gw-sim với SIM_RS485_TCP=127.0.0.1:5487, bật modem ở trang /m → tab 4G

Mô phỏng: bắt tay "+++" → "a" → "a" → "+ok", lệnh AT (có echo), AT+ENTM / AT+S (lưu + khởi động lại) / AT+Z (khởi động lại, bỏ thay đổi
chưa lưu), chế độ SMS (byte trên dây → tin nhắn tới AT+DSTNUM, tin trả lời đẩy ra dây). Nội dung trả lời của tổng đài là BỊA để thử.
Định dạng trả lời lấy theo ví dụ trong "4G CAT1 AT Command Manual"; modem thật có thể khác — kiểm lại khi có nguồn.
"""
import argparse, socket, threading, time

DEFAULTS = {'WKMOD': 'NET', 'APN': 'CMNET,,,0', 'SOCKAEN': 'ON', 'SOCKBEN': 'OFF', 'SOCKCEN': 'OFF', 'SOCKDEN': 'OFF', 'NATEN': 'ON',
            'RSTIM': '1800', 'UART': '115200,8,1,NONE,NONE', 'DSTNUM': '1008610010', 'SMSFLT': 'ON', 'VOLTEEN': 'OFF'}


class Modem:
    def __init__(self):
        self.saved = dict(DEFAULTS); self.run = dict(DEFAULTS)
        self.at = False; self.armed = 0.0; self.buf = b''; self.down_until = 0.0
        self.dead = False                 # mất nguồn / đứt dây
        self.net = (4, 'LTE')
        self.saves = 0; self.restarts = 0
        self.sms = []                     # (số, nội dung) đã gửi
        self.replies = {'TK': 'TK goc: 52000d, HSD: 31/12/2027.', 'KTTK': 'Goi ST120K: con 12,5 GB toc do cao.'}
        self.stray = b''                  # byte lạ ở chế độ mạng (vd. khung Modbus lọt vào modem)
        self.lines = []                   # mọi lệnh AT đã nhận
        self.lock = threading.Lock(); self.conn = None

    def out(self, b):
        c = self.conn
        if c and not self.dead:
            try: c.sendall(b if isinstance(b, bytes) else b.encode())
            except OSError: pass

    def reboot(self, save):
        if save: self.saved = dict(self.run); self.saves += 1
        else: self.run = dict(self.saved)
        self.restarts += 1; self.at = False; self.armed = 0; self.buf = b''; self.down_until = time.time() + 1.0

    def command(self, line):
        self.lines.append(line)
        echo = line + '\r\r\n'
        ok = lambda body='': self.out(echo + (f'\r\n{body}\r\n' if body else '') + '\r\nOK\r\n')
        if line == 'AT': return ok()
        if not line.startswith('AT+'): return self.out(echo + '\r\nERROR\r\n')
        cmd = line[3:]
        if cmd == 'ENTM': ok(); self.at = False; return
        if cmd == 'S': ok(); return self.reboot(True)
        if cmd == 'Z': ok(); return self.reboot(False)
        info = {'CSQ': '+CSQ: 23,99', 'SYSINFO': '+SYSINFO:' + (self.net[1] if self.net[0] is None else f'{self.net[0]},{self.net[1]}'), 'IMEI': '+IMEI:864333040712457',
                'ICCID': '+ICCID:89840480001234567890', 'CNUM': '+CNUM: "","84961234567",129', 'VER': '+VER:V1.1.01.000000.0000',
                'CIP': '+CIP:10.1.167.22', 'CCLK': '+CCLK:"26/12/06,10:15:00+28"'}
        name = cmd.rstrip('?')
        if name in info: return ok(info[name])
        if name in self.run and (cmd == name or cmd == name + '?'): return ok(f'+{name}:{self.run[name]}')
        if '=' in cmd:
            k, v = cmd.split('=', 1)
            if k in self.run: self.run[k] = v; return ok()
        self.out(echo + '\r\n+CME ERROR: 58\r\n\r\nERROR\r\n')

    def feed(self, d):
        with self.lock:
            if self.dead or time.time() < self.down_until: return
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
            else:
                self.stray += d

    def serve(self, port):
        srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); srv.bind(('127.0.0.1', port)); srv.listen(2)

        def client(c):
            self.conn = c
            while True:
                try: d = c.recv(512)
                except OSError: break
                if not d: break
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
