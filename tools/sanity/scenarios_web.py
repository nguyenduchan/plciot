"""Kịch bản webapp: thao tác như người dùng (chạm, bấm, gõ). JavaScript / server chỉ dựng điều kiện và đọc kết quả."""
import json

from .kit import Scenario, check, until

OK_BTN = '.ios-alert-actions button.ios-default, .ios-alert-actions button.ios-destructive'
PUMP = '.dw-toggle'


def login(page, base, server, user):
    """Điều kiện: đã đăng nhập (mật khẩu trên trang thật không nhập bằng máy — phần đăng nhập do smoke test trong container kiểm)."""
    token = server.session(user['who'])
    seen = len(page.errors)
    page.goto(base + '/privacy.html')     # trang tĩnh cùng tên miền để đặt phiên
    del page.errors[seen:]                # lỗi của trang dựng điều kiện không tính cho bước đang kiểm
    s = {'token': token, 'apiBase': base, 'online': True, 'userId': user['userId'], 'version': user['version']}
    page.js(f"localStorage.setItem('session', {json.dumps(json.dumps(s))}); sessionStorage.setItem('app-entry', {json.dumps(token)})")
    page.goto(base + '/index.html')
    page.wait('#nav button[data-tab="dash"]', timeout=30)


def tab(page, name):
    page.tap(f'#nav button[data-tab="{name}"]', timeout=15)


def home(page, base):
    page.goto(base + '/index.html')
    page.wait('#nav button[data-tab="dash"]', timeout=30)


def section(page, title):
    """Mở một mục (accordion) trong Cài đặt gateway; đang mở thì thôi."""
    opened = f"[...document.querySelectorAll('details')].some(d => d.open && d.querySelector('summary')?.innerText.trim().startsWith({json.dumps(title)}))"
    page.wait('summary', timeout=20)
    if not page.js(opened):
        page.tap('summary', title, timeout=15)


def confirm_if_any(page):
    if page.find(OK_BTN)['found']:
        page.tap(OK_BTN, nth=-1)


def body(page):
    return ' '.join(page.text().split())


def dashboard(report, ctx):
    a, s = ctx.a, Scenario(report, 'Tổng quan')
    s.page(a)
    s.step('mở app, thấy thiết bị của gateway', lambda: (home(a, ctx.base), [a.wait(text=t, timeout=30) for t in ('Bồn A - Dầu DO', 'Bơm thử', 'Trực tuyến')]))
    s.step('không thiết bị nào bị khoá vì gói', lambda: check('Ngoài gói' not in body(a), 'còn thẻ “Ngoài gói” dù đã cấp gói lưu trữ'))

    def live():
        first = body(a)
        until(a, lambda: body(a) != first, 'số liệu trên màn hình không đổi', 20)
    s.step('số liệu tự cập nhật', live)


def control(report, ctx):
    a, srv, s = ctx.a, ctx.server, Scenario(report, 'Điều khiển')
    s.page(a)
    on = lambda: a.js("document.querySelector('.dw-toggle')?.classList.contains('on')")
    busy = lambda: a.js("document.querySelector('.dw-toggle')?.getAttribute('aria-busy') === 'true'")
    sent = lambda v: any(r.get('child') == 'p1' and r.get('key') == 'run' and int(r.get('v', -1)) == v for r in srv.received)

    def switch(v):
        def run():
            srv.received.clear()
            a.tap(PUMP)
            confirm_if_any(a)
            try:
                until(a, lambda: sent(v), f'gateway không nhận lệnh run={v}', 20)
            except AssertionError as e:   # ghi lại đúng những gì người dùng đang thấy
                seen = a.js("[...document.querySelectorAll('.ctlw, [class*=toast]')].map(x => x.innerText).join(' / ')")
                raise AssertionError(f'{e}; màn hình: {seen}')
            until(a, lambda: bool(on()) == bool(v) and not busy(), f'nút không đổi sang {"bật" if v else "tắt"} hoặc còn đứng ở trạng thái chờ', 25)
            check('Không thành công' not in body(a), 'gateway đã làm mà màn hình báo “Không thành công”')
        return run
    s.step('mở Tổng quan', lambda: (home(a, ctx.base), a.wait(PUMP, timeout=30)))
    s.step('chạm nút bật bơm → gateway nhận lệnh, nút thành bật', switch(1))
    s.step('chạm lần nữa → tắt', switch(0))

    def lost_ack():   # điều kiện: trình duyệt không nhận được gói trả lời (đang nối lại) — người dùng vẫn phải thấy đúng kết quả
        a.js('window.__onAck = window.DevicesUi.onAck; window.DevicesUi.onAck = () => {}')
        try:
            switch(1)()
        finally:
            a.js('window.DevicesUi.onAck = window.__onAck')
        switch(0)()
    s.step('trình duyệt lỡ gói trả lời của gateway → vẫn báo đúng kết quả', lost_ack)

    def silent():
        srv.mute(True)
        try:
            srv.received.clear()
            a.tap(PUMP)
            confirm_if_any(a)
            until(a, lambda: sent(1), 'gateway không nhận lệnh', 20)
            check(not on(), 'nút đổi sang bật dù gateway chưa xác nhận')
            until(a, lambda: any(w in body(a).lower() for w in ('không phản hồi', 'không thành công', 'thất bại', 'chưa được xác nhận', 'không xác nhận')), 'không báo cho người dùng là lệnh không tới', 45)
            check(not on(), 'nút thành bật dù lệnh thất bại')
        finally:
            srv.mute(False)
    s.step('gateway không trả lời → nút giữ nguyên và báo lỗi', silent)


