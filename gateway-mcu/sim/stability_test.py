#!/usr/bin/env python3
"""Test ổn định firmware Waveshare trên BẢN GIẢ LẬP (build-sim/gw-sim.exe — biên dịch chính mã src/, chỉ lớp phần cứng/socket là giả).

  python sim/stability_test.py [--minutes 3] [--only blocking,slowloris,leak,hang]

Các phần:
  blocking   cloud cài broker "hố đen" (TCP không bao giờ trả lời) + tên miền không phân giải được → task cloud nối lại liên tục;
             API LAN (cổng HTTP, route /sim/rpc → dispatch thật) phải trả lời nhanh suốt thời gian đó (trước: đứng theo mỗi lần nối 5–15 s).
  slowloris  mở nhiều kết nối không gửi gì / gửi dở / rác vào cổng HTTP + HTTPS → không task nào quá hạn watchdog, API trả lời lại ngay sau đó.
  leak       hàng nghìn yêu cầu (HTTP, bắt tay TLS, JSON hỏng, rpc) → bộ nhớ riêng + số handle của tiến trình không tăng dần.
  rollback   bản mới vừa cài: không nối được server trong hạn → TỰ QUAY VỀ (lý do "không nối lại được cloud"), cấu hình MQTTS của bản cũ còn nguyên;
             khởi động lại liên tục → quay về ngay; bản cũ sau khi quay về báo lý do; đối chứng: bản khoẻ được xác nhận.
  hang       SIM_HANG=<task>:20 cho từng task (loop, lan, cloud, poll) → watchdog phát hiện ≤ 15 s (+ chu kỳ giám sát), tự khởi động lại,
             lần sau lý do khởi động = wdt:<task>, chạy tiếp bình thường không treo lại.
Kết quả: in PASS/FAIL từng phần; mã thoát 0 = tất cả đạt. Log của bản giả lập: <thư mục tạm>/sim-*.log
"""
import argparse, json, os, shutil, socket, ssl, subprocess, sys, tempfile, threading, time, urllib.request

try: sys.stdout.reconfigure(encoding="utf-8")
except Exception: pass
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, 'build-sim', 'gw-sim.exe')
results = []


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


class Sim:
    def __init__(self, name, cfg=None, env=None, nvs=None):
        self.dir = tempfile.mkdtemp(prefix=f'gwsim-{name}-')
        self.http, self.https, self.mbs = free_port(), free_port(), free_port()
        if cfg is not None:
            with open(os.path.join(self.dir, 'config.json'), 'w', encoding='utf-8') as f: json.dump(cfg, f)
        for k, v in (nvs or {}).items():   # NVS giả: <SIM_DATA>/nvs-<khoá>.txt (sim/shim.cpp)
            with open(os.path.join(self.dir, f'nvs-{k}.txt'), 'w', encoding='utf-8') as f: f.write(v)
        e = dict(os.environ, SIM_DATA=self.dir, SIM_API_PORT=str(self.https), SIM_HTTP_PORT=str(self.http), SIM_MBS_PORT=str(self.mbs), SIM_RPC_TEST='1')
        e.update(env or {})
        self.log_path = os.path.join(tempfile.gettempdir(), f'sim-{name}-{int(time.time())}.log')
        self.log = open(self.log_path, 'wb')
        self.proc = subprocess.Popen([EXE], cwd=self.dir, env=e, stdout=self.log, stderr=subprocess.STDOUT, creationflags=getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0))

    def text(self):
        with open(self.log_path, 'rb') as f: return f.read().decode('utf-8', 'replace')

    def wait_up(self, timeout=30):
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                self.rpc('GET', '/api/state', timeout=2); return True
            except Exception: time.sleep(0.3)
        return False

    def rpc(self, m, p, b='', timeout=5, appr=''):
        body = json.dumps({'m': m, 'p': p, 'b': b, 'adm': 'stability-test', 'appr': appr}).encode()
        r = urllib.request.Request(f'http://127.0.0.1:{self.http}/sim/rpc', data=body, method='POST', headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(r, timeout=timeout) as resp: return json.loads(resp.read().decode('utf-8', 'replace'))

    def stop(self):
        # bản giả lập tự chạy lại chính nó khi "khởi động lại": diệt cả cây tiến trình gw-sim.exe dùng thư mục này
        # (tiến trình mới không còn là con của tiến trình cũ đã thoát → diệt theo tên; test chạy tuần tự, mỗi lúc một bản giả lập)
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(self.proc.pid)], capture_output=True)
        kill_all_sims()
        time.sleep(0.5)
        self.log.close()


