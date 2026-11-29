"""Sinh report.html (tự chứa, mở thẳng bằng trình duyệt) cho một thư mục quality/reports/<bản>/ — gọi từ gate_eval.py.

Đọc các file đã rút gọn trong thư mục (csharp.json, eslint.json, semgrep.json, trivy-*.json, sanity-server.json, gitleaks.json,
firmware-*.log, meta.txt) + kết quả đánh giá của Gate (bước, mục chặn, số cảnh báo theo quy tắc so với baseline).
"""
import html
import json
import os

CSS = """
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#5f6b7a;--line:#e3e7ee;--ok:#1f8a4c;--okbg:#e6f5ec;--bad:#c62828;--badbg:#fdecea;
--warn:#a15c00;--warnbg:#fff4e0;--skip:#5f6b7a;--skipbg:#eef1f5;--code:#f0f2f6}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1b2029;--fg:#e6e9ef;--muted:#9aa4b2;--line:#2c3340;--ok:#5bd08c;--okbg:#173525;
--bad:#ff7b72;--badbg:#3a1d1d;--warn:#f0b35a;--warnbg:#3a2c14;--skip:#9aa4b2;--skipbg:#262c36;--code:#232a35}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}
.meta{color:var(--muted);font-size:13px}.badge{display:inline-block;padding:6px 14px;border-radius:999px;font-weight:700;font-size:15px;margin:12px 0}
.ok{color:var(--ok);background:var(--okbg)}.bad{color:var(--bad);background:var(--badbg)}.warn{color:var(--warn);background:var(--warnbg)}
.skip{color:var(--skip);background:var(--skipbg)}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.tile b{display:block;font-size:22px}
.tile span{color:var(--muted);font-size:12px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:4px 0;overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;background:var(--card);position:sticky;top:0}tr:last-child td{border-bottom:0}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.num{text-align:right;font-variant-numeric:tabular-nums}code,.mono{font-family:ui-monospace,Consolas,monospace;font-size:12px}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:10px 0}summary{cursor:pointer;padding:10px 14px;font-weight:600}
details>div{padding:0 0 8px}pre{background:var(--code);margin:8px 12px;padding:10px;border-radius:8px;overflow-x:auto;font-size:12px;white-space:pre-wrap}
ul{margin:6px 0 6px 18px;padding:0 12px}.up{color:var(--bad);font-weight:700}.down{color:var(--ok);font-weight:700}
"""


def esc(x):
    return html.escape(str(x), quote=True)


def load(p):
    if not os.path.exists(p):
        return None
    with open(p, encoding='utf-8-sig') as f:
        return json.load(f)


def text(p):
    if not os.path.exists(p):
        return ''
    with open(p, encoding='utf-8-sig', errors='replace') as f:
        return f.read()


def pill(status):
    s = str(status)
    cls = 'ok' if s in ('ĐẠT', 'PASS') else 'skip' if s in ('BỎ QUA', 'SKIP') else 'warn' if s.startswith('KNOWN') or s.startswith('PASS_') else 'bad'
    return f'<span class="pill {cls}">{esc(s)}</span>'


def table(head, rows, num_cols=()):
    if not rows:
        return '<p class="meta" style="padding:8px 14px">Không có.</p>'
    h = ''.join(f'<th class="{"num" if i in num_cols else ""}">{esc(c)}</th>' for i, c in enumerate(head))
    body = ''
    for r in rows:
        body += '<tr>' + ''.join(f'<td class="{"num" if i in num_cols else ""}">{c}</td>' for i, c in enumerate(r)) + '</tr>'
    return f'<div class="card"><table><thead><tr>{h}</tr></thead><tbody>{body}</tbody></table></div>'


def section(title, inner, open_=False, count=None):
    c = f' <span class="meta">({count})</span>' if count is not None else ''
    return f'<details{" open" if open_ else ""}><summary>{esc(title)}{c}</summary><div>{inner}</div></details>'


def findings_rows(items, limit=300):
    return [[f'<span class="mono">{esc(i.get("file", ""))}:{esc(i.get("line", ""))}</span>', f'<code>{esc(i.get("rule", ""))}</code>',
             esc(i.get('sev', '')), esc(i.get('msg', ''))] for i in items[:limit]]


