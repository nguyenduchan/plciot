'use strict';
/**
 * Tài liệu tra cứu ở đầu tab "📜 Berry script": (1) hàm board Waveshare cung cấp, (2) ngôn ngữ Berry cơ bản.
 * Mỗi mục có "code" là script CHẠY ĐƯỢC; dòng "print(…)  # → kết quả" được kiểm bằng chính máy ảo của board
 * (cloud/app/scripts/smoke-script-docs.js). Sửa tài liệu thì chạy lại test đó. Đổi hàm ở script.cpp / script_host.c thì sửa ở đây.
 */
(function () {
  const BOARD = {
    title: '📘 Hàm phần cứng Waveshare',
    intro: 'Script chỉ làm logic tầng cao. Hàm đọc trả giá trị firmware đã lấy sẵn; hàm ghi chỉ ĐỀ NGHỊ, firmware áp sau khi qua mọi lớp chặn. di_rose, di_rises, di_ms, do_pulse, do_why, do_ms, do_wait_ms, do_ok, quality, age, now_ms cần firmware có năng lực script2.',
    items: [
      { h: 'Khung script', p: 'Bắt buộc có def loop(). Board gọi mỗi 0,5 giây (cộng thời gian chạy). Biến khai bên ngoài giữ giá trị giữa các lượt; mất khi nạp lại script hoặc khởi động lại.',
        code: `var dem = 0\ndef loop()\n  dem += 1\nend` },
      { h: 'di(n) → true / false', p: 'Đầu vào số DI n (1..8), đã lọc rung. Script chỉ nhìn mỗi 0,5 giây: xung ngắn hơn không thấy bằng di(), hãy dùng di_rose / di_rises.',
        code: `def loop()\n  if di(1) set_do(1, true) else set_do(1, false) end\nend` },
      { h: 'di_rose(n)  di_fell(n) → true / false', p: 'DI n có sườn lên / sườn xuống kể từ lượt loop() trước. Firmware bắt sườn nên xung ngắn giữa hai lượt vẫn thấy (nhiều xung trong một lượt chỉ báo một lần: cần đếm thì dùng di_rises).',
        code: `var bat = false\ndef loop()\n  if di_rose(1) bat = !bat end     # mỗi lần nhấn nút: đảo đèn\n  set_do(1, bat)\nend` },
      { h: 'di_rises(n)  di_falls(n) → số đếm', p: 'Tổng số sườn lên / xuống firmware đã đếm (đã lọc rung), dùng đếm xung đồng hồ, đếm sản phẩm. Script không xoá được; hãy lấy hiệu giữa hai lần đọc. di_rises có thể bị đặt về 0 từ Modbus. Giữ qua lần khởi động lại có chủ đích, mất điện thì về 0.',
        code: `var moc = nil\ndef loop()\n  var n = di_rises(1)\n  if moc == nil || n < moc moc = n end\n  if n - moc >= 100       # đủ 100 xung\n    log("đủ một thùng")\n    moc = n\n  end\nend` },
      { h: 'di_ms(n) → mili giây', p: 'DI n đã ở mức hiện tại bao lâu (tính từ lúc board bật nếu chưa đổi lần nào; dừng ở 20 ngày).',
        code: `def loop()\n  set_do(2, di(1) && di_ms(1) >= 3000)    # DI1 đóng liên tục 3 giây\nend` },
      { h: 'get_do(n) → true / false', p: 'Trạng thái DO n (1..8) đang có trên board.',
        code: `def loop()\n  set_do(2, get_do(1))\nend` },
      { h: 'set_do(n, bat)', p: 'Đề nghị bật / tắt DO n (true/false hoặc 1/0). Firmware áp trong khoảng 0,5 giây nên get_do chưa đổi ngay. Đề nghị được giữ tới khi gọi lại. Bị chặn / nhường khi: vừa thao tác tay, đang trong giờ hẹn hoặc tự động, chưa đủ thời gian tối thiểu bật/tắt, điều kiện / liên động của chương trình logic, chế độ an toàn, PC đang giữ quyền. Lý do hiện ở mục "Trên board".',
        code: `def loop()\n  set_do(1, di(1) && !di(2))\nend` },
      { h: 'do_pulse(n, ms)', p: 'Đề nghị bật DO n rồi firmware TỰ TẮT sau ms mili giây (50 .. 3600000). Chỉ phát được khi chân đang tắt; gọi một lần theo sự kiện, không gọi mỗi lượt. Xung bắt đầu trễ tới 0,5 giây, độ dài do bộ định thời của firmware. Bị chặn như set_do (đề nghị không được để dành). set_do cùng chân sau đó thay cho xung.',
        code: `def loop()\n  if di_rose(1) do_pulse(1, 2000) end    # nhấn nút: DO1 bật 2 giây\nend` },
      { h: 'do_why(n) → mã / nil', p: 'Vì sao đề nghị gần nhất cho DO n không thực hiện được (kết quả trễ tới 0,5 giây). nil = không bị chặn. Mã: "paused" (vừa thao tác tay / tự tắt), "yield" (hẹn giờ, tự động, mất mạng đang giữ), "config" (thiết bị tạm dừng / chỉ đọc), "wait" (chưa đủ thời gian tối thiểu), "safe_mode", "need" (chưa đủ điều kiện), "interlock" (liên động), "busy" (xung: chân đang bật), "unavailable" (chip đầu ra lỗi), "locked", "lease" (PC đang giữ quyền). Testcase chỉ mô phỏng được "busy".',
        code: `def loop()\n  set_do(1, di(1))\n  var why = do_why(1)\n  if why != nil log("DO1 bị chặn: " + why) end\nend` },
      { h: 'do_wait_ms(n)  do_ms(n)  do_ok()', p: 'do_wait_ms: còn bao nhiêu mili giây nữa mới được đổi DO n (thời gian tối thiểu bật/tắt). do_ms: DO n đã ở trạng thái hiện tại bao lâu. do_ok: chip đầu ra còn trả lời.',
        code: `def loop()\n  set_do(4, !do_ok())\n  if do_wait_ms(1) == 0 && do_ms(1) >= 60000 set_do(1, !get_do(1)) end\nend` },
      { h: 'val("thiet_bi.gia_tri") → số / nil', p: 'Giá trị firmware đọc được gần nhất. nil khi mất số liệu hoặc số liệu quá cũ (quá 10 giây hoặc 5 chu kỳ đọc). Luôn kiểm nil trước khi so sánh. Tên không có trong cấu hình board → script dừng vì lỗi. Danh sách tên: mục "Thiết bị và giới hạn script dùng được".',
        code: `def loop()\n  var muc = val("bon.muc")\n  if muc == nil\n    set_do(1, false)      # mất số liệu: tắt bơm\n  elif muc < 20\n    set_do(1, true)\n  elif muc > 80\n    set_do(1, false)\n  end\nend`, fields: ['bon.muc'] },
      { h: 'quality("tb.gia_tri")  age("tb.gia_tri")', p: 'quality: "good" (dùng được), "stale" (cũ / mất kết nối), "range" (ngoài dải hợp lệ của cảm biến: hỏng, đứt dây), "never" (chưa đọc được lần nào). Ba trường hợp sau val() trả nil. age: số liệu đọc được gần nhất cách đây bao nhiêu giây, nil khi "never".',
        code: `print(quality("bon.muc"), age("bon.muc"))   # → never nil\ndef loop()\n  set_do(4, quality("bon.muc") == "range")    # đèn báo cảm biến hỏng\nend`, fields: ['bon.muc'] },
      { h: 'set("thiet_bi.gia_tri", v) → true / false', p: 'Đề nghị ghi thiết bị RS485 / Modbus TCP. Trả false nếu ngoài min / max hoặc thiết bị đang tạm dừng. Tên sai, chỉ đọc, hoặc là chân trên board (dùng set_do) → script dừng vì lỗi. Firmware tự giãn cách và ghi lại khi lỗi. Tối đa 24 đầu ra.',
        code: `def loop()\n  if !set("bientan.tanso", 35) log("không ghi được tần số") end\nend`, fields: ['bientan.tanso'] },
      { h: 'now() → giây', p: 'Số giây nguyên tính từ lúc BOARD khởi động. Dùng để đo khoảng thời gian (đừng đếm số lượt loop). Sai lệch tới ±1 giây.',
        code: `var tu = nil\ndef loop()\n  if !di(1)\n    tu = nil\n  elif tu == nil\n    tu = now()\n  end\n  set_do(1, tu != nil && now() - tu >= 10)   # DI1 đóng liên tục 10 giây\nend` },
      { h: 'now_ms() → mili giây', p: 'Như now() nhưng tính bằng mili giây. loop() vẫn chỉ chạy mỗi 0,5 giây.',
        code: `var truoc = nil\ndef loop()\n  if !di_rose(1) return end\n  var t = now_ms()\n  if truoc != nil print("chu kỳ", t - truoc, "ms") end\n  truoc = t\nend` },
      { h: 'hour()  minute()  weekday() → số / nil', p: 'Giờ địa phương: hour 0..23, minute 0..59, weekday 1..7 (1 = thứ Hai). nil khi board chưa có giờ tin được.',
        code: `def loop()\n  var h = hour()\n  set_do(3, h != nil && h >= 18 && h < 22)\nend` },
      { h: 'online() → true / false', p: 'Board còn nối cloud hoặc PC điều khiển.',
        code: `def loop()\n  set_do(4, !online())     # đèn báo mất kết nối\nend` },
      { h: 'log(x)  print(a, b, …)', p: 'Ghi nhật ký board (xem ở mục "Trên board"). Dòng giống hệt dòng liền trước bị bỏ, tối đa 6 dòng mỗi giây, giữ 30 dòng cuối. log nhận một giá trị, print nhận nhiều.',
        code: `log("bắt đầu")          # → bắt đầu\nprint("muc", 12)        # → muc 12\ndef loop() end` },
      { h: 'Giới hạn và khi lỗi', p: 'Tối đa 6000 byte, 192 KB bộ nhớ. Lượt loop() chạy quá lâu, hết bộ nhớ hoặc lỗi lúc chạy: script dừng và đầu ra nó đang bật được TẮT. Giới hạn đặt lúc thêm thiết bị luôn đứng trên script. Không có file, mạng, hệ điều hành, chân GPIO, thanh ghi Modbus.' },
    ],
  };

  const BASIC = {
    title: '📗 Berry cơ bản',
    intro: 'Cú pháp và hàm có sẵn trên board. Chỉ có module math và string (không có json, time, os). Chỉ số bắt đầu từ 0.',
    items: [
      { h: 'Biến, kiểu, chú thích', code: `# chú thích một dòng\nvar a = 5          # int\nvar b = 2.5        # real\nvar c = "bơm"      # string\nvar d = true       # bool\nvar e = nil        # chưa có giá trị\nprint(type(a), type(b), type(c), type(d))   # → int real string bool\ndef loop() end` },
      { h: 'Phép tính và so sánh', p: 'Hai số nguyên chia nhau ra số nguyên: viết 7.0 / 2 nếu cần phần lẻ.',
        code: `print(7 / 2, 7.0 / 2, 7 % 3)              # → 3 3.5 1\nprint(1 < 2 && !false, 3 == 4 || 3 != 4)  # → true true\nprint(5 & 3, 5 | 2, 1 << 4)               # → 1 7 16\nvar x = 10\nx += 5\nprint(x > 12 ? "cao" : "thấp")            # → cao\ndef loop() end` },
      { h: 'if / elif / else, while, for', p: 'Mỗi khối kết thúc bằng end. 0..3 gồm cả 3.',
        code: `var t = 25\nif t > 30\n  print("nóng")\nelif t > 20\n  print("ấm")        # → ấm\nelse\n  print("lạnh")\nend\nvar tong = 0\nfor i: 0..3 tong += i end\nprint(tong)          # → 6\nvar n = 0\nwhile n < 3 n += 1 end\nprint(n)             # → 3\ndef loop() end` },
      { h: 'Hàm', code: `def kep(v, lo, hi)\n  if v < lo return lo end\n  if v > hi return hi end\n  return v\nend\nprint(kep(120, 0, 100))     # → 100\nvar nhan2 = / x -> x * 2    # hàm ngắn\nprint(nhan2(4))             # → 8\ndef loop() end` },
      { h: 'list', code: `var l = [10, 20, 30]\nl.push(40)\nprint(l, l.size())          # → [10, 20, 30, 40] 4\nprint(l[0], l[-1])          # → 10 40\nprint(l[1..2])              # → [20, 30]\nprint(l.pop(), l)           # → 40 [10, 20, 30]\nl.insert(0, 5)\nl.remove(1)\nprint(l, l.find(30))        # → [5, 20, 30] 2\nprint(l.concat(", "))       # → 5, 20, 30\ndef loop() end` },
      { h: 'map', code: `var m = {"bom1": 3, "bom2": 7}\nm["bom3"] = 1\nprint(m.size(), m.contains("bom1"))   # → 3 true\nprint(m["bom2"], m.find("khac", 0))   # → 7 0\nm.remove("bom3")\nvar s = 0\nfor k: m.keys() s += m[k] end\nprint(s)                              # → 10\ndef loop() end` },
      { h: 'Chuỗi', code: `import string\nvar s = "bom,quat,den"\nprint(size("abc"), "ab" + "cd")        # → 3 abcd\nprint(string.split(s, ","))            # → ['bom', 'quat', 'den']\nprint(string.find(s, "quat"))          # → 4\nprint(string.toupper("do1"), string.startswith(s, "bom"))   # → DO1 true\nprint(string.replace("a-b-c", "-", "/"))        # → a/b/c\nvar muc = 41.256\nprint(string.format("muc %.1f %%", muc))        # → muc 41.3 %\nprint(f"muc={muc:.2f}")                         # → muc=41.26\ndef loop() end` },
      { h: 'Đổi kiểu', code: `print(int("34") + 1, int(3.9))        # → 35 3\nprint(real("2.5") * 2, number("7"))   # → 5 7\nprint("DO" + str(3))                  # → DO3\nprint(bool(0), bool(1), bool(""))     # → false true false\ndef loop() end` },
      { h: 'math', code: `import math\nprint(math.abs(-3), math.min(4, 2, 9), math.max(4, 2, 9))   # → 3 2 9\nprint(math.floor(2.7), math.ceil(2.1), math.round(2.5))     # → 2 3 3\nprint(math.pow(2, 10), math.sqrt(16))                       # → 1024 4\ndef loop() end` },
      { h: 'Bắt lỗi', code: `try\n  raise "loi_muc", "mức âm"\nexcept .. as ten, noidung\n  print(ten, noidung)      # → loi_muc mức âm\nend\ndef loop() end` },
      { h: 'class', code: `class DemLuot\n  var n\n  def init() self.n = 0 end\n  def them() self.n += 1 return self.n end\nend\nvar d = DemLuot()\nd.them()\nprint(d.them())      # → 2\ndef loop() end` },
    ],
  };

  const DOCS = { board: BOARD, basic: BASIC };
  if (typeof module !== 'undefined' && module.exports) { module.exports = DOCS; return; }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function show(key) {
    const d = DOCS[key];
    const ov = document.createElement('div');
    ov.className = 'lg-pickov';
    ov.innerHTML = `<div class="lg-pick sc-doc" role="dialog" aria-modal="true" aria-label="${esc(d.title)}">
      <div class="sc-doch"><b>${esc(d.title)}</b><button type="button" class="sc-docx">✕ Đóng</button></div>
      <div class="lg-pl"><p class="help">${esc(d.intro)}</p>${d.items.map((i) => `
        <h3>${esc(i.h)}</h3>${i.p ? `<p class="help">${esc(i.p)}</p>` : ''}${i.code ? `<pre class="lg-cheat">${esc(i.code)}</pre>` : ''}`).join('')}</div></div>`;
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('.sc-docx')) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(ov);
    ov.querySelector('.sc-docx').focus();
  }
  window.LGDocs = { show };
})();
