"""Điều kiện trên server cho full sanity: chạy cloud/app/scripts/live-sanity.js trong container qua SSH và trò chuyện qua stdin/stdout."""
import json, os, queue, subprocess, threading, time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class Server:
    def __init__(self, vps='plciot-vps', probe=False):
        for name in ('live-sanity.js', 'gw-identity.js'):
            src = os.path.join(ROOT, 'cloud', 'app', 'scripts', name)
            subprocess.run(['scp', '-q', src, f'{vps}:/tmp/{name}'], check=True, timeout=60)
            subprocess.run(['ssh', vps, f'docker cp /tmp/{name} plciot-app:/app/scripts/{name}'], check=True, timeout=60)
        cmd = 'docker exec -i -w /app plciot-app node scripts/live-sanity.js' + (' --probe' if probe else '')
        self.p = subprocess.Popen(['ssh', vps, cmd], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
        self.q = queue.Queue()
        self.checks, self.received, self.residue, self.sweep, self.log = [], [], {}, {}, []
        self.events = {}
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            line = line.rstrip('\n')
            if not line.startswith('@@'):
                self.log.append(line)
                continue
            tag, _, body = line[2:].partition(' ')
            try:
                data = json.loads(body)
            except ValueError:
                continue
            if tag == 'CHECK':
                self.checks.append(data)
            elif tag == 'GATEWAY_RX':
                self.received.append(data)
            elif tag == 'RESIDUE':
                self.residue = data
            elif tag == 'SWEEP':
                self.sweep = data
            self.events.setdefault(tag, queue.Queue()).put(data)
            self.q.put((tag, data))
        self.q.put(('EOF', None))

    def wait(self, tag, timeout=600):
        end = time.time() + timeout
        while time.time() < end:
            box = self.events.get(tag)
            if box and not box.empty():
                return box.get()
            if self.p.poll() is not None and not (box and not box.empty()):
                time.sleep(1)
                box = self.events.get(tag)
                if box and not box.empty():
                    return box.get()
                break
            time.sleep(0.2)
        raise RuntimeError(f'server không trả @@{tag}: {[c for c in self.checks if not c["ok"]]} {self.log[-5:]}')

    def send(self, line):
        self.p.stdin.write(line + '\n')
        self.p.stdin.flush()

    def session(self, who):
        self.send(f'session {who}')
        return self.wait('SESSION', 30)['token']

    def link(self, on):
        """Gateway ảo báo online / offline (điều kiện để xem giao diện phản ứng)."""
        self.send('online' if on else 'offline')
        self.wait('LINK', 30)

    def value(self, key, v=None):
        """Ép một trường của gateway ảo (vd 'b1.level_pct'); v=None: thôi ép."""
        self.send(f'value {key}' + ('' if v is None else f' {v}'))
        self.wait('VALUE', 30)

    def mute(self, on):
        """Gateway ảo nhận lệnh nhưng không trả lời."""
        self.send('mute' if on else 'unmute')
        self.wait('MUTE', 30)

    def close(self):
        if self.p.poll() is None:
            try:
                self.send('cleanup')
                self.wait('DONE', 180)
                self.p.wait(30)
            except Exception:
                self.p.kill()
