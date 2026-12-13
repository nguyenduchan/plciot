'use strict';
/**
 * Tab "Debug phần cứng" trong Cài đặt board (admin-board.html): đọc mọi thứ nối với board qua internet thay cho cáp USB, dò thiết bị mới
 * rồi khai thành thiết bị. Server chỉ chuyển lệnh khi chủ trạm đang bật debug (POST /api/v1/radmin/debug, docs/REMOTE-ADMIN.md).
 * Board chỉ gửi / nhận byte thô; khung Modbus được dựng và giải ở đây.
 */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ERR = {
    debug_not_enabled: 'Chủ trạm chưa bật debug (webapp của chủ: Cài đặt → Hỗ trợ từ xa → Debug phần cứng).', modem_owns_rs485: 'RS485 đang dành cho modem 4G, không đọc được.',
    connect_failed: 'Không nối được tới địa chỉ đó.', lan_only: 'Chỉ địa chỉ mạng nội bộ (10.x, 172.16–31.x, 192.168.x, 169.254.x).', bad_hex: 'Chuỗi hex sai.', bad_range: 'Dải quá rộng hoặc sai.',
    gateway_timeout: 'Board không trả lời (mất mạng hoặc đang bận).', remote_route_blocked: 'Board chạy firmware chưa có debug.',
  };
  const hex = (a) => a.map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  const bytes = (h) => (String(h || '').match(/[0-9a-f]{2}/gi) || []).map((x) => parseInt(x, 16));
  function crc16(a) { let c = 0xFFFF; for (const b of a) { c ^= b; for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0xA001 : c >> 1; } return [c & 0xFF, c >> 8]; }
  /** Bảng thanh ghi từ phần dữ liệu FC03/04. */
  function regTable(data, addr) {
    const w = []; for (let i = 0; i + 1 < data.length; i += 2) w.push((data[i] << 8) | data[i + 1]);
    const s16 = (v) => (v > 0x7FFF ? v - 0x10000 : v);
    return `<table class="bd-tbl"><tr><th>Thanh ghi</th><th>Hex</th><th>UInt16</th><th>Int16</th><th>UInt32 (2 thanh)</th><th>Float32</th></tr>${w.map((v, i) => {
      let u32 = ''; let f32 = '';
      if (i + 1 < w.length) { const d = new DataView(new ArrayBuffer(4)); d.setUint16(0, v); d.setUint16(2, w[i + 1]); u32 = d.getUint32(0); const f = d.getFloat32(0); f32 = Number.isFinite(f) && Math.abs(f) > 1e-6 && Math.abs(f) < 1e9 ? Math.round(f * 1000) / 1000 : ''; }
      return `<tr><td>${addr + i}</td><td>${v.toString(16).padStart(4, '0').toUpperCase()}</td><td>${v}</td><td>${s16(v)}</td><td>${u32}</td><td>${f32}</td></tr>`;
    }).join('')}</table>`;
  }

  /**
   * Gợi ý ý nghĩa thanh ghi của một thiết bị LẠ từ vài lần đọc — chỉ suy từ số đo thường gặp trên lưới điện, luôn phải đối chiếu với
   * màn hình thiết bị. Thanh ghi đang bằng 0 không thể nhận ra (cần cắm tải rồi dò lại).
   */
  function guessRegs(samples, base) {
    const w = samples[samples.length - 1]; const out = []; const used = new Set();
    const add = (i, words, key, label, unit, scale, why) => {
      if (out.some((o) => o.key === key)) return;
      for (let k = 0; k < words; k++) used.add(i + k);
      out.push({ key, label, unit, addr: base + i, type: words === 2 ? 'UInt32' : 'UInt16', scale, why });
    };
    let volt = null;
    w.forEach((v, i) => {
      if (v >= 1800 && v <= 2600) { add(i, 1, 'dien_ap', 'Điện áp', 'V', 10, `${v / 10} V`); volt = volt ?? v / 10; }
      else if (v >= 4500 && v <= 5500) add(i, 1, 'tan_so', 'Tần số', 'Hz', 100, `${v / 100} Hz`);
    });
    // dòng điện × điện áp ≈ công suất biểu kiến: tìm cặp khớp để suy cả hai hệ số
    if (volt) {
      w.forEach((i1, a) => {
        if (used.has(a) || !i1) return;
        w.forEach((s1, b) => {
          if (a === b || used.has(a) || used.has(b) || !s1) return;
          for (const [si, ss] of [[1000, 10], [100, 10], [1000, 1], [100, 1]]) {
            const va = volt * (i1 / si);
            if (va > 1 && Math.abs(va - s1 / ss) / va < 0.08) {
              const wide = (k) => (k > 0 && w[k - 1] === 0 && !used.has(k - 1) ? [k - 1, 2] : [k, 1]);
              const [ia, na] = wide(a); const [ib, nb] = wide(b);
              add(ia, na, 'dong_dien', 'Dòng điện', 'A', si, `${i1 / si} A`);
              add(ib, nb, 'cs_bieu_kien', 'Công suất biểu kiến', 'VA', ss, `${s1 / ss} VA ≈ U×I`);
              return;
            }
          }
        });
      });
    }
    const rest = w.map((v, i) => ({ addr: base + i, v, changed: samples.some((s) => s[i] !== v) })).filter((r) => !used.has(r.addr - base) && r.v);
    return { fields: out.sort((a, b) => a.addr - b.addr), unknown: rest, zeros: w.filter((v, i) => !v && !used.has(i)).length };
  }
  window.BoardDebugGuess = guessRegs;

  const F = { baud: 9600, parity: 'None', unit: 1, fc: 3, addr: 0, count: 10, host: '192.168.10.10', port: 502, prefix: '192.168.10', raw: '', regs: 'dien_ap, Điện áp, V, 6, UInt16, 10' };

  window.BoardDebug = function (body, ctx) {
    const { site, device, web, rpc, ask, toast } = ctx;
    const opt = (list, cur) => list.map(([v, n]) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${n}</option>`).join('');
    const inp = (id, label, extra = '') => `<label>${label}<input id="dg-${id}" value="${esc(F[id])}" ${extra}></label>`;
    body.innerHTML = `<p class="help" id="dg-state">Đang kiểm tra quyền debug…</p>
      <h2>Board</h2><div class="bd-acts"><button type="button" data-d="info">Trạng thái phần cứng</button><button type="button" data-d="log">Nhật ký + lỗi</button><button type="button" data-d="console">Console</button><button type="button" data-d="wifi">Quét Wi-Fi</button></div>
      <h2 style="margin-top:16px">RS485</h2><div class="bd-row">
        <label>Baud<select id="dg-baud">${opt([1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200].map((b) => [b, b]), F.baud)}</select></label>
        <label>Khung<select id="dg-parity">${opt([['None', '8-N-1'], ['Even', '8-E-1'], ['Odd', '8-O-1']], F.parity)}</select></label></div>
      <h2 style="margin-top:16px">Mạng nội bộ (module Ethernet)</h2><div class="bd-row">${inp('prefix', 'Dải IP (3 số đầu)')}${inp('host', 'IP thiết bị')}${inp('port', 'Cổng', 'type="number"')}</div>
      <div class="bd-acts"><button type="button" data-d="tcpscan">Tìm thiết bị trong dải</button></div>
      <h2 style="margin-top:16px">Đọc Modbus</h2><div class="bd-row">${inp('unit', 'Địa chỉ (Slave ID)', 'type="number" min="1" max="247"')}
        <label>Mã hàm<select id="dg-fc">${opt([[3, '03 holding'], [4, '04 input']], F.fc)}</select></label>${inp('addr', 'Từ thanh ghi', 'type="number" min="0"')}${inp('count', 'Số thanh', 'type="number" min="1" max="60"')}</div>
      <div class="bd-acts"><button type="button" data-d="rtu">Đọc qua RS485</button><button type="button" data-d="mbtcp">Đọc qua Modbus TCP</button><button type="button" data-d="rtuscan">Tìm Slave ID trên RS485</button></div>
      <div class="bd-acts"><button type="button" class="primary fit" data-d="auto">Dò thiết bị lạ (Modbus TCP, IP ở trên)</button></div>
      <h2 style="margin-top:16px">Gửi thô</h2><label class="help">Hex (vd 01 03 00 00 00 01) — gửi qua TCP có thể là chữ, mở đầu bằng "text:"</label><textarea id="dg-raw" class="bd-json" style="min-height:70px">${esc(F.raw)}</textarea>
      <div class="bd-acts"><button type="button" data-d="raw485">Gửi qua RS485</button><button type="button" data-d="rawtcp">Gửi qua TCP</button></div>
      <h2 style="margin-top:16px">Kết quả</h2><div id="dg-out" class="bd-probe">—</div>
      <h2 style="margin-top:16px">Khai thiết bị mới</h2><p class="help">Mỗi dòng một thanh ghi: khoá, tên, đơn vị, địa chỉ, kiểu (UInt16, Int16, UInt32, Int32, Float32), chia cho. Cần bật "Cài đặt hiện trường".</p>
      <textarea id="dg-regs" class="bd-json" style="min-height:90px" spellcheck="false">${esc(F.regs)}</textarea>
      <div class="bd-row"><label>Tên thiết bị<input id="dg-title" value="Thiết bị mới"></label></div>
      <div class="bd-acts"><button type="button" data-d="addrtu">Thêm (RS485)</button><button type="button" data-d="addtcp">Thêm (Modbus TCP, IP ở trên)</button><button type="button" data-d="savetpl">Lưu thành thiết bị mẫu</button></div>
      <p class="help">Thiết bị mẫu dùng chung cho mọi trạm: lần sau gặp cùng loại chỉ cần chọn tên, không phải dò lại.</p>
      <h3>Mã module / modem (hồ sơ cài đặt)</h3><p class="help">Gặp module mới: dò bằng ô gửi thô ở trên để biết lệnh cài, rồi sửa hồ sơ dưới đây và đặt mã mới. Không phải nạp firmware.</p>
      <textarea id="dg-prof" rows="10" spellcheck="false" style="width:100%"></textarea>
      <div class="bd-acts"><button type="button" data-d="profload">Xem các mã đã có</button><button type="button" data-d="profsave">Lưu mã</button></div>`;
    const $ = (s) => body.querySelector(s);
    const out = (h) => { const o = $('#dg-out'); if (o) o.innerHTML = h; };
    const read = () => { for (const k of ['baud', 'parity', 'unit', 'fc', 'addr', 'count', 'host', 'port', 'prefix', 'raw', 'regs']) { const e = $(`#dg-${k}`); if (e) F[k] = e.value; } };

    web(`/api/v1/radmin/debug?site=${encodeURIComponent(site)}&device=${encodeURIComponent(device)}`).then((j) => {
      const s = $('#dg-state'); if (!s) return;
      s.textContent = j.until ? `Debug đang bật đến ${new Date(j.until).toLocaleTimeString('vi-VN')}. Mọi lệnh được ghi nhật ký.` : ERR.debug_not_enabled;
    }).catch(() => {});

    /** Một lệnh debug: trả thân board trả lời; lỗi thì ném câu báo. */
    async function run(req) {
      const j = await web('/api/v1/radmin/debug', 'POST', { site, device, req });
      let b = {}; try { b = JSON.parse(j.body || '{}'); } catch { /* thân hỏng */ }
      if (!b.Ok) throw new Error(ERR[b.Err] || b.Msg || b.Err || `Lỗi ${j.status}`);
      return b;
    }
    const serial = (tx) => run({ Op: 'serial', Baud: +F.baud, Parity: F.parity, Hex: hex(tx) });
    const tcp = (extra) => run({ Op: 'tcp', Host: F.host.trim(), Port: +F.port, ...extra });
    const pdu = () => [+F.fc, +F.addr >> 8, +F.addr & 0xFF, 0, +F.count];
    /** Trả lời Modbus: a[0] = mã hàm, a[1] = số byte, sau đó dữ liệu. */
    const reply = (a, raw) => {
      if (!a.length) return '<span class="dot bad"></span>Không có trả lời.';
      if (a[0] & 0x80) return `<span class="dot bad"></span>Thiết bị trả mã lỗi Modbus ${a[1]}.`;
      return `<span class="dot on"></span><small>${esc(raw)}</small>${regTable(a.slice(2, 2 + a[1]), +F.addr)}`;
    };
    const rawReq = () => (F.raw.startsWith('text:') ? { Text: `${F.raw.slice(5).trim().replace(/\\r/g, '\r').replace(/\\n/g, '\n')}` } : { Hex: F.raw });

    const acts = {
      info: async () => { const { Ok: _o, ...j } = await run({ Op: 'info' }); return `<pre>${esc(JSON.stringify(j, null, 2))}</pre>`; },
      log: async () => { const j = await run({ Op: 'log' }); return `<pre>${esc(JSON.stringify({ Events: j.Events, Errors: j.Errors }, null, 1))}</pre>`; },
      console: async () => { const j = await run({ Op: 'console', Max: 12000 }); return j.Console ? `<pre>${esc(j.Console)}</pre>` : 'Console trống.'; },
      wifi: async () => (await run({ Op: 'wifi.scan' })).Nets.map((n) => `${esc(n.Ssid)} (${n.Rssi} dBm${n.Open ? ', mở' : ''})`).join('<br>') || 'Không thấy mạng nào.',
      tcpscan: async () => {
        const open = [];
        for (let i = 1; i <= 254; i += 32) {
          out(`Đang quét ${esc(F.prefix)}.${i}… Đã thấy: ${open.join(', ') || '—'}`);
          open.push(...(await run({ Op: 'tcp.scan', Prefix: F.prefix.trim(), From: i, To: Math.min(254, i + 31), Port: +F.port })).Open);
        }
        return open.length ? `Nghe cổng ${esc(F.port)}: <b>${open.map(esc).join(', ')}</b>` : `Không thiết bị nào nghe cổng ${esc(F.port)}.`;
      },
      rtu: async () => {
        const f = [+F.unit, ...pdu()]; const j = await serial([...f, ...crc16(f)]); const a = bytes(j.Hex);
        if (a.length >= 4) { const [lo, hi] = crc16(a.slice(0, -2)); if (lo !== a[a.length - 2] || hi !== a[a.length - 1]) return `<span class="dot bad"></span>Sai CRC (kiểm tra baud / khung): <small>${esc(j.Hex)}</small>`; }
        return reply(a.slice(1, -2), j.Hex);
      },
      mbtcp: async () => { const j = await tcp({ Hex: hex([0, 1, 0, 0, 0, 6, +F.unit, ...pdu()]), WaitMs: 2000 }); return reply(bytes(j.Hex).slice(7), j.Hex); },
      rtuscan: async () => {
        const found = [];
        for (let i = 1; i <= 247; i += 16) {
          out(`Đang hỏi địa chỉ ${i}… Đã thấy: ${found.join(', ') || '—'}`);
          found.push(...(await run({ Op: 'rtu.scan', From: i, To: Math.min(247, i + 15), Baud: +F.baud, Parity: F.parity, Fc: +F.fc, Addr: +F.addr })).Found.map((x) => x.Unit));
          if (found.length && i >= 33) break;
        }
        return found.length ? `Trả lời: <b>${found.join(', ')}</b>` : 'Không địa chỉ nào trả lời ở baud / khung này.';
      },
      /** Dò một thiết bị chưa biết: địa chỉ → vùng thanh ghi đọc được → đọc vài lần → gợi ý. */
      auto: async () => {
        const read = async (unit, fc, addr, n) => {
          const j = await tcp({ Hex: hex([0, 1, 0, 0, 0, 6, unit, fc, addr >> 8, addr & 0xFF, 0, n]), WaitMs: 800 });
          const a = bytes(j.Hex).slice(7);
          if (!a.length) return null;
          if (a[0] & 0x80) return { words: null };
          const d = a.slice(2, 2 + a[1]); const words = []; for (let i = 0; i + 1 < d.length; i += 2) words.push((d[i] << 8) | d[i + 1]);
          return { words };
        };
        let unit = 0;
        for (let u = 1; u <= 16 && !unit; u++) { out(`Tìm địa chỉ thiết bị… ${u}`); if (await read(u, 3, 0, 1) || await read(u, 4, 0, 1)) unit = u; }
        if (!unit) return 'Không địa chỉ 1–16 nào trả lời ở IP / cổng này.';
        const blocks = [];
        for (const fc of [3, 4]) {
          for (const base of [0, 0x100, 0x1000, 0x2000]) {
            out(`Địa chỉ ${unit}: tìm vùng thanh ghi FC0${fc} từ ${base}…`);
            if (!(await read(unit, fc, base, 1))?.words) continue;
            for (const n of [60, 32, 16, 8, 1]) { const r = await read(unit, fc, base, n); if (r?.words) { blocks.push({ fc, base, n: r.words.length }); break; } }
          }
        }
        if (!blocks.length) return `Địa chỉ ${unit} trả lời nhưng chưa thấy vùng thanh ghi nào đọc được.`;
        const b = blocks[0]; const samples = [];
        for (let k = 0; k < 3; k++) { out(`Đọc mẫu ${k + 1}/3…`); const r = await read(unit, b.fc, b.base, b.n); if (r?.words) samples.push(r.words); }
        if (!samples.length) return 'Không đọc lại được vùng thanh ghi.';
        const g = guessRegs(samples, b.base);
        F.unit = unit; F.fc = b.fc; $('#dg-unit').value = unit; $('#dg-fc').value = b.fc;
        F.regs = g.fields.map((f) => `${f.key}, ${f.label}, ${f.unit}, ${f.addr}, ${f.type}, ${f.scale}`).join('\n'); $('#dg-regs').value = F.regs;
        return `Địa chỉ <b>${unit}</b>. Vùng đọc được: ${blocks.map((x) => `FC0${x.fc} ${x.base}–${x.base + x.n - 1}`).join(', ')}.<br>
          Nhận ra (đã điền xuống ô khai thiết bị): ${g.fields.map((f) => `${f.label} @${f.addr} = ${f.why}`).join(' · ') || 'chưa thanh ghi nào'}.<br>
          Có số nhưng chưa rõ nghĩa: ${g.unknown.map((r) => `@${r.addr} = ${r.v}${r.changed ? ' (đang đổi)' : ''}`).join(' · ') || 'không'}.<br>
          ${g.zeros} thanh ghi đang bằng 0: chưa nhận ra được, cắm tải rồi dò lại.<br><b>Đối chiếu với màn hình thiết bị trước khi lưu.</b>${regTable(samples[samples.length - 1].flatMap((v) => [v >> 8, v & 0xFF]), b.base)}`;
      },
      raw485: async () => { const j = await run({ Op: 'serial', Baud: +F.baud, Parity: F.parity, Hex: F.raw, WaitMs: 2000 }); return j.Hex ? `<pre>${esc(hex(bytes(j.Hex)))}</pre>` : 'Không có trả lời.'; },
      rawtcp: async () => { const j = await tcp(rawReq()); return `<pre>${esc(hex(bytes(j.Hex)))}</pre><pre>${esc(j.Text)}</pre>`; },
    };
    const parseRegs = () => F.regs.split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((p) => p[0]).map(([key, label, unit, addr, type, scale]) => ({
        key, label: label || key, unit: unit || '', addr: +addr, type: type || 'UInt16', order: /32/.test(type || '') ? 'ABCD' : 'AB', scale: +scale || 1, fc: +F.fc, access: 'r', kind: 'number',
      }));
    async function saveTemplate() {
      const fields = parseRegs();
      if (!fields.length) return toast('Chưa khai thanh ghi nào.', 'bad');
      const name = $('#dg-title').value.trim();
      const id = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      if (id.length < 2) return toast('Đặt tên thiết bị trước.', 'bad');
      if (!await ask(`Lưu "${name}" (${fields.length} thông số, Slave ID ${+$('#dg-unit').value || 1}, RS485 ${F.baud} ${F.parity} — phải đúng như module đang chạy) vào thư viện thiết bị mẫu dùng chung? Mẫu cùng tên sẽ bị thay.`, 'Lưu')) return null;
      const r = await web(`/api/v1/radmin/templates/${id}`, 'PUT', { id, name, unit: +$('#dg-unit').value || 1, serial: { baud: +F.baud, parity: F.parity }, note: `Dò từ xa ${new Date().toLocaleDateString('vi-VN')}`, fields });
      return toast(`Đã lưu mẫu "${r.id}".`, 'ok');
    }
    async function addDevice(overTcp) {
      const fields = parseRegs();
      if (!fields.length) return toast('Chưa khai thanh ghi nào.', 'bad');
      const title = $('#dg-title').value.trim();
      if (!await ask(`Thêm thiết bị "${title}" (Slave ID ${F.unit}, ${fields.length} thanh ghi) vào ${site}/${device}?`, 'Thêm')) return null;
      const j = await rpc('POST', '/api/m/device', { Custom: { id: 'custom', name: title, icon: 'dev', fields }, Unit: +F.unit, Title: title, Tcp: overTcp ? { Host: F.host.trim(), Port: +F.port } : undefined });
      return toast(j.Ok ? 'Đã thêm thiết bị — xem ở tab RS485 / thiết bị.' : (j.Msg || j.Err || 'Không thêm được'), j.Ok ? 'ok' : 'bad');
    }
    body.onclick = async (e) => {
      const b = e.target.closest('[data-d]'); if (!b || b.disabled) return;
      read(); b.disabled = true;
      try {
        if (b.dataset.d === 'addrtu' || b.dataset.d === 'addtcp') await addDevice(b.dataset.d === 'addtcp');
        else if (b.dataset.d === 'savetpl') await saveTemplate();
        else if (b.dataset.d === 'profload') { const r = await web('/api/v1/radmin/hw-profiles'); $('#dg-prof').value = JSON.stringify(r.profiles[0], null, 1); toast(`Đã có: ${r.profiles.map((x) => x.id).join(', ')}`, 'ok'); }
        else if (b.dataset.d === 'profsave') {
          const prof = JSON.parse($('#dg-prof').value);
          if (await ask(`Lưu mã "${prof.id}" cho mọi trạm? Chủ trạm chọn mã này là board chạy đúng các bước trong hồ sơ.`, 'Lưu')) { const r = await web(`/api/v1/radmin/hw-profiles/${encodeURIComponent(prof.id)}`, 'PUT', prof); toast(`Đã lưu mã "${r.id}".`, 'ok'); }
        }
        else { out('Đang gửi tới board…'); out(await acts[b.dataset.d]()); }
      } catch (er) { out(`<span class="dot bad"></span>${esc(er.message)}`); }
      b.disabled = false;
    };
  };
})();