def gateway_info(report, ctx):
    a, s = ctx.a, Scenario(report, 'Thông tin gateway')
    s.page(a)
    values = {'name': 'Trạm sanity “thử” & \'số 1\'', 'purpose': 'kiểm tra tự động', 'address': 'ấp 3, xã Tân Phú'}

    def edit():
        home(a, ctx.base)
        tab(a, 'gwset')
        section(a, 'Thông tin')
        a.tap('button', 'Sửa thông tin')
        for k, v in values.items():
            a.fill(f'input[name="{k}"]', v)
        a.tap('button[type="submit"]', 'Lưu')
        a.wait(text=values['address'], timeout=20)
    s.step('gõ tên / chức năng / địa chỉ rồi Lưu', edit)

    def reload():
        home(a, ctx.base)
        tab(a, 'gwset')
        section(a, 'Thông tin')
        for v in values.values():
            a.wait(text=v, timeout=20)
    s.step('mở lại app: thông tin còn nguyên, ký tự đặc biệt hiện đúng chữ', reload)


def settings_sections(report, ctx):
    a, s = ctx.a, Scenario(report, 'Mở mọi mục Cài đặt')
    s.page(a)
    s.step('tab Cài đặt', lambda: (home(a, ctx.base), tab(a, 'gwset'), a.wait('summary', timeout=20)))
    for title in ('Gói dịch vụ', 'Thành viên', 'Logic điều khiển', 'Phiên bản', 'Hỗ trợ từ xa', 'Data mạng', 'Báo mất', 'Gỡ gateway'):
        def open_one(t=title):
            section(a, t)
            a.sleep(1.5)
            inner = a.js(f"[...document.querySelectorAll('details')].find(d => d.open && d.querySelector('summary')?.innerText.trim().startsWith({json.dumps(t)}))?.innerText.trim() || ''")
            check(len(inner) > len(t) + 10, f'mục “{t}” mở ra trống')
            check('Đang tải' not in inner, f'mục “{t}” kẹt ở “Đang tải”')
        s.step(f'mục {title}', open_one)

    def account():
        home(a, ctx.base)
        a.tap('#user-set-open')
        a.wait('#logout, button[data-sub="ui"]', timeout=20)
        a.tap('button[data-sub="ui"]')
        a.wait('button.ic-choice, summary', timeout=20)
        a.tap('button[data-sub="acct"]')
    s.step('Cài đặt tài khoản: hai thẻ Thông tin tài khoản / Giao diện', account)


def notifications(report, ctx):
    a, srv, s = ctx.a, ctx.server, Scenario(report, 'Cảnh báo ngưỡng')
    s.page(a)

    def threshold():
        home(a, ctx.base)
        tab(a, 'devs')
        a.tap('button.dev-set[data-set="b1"]')
        a.wait('#asave', timeout=30)
        a.fill('input[data-high]', '90')
        a.tap('#asave')
        a.wait('#asave', gone=True, timeout=20)
    s.step('⚙ Bồn A: gõ ngưỡng cao 90 rồi Lưu cảnh báo', threshold)

    def reopen():
        a.tap('button.dev-set[data-set="b1"]')
        a.wait('#asave', timeout=30)
        until(a, lambda: a.find('input[data-high]')['value'] == '90', 'mở lại không thấy ngưỡng đã lưu', 15)
        a.tap('#acancel')
    s.step('mở lại: ngưỡng 90 còn đó', reopen)

    def alarm():
        srv.value('b1.level_pct', 97)
        home(a, ctx.base)
        tab(a, 'alm')
        a.tap('button[data-alm="alerts"]')
        until(a, lambda: 'Bồn A' in body(a), 'vượt ngưỡng nhưng tab Thông báo không có cảnh báo của Bồn A', 45)
    s.step('số liệu vượt ngưỡng → có cảnh báo ở tab Thông báo', alarm)

    def events():
        srv.value('b1.level_pct', 50)
        a.sleep(6)
        a.tap('button[data-alm="events"]')
        a.wait('#alm-events', timeout=20)
        a.tap('button[data-alm="upd"]')
        a.wait(text='chờ bạn duyệt', timeout=20)
        srv.value('b1.level_pct')
    s.step('về bình thường; mở thẻ Sự kiện (cài đặt, duyệt logic) và thẻ Cập nhật', events)