def kill_all_sims():
    subprocess.run(['taskkill', '/F', '/IM', 'gw-sim.exe'], capture_output=True)


def check(name, ok, detail):
    results.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}", flush=True)


def cloud_cfg(host):
    return {'Config': {'Site': 'stab', 'Device': 'gw01', 'Mobile': 'Control', 'CloudHost': host, 'CloudPort': 48263, 'CloudWsHost': host, 'CloudWsPort': 443, 'CloudWsPath': '/mqtt', 'CloudUser': 'gw',
                       'MqttId': '0123456789abcdef', 'CloudPinSha256': 'ab' * 32, 'CloudApiUrl': 'https://nohost.invalid', 'PollMs': 1000, 'Pack': []},
            'Fields': [], 'Devices': []}


def latency_probe(sim, seconds):
    lat, errs = [], 0
    t_end = time.time() + seconds
    while time.time() < t_end:
        t = time.time()
        try: sim.rpc('GET', '/api/state', timeout=10); lat.append(time.time() - t)
        except Exception: errs += 1
        time.sleep(0.1)
    lat.sort()
    return lat, errs


def wd_trips(sim):
    return [l for l in sim.text().splitlines() if 'WATCHDOG' in l]


# ------------------------------------------------------------------ blocking
def test_blocking(minutes):
    for label, host in (('broker hố đen (TCP timeout)', '10.255.255.1'), ('broker tên miền không tồn tại (DNS)', 'broker.nohost.invalid')):
        kill_all_sims()
        sim = Sim('blocking', cloud_cfg(host))
        try:
            if not sim.wait_up(): check(f'blocking/{label}', False, 'bản giả lập không lên'); continue
            lat, errs = latency_probe(sim, max(40, minutes * 20))
            st = sim.rpc('GET', '/api/state')
            tasks = st.get('Diag', {}).get('Tasks', {})
            tries = sim.text().count('Cloud: wss://') + sim.text().count('Cloud: dns_')
            p99 = lat[int(len(lat) * 0.99) - 1] if lat else 99
            mx = lat[-1] if lat else 99
            ok = errs == 0 and p99 < 1.0 and mx < 3.0 and not wd_trips(sim) and tries >= 2
            check(f'blocking/{label}', ok, f'{len(lat)} yêu cầu API, p99 {p99*1000:.0f} ms, max {mx*1000:.0f} ms, lỗi {errs}, cloud thử nối {tries} lần, '
                  f'lượt dài nhất loop={tasks.get("loop", {}).get("MaxGapMs")} lan={tasks.get("lan", {}).get("MaxGapMs")} cloud={tasks.get("cloud", {}).get("MaxGapMs")} ms, watchdog {len(wd_trips(sim))}')
            cl = tasks.get('cloud', {}).get('MaxGapMs', 99999)
            check(f'blocking/{label}/cloud-task<15s', cl < 15000, f'task cloud im lặng dài nhất {cl} ms (hạn 15000)')
            act = st.get('Diag', {}).get('Act', {})
            lp = tasks.get('loop', {}).get('MaxGapMs', 99999)
            check(f'blocking/{label}/main-queue', act.get('Done', 0) > 50 and act.get('Dropped', 1) == 0 and act.get('MaxRunMs', 9999) < 500 and lp < 1000,
                  f'hàng đợi main: {act.get("Done")} tác vụ, huỷ {act.get("Dropped")}, chạy lâu nhất {act.get("MaxRunMs")} ms, chờ lâu nhất {act.get("MaxWaitMs")} ms, '
                  f'đợi tối đa {act.get("MaxQueued")}; main im lặng dài nhất {lp} ms')
        finally: sim.stop()


