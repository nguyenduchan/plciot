#!/usr/bin/env python3
"""Đánh giá CỔNG PHÁT HÀNH từ các báo cáo thô (gọi bởi quality/release-gate.ps1).

  python quality/gate_eval.py <thư mục báo cáo> [--update-baseline]

Thư mục báo cáo chứa (bước nào không chạy thì thiếu file — ghi "BỎ QUA" và KHÔNG ĐẠT, trừ khi steps.json đánh dấu skip):
  steps.json             {tên bước: {"exit": mã thoát, "log": file log, "skip": lý do?}}  (PowerShell ghi)
  csharp-build.raw.txt   đầu ra dotnet build (cảnh báo/lỗi analyzer)
  eslint.raw.json        ESLint -f json
  semgrep.raw.json       Semgrep --json
  trivy-image.raw.json   Trivy image
  trivy-fs.raw.json      Trivy fs
  gitleaks-{git,dir}.raw.json  Gitleaks (lịch sử git / file có thể commit)

CHÍNH SÁCH (docs/CODE-QUALITY-GATE.md):
  CHẶN  = lỗi bảo mật/bug (C# error, ESLint error, Semgrep ERROR), secret (Gitleaks / Trivy secret),
          CVE HIGH/CRITICAL ĐÃ CÓ BẢN VÁ, bước kiểm thử/firmware không đạt, số cảnh báo theo quy tắc TĂNG so với baseline.
  BÁO CÁO = cảnh báo phong cách/code smell (giữ ≤ baseline), CVE chưa có bản vá (theo dõi).
Ghi ra: report.html (báo cáo chính, HTML tự chứa — quality/report_html.py) + summary.md + bản rút gọn *.json (file thô *.raw.* bị xoá để repo gọn). Mã thoát 1 = KHÔNG ĐẠT.
"""
import collections
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import report_html  # noqa: E402  (cùng thư mục quality/)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, 'quality', 'baseline')


def load(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path, encoding='utf-8-sig') as f:
        return json.load(f)


def save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write('\n')


def rel(p):
    p = str(p).replace('\\', '/')
    for pre in ('/src/', '/w/', ROOT.replace('\\', '/') + '/'):
        if p.startswith(pre):
            return p[len(pre):]
    i = p.find('plciot/')
    return p[i + 7:] if i >= 0 else p


