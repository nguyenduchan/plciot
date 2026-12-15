#!/usr/bin/env python3
"""Giả lập thiết bị Modbus theo THỰC TẾ để thử tải board Waveshare (gateway-mcu). Không phụ thuộc thư viện ngoài.

Mỗi CỔNG TCP = một "máy" riêng ở phía board (board phân biệt kết nối theo host:port, tối đa kTcpSlots = 4 khe):

  rtu   module RS485→Ethernet (ZLAN / Waveshare…) nối một bus RS485 dùng chung:
        - bus nối tiếp CHỈ MỘT yêu cầu tại một thời điểm (các unit xếp hàng, cả khi board gửi từ nhiều kết nối);
        - thời gian trên dây = (khung hỏi + khung trả lời) × 11 bit / baud + nghỉ giữa khung 3,5 ký tự;
        - cộng thời gian xử lý của thiết bị (mặc định 8–25 ms, tuỳ unit) và độ trễ module (~2–4 ms);
        - số kết nối đồng thời hạn chế (mặc định 2): kết nối thứ 3 bị đóng ngay (module thật thường 1–4).
  tcp   thiết bị Modbus TCP gốc (đồng hồ, biến tần, PLC): một unit (id 1), xử lý 2–8 ms, tối đa 2 kết nối.

Cách dùng:
  python tools/modbus_tcp_load_sim.py                       # kịch bản mặc định (xem DEFAULT)
  python tools/modbus_tcp_load_sim.py --spec 502:rtu:9600:16 --spec 503:rtu:19200:10 --spec 510:tcp:1 --spec 511:tcp:1
  spec = cổng:loại:tham số:số unit [:maxconn]   (rtu: tham số = baud; tcp: tham số = độ trễ gốc ms)
Thêm --drop 1 (%% yêu cầu mất, để thử timeout) / --fail UNIT (unit không bao giờ trả lời, như dây đứt).
Mỗi 5 giây in: yêu cầu/s, kết nối, hàng đợi bus, độ trễ trả lời TB / max từng cổng.
"""
import argparse, asyncio, math, random, struct, sys, time
try: sys.stdout.reconfigure(encoding="utf-8")
except Exception: pass

DEFAULT = ['502:rtu:9600:12', '503:rtu:19200:10', '510:tcp:3:1', '511:tcp:4:1']   # 4 máy = đúng số khe kết nối của board

ap = argparse.ArgumentParser()
ap.add_argument('--spec', action='append', help='cổng:loại:tham số:số_unit[:maxconn]; lặp được')
ap.add_argument('--drop', type=float, default=0.0)
ap.add_argument('--fail', type=int, action='append', default=[], help='unit không bao giờ trả lời (trên mọi cổng rtu)')
ap.add_argument('--nodelay', action='store_true', help='bỏ MỌI độ trễ trả lời (cả kiểu rtu): đo giới hạn của chính board, không mô phỏng RS485')
ap.add_argument('--idle', type=float, default=30.0, help='giây: ngắt kết nối nhàn rỗi (module thật có tuỳ chọn này)')
ap.add_argument('--regs', type=int, default=100, help='số thanh ghi mỗi unit (đọc được 0..regs-1, ghi được từ 90); chạy thường trực dùng 10000')
a = ap.parse_args()
t0 = time.time()


