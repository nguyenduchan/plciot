"""Khung kịch bản full sanity: mỗi kịch bản gồm các BƯỚC; bước hỏng → chụp màn hình, ghi lý do, sang kịch bản sau."""
import os, re, time, traceback

# tiếng ồn đã xem xét, KHÔNG phải lỗi của ứng dụng (thêm mục mới phải ghi lý do)
IGNORE = [
    r'static\.cloudflareinsights\.com',          # Cloudflare tự chèn, CSP của trang chặn
    r'HTTP 400 https://[^ ]+/api/v1/gateway/m$',  # ⚙ trên gateway không phải board: server trả not_mcu, trang chỉ hiện phần cảnh báo
    r'HTTP 403 http://localhost:8080/api/v1/radmin/scripts/board$',   # chủ trạm thử chưa bật “Hỗ trợ từ xa”
]


class Report:
    def __init__(self, out):
        self.out = out
        self.rows = []      # (kịch bản, bước, đạt, chi tiết)
        os.makedirs(out, exist_ok=True)

    def add(self, scenario, step, ok, detail=''):
        self.rows.append((scenario, step, bool(ok), str(detail)[:600]))
        print(f"  {'ĐẠT ' if ok else 'HỎNG'} {step}" + ('' if ok else f' — {str(detail)[:300]}'), flush=True)

    @property
    def failed(self):
        return [r for r in self.rows if not r[2]]

    def write(self, title):
        lines = [f'# {title}', '', f'{len(self.rows)} bước · {len(self.failed)} hỏng', '']
        current = None
        for s, step, ok, detail in self.rows:
            if s != current:
                current = s
                lines += ['', f'## {s}', '']
            lines.append(f"- {'✅' if ok else '❌'} {step}" + (f' — `{detail}`' if detail and not ok else ''))
        with open(os.path.join(self.out, 'report.md'), 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines) + '\n')


class Scenario:
    def __init__(self, report, name):
        self.report, self.name, self.pages = report, name, []
        self.n = 0

    def page(self, p):
        """Trang cần soi lỗi JS / HTTP / bố cục sau mỗi bước."""
        if p not in self.pages:
            p.errors.clear()
            self.pages.append(p)
        return p

    def step(self, title, fn, layout=True):
        """Chạy một bước; sau đó mọi trang đang theo dõi không được có lỗi JS, HTTP ≥400, chữ rác hay tràn ngang."""
        self.n += 1
        problems = []
        try:
            fn()
        except Exception as e:   # noqa: BLE001 — bước hỏng vì bất cứ lý do gì đều phải vào báo cáo
            problems.append(str(e) if type(e).__name__ in ('Fail', 'AssertionError') else ''.join(traceback.format_exception_only(type(e), e)).strip())
        for p in self.pages:
            errs = [x for x in p.errors if not any(re.search(i, x) for i in IGNORE)]
            p.errors.clear()
            problems += [f'[{p.name}] {x}' for x in dict.fromkeys(errs)]
            if layout:
                try:
                    problems += [f'[{p.name}] {x}' for x in p.layout_problems()]
                except Exception:   # noqa: BLE001 — trang đang chuyển
                    pass
        if problems and self.pages:
            shot = f"{re.sub(r'[^A-Za-z0-9]+', '-', self.name)}-{self.n}"
            for p in self.pages:
                try:
                    p.screenshot(os.path.join(self.report.out, f'{shot}-{p.name}.png'))
                except Exception:   # noqa: BLE001
                    pass
        self.report.add(self.name, title, not problems, ' | '.join(problems))
        return not problems


def check(cond, why):
    if not cond:
        raise AssertionError(why)


def until(page, fn, why, timeout=20):
    """Chờ điều kiện đúng (vẫn nhận sự kiện của trình duyệt trong lúc chờ)."""
    end = time.time() + timeout
    while True:
        v = fn()
        if v:
            return v
        if time.time() > end:
            raise AssertionError(f'quá {timeout} s: {why}')
        page.sleep(0.4)