class Gate:
    def __init__(self, out):
        self.out = out
        self.block = []      # (mục, chi tiết)
        self.rows = []       # (bước, kết quả, ghi chú)
        self.counts = {}     # tên baseline → {quy tắc: số}
        self.sanity_known, self.sanity_fixed = [], []
        self.base_dir = BASE

    def fail(self, what, detail):
        self.block.append((what, detail))

    def row(self, step, ok, note):
        self.rows.append((step, ok, note))

    # ---------- bước chạy lệnh (firmware, test, sanity)
    def steps(self):
        st = load(os.path.join(self.out, 'steps.json'), {})
        for name, s in st.items():
            if s.get('skip'):
                self.row(name, 'BỎ QUA', s['skip'])
                continue
            ok = s.get('exit') == 0
            self.row(name, 'ĐẠT' if ok else 'KHÔNG ĐẠT', s.get('log', ''))
            if not ok:
                self.fail(name, f"mã thoát {s.get('exit')} — xem {s.get('log', '')}")

    # ---------- chạy lại đánh giá trên báo cáo đã rút gọn (file thô đã xoá)
    def from_compact(self, name, label, errs_key, counts_key, fmt):
        d = load(os.path.join(self.out, f'{name}.json'))
        if d is None or os.path.exists(os.path.join(self.out, f'{name}.raw.json')):
            return False
        errs = d.get(errs_key, [])
        for e in errs[:50]:
            self.fail(label, fmt(e))
        if counts_key:
            self.counts[name] = d.get(counts_key, {})
        self.row(label, 'ĐẠT' if not errs else 'KHÔNG ĐẠT', f"{len(errs)} lỗi (đánh giá lại từ {name}.json)")
        return True

    # ---------- sanity server (chi tiết từng smoke test)
    def sanity(self):
        d = load(os.path.join(self.out, 'sanity-server.json'))
        if d is None:
            return
        self.sanity_known = [t['test'] for t in d.get('tests', []) if t['status'] == 'KNOWN_FAIL']
        self.sanity_fixed = [t['test'] for t in d.get('tests', []) if t['status'] == 'PASS_QUARANTINED']

    # ---------- C#
    RX_CS = re.compile(r'^\s*(?P<file>.+?)\((?P<line>\d+),\d+(?:,\d+,\d+)?\): (?P<sev>warning|error) (?P<rule>[A-Z]+\d+): (?P<msg>.*?)(?: \[(?P<proj>[^\]]+)\])?\s*$')

    def csharp(self):
        p = os.path.join(self.out, 'csharp-build.raw.txt')
        if not os.path.exists(p):
            self.from_compact('csharp', 'C# analyzers (.NET/Sonar/SCS)', 'errors', 'warnings_by_rule',
                              lambda e: f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
            return
        seen, items = set(), []
        with open(p, encoding='utf-8', errors='replace') as f:
            for line in f:
                m = self.RX_CS.match(line)
                if not m:
                    continue
                key = (rel(m['file']), m['line'], m['rule'])
                if key in seen:
                    continue
                seen.add(key)
                items.append({'file': key[0], 'line': int(m['line']), 'sev': m['sev'], 'rule': m['rule'], 'msg': m['msg'][:200]})
        errs = [i for i in items if i['sev'] == 'error']
        for e in errs[:50]:
            self.fail('C# analyzer', f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
        warn = collections.Counter(i['rule'] for i in items if i['sev'] == 'warning')
        self.counts['csharp'] = dict(warn)
        save(os.path.join(self.out, 'csharp.json'), {'errors': errs, 'warnings_by_rule': dict(warn),
                                                      'warnings': [i for i in items if i['sev'] == 'warning']})
        self.row('C# analyzers (.NET/Sonar/SCS)', 'ĐẠT' if not errs else 'KHÔNG ĐẠT', f"{len(errs)} lỗi, {sum(warn.values())} cảnh báo")
        os.remove(p)

    # ---------- ESLint
    def eslint(self):
        d = load(os.path.join(self.out, 'eslint.raw.json'))
        if d is None:
            self.from_compact('eslint', 'ESLint (+security, no-unsanitized)', 'errors', 'warnings_by_rule',
                              lambda e: f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
            return
        errs, warn, keep = [], collections.Counter(), []
        for f in d:
            for m in f.get('messages', []):
                rule = m.get('ruleId') or 'parse'
                it = {'file': rel(f['filePath']), 'line': m.get('line', 0), 'rule': rule, 'msg': m.get('message', '')[:200]}
                if m.get('severity') == 2:
                    errs.append(it)
                else:
                    warn[rule] += 1
                keep.append(dict(it, sev=m.get('severity')))
        for e in errs[:50]:
            self.fail('ESLint', f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
        self.counts['eslint'] = dict(warn)
        save(os.path.join(self.out, 'eslint.json'), {'errors': errs, 'warnings_by_rule': dict(warn), 'findings': keep})
        self.row('ESLint (+security, no-unsanitized)', 'ĐẠT' if not errs else 'KHÔNG ĐẠT', f"{len(errs)} lỗi, {sum(warn.values())} cảnh báo")
        os.remove(os.path.join(self.out, 'eslint.raw.json'))

    # ---------- Semgrep
    def semgrep(self):
        d = load(os.path.join(self.out, 'semgrep.raw.json'))
        if d is None:
            self.from_compact('semgrep', 'Semgrep (OWASP, nodejsscan, secrets)', 'errors', 'others_by_rule',
                              lambda e: f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
            return
        errs, other, keep = [], collections.Counter(), []
        for r in d.get('results', []):
            sev = r['extra'].get('severity', 'INFO')
            rule = r['check_id'].split('.')[-1]
            it = {'file': rel(r['path']), 'line': r['start']['line'], 'rule': rule, 'sev': sev, 'msg': r['extra'].get('message', '')[:200]}
            keep.append(it)
            if sev == 'ERROR':
                errs.append(it)
            else:
                other[rule] += 1
        scan_err = [e.get('message', '')[:200] for e in d.get('errors', []) if e.get('level') == 'error']
        for e in errs:
            self.fail('Semgrep', f"{e['file']}:{e['line']} {e['rule']} {e['msg']}")
        self.counts['semgrep'] = dict(other)
        save(os.path.join(self.out, 'semgrep.json'), {'errors': errs, 'others_by_rule': dict(other), 'findings': keep, 'scan_errors': scan_err})
        self.row('Semgrep (OWASP, nodejsscan, secrets)', 'ĐẠT' if not errs else 'KHÔNG ĐẠT', f"{len(errs)} ERROR, {sum(other.values())} khác")
        os.remove(os.path.join(self.out, 'semgrep.raw.json'))

    # ---------- Trivy
    def trivy(self, name, label):
        raw = os.path.join(self.out, f'{name}.raw.json')
        d = load(raw)
        if d is None:
            c = load(os.path.join(self.out, f'{name}.json'))
            if c is not None:
                bad = c.get('fixable', []) + c.get('secrets', [])
                for v in bad:
                    self.fail(f'Trivy {label}', json.dumps(v, ensure_ascii=False))
                self.row(f'Trivy {label}', 'ĐẠT' if not bad else 'KHÔNG ĐẠT',
                         f"{len(c.get('fixable', []))} CVE có bản vá, {sum(c.get('unfixed_by_severity', {}).values())} CVE chưa có bản vá (theo dõi), {len(c.get('secrets', []))} secret")
            return
        fixable, unfixed, secrets, misconf = [], collections.Counter(), [], []
        for r in d.get('Results', []) or []:
            tgt = r.get('Target', '')
            for v in r.get('Vulnerabilities', []) or []:
                it = {'target': tgt[:80], 'pkg': v['PkgName'], 'ver': v.get('InstalledVersion'), 'id': v['VulnerabilityID'],
                      'sev': v['Severity'], 'fix': v.get('FixedVersion') or ''}
                if it['fix']:
                    fixable.append(it)
                else:
                    unfixed[f"{it['sev']}:{r.get('Type', '')}"] += 1
            for s in r.get('Secrets', []) or []:
                secrets.append({'file': tgt, 'line': s.get('StartLine'), 'rule': s.get('RuleID')})
            for m in r.get('Misconfigurations', []) or []:
                misconf.append({'file': tgt, 'id': m.get('ID'), 'sev': m.get('Severity'), 'title': m.get('Title', '')[:120]})
        for v in fixable:
            self.fail(f'Trivy {label}', f"{v['pkg']} {v['ver']} {v['id']} {v['sev']} → có bản vá {v['fix']} ({v['target']})")
        for s in secrets:
            self.fail(f'Trivy {label} secret', f"{s['file']}:{s['line']} {s['rule']}")
        save(os.path.join(self.out, f'{name}.json'), {'fixable': fixable, 'unfixed_by_severity': dict(unfixed),
                                                      'secrets': secrets, 'misconfig': misconf})
        ok = not fixable and not secrets
        self.row(f'Trivy {label}', 'ĐẠT' if ok else 'KHÔNG ĐẠT',
                 f"{len(fixable)} CVE có bản vá, {sum(unfixed.values())} CVE chưa có bản vá (theo dõi), {len(secrets)} secret, {len(misconf)} misconfig")
        os.remove(raw)

    # ---------- Gitleaks
    def gitleaks(self):
        parts = [load(os.path.join(self.out, f)) for f in ('gitleaks-git.raw.json', 'gitleaks-dir.raw.json')]
        if all(x is None for x in parts):
            c = load(os.path.join(self.out, 'gitleaks.json'))
            if c is not None:
                for f in c:
                    self.fail('Gitleaks', f"{f.get('File')}:{f.get('StartLine')} {f.get('RuleID')}")
                self.row('Gitleaks (lịch sử git + file có thể commit)', 'ĐẠT' if not c else 'KHÔNG ĐẠT', f"{len(c)} phát hiện")
            return
        d = []
        for x in parts:
            d += x or []
        for f in d:
            self.fail('Gitleaks', f"{rel(f.get('File'))}:{f.get('StartLine')} {f.get('RuleID')} commit {str(f.get('Commit') or '-')[:10]}")
        # không lưu giá trị secret vào repo (chỉ vị trí + quy tắc)
        save(os.path.join(self.out, 'gitleaks.json'),
             [{'File': rel(f.get('File')), 'StartLine': f.get('StartLine'), 'RuleID': f.get('RuleID'), 'Commit': f.get('Commit')} for f in d])
        self.row('Gitleaks (lịch sử git + file có thể commit)', 'ĐẠT' if not d else 'KHÔNG ĐẠT', f"{len(d)} phát hiện")
        for f in ('gitleaks-git.raw.json', 'gitleaks-dir.raw.json'):
            if os.path.exists(os.path.join(self.out, f)):
                os.remove(os.path.join(self.out, f))

    # ---------- baseline
    def baseline(self, update):
        grew = []
        for name, cur in self.counts.items():
            path = os.path.join(BASE, f'{name}.json')
            if update:
                save(path, cur)
                continue
            base = load(path)
            if base is None:
                self.fail(f'baseline {name}', 'chưa có quality/baseline/' + name + '.json — chạy với -UpdateBaseline một lần')
                continue
            for rule, n in sorted(cur.items()):
                if n > base.get(rule, 0):
                    grew.append(f"{name}:{rule} {base.get(rule, 0)} → {n}")
        for g in grew:
            self.fail('Cảnh báo TĂNG so với baseline', g)
        return grew

    def write(self, version, update):
        ok = not self.block
        L = [f'# Báo cáo cổng phát hành — {version}', '',
             f"**KẾT QUẢ: {'ĐẠT ✅' if ok else 'KHÔNG ĐẠT ❌'}**" + (' (baseline vừa cập nhật)' if update else ''), '',
             '| Bước | Kết quả | Ghi chú |', '|---|---|---|']
        L += [f'| {a} | {b} | {c} |' for a, b, c in self.rows]
        if self.block:
            L += ['', '## Mục chặn phát hành', '']
            L += [f'- **{a}**: {b}' for a, b in self.block[:300]]
        if self.sanity_known or self.sanity_fixed:
            L += ['', '## Sanity server — test cách ly (hỏng từ trước, không chặn; xem quality/sanity-server.list)', '']
            L += [f'- KNOWN_FAIL {t}' for t in self.sanity_known]
            L += [f'- ĐÃ ĐẠT LẠI (bỏ "? " trong danh sách) {t}' for t in self.sanity_fixed]
        L += ['', '## Cảnh báo theo quy tắc (so với baseline)', '']
        for name, cur in self.counts.items():
            base = load(os.path.join(BASE, f'{name}.json'), {}) or {}
            L.append(f'### {name}: {sum(cur.values())} (baseline {sum(base.values())})')
            for rule, n in sorted(cur.items(), key=lambda x: -x[1])[:40]:
                L.append(f'- {rule}: {n} (baseline {base.get(rule, 0)})')
            L.append('')
        with open(os.path.join(self.out, 'summary.md'), 'w', encoding='utf-8', newline='\n') as f:
            f.write('\n'.join(L) + '\n')
        report_html.render(self.out, version, self, update)   # báo cáo chính: report.html (bắt buộc dạng HTML)
        return ok


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    out = os.path.abspath(sys.argv[1])
    update = '--update-baseline' in sys.argv
    g = Gate(out)
    g.steps()
    g.sanity()
    g.csharp()
    g.eslint()
    g.semgrep()
    g.trivy('trivy-image', 'image plciot-app')
    g.trivy('trivy-fs', 'mã nguồn')
    g.gitleaks()
    g.baseline(update)
    ok = g.write(os.path.basename(out), update)
    print(f"{'ĐẠT' if ok else 'KHÔNG ĐẠT'} — {os.path.join(out, 'report.html')}")
    for a, b in g.block[:40]:
        print(f'  ✗ {a}: {b}')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