# ------------------------------------------------------------------ slowloris + rác
def test_slowloris():
    kill_all_sims()
    sim = Sim('slowloris', cloud_cfg('10.255.255.1'))
    try:
        if not sim.wait_up(): check('slowloris', False, 'bản giả lập không lên'); return
        socks = []
        t_end = time.time() + 45
        n = 0
        while time.time() < t_end:
            for port, payload in ((sim.http, b''), (sim.http, b'GET / HTTP/1.1\r\nHost: x\r\n'), (sim.https, b''), (sim.https, os.urandom(300)),
                                  (sim.http, b'POST /sim/rpc HTTP/1.1\r\nContent-Length: 100000\r\n\r\n{'), (sim.http, b'\x00' * 9000)):
                try:
                    s = socket.create_connection(('127.0.0.1', port), timeout=2)
                    if payload: s.sendall(payload)
                    socks.append(s); n += 1
                except Exception: pass
            time.sleep(0.5)
            if len(socks) > 60:
                for s in socks[:30]:
                    try: s.close()
                    except Exception: pass
                socks = socks[30:]
        for s in socks:
            try: s.close()
            except Exception: pass
        # sau đợt tấn công: API phải trả lời lại trong vài giây, không task nào bị watchdog
        t0 = time.time(); back = None
        while time.time() - t0 < 25:
            try: sim.rpc('GET', '/api/state', timeout=3); back = time.time() - t0; break
            except Exception: time.sleep(0.5)
        st = sim.rpc('GET', '/api/state') if back is not None else {}
        tasks = st.get('Diag', {}).get('Tasks', {})
        alive = sim.proc.poll() is None
        check('slowloris', back is not None and not wd_trips(sim) and alive,
              f'{n} kết nối chậm/rác trong 45 s; API trả lời lại sau {back if back is None else round(back, 1)} s; watchdog {len(wd_trips(sim))}; '
              f'lượt dài nhất loop={tasks.get("loop", {}).get("MaxGapMs")} lan={tasks.get("lan", {}).get("MaxGapMs")} cloud={tasks.get("cloud", {}).get("MaxGapMs")} ms')
    finally: sim.stop()


