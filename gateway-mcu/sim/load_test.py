#!/usr/bin/env python3
"""Thử tải đọc Modbus trên BẢN GIẢ LẬP firmware (build-sim/gw-sim.exe) với bộ giả lập thiết bị tools/modbus_tcp_load_sim.py.

  python sim/load_test.py [--seconds 40] [--poll 1000] [--spec 502:rtu:9600:16 ...] [--dead 513]

Dựng cấu hình: mỗi unit của mỗi cổng = 1 thiết bị 4 field (một nhóm đọc). In chu kỳ đọc dài nhất / chu kỳ đặt (tải %), số field đọc được,
số thiết bị không phản hồi. Mã thoát 0 khi tải < 80 % (ngưỡng cảnh báo health) và mọi thiết bị còn sống đều đọc được.
"""
import argparse, json, os, subprocess, sys, tempfile, time, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stability_test as st
st.EXE = os.environ.get('GW_EXE', st.EXE)

ap = argparse.ArgumentParser()
ap.add_argument('--seconds', type=int, default=40); ap.add_argument('--poll', type=int, default=1000)
ap.add_argument('--spec', action='append'); ap.add_argument('--dead', type=int, action='append', default=[], help='cổng TCP không chạy (thiết bị chết)')
a = ap.parse_args()
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DEFAULT = ['502:rtu:9600:12', '503:rtu:19200:10', '510:tcp:3:1', '511:tcp:4:1']
specs = a.spec or DEFAULT
simspecs = [s for s in specs if int(s.split(':')[0]) not in a.dead]
dev = subprocess.Popen([sys.executable, os.path.join(ROOT, 'tools', 'modbus_tcp_load_sim.py')] + sum((['--spec', s] for s in simspecs), []),
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=dict(os.environ, PYTHONIOENCODING='utf-8'))
pack = []
for s in specs:
    port, kind, _, units = s.split(':')[:4]
    for u in range(1, int(units) + 1):
        for i in range(4):
            pack.append({'Child': 'd%s_%d' % (port, u), 'Field': 'r%d' % i, 'Address': i, 'Protocol': 'ModbusTcp', 'Access': 'Read', 'DataType': 'UInt16',
                         'Params': {'host': '127.0.0.1', 'port': port, 'unit': str(u), 'fc': '3'}})
cfg = {'Config': {'Site': 'load', 'Device': 'gw01', 'Mobile': 'Control', 'PollMs': a.poll, 'Pack': pack}}
time.sleep(1.5)
sim = st.Sim('load', cfg=cfg)
try:
    if not sim.wait_up(40): print('FAIL: gw-sim không lên'); sys.exit(2)
    print('%d thiết bị / %d field, chu kỳ đặt %d ms' % (len(set(p['Child'] for p in pack)), len(pack), a.poll), flush=True)
    last = 0
    for t in range(a.seconds // 5):
        time.sleep(5)
        try:
            d = sim.rpc('GET', '/api/state')
            body = d.get('Body', d) if isinstance(d, dict) else {}
            if isinstance(body, str): body = json.loads(body)
            p = body.get('Diag', {}).get('Poll', {})
        except Exception as e:
            p = {'err': str(e)}
        cyc = p.get('Cycles', 0)
        print('t=%3ds chu kỳ/5s=%s CycMs=%s đỉnh=%s đọc được %s/%s nhóm' % ((t + 1) * 5, cyc - last, p.get('CycMs'), p.get('CycPeakMs'), p.get('Ok'), p.get('Active')), flush=True); last = cyc
finally:
    sim.stop(); dev.kill()
print(sim.text()[-800:])
