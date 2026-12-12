"""Kịch bản web của board Waveshare (/m) — board THẬT có cấu hình của chủ: chỉ xem, gõ rồi không lưu, không điều khiển relay."""
from . import board
from .browser import Browser
from .kit import Scenario, check, until


def run(report, port):
    s = Scenario(report, 'Web của board')
    try:
        ip = board.address(port)
        check(ip, f'không đọc được IP của board qua {port}')
        board.press_boot(port)
    except Exception as e:   # noqa: BLE001
        report.add(s.name, 'board trả lời qua USB, bấm BOOT ảo', False, e)
        return
    report.add(s.name, 'board trả lời qua USB, bấm BOOT ảo', True)
    br = Browser(insecure=True)   # chứng chỉ tự ký của board
    try:
        p = s.page(br.page('ktv'))
        p.dialog_answer = False   # không bao giờ đồng ý việc phá cấu hình
        s.step('trang chủ của board', lambda: (p.goto(f'https://{ip}/'), p.wait(text='Mã phần cứng', timeout=30)))
        p.errors.clear()

        def login():
            p.goto(f'https://{ip}/m')
            p.wait('#nm', timeout=30)
            p.fill('#nm', 'Sanity KTV')
            p.tap('button', 'Đăng nhập')
            p.wait('#tb-wi', timeout=20)
            until(p, lambda: not p.find('#nm')['found'], 'đăng nhập xong mà ô tên vẫn còn', 20)
        s.step('gõ tên kỹ thuật viên, Đăng nhập', login)

        def wifi():
            p.tap('#tb-wi')
            p.wait('#wss', timeout=20)
            p.tap('button', 'Quét Wi-Fi')
            p.wait('.tpl', timeout=30)
        s.step('tab Wi-Fi: quét mạng quanh đây', wifi)

        def account():
            p.tap('#tb-ac')
            p.wait('#ac', timeout=20)
            p.fill('#ac', '123')
            p.tap('button', 'Gắn gateway')
            p.wait(text='Nhập đủ mã 8 chữ số', timeout=10)
        s.step('tab Tài khoản: mã thiếu số bị từ chối ngay trên trang', account)

        def modem():
            p.tap('#tb-4g')
            p.wait('#mdapn', timeout=20)
            p.fill('#mdapn', 'go-thu-khong-luu')
            p.sleep(5)
            check(p.find('#mdapn')['value'] == 'go-thu-khong-luu', 'trang tự vẽ lại làm mất chữ đang gõ')
            if p.find('button', 'Khôi phục gốc modem')['found']:
                p.tap('button', 'Khôi phục gốc modem')
                p.wait('.sheet.open', timeout=5)   # phải hỏi lại TRONG TRANG (cửa sổ đăng nhập mạng không có confirm())
                p.tap('.sheet.open button', 'Huỷ')
        s.step('tab 4G: gõ không bị mất; khôi phục modem hỏi lại trong trang rồi Huỷ', modem)

        def finish():
            p.tap('button', 'Chạy bình thường')
            p.wait('.sheet.open', timeout=5)
            p.tap('.sheet.open button', nth=0)
            p.wait(text='đang chạy bình thường', timeout=20)
        s.step('▶ Chạy bình thường: kết thúc phiên cài đặt', finish)
    finally:
        br.close()