def offline(report, ctx):
    a, srv, s = ctx.a, ctx.server, Scenario(report, 'Mất kết nối / nối lại')
    s.page(a)

    def down():
        home(a, ctx.base)
        srv.link(False)
        until(a, lambda: any(w in body(a).lower() for w in ('mất kết nối', 'ngoại tuyến', 'không trực tuyến', 'offline')), 'gateway offline nhưng màn hình không báo', 45)
    s.step('gateway mất kết nối → màn hình báo', down)

    def up():
        srv.link(True)
        until(a, lambda: '● Trực tuyến' in body(a), 'gateway nối lại nhưng màn hình không về Trực tuyến', 45)
    s.step('gateway nối lại → Trực tuyến', up)


def members(report, ctx):
    a, b, srv, s = ctx.a, ctx.b, ctx.server, Scenario(report, 'Thành viên')
    s.page(a)
    link = {}

    def members_section():
        home(a, ctx.base)
        tab(a, 'gwset')
        section(a, 'Thành viên')

    def invite():
        members_section()
        a.tap('summary', 'Thêm thành viên')
        a.tap('button[data-act="link"]')
        a.wait('.al-link canvas', timeout=20)
        link['url'] = a.js("document.querySelector('.al-link canvas').dataset.qr")
        check('#join=' in link['url'], 'mã mời không chứa link #join')
    s.step('chủ tạo mã mời (chỉ giám sát)', invite)

    def join():
        s.page(b)
        b.goto(link['url'])          # người được mời quét QR bằng camera điện thoại = mở link này, chưa đăng nhập
        b.wait(text='Đăng nhập', timeout=30)
        check(b.js("!!localStorage.getItem('plc_join')"), 'trang đăng nhập làm mất mã mời trong link')
        login(b, ctx.base, srv, ctx.user_b)   # đăng nhập (điều kiện) rồi vào app như thường
        b.wait(text='Xin vào gateway', timeout=30)
        b.tap(OK_BTN, nth=-1)
        b.wait(text='Đã gửi', timeout=20)
        b.tap(OK_BTN, nth=-1)
    s.step('người được mời mở mã, xác nhận xin vào', join)

    def approve():
        members_section()
        a.tap('button[data-act="link-ok"]', timeout=30)
        a.wait('button[data-act="remove"]', timeout=20)
    s.step('chủ bấm Đồng ý', approve)

    def view_only():
        home(b, ctx.base)
        b.wait(text='Bồn A - Dầu DO', timeout=40)
        check(not b.find('button.dev-set')['found'], 'thành viên thấy nút ⚙ sửa thiết bị của chủ')
        srv.received.clear()
        t = b.find(PUMP, scroll=True)
        if t['found'] and not t['disabled'] and not t['covered']:
            b.tap(PUMP)
            confirm_if_any(b)
            b.sleep(6)
        check(not any(r.get('child') == 'p1' for r in srv.received), 'thành viên “chỉ giám sát” vẫn gửi được lệnh tới gateway')
        b.errors[:] = [e for e in b.errors if 'HTTP 403' not in e]   # server từ chối là đúng
    s.step('thành viên xem được số liệu, không điều khiển, không sửa', view_only)

    def remove():
        members_section()
        a.tap('button[data-act="remove"]')
        a.tap(OK_BTN, nth=-1)
        a.wait(text='Chưa có thành viên', timeout=20)
        home(b, ctx.base)
        b.sleep(5)
        check('Bồn A - Dầu DO' not in body(b), 'đã bỏ thành viên mà họ vẫn thấy thiết bị')
    s.step('chủ bỏ thành viên → họ không còn thấy gateway', remove)


def desktop(report, ctx):
    a, s = ctx.a, Scenario(report, 'Màn hình PC 1366×768')
    s.page(a)

    def run():
        a.viewport(False)
        home(a, ctx.base)
        a.wait(text='Bồn A - Dầu DO', timeout=30)
    s.step('Tổng quan', run)
    for name, label in (('devs', 'Thiết bị'), ('alm', 'Thông báo'), ('gwset', 'Cài đặt')):
        s.step(label, lambda n=name: (tab(a, n), a.sleep(3)))
    a.viewport(True)


def narrow(report, ctx):
    """Điện thoại nhỏ 320 px: chỗ chữ và nút dễ đè nhau nhất."""
    a, s = ctx.a, Scenario(report, 'Màn hình hẹp 320×640')
    s.page(a)
    a.viewport(True, 320, 640)
    try:
        s.step('Tổng quan', lambda: (home(a, ctx.base), a.wait(text='Bồn A - Dầu DO', timeout=30)))
        for name, label in (('devs', 'Thiết bị'), ('alm', 'Thông báo'), ('gwset', 'Cài đặt')):
            s.step(label, lambda n=name: (tab(a, n), a.sleep(3)))
        for title in ('Thông tin', 'Gói dịch vụ', 'Thành viên'):
            s.step(f'Cài đặt · {title}', lambda t=title: (section(a, t), a.sleep(2)))
        s.step('Cài đặt tài khoản', lambda: (home(a, ctx.base), a.tap('#user-set-open'), a.sleep(3)))
        s.step('⚙ sửa thiết bị', lambda: (home(a, ctx.base), tab(a, 'devs'), a.tap('button.dev-set'), a.wait('#asave', timeout=30), a.sleep(2)))
    finally:
        a.viewport(True)


ALL = [dashboard, control, gateway_info, settings_sections, notifications, offline, members, desktop, narrow]
