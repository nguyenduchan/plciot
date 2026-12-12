"""Kịch bản trang quản trị, qua đường hầm SSH (ADMIN_SSH_LOGIN). CHỈ XEM: đây là dữ liệu thật; đối tượng được mở là tài khoản thử."""
import subprocess, time, urllib.request

from .kit import Scenario, check, until

BASE = 'http://localhost:8080/'
_STUCK = "[...document.querySelectorAll('body *')].filter((e) => e.offsetParent && !e.children.length && e.innerText.trim().startsWith('Đang tải')).length"


def _tunnel(vps):
    p = subprocess.Popen(['ssh', '-N', '-o', 'ExitOnForwardFailure=yes', '-L', '8080:127.0.0.1:3080', vps])
    end = time.time() + 30
    while time.time() < end:
        try:
            urllib.request.urlopen(BASE + 'api/health', timeout=3)
            return p
        except OSError:
            if p.poll() is not None:
                break
            time.sleep(0.5)
    p.kill()
    raise RuntimeError('không mở được đường hầm tới cổng 8080 (cổng đang bận?)')


def run(report, ctx, browser, vps):
    s = Scenario(report, 'Quản trị (chỉ xem)')
    try:
        tunnel = _tunnel(vps)
    except Exception as e:   # noqa: BLE001
        report.add(s.name, 'mở đường hầm quản trị', False, e)
        return
    try:
        p = s.page(browser.page('admin', mobile=False))
        user = ctx.user_a['username']

        def settled():
            until(p, lambda: p.js(_STUCK) == 0, 'trang kẹt ở “Đang tải”', 20)

        def open_page(url, sel):
            p.goto(BASE + url)
            p.wait(sel, timeout=30)
            p.sleep(2)
            settled()
        s.step('menu Khách hàng', lambda: open_page('admin.html', '#fd-q'))

        def find():
            p.fill('#fd-q', user)
            p.wait(text=user, timeout=20)
        s.step('gõ tên tài khoản thử vào ô tìm', find)

        def card():
            p.tap('[data-id], .fd-card, .who-card, .card', user, timeout=15)
            p.sleep(3)
            settled()
            check(user in p.text(), 'mở thẻ người dùng mà không thấy tên')
        s.step('bấm thẻ người dùng → hiện đủ thông tin', card)
        s.step('menu Gateway', lambda: open_page('admin.html?view=gateways', '#fd-q'))

        def gateway():
            p.fill('#fd-q', user)
            p.wait(text=user, timeout=20)
            p.tap('[data-id], .fd-card, .who-card, .card', user, timeout=15)
            p.wait(text='Gói cước', timeout=20)
            settled()
        s.step('tìm và mở gateway của tài khoản thử', gateway)
        # gateway thử không phải board Waveshare nên không có tab Cài đặt board / Firmware
        for name in ('Thông tin', 'Gói cước', 'Logic', 'Kết nối', 'Khoá'):
            def one(n=name):
                p.tap('button, [role=tab]', n, timeout=15)
                p.sleep(3)
                settled()
            s.step(f'thẻ gateway · tab {name}', one)
        s.step('menu Hỗ trợ (không mở cuộc trò chuyện nào)', lambda: open_page('admin-chat.html', '#th-q'))
        s.step('menu Hệ thống', lambda: open_page('admin-system.html', 'button[data-t="monitor"]'))
        for key, name in (('monitor', 'Giám sát server'), ('mqtt', 'Chặn MQTT'), ('cap', 'Sức chứa'), ('sec', 'An ninh'), ('db', 'Cơ sở dữ liệu'), ('fw', 'Firmware')):
            def sub(k=key):
                p.tap(f'button[data-t="{k}"]')
                p.sleep(5)
                inner = p.js("[...document.querySelectorAll('iframe')].filter((f) => !f.hidden).map((f) => f.contentDocument?.body?.innerText.trim() || '').join(' ')")
                check(len(inner) > 40, 'khung mở ra trống')
                check('Đang tải' not in inner, 'khung kẹt ở “Đang tải”')
            s.step(f'Hệ thống · {name}', sub)
    finally:
        tunnel.kill()
