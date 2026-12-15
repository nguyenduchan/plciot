#!/usr/bin/env python3
"""Tai DONG THOI tu PC len board Waveshare (chay song song voi thang tai board-load-ramp.ps1 -Peak):
  - nhieu luong TLS (https :443 — moi lan mot bat tay TLS day du) + HTTP :80 (/m, /api/state) vao may chu LAN cua board
  - ghi thanh ghi dau vao 90..97 cua bo gia lap (cong 510 unit 1) ~5 lan/s => script Berry + 8 DO phai doi lien tuc
In JSON tong ket khi het gio. Khong can khoa board (chi di qua mang)."""
import argparse, json, random, socket, ssl, struct, threading, time

p = argparse.ArgumentParser()
p.add_argument('--board', required=True); p.add_argument('--sim', default='127.0.0.1'); p.add_argument('--sim-port', type=int, default=510)
p.add_argument('--seconds', type=int, default=300); p.add_argument('--tls', type=int, default=3); p.add_argument('--http', type=int, default=3)
a = p.parse_args()
end = time.time() + a.seconds
st = {'tls_ok': 0, 'tls_fail': 0, 'tls_max_ms': 0, 'http_ok': 0, 'http_fail': 0, 'http_max_ms': 0, 'sim_writes': 0, 'sim_fail': 0}
lock = threading.Lock()

def bump(k, v=1):
    with lock: st[k] += v
def peak(k, ms):
    with lock: st[k] = max(st[k], int(ms))

def tls_worker():
    ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    while time.time() < end:
        t = time.time()
        try:
            with socket.create_connection((a.board, 443), timeout=6) as s, ctx.wrap_socket(s) as c:
                c.sendall(b'GET /api/state HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); c.settimeout(6); c.recv(512)
            bump('tls_ok'); peak('tls_max_ms', (time.time() - t) * 1000)
        except Exception:
            bump('tls_fail')
        time.sleep(random.uniform(0.2, 0.8))

def http_worker():
    paths = [b'/m', b'/api/state']
    while time.time() < end:
        t = time.time()
        try:
            with socket.create_connection((a.board, 80), timeout=6) as s:
                s.sendall(b'GET ' + random.choice(paths) + b' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); s.settimeout(6); s.recv(512)
            bump('http_ok'); peak('http_max_ms', (time.time() - t) * 1000)
        except Exception:
            bump('http_fail')
        time.sleep(random.uniform(0.1, 0.4))

def sim_writer():
    tid = 0
    while time.time() < end:
        try:
            with socket.create_connection((a.sim, a.sim_port), timeout=3) as s:
                while time.time() < end:
                    tid = (tid + 1) & 0xFFFF
                    vals = [random.choice((0, 100, 250, 450, 550, 650, 800, 1000)) for _ in range(8)]
                    pdu = struct.pack('>BHHB', 16, 90, 8, 16) + b''.join(struct.pack('>H', v) for v in vals)
                    s.sendall(struct.pack('>HHHB', tid, 0, len(pdu) + 1, 1) + pdu); s.settimeout(2); s.recv(64)
                    bump('sim_writes'); time.sleep(0.2)
        except Exception:
            bump('sim_fail'); time.sleep(0.5)

ts = [threading.Thread(target=f, daemon=True) for f in [tls_worker] * a.tls + [http_worker] * a.http + [sim_writer]]
for t in ts: t.start()
for t in ts: t.join(timeout=max(1, end - time.time() + 10))
print(json.dumps(st))