def render(out, version, gate, update):
    ok = not gate.block
    meta = dict(l.split('=', 1) for l in text(os.path.join(out, 'meta.txt')).splitlines() if '=' in l)
    steps_ok = sum(1 for r in gate.rows if r[1] == 'ĐẠT')
    steps_bad = sum(1 for r in gate.rows if r[1] not in ('ĐẠT', 'BỎ QUA'))
    warn_total = sum(sum(c.values()) for c in gate.counts.values())
    base_total = 0
    for name in gate.counts:
        b = load(os.path.join(gate.base_dir, f'{name}.json')) or {}
        base_total += sum(b.values())

    P = [f'<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
         f'<title>Báo cáo coding rule {esc(version)}</title><style>{CSS}</style></head><body><main>',
         f'<h1>Báo cáo cổng phát hành — {esc(version)}</h1>',
         f'<div class="meta">commit <code>{esc(meta.get("commit", "?"))}</code> · {esc(meta.get("date", ""))} · máy {esc(meta.get("host", ""))}'
         f' · chính sách: docs/CODE-QUALITY-GATE.md</div>',
         f'<div class="badge {"ok" if ok else "bad"}">{"ĐẠT ✓" if ok else "KHÔNG ĐẠT ✗"}</div>'
         + (' <span class="pill warn">baseline vừa cập nhật</span>' if update else ''),
         '<div class="tiles">',
         f'<div class="tile"><b>{steps_ok}/{len(gate.rows)}</b><span>bước đạt</span></div>',
         f'<div class="tile"><b class="{"up" if gate.block else "down"}">{len(gate.block)}</b><span>mục chặn phát hành</span></div>',
         f'<div class="tile"><b>{warn_total}</b><span>cảnh báo (baseline {base_total})</span></div>',
         f'<div class="tile"><b class="{"up" if steps_bad else ""}">{steps_bad}</b><span>bước không đạt</span></div>',
         '</div>']

    P.append('<h2>Các bước</h2>')
    P.append(table(['Bước', 'Kết quả', 'Ghi chú'], [[esc(a), pill(b), esc(c)] for a, b, c in gate.rows]))

    if gate.block:
        P.append('<h2>Mục chặn phát hành</h2>')
        P.append(table(['Nguồn', 'Chi tiết'], [[esc(a), f'<span class="mono">{esc(b)}</span>'] for a, b in gate.block[:300]]))

    if gate.counts:
        P.append('<h2>Cảnh báo theo quy tắc — không được tăng so với baseline</h2>')
        for name, cur in gate.counts.items():
            base = load(os.path.join(gate.base_dir, f'{name}.json')) or {}
            rows = []
            for rule, n in sorted(cur.items(), key=lambda x: -x[1]):
                b = base.get(rule, 0); d = n - b
                dcell = f'<span class="up">+{d}</span>' if d > 0 else f'<span class="down">{d}</span>' if d < 0 else '0'
                rows.append([f'<code>{esc(rule)}</code>', str(n), str(b), dcell])
            P.append(section(f'{name}: {sum(cur.values())} (baseline {sum(base.values())})', table(['Quy tắc', 'Hiện tại', 'Baseline', 'Chênh'], rows, (1, 2, 3))))

    P.append('<h2>Chi tiết theo thành phần</h2>')
    # firmware
    fa = text(os.path.join(out, 'firmware-analyze.log')); fs = text(os.path.join(out, 'firmware-stability.log'))
    if fa or fs:
        tools = [[esc(l[4:].strip()), pill('ĐẠT' if l.startswith('ĐẠT') else 'LỖI')] for l in fa.splitlines() if l.startswith(('ĐẠT  ', 'LỖI  '))]
        stab = [[pill('PASS' if l.startswith('[PASS]') else 'FAIL'), esc(l[7:].strip())] for l in fs.splitlines() if l.startswith(('[PASS]', '[FAIL]'))]
        inner = '<p class="meta" style="padding:0 14px">Phân tích tĩnh (gateway-mcu/analyze.ps1)</p>' + table(['Công cụ', 'Kết quả'], tools)
        inner += '<p class="meta" style="padding:0 14px">Test ổn định bản giả lập (sim/stability_test.py)</p>' + table(['Kết quả', 'Test'], stab)
        P.append(section('Firmware Waveshare', inner, open_=True, count=f'{len(tools)} công cụ, {len(stab)} test'))
    # C#
    cs = load(os.path.join(out, 'csharp.json'))
    if cs:
        inner = '<p class="meta" style="padding:0 14px">Lỗi (chặn)</p>' + table(['Vị trí', 'Quy tắc', 'Mức', 'Nội dung'], findings_rows([dict(e, sev='error') for e in cs.get('errors', [])]))
        inner += '<p class="meta" style="padding:0 14px">Cảnh báo (300 đầu)</p>' + table(['Vị trí', 'Quy tắc', 'Mức', 'Nội dung'], findings_rows([dict(e, sev='warning') for e in cs.get('warnings', [])]))
        P.append(section('C# (.NET Analyzers, SonarAnalyzer, SecurityCodeScan)', inner, count=f"{len(cs.get('errors', []))} lỗi, {len(cs.get('warnings', []))} cảnh báo"))
    # ESLint
    es = load(os.path.join(out, 'eslint.json'))
    if es:
        fnd = es.get('findings', [])
        inner = table(['Vị trí', 'Quy tắc', 'Mức', 'Nội dung'], findings_rows([dict(f, sev='error' if f.get('sev') == 2 else 'warn') for f in sorted(fnd, key=lambda f: -(f.get('sev') or 0))]))
        P.append(section('ESLint — server + webapp', inner, count=f"{len(es.get('errors', []))} lỗi, {len(fnd) - len(es.get('errors', []))} cảnh báo"))
    # Semgrep
    sg = load(os.path.join(out, 'semgrep.json'))
    if sg:
        fnd = sorted(sg.get('findings', []), key=lambda f: {'ERROR': 0, 'WARNING': 1}.get(f.get('sev'), 2))
        P.append(section('Semgrep — OWASP Top 10, nodejsscan, secrets', table(['Vị trí', 'Quy tắc', 'Mức', 'Nội dung'], findings_rows(fnd)), count=f'{len(fnd)} phát hiện'))
    # Trivy
    for name, label in (('trivy-image', 'Trivy — image plciot-app đang chạy'), ('trivy-fs', 'Trivy — mã nguồn / package-lock')):
        tv = load(os.path.join(out, f'{name}.json'))
        if tv is None:
            continue
        inner = '<p class="meta" style="padding:0 14px">CVE HIGH/CRITICAL đã có bản vá (chặn)</p>'
        inner += table(['Gói', 'Bản', 'CVE', 'Mức', 'Bản vá', 'Nơi'], [[esc(v['pkg']), esc(v['ver']), f'<code>{esc(v["id"])}</code>', esc(v['sev']), esc(v['fix']), f'<span class="mono">{esc(v["target"])}</span>'] for v in tv.get('fixable', [])])
        inner += '<p class="meta" style="padding:0 14px">CVE chưa có bản vá (theo dõi)</p>'
        inner += table(['Mức : loại', 'Số'], [[esc(k), str(n)] for k, n in sorted(tv.get('unfixed_by_severity', {}).items())], (1,))
        if tv.get('secrets') or tv.get('misconfig'):
            inner += table(['Secret / misconfig', 'Chi tiết'], [[esc(s.get('file')), esc(s.get('rule'))] for s in tv.get('secrets', [])] + [[esc(m.get('file')), esc(f"{m.get('id')} {m.get('sev')} {m.get('title')}")] for m in tv.get('misconfig', [])])
        P.append(section(label, inner, count=f"{len(tv.get('fixable', []))} có bản vá, {sum(tv.get('unfixed_by_severity', {}).values())} chưa có"))
    # Sanity server
    ss = load(os.path.join(out, 'sanity-server.json'))
    if ss:
        rows = [[pill(t['status']), f'<span class="mono">{esc(t["test"])}</span>', str(t.get('rc', ''))] for t in ss.get('tests', [])]
        P.append(section('Sanity test server (smoke test, container cô lập)', table(['Kết quả', 'Test', 'Mã thoát'], rows, (2,)),
                         count=f"{ss.get('passed', 0)} đạt, {ss.get('failed', 0)} lỗi, {ss.get('quarantined_failing', 0)} cách ly"))
    # Gitleaks
    gl = load(os.path.join(out, 'gitleaks.json'))
    if gl is not None:
        P.append(section('Gitleaks — secret trong lịch sử git + file có thể commit', table(['File', 'Dòng', 'Quy tắc', 'Commit'],
                         [[f'<span class="mono">{esc(f.get("File"))}</span>', esc(f.get('StartLine')), esc(f.get('RuleID')), esc(str(f.get('Commit') or '')[:10])] for f in gl]),
                         count=f'{len(gl)} phát hiện'))
    P.append('<p class="meta" style="margin-top:24px">Sinh bởi quality/gate_eval.py — file thô đã rút gọn trong cùng thư mục.</p></main></body></html>')
    with open(os.path.join(out, 'report.html'), 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(P) + '\n')