# ------------------------------------------------------------------ rò bộ nhớ
def test_leak(minutes):
    kill_all_sims()
    sim = Sim('leak', cloud_cfg('10.255.255.1'))
    try:
        if not sim.wait_up(): check('leak', False, 'bản giả lập không lên'); return
        ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
        stop = threading.Event(); count = [0]

        def worker(kind):
            while not stop.is_set():
                try:
                    if kind == 0: sim.rpc('GET', '/api/state', timeout=10)
                    elif kind == 1: sim.rpc('GET', '/api/events', timeout=10)
                    elif kind == 2:
                        with socket.create_connection(('127.0.0.1', sim.https), timeout=10) as raw:
                            with ctx.wrap_socket(raw) as s:
                                s.sendall(b'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); s.recv(4096)
                    elif kind == 3:
                        r = urllib.request.Request(f'http://127.0.0.1:{sim.http}/sim/rpc', data=b'{"m":"PUT","p":"/api/offline","b":"{bad json', method='POST')
                        urllib.request.urlopen(r, timeout=10).read()
                    count[0] += 1
                except Exception: pass

        ths = [threading.Thread(target=worker, args=(k,), daemon=True) for k in (0, 1, 2, 3)]
        for t in ths: t.start()
        samples = []
        dur = max(120, minutes * 60)
        t0 = time.time()
        while time.time() - t0 < dur:
            time.sleep(10)
            try:
                d = sim.rpc('GET', '/api/state', timeout=10).get('Diag', {})
                samples.append((time.time() - t0, d.get('SimPrivateBytes', 0), d.get('SimHandles', 0)))
            except Exception: pass
        stop.set()
        for t in ths: t.join(timeout=15)
        print('  mẫu (giây, KB riêng, handle): ' + ' '.join(f'{int(t)}:{m // 1024}/{h}' for t, m, h in samples), flush=True)
        if len(samples) < 6: check('leak', False, f'quá ít mẫu ({len(samples)})'); return
        # bỏ 1/3 đầu (cấp phát lần đầu)
        third = len(samples) // 3
        med = lambda xs: sorted(xs)[len(xs) // 2]
        mid, end = samples[third:2 * third], samples[2 * third:]
        # mức ĐÁY (nhỏ nhất) của từng phần: bộ cấp phát lên xuống ~200 KB theo tải, rò thật thì đáy tăng dần
        warm = (mid[len(mid) // 2][0], min(x[1] for x in mid), med([x[2] for x in mid]))
        last = (end[len(end) // 2][0], min(x[1] for x in end), med([x[2] for x in end]))
        mem_growth = (last[1] - warm[1]) / 1024
        h_growth = last[2] - warm[2]
        rate = mem_growth / max(1, (last[0] - warm[0]) / 60)
        ok = rate < 64 and h_growth < 30 and not wd_trips(sim)
        check('leak', ok, f'{count[0]} yêu cầu/{dur} s; bộ nhớ riêng {warm[1]//1024}→{last[1]//1024} KB ({rate:+.1f} KB/phút sau khởi động), '
              f'handle {warm[2]}→{last[2]}; watchdog {len(wd_trips(sim))}')
    finally: sim.stop()


# ------------------------------------------------------------------ treo → watchdog → khởi động lại
def test_hang():
    for task in ('loop', 'lan', 'cloud', 'poll'):
        kill_all_sims()
        sim = Sim(f'hang-{task}', cloud_cfg('10.255.255.1'), env={'SIM_HANG': f'{task}:25:8'})
        try:
            t0 = time.time(); seen = restarted = False; detect = None
            while time.time() - t0 < 70:
                txt = sim.text()
                if not seen and f'task "{task}" không phản hồi' in txt: seen = True; detect = round(time.time() - t0, 1)
                if seen and f'Lý do khởi động: wdt:{task}' in txt: restarted = True; break
                time.sleep(0.5)
            stable = False
            if restarted:
                time.sleep(3)
                up = False
                t1 = time.time()
                while time.time() - t1 < 20:
                    try: st = sim.rpc('GET', '/api/state', timeout=3); up = st.get('BootReason') == f'wdt:{task}'; break
                    except Exception: time.sleep(0.5)
                time.sleep(20)
                stable = up and sim.text().count('WATCHDOG') == 1
            log = sim.text()
            hang_at = log.find(f'SIM_HANG: task "{task}" treo'); wd_at = log.find('WATCHDOG:')
            check(f'hang/{task}', seen and restarted and stable,
                  f'watchdog phát hiện: {seen} (t≈{detect} s từ lúc chạy, treo từ giây 8); khởi động lại với lý do wdt:{task}: {restarted}; chạy tiếp ổn 20 s: {stable}')
        finally: sim.stop()


# ------------------------------------------------------------------ cập nhật firmware → kiểm tra sức khoẻ → TỰ QUAY VỀ
# Bản giả lập coi chính nó là "bản mới vừa cài" (NVS try = FW_VERSION của bản giả lập "mcu-sim", như bản cũ ghi trước khi khởi động lại).
# Không có phân vùng OTA nên rollbackNow() chỉ tắt đầu ra rồi trả về — test xét QUYẾT ĐỊNH quay về (sự kiện ota_rollback + lý do).
SIM_VER = 'mcu-sim'


def wait_log(sim, needle, timeout):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if needle in sim.text(): return round(time.time() - t0, 1)
        time.sleep(0.5)
    return None


def test_rollback():
    giveup_ms = 45000
    # 1. bản mới KHÔNG nối được server (broker hố đen, server API không phân giải được) mà trước khi cập nhật đang có cloud → quay về
    kill_all_sims()
    cfg = cloud_cfg('10.255.255.1')
    sim = Sim('rollback-cloud', cfg, env={'SIM_OTA_GIVEUP_MS': str(giveup_ms)}, nvs={'try': SIM_VER, 'from': 'mcu-old-test', 'by': 'sanity', 'net': '2'})
    try:
        up = sim.wait_up()
        pend = False
        if up:
            try: pend = sim.rpc('GET', '/api/ota').get('PendingVerify') is True
            except Exception: pass
        t = wait_log(sim, 'SỰ KIỆN [ota_rollback]', giveup_ms / 1000 + 40)
        log = sim.text()
        line = next((l for l in log.splitlines() if 'SỰ KIỆN [ota_rollback]' in l), '')
        ok = up and pend and t is not None and 'không nối lại được cloud' in line and 'mcu-old-test' in line and 'SỰ KIỆN [ota_ok]' not in log
        check('rollback/không-nối-được-server', ok, f'chờ xác nhận lúc đầu: {pend}; quyết định quay về sau {t} s (hạn {giveup_ms / 1000:.0f} s): {line.strip()[-160:] or "KHÔNG CÓ"}')
        # bản cũ đọc lại cấu hình sau khi quay về: firmware chỉ-WSS không được ghi đè các ô MQTTS / ghim chứng chỉ của bản cũ
        with open(os.path.join(sim.dir, 'config.json'), encoding='utf-8') as f: c = json.load(f).get('Config', {})
        keep = all(c.get(k) == cfg['Config'][k] for k in ('CloudHost', 'CloudPort', 'CloudPinSha256')) and c.get('CloudTransport', 'mqtts') == 'mqtts'
        check('rollback/cấu-hình-cho-bản-cũ', keep, f"CloudHost={c.get('CloudHost')} CloudPort={c.get('CloudPort')} CloudTransport={c.get('CloudTransport', 'mqtts')} ghim={'giữ' if c.get('CloudPinSha256') == cfg['Config']['CloudPinSha256'] else 'MẤT'}")
    finally: sim.stop()

    # 2. bản mới khởi động lại liên tục (crash / watchdog) chưa qua kiểm tra → lần thứ kOtaMaxBoots quay về NGAY, không chờ hạn
    kill_all_sims()
    sim = Sim('rollback-boots', cloud_cfg('10.255.255.1'), nvs={'try': SIM_VER, 'from': 'mcu-old-test', 'net': '2', 'boots': '2'})
    try:
        t = wait_log(sim, 'chưa xác nhận — quay về bản cũ', 20)
        check('rollback/khởi-động-lại-liên-tục', t is not None, f'quay về ngay khi khởi động lần thứ 3: sau {t} s' if t is not None else 'KHÔNG quay về')
    finally: sim.stop()

    # 3. bản cũ chạy lại sau khi quay về (NVS try = bản khác) → báo chủ trạm sự kiện ota_rollback kèm lý do, xoá dấu "đang thử"
    kill_all_sims()
    sim = Sim('rollback-report', cloud_cfg('10.255.255.1'), nvs={'try': 'mcu-9.9.9-test', 'from': SIM_VER, 'net': '2', 'why': 'không nối lại được cloud'})
    try:
        t = wait_log(sim, 'đã TỰ QUAY VỀ bản', 20)
        time.sleep(1)
        gone = not os.path.exists(os.path.join(sim.dir, 'nvs-try.txt'))
        check('rollback/bản-cũ-báo-lý-do', t is not None and 'không nối lại được cloud' in sim.text() and gone, f'báo sau {t} s, xoá dấu đang thử: {gone}')
    finally: sim.stop()

    # 4. đối chứng: bản mới KHOẺ (không cài cloud, trước đó cũng không có mạng cloud) → XÁC NHẬN sau ~60 s, không quay về
    kill_all_sims()
    off = cloud_cfg('10.255.255.1'); off['Config']['Mobile'] = 'Off'
    sim = Sim('rollback-ok', off, env={'SIM_OTA_GIVEUP_MS': '120000'}, nvs={'try': SIM_VER, 'from': 'mcu-old-test', 'net': '0'})
    try:
        t = wait_log(sim, 'SỰ KIỆN [ota_ok]', 100)
        check('rollback/bản-khoẻ-được-xác-nhận', t is not None and 'SỰ KIỆN [ota_rollback]' not in sim.text(), f'xác nhận sau {t} s' if t is not None else 'KHÔNG được xác nhận')
    finally: sim.stop()


# ------------------------------------------------------------------ CPU lúc rảnh (không yêu cầu, không thiết bị, cloud không nối được)
def proc_cpu_seconds(pid):
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
    if not h: return None
    c, e, kt, ut = (wintypes.FILETIME() for _ in range(4))
    ok = k32.GetProcessTimes(h, ctypes.byref(c), ctypes.byref(e), ctypes.byref(kt), ctypes.byref(ut))
    k32.CloseHandle(h)
    if not ok: return None
    f = lambda t: ((t.dwHighDateTime << 32) | t.dwLowDateTime) / 1e7
    return f(kt) + f(ut)


def test_idle(max_pct=1.0):
    kill_all_sims()
    sim = Sim('idle', cloud_cfg('10.255.255.1'))
    try:
        if not sim.wait_up(): check('idle', False, 'bản giả lập không lên'); return
        time.sleep(10)   # qua giai đoạn khởi động
        t0, c0 = time.time(), proc_cpu_seconds(sim.proc.pid)
        time.sleep(30)
        t1, c1 = time.time(), proc_cpu_seconds(sim.proc.pid)
        pct = (c1 - c0) / (t1 - t0) * 100 if c0 is not None and c1 is not None else 999
        lat = []
        for _ in range(20):   # rảnh vẫn phải phản hồi nhanh (thread ngủ chờ sự kiện, không chậm đi)
            t = time.time(); sim.rpc('GET', '/api/state'); lat.append(time.time() - t); time.sleep(0.2)
        lat.sort()
        check('idle', pct < max_pct, f'CPU lúc rảnh {pct:.2f}% của một lõi (30 s, hạn < {max_pct}%); API khi rảnh: trung vị {lat[len(lat)//2]*1000:.0f} ms, max {lat[-1]*1000:.0f} ms')
    finally: sim.stop()


# ------------------------------------------------------------------ nhiều nguồn đổi trạng thái CÙNG LÚC → hàng đợi main chạy lần lượt
def test_concurrent():
    kill_all_sims()
    sim = Sim('concurrent', cloud_cfg('10.255.255.1'))
    try:
        if not sim.wait_up(): check('concurrent', False, 'bản giả lập không lên'); return
        sim.rpc('PUT', '/api/config', json.dumps(sim.rpc('GET', '/api/config')))   # lần đầu firmware chuẩn hoá (Fields/Devices [] → {})
        cfg = json.dumps(sim.rpc('GET', '/api/config'))
        stop = threading.Event(); stats = {'ok': 0, 'busy': 0, 'err': 0, 'other': {}}; lk = threading.Lock()

        def worker(k):
            i = 0
            while not stop.is_set():
                i += 1
                try:
                    if k % 4 == 0: r = sim.rpc('PUT', '/api/config', cfg, timeout=15)          # sửa + lưu + áp dụng cấu hình
                    elif k % 4 == 1: r = sim.rpc('PUT', '/api/mobile', json.dumps({'Enabled': i % 2 == 0}), timeout=15)
                    elif k % 4 == 2: r = sim.rpc('GET', '/api/state', timeout=15)
                    else: r = sim.rpc('GET', '/api/events', timeout=15)
                    with lk:
                        if r.get('Err') == 'busy': stats['busy'] += 1
                        elif r.get('Ok', True) is False: stats['other'][r.get('Err')] = stats['other'].get(r.get('Err'), 0) + 1
                        else: stats['ok'] += 1
                except Exception as e:
                    with lk: stats['err'] += 1
        ths = [threading.Thread(target=worker, args=(k,), daemon=True) for k in range(8)]
        for t in ths: t.start()
        time.sleep(60)
        stop.set()
        for t in ths: t.join(timeout=20)
        st = sim.rpc('GET', '/api/state')
        act = st.get('Diag', {}).get('Act', {}); tasks = st.get('Diag', {}).get('Tasks', {})
        cfg_after = json.dumps(sim.rpc('GET', '/api/config'))
        alive = sim.proc.poll() is None
        ok = alive and not wd_trips(sim) and stats['err'] == 0 and stats['ok'] > 100 and act.get('MaxRunMs', 9999) < 500 and cfg_after == cfg
        check('concurrent', ok, f'60 s × 8 luồng (PUT config, bật/tắt trang điện thoại, đọc trạng thái, nhật ký): {stats["ok"]} thành công, busy {stats["busy"]}, '
              f'lỗi khác {stats["other"]}, lỗi kết nối {stats["err"]}; hàng đợi main {act.get("Done")} tác vụ, chạy lâu nhất {act.get("MaxRunMs")} ms, '
              f'đợi tối đa {act.get("MaxQueued")}; main im lặng dài nhất {tasks.get("loop", {}).get("MaxGapMs")} ms; cấu hình sau cùng nguyên vẹn: {cfg_after == cfg}; '
              f'watchdog {len(wd_trips(sim))}')
    finally: sim.stop()


def test_ctlheap():
    """Nhịp điều khiển (ioTick: TCA9554 + an toàn + chương trình logic) KHÔNG cấp phát heap ở trạng thái ổn định
    (quy ước PLC / IEC 61508 — docs/CODING-STANDARD-MCU.md). Nhịp đầu sau khi nạp chương trình được phép cấp phát (bộ đệm dùng lại)."""
    sim = Sim('ctlheap')
    try:
        if not sim.wait_up(): check('ctlheap: khởi động', False, 'không lên'); return
        prog = {"Rev": 0, "TzMin": 420, "Do": [
            {"Ch": 1, "Mode": "hold", "Need": [{"Di": 1, "Is": 1}], "NeedHold": True, "MaxOnSec": 30, "Block": [2]},
            {"Ch": 2, "Mode": "cycle", "OnSec": 5, "OffSec": 5, "DelaySec": 1},
            {"Ch": 3, "Mode": "schedule", "From": "08:00", "To": "17:00", "Timer": [{"On": "06:00", "Off": "07:00", "Days": [1, 2, 3, 4, 5, 6, 7]}]}]}
        r = sim.rpc('PUT', '/api/offline', json.dumps(prog), appr='stability-test')
        check('ctlheap: nạp chương trình logic', bool(r.get('Ok')), str(r)[:120])
        time.sleep(3)
        lasts = []
        for _ in range(6):
            lasts.append(sim.rpc('GET', '/api/state').get('Diag', {}).get('CtlHeap', {}).get('HeapAllocsLast', -1)); time.sleep(1)
        check('ctlheap: nhịp điều khiển 0 cấp phát heap', all(x == 0 for x in lasts), f'HeapAllocsLast theo giây: {lasts}')
        # Soft AUTOSAR (docs/CODING-STANDARD-MCU.md §7): chu kỳ đọc RS485 / Modbus TCP cũng 0 cấp phát ở thread poll khi ổn định
        polls, applies = [], []
        for _ in range(6):
            p = sim.rpc('GET', '/api/state').get('Diag', {}).get('Poll', {})
            polls.append(p.get('Heap', -1)); applies.append(p.get('ApplyHeap', -1)); time.sleep(1)
        check('pollheap: chu kỳ đọc 0 cấp phát heap ở thread poll', all(x == 0 for x in polls), f'Poll.Heap theo giây: {polls}')
        check('pollheap: main chốt kết quả + cảnh báo ngưỡng 0 cấp phát', all(x == 0 for x in applies), f'Poll.ApplyHeap theo giây: {applies}')
    finally:
        sim.stop()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--minutes', type=int, default=3)
    ap.add_argument('--only', default='idle,ctlheap,blocking,slowloris,concurrent,leak,hang,rollback')
    a = ap.parse_args()
    if not os.path.exists(EXE): sys.exit(f'Chưa có {EXE} — chạy .\\build.ps1 -Sim')
    parts = a.only.split(',')
    try:
        if 'idle' in parts: test_idle()
        if 'ctlheap' in parts: test_ctlheap()
        if 'blocking' in parts: test_blocking(a.minutes)
        if 'slowloris' in parts: test_slowloris()
        if 'concurrent' in parts: test_concurrent()
        if 'leak' in parts: test_leak(a.minutes)
        if 'hang' in parts: test_hang()
        if 'rollback' in parts: test_rollback()
    finally: kill_all_sims()
    bad = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(bad)}/{len(results)} đạt")
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
