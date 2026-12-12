#!/usr/bin/env python3
"""Full sanity: dùng ứng dụng như người dùng thật trên server đang chạy (docs/FULL-SANITY.md).

    python tools/full_sanity.py                        # webapp
    python tools/full_sanity.py --board COM3           # thêm web của board Waveshare (firmware dev, cắm USB)
    python tools/full_sanity.py --only control,members # chạy vài kịch bản
    python tools/full_sanity.py --show                 # mở cửa sổ trình duyệt để xem

Tạo tài khoản thử zzsanity_* + gateway ảo, chạy xong XOÁ SẠCH. Cần: ssh plciot-vps, Edge / Chrome trên máy này.
Ra: <out>/report.md + ảnh chụp các bước hỏng. Mã thoát 0 = đạt.
"""
import argparse, os, sys, time, types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sanity.browser import Browser              # noqa: E402
from sanity.kit import Report                   # noqa: E402
from sanity.server import Server                # noqa: E402
from sanity import scenarios_admin, scenarios_web, scenarios_board   # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='https://plc.dieukhientudong.net')
    ap.add_argument('--vps', default='plciot-vps')
    ap.add_argument('--board', metavar='COM', help='cổng USB của board Waveshare firmware dev')
    ap.add_argument('--show', action='store_true', help='mở cửa sổ trình duyệt thật để theo dõi')
    ap.add_argument('--only', help='tên hàm kịch bản, cách nhau dấu phẩy')
    ap.add_argument('--probe', action='store_true', help='thêm lượt dò bảo mật qua API (không phải thao tác người dùng)')
    ap.add_argument('--out', default=os.path.join(ROOT, 'quality', 'reports', 'full-sanity', time.strftime('%Y%m%d-%H%M')))
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8', errors='replace')
    if args.show:
        os.environ['SANITY_SHOW'] = '1'
    want = set(args.only.split(',')) if args.only else None
    report = Report(args.out)

    webs = [f for f in scenarios_web.ALL if not want or f.__name__ in want]
    admin = not want or 'admin' in want
    if webs or admin:
        server = Server(args.vps, probe=args.probe)
        browser = None
        try:
            setup = server.wait('SETUP', 900 if args.probe else 180)
            browser = Browser()
            ctx = types.SimpleNamespace(server=server, base=args.base, a=browser.page('chủ'), b=browser.page('khách'),
                                        user_a={**setup['a'], 'who': 'a'}, user_b={**setup['b'], 'who': 'b'})
            scenarios_web.login(ctx.a, ctx.base, server, ctx.user_a)
            for f in webs:
                print(f'== {f.__name__}', flush=True)
                f(report, ctx)
            if admin:
                print('== admin', flush=True)
                scenarios_admin.run(report, ctx, browser, args.vps)
        finally:
            if browser:
                browser.close()
            server.close()
            for c in server.checks:
                report.add('Server (điều kiện, bảo mật, dọn dữ liệu)', c['name'], c['ok'], c.get('detail', ''))
            if not any(c['name'] == 'không còn tài khoản thử' and c['ok'] for c in server.checks):
                report.add('Server (điều kiện, bảo mật, dọn dữ liệu)', 'dọn tài khoản thử', False, 'không xác nhận được là đã xoá — kiểm tay tài khoản zzsanity_*')

    if args.board and (not want or 'board' in want):
        print('== board', flush=True)
        scenarios_board.run(report, args.board)

    report.write(f'Full sanity {time.strftime("%Y-%m-%d %H:%M")} — {args.base}')
    print(f'\n{len(report.rows)} bước, {len(report.failed)} hỏng. Báo cáo: {os.path.join(args.out, "report.md")}')
    return 1 if report.failed else 0


if __name__ == '__main__':
    sys.exit(main())
