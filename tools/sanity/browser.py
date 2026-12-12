"""Trình duyệt cho full sanity: Edge (headless) điều khiển qua DevTools Protocol, chỉ dùng thư viện chuẩn Python.

Thao tác như người dùng: cuộn tới phần tử, kiểm nó nhìn thấy và KHÔNG bị che, rồi chạm (mobile) / bấm chuột (PC) đúng toạ độ
và gõ chữ qua sự kiện nhập thật. JavaScript chỉ dùng để tìm phần tử, đọc chữ trên màn hình và dựng điều kiện ban đầu.
"""
import base64, json, os, shutil, socket, struct, subprocess, tempfile, time, urllib.parse

EDGE = [r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
        r'C:\Program Files\Google\Chrome\Application\chrome.exe']


class Fail(Exception):
    pass


class _Ws:
    def __init__(self, url):
        u = urllib.parse.urlparse(url)
        self.s = socket.create_connection((u.hostname, u.port), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f'GET {u.path} HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                        f'Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
        self.buf = b''
        while b'\r\n\r\n' not in self.buf:
            self.buf += self.s.recv(4096)
        self.buf = self.buf.split(b'\r\n\r\n', 1)[1]

    def _read(self, n):
        while len(self.buf) < n:
            c = self.s.recv(1 << 16)
            if not c:
                raise Fail('trình duyệt đóng kết nối')
            self.buf += c
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send(self, text, op=1):
        data = text.encode() if isinstance(text, str) else text
        n, mask = len(data), os.urandom(4)
        head = bytes([0x80 | op]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack('>H', n) if n < 65536 else bytes([0x80 | 127]) + struct.pack('>Q', n))
        pad = (mask * (n // 4 + 1))[:n]
        self.s.sendall(head + mask + (int.from_bytes(data, 'big') ^ int.from_bytes(pad, 'big')).to_bytes(n, 'big'))

    def recv(self, timeout):
        self.s.settimeout(timeout)
        parts = []
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack('>H', self._read(2))[0]
            elif n == 127:
                n = struct.unpack('>Q', self._read(8))[0]
            payload = self._read(n)
            op = b0 & 0x0F
            if op == 9:
                self.send(payload, 10)
                continue
            if op == 8:
                raise Fail('trình duyệt đóng websocket')
            parts.append(payload)
            if b0 & 0x80:
                return b''.join(parts).decode('utf-8', 'replace')


class Browser:
    def __init__(self, insecure=False, headless=None):
        if headless is None:
            headless = not os.environ.get('SANITY_SHOW')   # --show: cửa sổ thật để người xem theo dõi
        self.headless, self.windows = headless, 0
        exe = next((p for p in EDGE if os.path.exists(p)), None)
        if not exe:
            raise Fail('không tìm thấy Edge / Chrome')
        self.dir = tempfile.mkdtemp(prefix='sanity-edge-')
        args = [exe, f'--user-data-dir={self.dir}', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--lang=vi',
                '--disable-features=Translate,msEdgeSidebarV2', '--disable-background-timer-throttling', '--window-size=1400,900']
        if headless:
            args.append('--headless=new')
        else:
            args += ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
        if insecure:   # CHỈ cho web của board (chứng chỉ tự ký)
            args.append('--ignore-certificate-errors')
        self.proc = subprocess.Popen(args + ['about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        port_file = os.path.join(self.dir, 'DevToolsActivePort')
        end = time.time() + 30
        while not (os.path.exists(port_file) and len(open(port_file).read().split()) >= 2):
            if time.time() > end:
                raise Fail('trình duyệt không mở cổng điều khiển')
            time.sleep(0.2)
        port, path = open(port_file).read().split()[:2]
        self.ws = _Ws(f'ws://127.0.0.1:{port}{path}')
        self.seq, self.pages, self.replies = 0, {}, {}

    def call(self, method, params=None, session=None, timeout=30):
        self.seq += 1
        mid = self.seq
        msg = {'id': mid, 'method': method, 'params': params or {}}
        if session:
            msg['sessionId'] = session
        self.ws.send(json.dumps(msg))
        end = time.time() + timeout
        while True:
            if mid in self.replies:
                r = self.replies.pop(mid)
                if 'error' in r:
                    raise Fail(f"{method}: {r['error'].get('message')}")
                return r.get('result', {})
            self.pump(max(0.05, end - time.time()))
            if time.time() > end:
                raise Fail(f'{method}: quá {timeout} s không trả lời (trang bị treo?)')

    def pump(self, timeout):
        try:
            m = json.loads(self.ws.recv(timeout))
        except (socket.timeout, TimeoutError):
            return False
        if 'id' in m:
            self.replies[m['id']] = m
        else:
            page = self.pages.get(m.get('sessionId'))
            if page:
                page._event(m['method'], m.get('params', {}))
        return True

    def page(self, name, mobile=True, context=None):
        ctx = context or self.call('Target.createBrowserContext')['browserContextId']
        target = self.call('Target.createTarget', {'url': 'about:blank', 'browserContextId': ctx, 'newWindow': True})['targetId']
        if not self.headless:
            self._place(target)
        sid = self.call('Target.attachToTarget', {'targetId': target, 'flatten': True})['sessionId']
        p = Page(self, sid, name, mobile, ctx)
        self.pages[sid] = p
        p._init()
        return p

    def _place(self, target):
        """Xếp các cửa sổ cạnh nhau từ mép phải màn hình (không che cửa sổ đang làm việc bên trái)."""
        try:
            win = self.call('Browser.getWindowForTarget', {'targetId': target})['windowId']
            width = 1536
            if os.name == 'nt':
                import ctypes
                width = ctypes.windll.user32.GetSystemMetrics(0)
            self.windows += 1
            self.call('Browser.setWindowBounds', {'windowId': win, 'bounds': {'left': max(0, width - 520 * self.windows), 'top': 0, 'width': 520, 'height': 980}})
        except Fail:
            pass

    def close(self):
        try:
            self.call('Browser.close', timeout=5)
        except Exception:
            pass
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        shutil.rmtree(self.dir, ignore_errors=True)


# tìm phần tử theo CSS (và chữ hiển thị), chỉ lấy phần tử đang hiện; trả toạ độ giữa + có bị che không
_FIND = r"""(sel, text, nth, scroll) => {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05 && !e.closest('[hidden],[inert]'); };
  let list = [...document.querySelectorAll(sel)].filter(visible);
  if (text) { const t = norm(text); const own = (e) => norm(e.innerText || e.value || e.getAttribute('aria-label') || e.title);
    const exact = list.filter((e) => own(e) === t); list = exact.length ? exact : list.filter((e) => own(e).includes(t)); }
  const e = list[nth < 0 ? list.length + nth : nth];
  if (!e) return { found: false, count: list.length };
  if (scroll) e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = e.getBoundingClientRect();
  const x = Math.min(innerWidth - 2, Math.max(1, r.left + r.width / 2)), y = Math.min(innerHeight - 2, Math.max(1, r.top + r.height / 2));
  const hit = document.elementFromPoint(x, y);
  const ok = hit && (hit === e || e.contains(hit) || hit.contains(e) || (e.labels && [...e.labels].some((l) => l.contains(hit))));
  const tag = (n) => n ? n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\s+/).join('.') : '') : '';
  return { found: true, x, y, covered: ok ? '' : tag(hit), disabled: Boolean(e.disabled), width: r.width, height: r.height, tag: tag(e), value: e.value ?? '', text: (e.innerText || '').trim().slice(0, 200) };
}"""


# chữ / ô nhập / nút đè lên nhau, chữ bị cắt mất, chữ tràn khỏi nút, phần tử bị co nhỏ hơn quy định. Chỉ so các phần tử cùng LỚP: thanh đầu / thanh dưới / hộp thoại
# (fixed, sticky) nằm trên nội dung cuộn là đúng thiết kế. Soi cả phần phải cuộn mới thấy, và khung nhúng cùng tên miền.
_OVERLAP = r"""(() => {
  const out = []; let first = null;
  const docs = [document, ...[...document.querySelectorAll('iframe')].filter((f) => f.offsetParent && f.contentDocument).map((f) => f.contentDocument)];
  for (const doc of docs) {
    const win = doc.defaultView, css = (e) => win.getComputedStyle(e);
    const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '');
    // checkVisibility hiểu cả nội dung mục <details> đang đóng (lồng nhiều tầng)
    const shown = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) && !e.closest('[hidden],[inert]');
    const layer = (e) => { for (let n = e; n && n !== doc.body; n = n.parentElement) { const p = css(n).position; if (p === 'fixed' || p === 'sticky') return n; } return doc.body; };
    const clip = (e, r) => { let { left, top, right, bottom } = r;
      for (let n = e.parentElement; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) { const s = css(n); const b = n.getBoundingClientRect();
        if (s.overflowX !== 'visible') { left = Math.max(left, b.left); right = Math.min(right, b.right); }
        if (s.overflowY !== 'visible') { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
        if (s.position === 'fixed') break; }
      return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null; };
    const items = [];
    const add = (el, r, label) => { const c = clip(el, r); if (c) items.push({ el, r: c, label, layer: layer(el) }); };
    const walk = doc.createTreeWalker(doc.body, 4);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      const text = t.nodeValue.trim(); const el = t.parentElement;
      if (!text || !el || ['SCRIPT', 'STYLE', 'OPTION', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName) || !shown(el)) continue;
      const range = doc.createRange(); range.selectNodeContents(t);
      // khung dòng chữ cao hơn nét chữ (khoảng trên / dưới dòng) → bóp 18% mỗi phía, kẻo số to và đơn vị xếp sát bị coi là đè nhau
      const ink = (r) => ({ left: r.left, right: r.right, top: r.top + r.height * 0.18, bottom: r.bottom - r.height * 0.18, width: r.width, height: r.height * 0.64 });
      for (const r of range.getClientRects()) { if (r.width > 2 && r.height > 2) add(el, ink(r), '“' + text.slice(0, 30) + '”'); }
      const btn = el.closest('button, .chip, .badge, summary');   // chữ tràn ra ngoài nút / nhãn chứa nó
      if (btn) { const b = btn.getBoundingClientRect(), r = ink(range.getBoundingClientRect());
        if (b.width > 2 && r.width > 2 && (r.right > b.right + 2 || r.left < b.left - 2 || r.bottom > b.bottom + 3 || r.top < b.top - 3)) { out.push('chữ tràn khỏi ' + name(btn) + ': “' + text.slice(0, 30) + '”'); first = first || btn; } }
      const s = css(el);   // chữ bị cắt mất mà không có dấu “…”
      if (s.overflow !== 'visible' && s.textOverflow !== 'ellipsis' && !/auto|scroll/.test(s.overflow + s.overflowX + s.overflowY) && el.clientWidth > 2
          && (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 4)) { out.push('chữ bị cắt trong ' + name(el) + ': “' + text.slice(0, 30) + '”'); first = first || el; }
    }
    for (const e of doc.querySelectorAll('input:not([type=hidden]):not([type=range]), select, textarea, button, .chip, .badge')) {
      if (shown(e)) { const r = e.getBoundingClientRect(); if (r.width > 2 && r.height > 2) add(e, r, name(e) + (e.innerText ? ' “' + e.innerText.trim().slice(0, 20) + '”' : '')); }
    }
    // hình không chữ: biểu tượng, ảnh, chấm trạng thái, núm công tắc… — chữ đè lên chúng cũng là lỗi
    for (const e of doc.body.querySelectorAll('svg, img, canvas, i, b, span, div, em, u, s')) {
      if (e.ownerSVGElement || (e.tagName !== 'svg' && (e.children.length || e.textContent.trim()))) continue;
      const r = e.getBoundingClientRect(); if (r.width < 6 || r.height < 6 || r.width > 320 || r.height > 320 || !shown(e)) continue;
      const s = css(e);
      const painted = ['svg', 'IMG', 'CANVAS'].includes(e.tagName) || s.backgroundColor !== 'rgba(0, 0, 0, 0)' || s.backgroundImage !== 'none' || parseFloat(s.borderTopWidth) > 0;
      if (painted) { const c = clip(e, r); if (c) items.push({ el: e, r: c, label: 'hình ' + name(e), layer: layer(e), art: true }); }
    }
    items.sort((a, b) => a.r.top - b.r.top);
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length && items[j].r.top < items[i].r.bottom; j++) {
      const a = items[i], b = items[j];
      if (a.layer !== b.layer || a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w <= 3 || h <= 3) continue;
      if (a.art && b.art) continue;
      if ((a.art && a.el.classList.contains('seg-thumb')) || (b.art && b.el.classList.contains('seg-thumb'))) continue;   // nền trượt nằm SAU chữ của thanh chọn
      if (a.art || b.art) {
        const art = a.art ? a : b, other = a.art ? b : a;
        const inside = other.r.left >= art.r.left - 1 && other.r.right <= art.r.right + 1 && other.r.top >= art.r.top - 1 && other.r.bottom <= art.r.bottom + 1;
        const size = (x) => (x.r.right - x.r.left) * (x.r.bottom - x.r.top);
        if (inside && size(art) > 4 * size(other)) continue;     // số nằm giữa đồng hồ tròn / trong khung vẽ: cố ý
        if (other.el.closest('[class*=badge]')) continue;          // số đỏ đặt đè góc biểu tượng: cố ý
      }
      const area = (x) => (x.r.right - x.r.left) * (x.r.bottom - x.r.top);
      if (w * h < 0.15 * Math.min(area(a), area(b))) continue;
      out.push('đè nhau: ' + a.label + ' ↔ ' + b.label); first = first || a.el;
    }
  }
  // bị co nhỏ hơn QUY ĐỊNH: kích thước thật < width / height / min-* khai trong CSS (flex, bảng… bóp lại); nút và ô nhập không dưới mức sàn
  for (const doc of docs) {
    const win = doc.defaultView;
    for (const e of doc.body.querySelectorAll('*')) {
      if (!(e instanceof win.HTMLElement) || !e.offsetParent || e.closest('[hidden],[inert]') || !e.checkVisibility({ contentVisibilityAuto: true })) continue;
      const ow = e.offsetWidth, oh = e.offsetHeight; if (!ow || !oh) continue;
      const s = win.getComputedStyle(e); if (s.visibility === 'hidden' || +s.opacity < 0.1) continue;
      const name = e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '')
        + (e.innerText && e.innerText.trim() ? ' “' + e.innerText.trim().slice(0, 20) + '”' : '');
      const map = e.computedStyleMap(); const px = (k) => { const v = map.get(k); return v && v.unit === 'px' ? v.value : 0; };
      const wantW = Math.max(px('width'), px('min-width')), wantH = Math.max(px('height'), px('min-height'));
      const capped = (k) => { const v = map.get(k); return v && v.toString() !== 'none'; };   // max-* cố ý giới hạn (vd. max-width:100%)
      if (wantW && ow < wantW - 1.5 && !capped('max-width')) { out.push('bị co ngang ' + name + ': ' + ow + ' < ' + Math.round(wantW) + ' px'); first = first || e; }
      if (wantH && oh < wantH - 1.5 && !capped('max-height')) { out.push('bị co dọc ' + name + ': ' + oh + ' < ' + Math.round(wantH) + ' px'); first = first || e; }
      if (e.matches('input[type=checkbox]') && s.appearance === 'none' && !e.closest('.al-sw, .gl-days') && (ow < 49 || oh < 29)) { out.push('công tắc bật/tắt bị ngắn ' + name + ': ' + ow + '×' + oh + ' px (chuẩn 51×31)'); first = first || e; }
      if (e.matches('.ui-simple .dev-widgets .dw-toggle') && (ow < 49 || oh < 29)) { out.push('công tắc bật/tắt bị ngắn ' + name + ': ' + ow + '×' + oh + ' px (chuẩn 51×31)'); first = first || e; }
      const field = e.matches('select, textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range])');
      if ((field || e.matches('button')) && (oh < 26 || ow < 26)) { out.push('nút / ô quá nhỏ ' + name + ': ' + ow + '×' + oh + ' px'); first = first || e; }
      if (field && ow < 60) { out.push('ô nhập bị co ' + name + ': rộng ' + ow + ' px'); first = first || e; }
    }
  }
  if (first) first.scrollIntoView({ block: 'center', behavior: 'instant' });   // ảnh chụp bước hỏng thấy đúng chỗ
  return [...new Set(out)].slice(0, 12);
})()"""


class Page:
    def __init__(self, browser, sid, name, mobile, context):
        self.b, self.sid, self.name, self.mobile, self.context = browser, sid, name, mobile, context
        self.errors, self.dialogs, self.notes = [], [], []
        self.dialog_answer = True
        self.requests = {}

    def _send(self, method, params=None, **kw):
        return self.b.call(method, params, self.sid, **kw)

    def _init(self):
        for d in ('Page', 'Runtime', 'Network', 'Log', 'DOM'):
            self._send(f'{d}.enable')
        self.viewport(self.mobile)

    def viewport(self, mobile, width=None, height=None):
        self.mobile = mobile
        w, h = width or (390 if mobile else 1366), height or (844 if mobile else 768)
        self._send('Emulation.setDeviceMetricsOverride', {'width': w, 'height': h, 'deviceScaleFactor': 1, 'mobile': mobile})
        self._send('Emulation.setTouchEmulationEnabled', {'enabled': mobile})

    def _event(self, method, p):
        if method == 'Runtime.exceptionThrown':
            d = p['exceptionDetails']
            self.errors.append('JS: ' + (d.get('exception', {}).get('description') or d.get('text', ''))[:300] + f" @ {d.get('url', '')}:{d.get('lineNumber', 0) + 1}")
        elif method == 'Runtime.consoleAPICalled' and p.get('type') == 'error':
            self.errors.append('console.error: ' + ' '.join(str(a.get('value', a.get('description', ''))) for a in p.get('args', []))[:300])
        elif method == 'Network.requestWillBeSent':
            self.requests[p['requestId']] = p['request']['url']
        elif method == 'Network.responseReceived':
            r = p['response']
            if r['status'] >= 400:
                self.errors.append(f"HTTP {r['status']} {r['url'].split('?')[0]}")
        elif method == 'Network.loadingFailed' and not p.get('canceled') and 'ERR_ABORTED' not in p.get('errorText', ''):
            self.errors.append(f"mạng: {p.get('errorText')} {self.requests.get(p['requestId'], '')}")
        elif method == 'Page.javascriptDialogOpening':
            self.dialogs.append(p.get('message', ''))
            accept = self.dialog_answer(p.get('message', '')) if callable(self.dialog_answer) else self.dialog_answer
            self.b.seq += 1
            prompt = {'promptText': accept} if isinstance(accept, str) else {}
            self.b.ws.send(json.dumps({'id': self.b.seq, 'method': 'Page.handleJavaScriptDialog', 'params': {'accept': bool(accept), **prompt}, 'sessionId': self.sid}))

    # ---------- đọc ----------
    def js(self, expr, timeout=30):
        r = self._send('Runtime.evaluate', {'expression': expr, 'returnByValue': True, 'awaitPromise': True}, timeout=timeout)
        if 'exceptionDetails' in r:
            raise Fail('đọc trang lỗi: ' + r['exceptionDetails'].get('exception', {}).get('description', '')[:300])
        return r['result'].get('value')

    def sleep(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            self.b.pump(max(0.02, end - time.time()))

    def text(self, sel='body'):
        return self.js(f'(document.querySelector({json.dumps(sel)})||{{}}).innerText || ""')

    def find(self, sel, text=None, nth=0, scroll=False):
        return self.js(f'({_FIND})({json.dumps(sel)}, {json.dumps(text)}, {nth}, {json.dumps(scroll)})')

    def wait(self, sel=None, text=None, timeout=15, gone=False):
        """Chờ phần tử (hoặc chữ trên trang khi sel=None) hiện ra / biến mất."""
        end = time.time() + timeout
        while True:
            try:
                ok = self.find(sel, text)['found'] if sel else text.lower() in ' '.join(self.text().split()).lower()
            except Fail:
                ok = gone   # đang chuyển trang
            if ok != gone:
                return True
            if time.time() > end:
                raise Fail(f'chờ {timeout} s không {"mất" if gone else "thấy"} {sel or ""} {"“" + text + "”" if text else ""}')
            self.sleep(0.25)

    # ---------- thao tác như người dùng ----------
    def goto(self, url):
        self._send('Page.navigate', {'url': url})
        self.sleep(0.5)
        end = time.time() + 30
        while time.time() < end:
            try:
                if self.js('document.readyState') == 'complete':
                    break
            except Fail:
                pass
            self.sleep(0.25)

    def _locate(self, sel, text, nth, timeout):
        end = time.time() + timeout
        last = None
        while True:
            r = self.find(sel, text, nth, scroll=True)
            if r['found']:
                self.sleep(0.12)
                r = self.find(sel, text, nth)
                if r['found'] and not r['covered']:
                    if r['disabled']:
                        last = 'đang bị vô hiệu'
                    else:
                        return r
                elif r['found']:
                    last = f"bị che bởi {r['covered']}"
            else:
                last = 'không thấy'
            if time.time() > end:
                raise Fail(f'không bấm được {sel} {"“" + text + "”" if text else ""}: {last}')
            self.sleep(0.3)

    def tap(self, sel='button', text=None, nth=0, timeout=10, settle=0.6):
        r = self._locate(sel, text, nth, timeout)
        x, y = r['x'], r['y']
        if self.mobile:
            self._send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': x, 'y': y}]})
            self.sleep(0.05)
            self._send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        else:
            self._send('Input.dispatchMouseEvent', {'type': 'mouseMoved', 'x': x, 'y': y})
            for kind in ('mousePressed', 'mouseReleased'):
                self._send('Input.dispatchMouseEvent', {'type': kind, 'x': x, 'y': y, 'button': 'left', 'clickCount': 1})
        self.sleep(settle)
        return r

    def key(self, key, code=None, vk=0, modifiers=0):
        for kind in ('keyDown', 'keyUp'):
            p = {'type': kind, 'key': key, 'code': code or key, 'windowsVirtualKeyCode': vk, 'modifiers': modifiers}
            if kind == 'keyDown' and key == 'Enter':
                p['text'] = '\r'
            self._send('Input.dispatchKeyEvent', p)
        self.sleep(0.15)

    def fill(self, sel, value, text=None, nth=0, timeout=10):
        """Chạm vào ô, bôi đen hết, gõ giá trị mới (rỗng = xoá)."""
        self.tap(sel, text, nth, timeout, settle=0.2)
        focused = self.js('document.activeElement && document.activeElement.tagName') or ''
        if focused not in ('INPUT', 'TEXTAREA'):
            raise Fail(f'chạm vào {sel} nhưng ô không nhận con trỏ ({focused})')
        self.js('document.activeElement.select && document.activeElement.select()')
        self.key('Delete', 'Delete', 46)
        if value:
            self._send('Input.insertText', {'text': str(value)})
        self.sleep(0.2)

    def select(self, sel, label_or_value, nth=0):
        """Ô chọn: chạm như người dùng rồi chọn mục (hộp chọn hệ điều hành không điều khiển được trong headless → đặt giá trị + phát input/change)."""
        self.tap(sel, None, nth, settle=0.2)
        self.key('Escape', 'Escape', 27)
        ok = self.js(f'''(() => {{ const e = [...document.querySelectorAll({json.dumps(sel)})].filter((x) => x.offsetParent)[{nth}]; const want = {json.dumps(str(label_or_value))};
          const o = [...e.options].find((o) => o.value === want || o.text.trim().includes(want)); if (!o || o.disabled) return false;
          e.value = o.value; e.dispatchEvent(new Event('input', {{ bubbles: true }})); e.dispatchEvent(new Event('change', {{ bubbles: true }})); return true; }})()''')
        if not ok:
            raise Fail(f'ô chọn {sel} không có mục “{label_or_value}”')
        self.sleep(0.5)

    def screenshot(self, path):
        data = self._send('Page.captureScreenshot', {'format': 'png'}, timeout=30)['data']
        with open(path, 'wb') as f:
            f.write(base64.b64decode(data))

    # ---------- kiểm màn hình ----------
    def layout_problems(self):
        """Lỗi người dùng nhìn thấy: chữ rác, tràn ngang, chữ / nút đè nhau, chữ bị cắt."""
        return self.js(_OVERLAP) + self.js(r"""(() => { const out = []; const t = document.body.innerText;
          for (const [re, why] of [[/\bundefined\b/, 'chữ “undefined”'], [/\bNaN\b/, 'chữ “NaN”'], [/\[object \w+\]/, '[object …]'], [/(^|[\s:(])null($|[\s,.)])/m, 'chữ “null”'], [/Invalid Date/, '“Invalid Date”']]) {
            const m = t.match(re); if (m) out.push(why + ' gần: …' + t.slice(Math.max(0, m.index - 40), m.index + 30).replace(/\s+/g, ' ') + '…'); }
          const de = document.documentElement; if (de.scrollWidth > innerWidth + 2) { const wide = [...document.querySelectorAll('body *')].find((e) => { const r = e.getBoundingClientRect(); return e.offsetParent && r.right > innerWidth + 2 && r.width <= de.scrollWidth; });
            out.push('tràn ngang ' + (de.scrollWidth - innerWidth) + 'px' + (wide ? ' (' + wide.tagName.toLowerCase() + (wide.id ? '#' + wide.id : '') + '.' + String(wide.className).split(' ')[0] + ')' : '')); }
          return out; })()""")

    def controls(self):
        """Danh sách điều khiển đang hiện (để viết / sửa kịch bản)."""
        return self.js(r"""[...document.querySelectorAll('button,a[href],input,select,textarea,summary,[role=tab],[role=switch]')].filter((e) => e.offsetParent && e.getBoundingClientRect().width > 1)
          .map((e) => [e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/)[0] : ''),
            [...e.attributes].filter((a) => a.name.startsWith('data-') || a.name === 'type' || a.name === 'name').map((a) => a.name + '=' + a.value).join(' '),
            (e.innerText || e.getAttribute('aria-label') || e.placeholder || e.value || '').replace(/\s+/g, ' ').slice(0, 60)].join(' | '))""")