class Port:
    def __init__(self, spec):
        p = spec.split(':')
        self.port, self.kind, self.param, self.units = int(p[0]), p[1], float(p[2]), int(p[3])
        self.maxconn = int(p[4]) if len(p) > 4 else 2
        self.regs = {u: [(i * 7 + u) & 0xFFFF for i in range(a.regs)] for u in range(1, self.units + 1)}   # địa chỉ 0–89 đổi theo thời gian (refresh), còn lại là mẫu cố định, ghi được từ 90
        self.bus = asyncio.Lock()        # bus RS485 dùng chung (kind=rtu)
        self.waiting = 0
        self.conn = 0; self.peak = 0; self.refused = 0
        self.req = 0; self.err = 0; self.lat_sum = 0.0; self.lat_max = 0.0; self.lastreq = 0
        # tốc độ xử lý của từng thiết bị phía sau: rải 8–25 ms (cố định theo unit) như đồng hồ / biến tần thật
        self.proc = {u: 8 + (u * 7) % 18 for u in self.regs}

    def refresh(self):
        t = time.time() - t0
        for u, r in self.regs.items():
            for i in range(min(90, a.regs)):
                r[i] = int(5000 + 4000 * math.sin(t / (7 + (u + i) % 11) + u + i) + random.randint(-30, 30)) & 0xFFFF

    def wire_ms(self, req_len, resp_len):
        baud = self.param
        return (req_len + resp_len) * 11000.0 / baud + 2 * 3.5 * 11000.0 / baud   # + 2 lần nghỉ 3,5 ký tự

    def execute(self, unit, pdu):
        fc = pdu[0]; r = self.regs.get(unit)
        if r is None: return None, bytes([fc | 0x80, 0x0B])
        if fc in (3, 4) and len(pdu) >= 5:
            addr, n = struct.unpack('>HH', pdu[1:5])
            if n < 1 or n > 125 or addr + n > a.regs: return 2, bytes([fc | 0x80, 2])
            return 0, bytes([fc, n * 2]) + b''.join(struct.pack('>H', r[addr + i]) for i in range(n))
        if fc == 6 and len(pdu) >= 5:
            addr, val = struct.unpack('>HH', pdu[1:5])
            if 90 <= addr < a.regs: r[addr] = val; return 0, pdu[:5]
            return 2, bytes([0x86, 2])
        if fc == 16 and len(pdu) >= 6:
            addr, n, bc = struct.unpack('>HHB', pdu[1:6])
            if n < 1 or n > 123 or bc != n * 2 or addr < 90 or addr + n > a.regs or len(pdu) < 6 + bc: return 2, bytes([0x90, 2])
            for i in range(n): r[addr + i] = struct.unpack('>H', pdu[6 + 2 * i:8 + 2 * i])[0]
            return 0, pdu[:5]
        return 1, bytes([fc | 0x80, 1])

    async def handle(self, reader, writer):
        if self.conn >= self.maxconn:      # module / thiết bị hết khe kết nối: đóng ngay như thật
            self.refused += 1; writer.close(); return
        self.conn += 1; self.peak = max(self.peak, self.conn)
        try:
            while True:
                hdr = await asyncio.wait_for(reader.readexactly(7), a.idle)   # nhàn rỗi quá a.idle giây: module ngắt (kết nối mồ côi của board vừa khởi động lại không giữ khe mãi)
                tid, pid, ln, unit = struct.unpack('>HHHB', hdr)
                if ln < 2 or ln > 260: break
                pdu = await reader.readexactly(ln - 1)
                ts = time.perf_counter(); self.req += 1
                if (a.drop and random.random() * 100 < a.drop) or (self.kind == 'rtu' and unit in a.fail): continue
                code, resp = self.execute(unit, pdu)
                if self.kind == 'rtu':
                    self.waiting += 1
                    async with self.bus:
                        self.waiting -= 1
                        if code is None:   # unit không có: bus chờ hết thời gian trả lời (module thật ~ 200–500 ms)
                            await asyncio.sleep(0.3)
                        else:
                            await asyncio.sleep(0 if a.nodelay else (random.uniform(2, 4) + self.proc.get(unit, 15) + self.wire_ms(len(pdu) + 3, len(resp) + 3)) / 1000)
                else:
                    d = max(0.5, random.gauss(self.param, self.param / 3)) / 1000 + len(resp) * 0.00003
                    await asyncio.sleep(0 if a.nodelay or d < 0.003 else d)   # Windows: sleep(<~15 ms) thực tế ngủ ~15,6 ms (đo 2026-12-15) — trễ dưới 3 ms thì không ngủ, chỉ nhường vòng lặp
                if code is None: self.err += 1; resp = bytes([pdu[0] | 0x80, 0x0B])
                elif code: self.err += 1
                writer.write(struct.pack('>HHHB', tid, 0, len(resp) + 1, unit) + resp)
                await writer.drain()
                d = (time.perf_counter() - ts) * 1000; self.lat_sum += d; self.lat_max = max(self.lat_max, d)
        except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            self.conn -= 1
            try: writer.close()
            except Exception: pass


async def ticker(ports):
    while True:
        for p in ports: p.refresh()
        await asyncio.sleep(1)


async def report(ports):
    lt = time.time()
    while True:
        await asyncio.sleep(5)
        now = time.time(); dt = now - lt; lt = now; tot = 0; cn = 0
        rows = []
        for p in ports:
            d = p.req - p.lastreq; p.lastreq = p.req; tot += d; cn += p.conn
            if d or p.conn: rows.append('%d%s:%.0f/s c%d q%d %.0f/%.0fms' % (p.port, 'R' if p.kind == 'rtu' else 'T', d / dt, p.conn, p.waiting, p.lat_sum / max(1, p.req), p.lat_max))
        print('[%4.0fs] %.0f req/s · %d kết nối · %s' % (now - t0, tot / dt, cn, ' | '.join(rows)), flush=True)


async def main():
    ports = [Port(s) for s in (a.spec or DEFAULT)]
    for p in ports:
        p.refresh(); await asyncio.start_server(p.handle, '0.0.0.0', p.port)
        print('cổng %d: %s %s, %d unit, tối đa %d kết nối' % (p.port, p.kind, ('%d baud' % p.param) if p.kind == 'rtu' else ('trễ ~%g ms' % p.param), p.units, p.maxconn), flush=True)
    await asyncio.gather(ticker(ports), report(ports))


try: asyncio.run(main())
except KeyboardInterrupt: pass
