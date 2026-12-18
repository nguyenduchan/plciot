'use strict';
/* Register map (Modbus address == Xinje D number), see docs/PROTOCOL.md */
const R = { DI: 0, DO: 1, ALARM: 2, MODE: 3, MAN: 4, RUN_REQ: 6, TARGET: 7, CSTATE: 8, RESET: 9, UPTIME: 10, STARTS: 12, COUNT: 14, TOTAL: 16, RUN: 20, NREG: 40 };
// [bit, nội dung, mức]: crit = khẩn cấp (đỏ), warn = cảnh báo (hổ phách)
const ALARMS = [[1, 'Dừng khẩn cấp (E-stop)', 'crit', 'Nhả nút dừng khẩn cấp trên máy, rồi bấm Chạy lại.'], [2, 'Lỗi cảm biến mức', 'warn', 'Kiểm tra cảm biến mức và dây nối của nó.']];

const $ = (s) => document.querySelector(s);
const LS = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const cfg = Object.assign({ url: 'wss://plc-mqtt.dieukhientudong.net', user: 'app', pass: '', site: 'factory1', dev: 'plc01',
  inNames: '', outNames: '', maxRate: '60', pitchCm: '0',
  keepMinDays: '30', keepHourDays: '730', maxMB: '0', uiMode: 'simple' }, LS.get('cfg', {}));
delete cfg.demo;   // chế độ chạy thử đã bỏ: cấu hình cũ còn cờ này thì gỡ
const applyDbLimits = () => DB.setLimits({ minDays: cfg.keepMinDays, hourDays: cfg.keepHourDays, maxMB: cfg.maxMB });
cfg.uiMode = 'simple';   // chỉ còn một kiểu giao diện (máy từng chọn "Kỹ thuật" cũng về kiểu này); chọn hình / màu ở "Kiểu hiển thị thiết bị"
const simpleUi = () => true;
const names = (str, p) => Array.from({ length: 8 }, (_, i) => (str.split(',')[i] || '').trim() || (simpleUi() ? `${p === 'Y' ? 'Thiết bị' : 'Cảm biến'} ${i + 1}` : p + i));

const S = { regs: new Array(R.NREG).fill(0), status: 'offline', ts: 0 };

/* ------------------------------------------------------------- sự kiện gần nhất + độ mới của dữ liệu */
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let evlog = LS.get('evlog', []);       // [ts, nội dung, loại] lệnh của người dùng + kết nối + kết quả
function logEvent(text, kind = 'info') { evlog.push([Date.now(), text, kind]); evlog = evlog.slice(-60); LS.set('evlog', evlog); }
const STALE_MS = 15000;                // quá ngần này không có dữ liệu mới thì coi là cũ
const STATUS_GRACE_MS = 4000;          // vừa nối máy chủ: chờ status của gateway đang chọn ngần này rồi mới kết luận offline
const LIVE_MS = 75000;                 // gateway "đang gửi dữ liệu": có gói telemetry mới trong ngần này (không ai xem: 1 phút/lần; đang xem: 1 giây/lần)
const NODATA_GRACE_MS = 10000;         // vừa nối: chờ gói dữ liệu đầu tiên ngần này rồi mới ghi "không có dữ liệu"
const ageText = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} giây` : ms < 3600000 ? `${Math.round(ms / 60000)} phút` : `${Math.round(ms / 3600000)} giờ`);
const dataAge = () => (S.ts ? Date.now() - S.ts : null);
const isStale = () => S.status !== 'online' || dataAge() == null || dataAge() > STALE_MS;
const clock = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
let hist = [];                        // [ts, DO, DI, alarm, total] last hour, in memory (the full history lives in DB)
let alog = LS.get('alog', []);        // [ts, alarmMask]
let rangeH = 1, link = null, lastAlarm = 0, ackMask = 0;
S.hist = null; S.histTs = 0;   // hourly history block published by the PLC via the gateway
const u32 = (i) => S.regs[i] + S.regs[i + 1] * 65536;
const hms = (s) => `${Math.floor(s / 3600)} giờ ${String(Math.floor(s / 60) % 60).padStart(2, '0')} phút ${String(s % 60).padStart(2, '0')} giây`;

/* ------------------------------------------------------------- links */
class MqttLink {
  constructor(h) {
    this.h = h; this.stopped = false;
    // topic do server cấp: gw/<mqttId> (id ngẫu nhiên của gateway). Không còn đoán topic từ tên site/device.
    this.bases = (Array.isArray(cfg.topicBases) && cfg.topicBases.length)
      ? cfg.topicBases
      : (cfg.topicBase ? [cfg.topicBase] : []);
    this.base = this.bases[0] || '';
    this.c = new MqttLite({ url: cfg.url, user: cfg.user, pass: cfg.pass })
      .on('connect', () => {
        if (this.stopped) return;
        this.upAt = Date.now(); h.status('connecting');
        clearTimeout(this.settle); this.settle = setTimeout(() => this.restatus(), STATUS_GRACE_MS + 50);
      })
      .on('close', () => { if (!this.stopped) { this.drop(); h.status('offline'); } })
      .on('error', () => { if (!this.stopped) { this.drop(); h.status('offline'); } })
      .on('message', (t, p, retained) => this.msg(t, p, retained));
    this.bases.forEach((b) => {
      ['telemetry', 'status', 'ack', 'history', 'config', 'link'].forEach((k) => this.c.subscribe(`${b}/${k}`));
    });
  }
  /**
   * Trạng thái của GATEWAY ĐANG CHỌN (tab), không phải tin `status` đến sau cùng: tài khoản nhiều gateway nhận `status` của tất cả —
   * trước đây một gateway khác đang offline (vd. u15/gw02) ghi đè làm cả app báo "Mất kết nối máy chủ" và khoá điều khiển dù gateway
   * đang xem vẫn online (sự cố 2026-11-27, ndhan1 + Waveshare). Chưa biết tab nào: một gateway → của nó; nhiều → online nếu có cái online.
   * Ngay sau khi nối, status giữ lại (retained) của các gateway về LẦN LƯỢT: chưa tới lượt cái đang chọn thì là "đang kết nối",
   * không phải offline (trước đây nháy "Gateway offline" mỗi lần nối lại, 2026-12-03).
   */
  effStatus() {
    const settling = Date.now() - (this.upAt || 0) < STATUS_GRACE_MS;
    const cur = this.curBase();
    if (cur) return this.stateOf(cur) || (settling ? 'connecting' : 'offline');   // hết thời gian chờ mà chưa từng báo → offline
    const known = this.bases.map((b) => this.stateOf(b)).filter(Boolean);
    if (!known.length) return null;
    if (known.includes('online')) return 'online';
    return this.bases.length > 1 && settling ? 'connecting' : known[known.length - 1];
  }
  /**
   * Trạng thái THẬT của một gateway: "online" chỉ khi nó đang gửi dữ liệu. status "online" broker giữ lại mà không có dữ liệu mới
   * (gateway đã tắt nhưng không kịp để lại di chúc, vd. PLC Xinje giả lập 2026-12-03) → "nodata".
   */
  stateOf(base) {
    const s = this.gwSt?.[base];
    const live = Date.now() - (this.rxAt?.[base] || 0) < LIVE_MS;
    if (live && (!s || s === 'online' || s === 'offline')) return 'online';   // offline cũ mà dữ liệu mới vẫn tới = còn sống
    if (s !== 'online') return s;
    return Date.now() - (this.upAt || 0) < NODATA_GRACE_MS ? 'connecting' : 'nodata';
  }
  /** Báo trạng thái của một gateway cho danh sách tab (chấm xanh); trả true khi vừa đổi. */
  announce(base) {
    const status = this.stateOf(base);
    if (!status || (this.told ||= {})[base] === status) return false;
    this.told[base] = status;
    document.dispatchEvent(new CustomEvent('gw-status', { detail: { base, status } }));
    return true;
  }
  /** Dữ liệu ngừng tới thì không có tin nào báo: tự xét lại định kỳ. */
  sweep() {
    if (this.stopped || !this.c.ready) return;
    let changed = false;
    this.bases.forEach((b) => { changed = this.announce(b) || changed; });
    if (changed) this.restatus();
  }
  /** Mất máy chủ: không còn biết gateway nào đang gửi → tắt hết chấm xanh. */
  drop() {
    this.rxAt = {};
    Object.keys(this.told || {}).forEach((base) => document.dispatchEvent(new CustomEvent('gw-status', { detail: { base, status: 'offline' } })));
    this.told = {};
  }
  /** Topic gốc của gateway đang chọn; '' khi danh sách thiết bị chưa tải. */
  curBase() { const c = window.DevicesUi?.activeBase?.(); return c && this.bases.includes(c) ? c : ''; }
  /** Gateway đang chọn đổi → lấy mốc dữ liệu và trạng thái của NÓ (đang mất máy chủ thì giữ "offline"/"connecting"). */
  restatus() {
    if (this.stopped || !this.c.ready) return;
    const cur = this.curBase();
    if (cur) this.h.seen(this.rxAt?.[cur] || 0);
    const s = this.effStatus(); if (s) this.h.status(s);
  }
  start() { this.h.status('offline'); this.c.connect(); this.beat = setInterval(() => this.sweep(), 2000); }
  kick() { this.c.kick(); }
  stop() { this.stopped = true; clearTimeout(this.settle); clearInterval(this.beat); this.c.close(); }   // link đã dừng thì không được ghi đè trạng thái của link mới
  msg(t, p, retained) {
    if (this.stopped) return;
    const base = this.bases.find((b) => t === b || t.startsWith(b + '/')) || this.base;
    if (!base) return;
    const k = t.slice(base.length + 1);
    try {
      if (k === 'status') {
        (this.gwSt ||= {})[base] = String(p);
        if (String(p) === 'offline') delete this.rxAt?.[base];
        this.announce(base); this.h.status(this.effStatus());
      }
      else if (k === 'telemetry') {
        const j = JSON.parse(p);
        if (!retained) (this.rxAt ||= {})[base] = Date.now();   // bản giữ lại chỉ để hiện số cũ, không chứng minh gateway đang gửi
        const cur = this.curBase();
        if (!cur || cur === base) {   // "còn tươi" chỉ tính dữ liệu của gateway đang chọn, không lấy của gateway khác
          if (Array.isArray(j.r)) this.h.regs(j.r);   // schema:2 chỉ có `d` (không có `r`) — không được gọi regs(undefined) làm đứt onTelemetry
          else if (!retained) this.h.tick();           // có dữ liệu mới → làm mới mốc "dữ liệu còn tươi"
          if (retained) this.h.seen(this.rxAt?.[base] || 0);
        }
        window.DevicesUi?.onTelemetry?.(j, base);
        if (!retained && this.announce(base)) this.restatus();
      }
      else if (k === 'ack') { const a = JSON.parse(p); this.h.ack(a); window.DevicesUi?.onAck?.(a); }
      else if (k === 'history') this.h.history(JSON.parse(p));
      else if (k === 'link') window.DevicesUi?.onLink?.(String(p), base);   // board đang gửi dữ liệu qua Wi-Fi / dây / 4G
      else if (k === 'config') window.DevicesUi?.onConfig?.(JSON.parse(p), base);   // gateway thêm/bớt thiết bị → dựng lại dashboard
    } catch {}
  }
  send(cmd) { return this.base ? this.c.publish(`${this.base}/cmd`, JSON.stringify(cmd)) : false; }
}

/** Trạng thái một gateway cho giao diện giải pháp (industry-engine.js) — cùng nguồn với nhãn trên cùng; base '' = gateway đang xem. */
window.gwStateOf = (base) => {
  if (!base) return S.status;
  if (!link || link.stopped || !link.c.ready) return 'offline';
  return link.stateOf(base) || (Date.now() - (link.upAt || 0) < STATUS_GRACE_MS ? 'connecting' : 'offline');
};

/* ------------------------------------------------------------- commands */
const pending = {};
const pendDesc = {};
/** Thông báo nổi: lỗi (bad=true) đỏ, ở lại lâu hơn và có thể chạm để tắt; tin thường tự tắt sau vài giây. */
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = (bad ? '✕  ' : '') + msg;
  t.classList.toggle('err', Boolean(bad));
  t.setAttribute('role', bad ? 'alert' : 'status');
  t.classList.add('show');
  t.onclick = () => t.classList.remove('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), (bad ? 6500 : 3000) + String(msg).length * 30);
}
function applyRole(role) {
  S.role = role || 'operator';
  document.body.classList.remove('viewer');   // mọi tài khoản đều điều khiển được
  // Link Console chỉ hiện khi server báo là dashboard admin (SĐT allow-list)
  const l = $('#admin-link');
  if (l) l.hidden = !S.dashboardAdmin;   // chỉ admin cao nhất (ADMIN_DASHBOARD_USERS)
}
function applySubscription(sub) {
  const info = $('#sub-info');   // trong Cài đặt gateway → Gói dịch vụ
  if (!info || !sub) return;
  const exp = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString() : 'không hết hạn';
  void exp;
  // Tính tiền THEO GATEWAY: chi tiết từng gateway do PlanUi (plan.js) tải từ /api/gateway-licenses
  info.textContent = `Gói tính theo số điểm cảm biến của mỗi gateway.${sub.remoteControl ? '' : ' Điều khiển đang bị tắt cho tài khoản này.'}`;
  window.PlanUi?.update(sub, null);
}
/* Đã đăng nhập: lệnh đi qua app server để kiểm tra Passkey/TOTP (control.js). */
const viaServer = () => cfg.controlVia !== 'mqtt' && Boolean(LS.get('session', null)?.token) && window.Ctl;
const CTL_ERR = (e) => (e === 'cancelled' ? '' : window.Ctl.errText(e));
function sendReg(a, v, desc) {
  if (viaServer()) {
    if (S.status !== 'online') return toast('Chưa gửi được lệnh vì đang mất kết nối tới thiết bị. Kiểm tra mạng và nguồn thiết bị rồi thử lại.', true);
    const id = Date.now().toString(36);
    Ctl.send({ id, a, v }).then((r) => {
      if (r.error) return CTL_ERR(r.error) && toast(`Lệnh chưa được gửi. ${CTL_ERR(r.error)}`, true);
      armPending(id, desc);
    });
    return;
  }
  if (!/^wss:/i.test(cfg.url || '')) return toast('Kết nối này không được mã hoá (ws://) nên chỉ xem được. Hãy dùng địa chỉ wss:// để điều khiển.', true);
  const id = Date.now().toString(36);
  if (S.status !== 'online' || !link.send({ id, a, v })) return toast('Chưa gửi được lệnh vì đang mất kết nối tới thiết bị. Kiểm tra mạng và nguồn thiết bị rồi thử lại.', true);
  armPending(id, desc);
}
/** Sau khi gửi: "Đã gửi, chờ PLC xác nhận…" → "PLC đã xác nhận" / "PLC từ chối" / "PLC không phản hồi"; mọi kết quả đều vào sự kiện gần nhất. */
function armPending(id, desc) {
  pendDesc[id] = desc || '';
  if (desc) toast('Đã gửi lệnh, đang chờ thiết bị xác nhận…');
  pending[id] = setTimeout(() => {
    delete pending[id];
    toast('Thiết bị không phản hồi sau 4 giây. Lệnh có thể chưa được thực hiện, hãy kiểm tra lại trạng thái.', true);
    if (pendDesc[id]) logEvent(`PLC không phản hồi: ${pendDesc[id]}`, 'warn');
    delete pendDesc[id];
  }, 4000);
}
/** Hộp xác nhận trước hành động tác động vật lý (chạy/dừng máy, đổi chế độ, bật/tắt đầu ra) — hộp thoại kiểu iPhone (ios-ui.js). */
function confirmAction(title, text, okLabel) { return window.IosUI.confirm(text, { title, ok: okLabel }); }
/** Gửi lệnh điều khiển có xác nhận. cf = [tiêu đề, nội dung, chữ nút]; desc = mô tả ghi vào sự kiện. */
async function command(desc, a, v, cf) {
  if (cf && !(await confirmAction(cf[0], cf[1], cf[2]))) return;
  sendReg(a, v, desc);
}
const RUN_CF = ['Chạy băng tải?', 'Máy sẽ chạy ngay. Hãy chắc chắn khu vực quanh máy an toàn.', 'Chạy'];
const STOP_CF = ['Dừng băng tải?', 'Máy sẽ dừng ngay. Sản phẩm đang trên băng tải có thể bị ảnh hưởng.', 'Dừng máy'];
function onAck(a) {
  if (!pending[a.id]) return;
  clearTimeout(pending[a.id]); delete pending[a.id];
  const d = pendDesc[a.id]; delete pendDesc[a.id];
  toast(a.ok ? 'Thiết bị đã thực hiện' + (d ? ': ' + d : '') : 'Thiết bị từ chối lệnh (đang ở chế độ khác, ngoài phạm vi hoặc bị khoá). Lệnh chưa được thực hiện.', !a.ok);
  if (d) logEvent(a.ok ? d : `PLC từ chối: ${d}`, a.ok ? 'info' : 'warn');
}

/* ------------------------------------------------------------- data */
/* throughput of the conveyor, measured on this device from the PLC's product counter */
const rateBuf = [];          // [ts, lifetime count]
S.runSince = 0;
function rateOver(winMs) {   // products per minute over the last winMs (never before the conveyor started)
  if (S.regs[R.CSTATE] !== 1) return 0;
  const now = Date.now(), t0 = Math.max(now - winMs, S.runSince || 0);
  let base = null;
  for (const p of rateBuf) { if (p[0] <= t0) base = p; else { if (!base) base = p; break; } }
  if (!base) return null;
  const dt = (now - base[0]) / 60000;
  if (dt < 0.15) return null;                 // need ~10 s of data first
  return Math.max(0, (rateBuf[rateBuf.length - 1][1] - base[1]) / dt);
}
function fillSpeed() {
  const r = rateOver(60e3), r5 = rateOver(300e3), run = S.regs[R.CSTATE] === 1, pitch = parseFloat(cfg.pitchCm) || 0, mx = parseFloat(cfg.maxRate) || 60;
  const txt = r == null ? '—' : r.toFixed(1);
  const det = !run ? 'Băng tải đang dừng' : r5 == null ? 'Đang đo…' : `TB 5 phút: ${r5.toFixed(1)}` + (pitch && r != null ? ` · ${(r * pitch / 100).toFixed(1)} m/phút` : '');
  ['w', 'c', 'd'].forEach((p) => {
    const a = $('#' + p + '-spd'); if (!a) return;
    a.textContent = txt; $('#' + p + '-spdbar').style.width = Math.min(100, (r || 0) / mx * 100) + '%'; $('#' + p + '-spdd').textContent = det;
  });
}
/** Nút khả dụng = đậm, đảo màu, to; nút không khả dụng = viền mờ. Khi máy đang chạy thì "Dừng máy" là nút nổi bật nhất. */
function ctlLook(start, stop, on, run) {
  start.className = 'ctl-btn ' + (on && !run ? 'act' : 'idle');
  stop.className = 'ctl-btn stop ' + (on && run ? 'act' : 'idle');
}
function fillCtl() {
  const on = S.status === 'online', run = S.regs[R.RUN_REQ] === 1, st = S.regs[R.CSTATE];
  const hint = !on ? 'Chưa kết nối PLC' : st === 2 ? 'Đủ số lượng: xoá đếm để chạy tiếp' : st === 3 ? 'Dừng khẩn cấp: nhả E-stop rồi chạy lại' : run ? 'Đang chạy' : 'Đã dừng';
  ['w', 'dc'].forEach((p) => {
    const a = $('#' + p + '-start'); if (!a) return;
    a.disabled = !on || run; $('#' + p + '-stop').disabled = !on || !run; $('#' + p + '-d').textContent = hint;
    ctlLook(a, $('#' + p + '-stop'), on, run);
  });
}
let prevCState = 0;
function onRegs(r) {
  S.regs = r; S.ts = Date.now();
  if (r[R.CSTATE] === 1 && prevCState !== 1) S.runSince = S.ts;
  prevCState = r[R.CSTATE];
  rateBuf.push([S.ts, u32(R.TOTAL)]);
  while (rateBuf.length > 1 && rateBuf[0][0] < S.ts - 330e3) rateBuf.shift();
  const al = r[R.ALARM];
  if (al !== lastAlarm) { alog.push([S.ts, al]); alog = alog.slice(-200); LS.set('alog', alog); lastAlarm = al; }
  const last = hist[hist.length - 1];
  if (!last || S.ts - last[0] >= 10000) {
    hist.push([S.ts, r[R.DO], r[R.DI], al, u32(R.TOTAL)]);
    if (hist.length > 360) hist.shift();
    DB.addRaw({ t: S.ts, o: r[R.DO], i: r[R.DI], a: al, c: u32(R.TOTAL), s: r[R.CSTATE] });
  }
  render();
}
function onStatus(s) {
  if (s !== S.status && S.statusSeen) {
    if (s === 'online') logEvent(S.status === 'updating' || S.status === 'rebooting' ? 'Gateway đã chạy lại' : 'Đã kết nối lại', 'ok');
    else if (s === 'updating') logEvent('Gateway đang cập nhật firmware', 'info');
    else if (s === 'rebooting') logEvent('Gateway đang khởi động lại', 'info');
    else if (S.status === 'online') logEvent(s === 'plc_fault' ? 'PLC mất liên lạc' : 'Mất kết nối', 'warn');
  }
  S.statusSeen = true; S.status = s; render();
}
function onHist(o) { S.hist = o; S.histTs = Date.now(); render(); }

/* ------------------------------------------------------------- UI */
const tabs = ['dash', 'conv', 'ctrl', 'rep', 'alm', 'gwset', 'set'];
/** simple = điện thoại: widget + báo cáo; pro = SCADA (I/O, băng tải). */
function applyUi() {
  document.body.classList.toggle('ui-simple', simpleUi());
  const h = $('#switches')?.previousElementSibling;
  if (h) h.textContent = simpleUi() ? 'Thiết bị' : 'Điều khiển đầu ra';
  const dashLbl = document.querySelector('nav button[data-tab="dash"] span');
  if (dashLbl) dashLbl.textContent = window.__indDashLabel || 'Tổng quan';   // có giao diện giải pháp: giữ tên giải pháp ("Thiết bị" là tab riêng)
  // Phone: ẩn ctrl/conv/báo cáo băng tải (chỉ chế độ pro)
  if (simpleUi() && (!$('#tab-ctrl').hidden || !$('#tab-conv').hidden || !$('#tab-rep').hidden)) showTab('dash');   // báo cáo băng tải chỉ ở chế độ pro
}
function showTab(t) {
  tabs.forEach((x) => { $('#tab-' + x).hidden = x !== t; });
  document.querySelectorAll('nav button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tab === t);
    if (b.dataset.tab === t) $('#title').textContent = b.querySelector('span').textContent;
  });
  render();
  if (t === 'set') $('#title').textContent = 'Tài khoản';   // không có nút ở thanh dưới: mở từ biểu tượng người dùng
  if (t === 'gwset') window.DevicesUi?.render?.();   // cài đặt gateway chỉ vẽ khi tab hiện
  window.DevicesUi?.catchUp?.();   // lưới thiết bị không vẽ khi tab ẩn: vừa hiện lại thì vẽ ngay số liệu mới nhất
}
/* Thanh cảnh báo cố định (mọi tab): cảnh báo đang hoạt động > mất liên lạc > bình thường. Chưa "Đã nhận" thì nhấp nháy. */
/** Kết nối tới MÁY CHỦ còn tốt hay không — tách khỏi chuyện gateway đang xem bị mất mạng. */
const serverUp = () => Boolean(link?.c?.ready);
const gwLabel = () => window.DevicesUi?.activeName?.() || 'Gateway';
function renderAlarmBar() {
  const bar = $('#alarm-bar');
  if (!bar) return;
  // thanh cảnh báo dính ngay dưới tiêu đề. Đo bằng ResizeObserver (chỉ khi tiêu đề đổi cỡ): trước đây đọc offsetHeight + ghi biến CSS
  // lên <html> MỖI GIÂY → ép layout + tính lại style toàn trang mỗi giây.
  if (!renderAlarmBar.ro) {
    const hdr = $('header');
    const setH = () => document.documentElement.style.setProperty('--hdr-h', `${(hdr || {}).offsetHeight || 58}px`);
    setH();
    renderAlarmBar.ro = typeof ResizeObserver === 'function' && hdr ? new ResizeObserver(setH) : true;
    if (renderAlarmBar.ro !== true) renderAlarmBar.ro.observe(hdr);
  }
  const st = S.status, mask = (S.regs && S.regs[R.ALARM]) || 0;
  const act = ALARMS.filter(([m]) => mask & m);
  const active = act.map(([, t]) => t);
  if (!(mask & ackMask)) ackMask = 0;           // cảnh báo đã hết thì lần sau xuất hiện lại phải báo lại
  const unacked = (mask & ~ackMask) !== 0;
  const last = S.ts ? ` Lần cuối nhận dữ liệu: ${clock(S.ts)}.` : '';
  let cls = 'ok', icon = '✔', text = 'Bình thường';
  if (st !== 'online') {
    cls = 'comm'; icon = '■';
    text = { nodata: `${gwLabel()} không gửi dữ liệu: số liệu không còn đáng tin.` + last, plc_fault: 'PLC mất liên lạc: số liệu không còn đáng tin.' + last, connecting: 'Đang kết nối…', offline: (serverUp() ? `${gwLabel()} đang mất kết nối: số liệu không còn đáng tin.` : 'Mất kết nối máy chủ: số liệu không còn đáng tin.') + last,
      // trạng thái tạm do board báo (firmware 0.4.30+): không phải sự cố — board tự trở lại; quá lâu server mới cảnh báo
      updating: 'Gateway đang tải và cài firmware mới — điều khiển tạm khoá, sau đó board tự khởi động lại (~20 giây).',
      rebooting: 'Gateway đang khởi động lại (~20–30 giây) — các đầu ra tạm TẮT, board tự kết nối lại.' }[st] || st;
  } else if (isStale()) {
    cls = 'comm'; icon = '■'; text = `Dữ liệu không cập nhật ${ageText(dataAge() ?? 0)}: số liệu không còn đáng tin.` + last;
  }
  // mất MÁY CHỦ (không phải gateway): nói rõ tắc ở đâu và cho bấm nối lại
  const lostServer = st === 'offline' && !serverUp();
  if (lostServer) {
    const why = !navigator.onLine ? 'Điện thoại đang không có mạng.' : meOk ? 'Tới được máy chủ nhưng chưa mở được kênh dữ liệu trực tiếp.' : 'Không tới được máy chủ.';
    text = `Mất kết nối máy chủ: ${why}${last}`;
  }
  const crit = act.some((a) => a[2] === 'crit');
  if (act.length) { cls = crit ? 'alarm' : 'alarm warnonly'; icon = '▲'; text = `${act.length} cảnh báo${crit ? ' KHẨN CẤP' : ''}: ${active.join(' · ')}`; }
  const sig = `${cls}|${act.length && unacked ? 1 : 0}|${icon}|${text}|${active.length && unacked ? mask : ''}|${lostServer ? 1 : 0}`;
  if (bar.__sig === sig) return;   // gọi mỗi giây: không đổi gì thì không đụng DOM
  bar.__sig = sig;
  bar.className = `alarm-bar ${cls}${act.length && unacked ? ' blink' : ''}${lostServer ? ' lost' : ''}`;
  bar.replaceChildren();
  const i = document.createElement('span'); i.className = 'ab-i'; i.setAttribute('aria-hidden', 'true'); i.textContent = icon;
  const t = document.createElement('span'); t.className = 'ab-t'; t.textContent = text;
  bar.append(i, t);
  if (lostServer) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Kết nối lại';
    b.onclick = reconnectNow;
    bar.append(b);
  }
  if (active.length && unacked) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Đã nhận';
    b.onclick = () => { ackMask = mask; renderAlarmBar(); };
    bar.append(b);
  }
}
/** Thẻ trạng thái lớn (kiểu Đơn giản): một câu trả lời cho "máy có ổn không?" kèm việc cần làm. */
function renderStatusCard() {
  const c = $('#status-card');
  if (!c || !simpleUi()) return;
  const mask = (S.regs && S.regs[R.ALARM]) || 0, act = ALARMS.filter(([m]) => mask & m), st = S.regs[R.CSTATE];
  let cls = 'idle', icon = '■', title = 'Máy đã dừng', hint = 'Bấm Chạy để khởi động máy.';
  if (S.status !== 'online' || isStale()) {
    cls = 'comm'; icon = '■';
    title = S.status === 'connecting' ? 'Đang kết nối…' : S.status === 'nodata' ? 'Gateway không gửi dữ liệu' : S.status === 'plc_fault' ? 'PLC mất liên lạc' : S.status === 'updating' ? 'Gateway đang cập nhật firmware' : S.status === 'rebooting' ? 'Gateway đang khởi động lại' : S.status !== 'online' ? (serverUp() ? 'Gateway mất kết nối' : 'Mất kết nối máy chủ') : 'Dữ liệu không cập nhật';
    hint = 'Số liệu bên dưới có thể đã cũ.' + (S.ts ? ` Lần cuối nhận dữ liệu: ${clock(S.ts)}.` : '');
  } else if (act.length) {
    const crit = act.some((a) => a[2] === 'crit');
    cls = crit ? 'alarm' : 'warn'; icon = '▲';
    title = `${act.length} cảnh báo: ${act.map((a) => a[1]).join(', ')}`;
    hint = act.map((a) => a[3]).filter(Boolean).join(' ') + ' Sau đó bấm "Đã nhận" ở thanh phía trên.';
  } else if (st === 3) {
    cls = 'alarm'; icon = '▲'; title = 'Dừng khẩn cấp'; hint = 'Nhả nút dừng khẩn cấp trên máy, rồi bấm Chạy lại.';
  } else if (st === 2) {
    cls = 'warn'; icon = '✔'; title = 'Đủ số lượng, máy đã dừng'; hint = 'Xoá số đếm (tab Băng tải) để chạy tiếp.';
  } else if (st === 1) {
    cls = 'ok'; icon = '●'; title = 'Máy đang chạy, mọi thứ bình thường'; hint = `Đã đếm ${u32(R.COUNT)} sản phẩm.`;
  }
  const sig = `${cls}|${icon}|${title}|${hint}`;
  if (c.__sig === sig) return;
  c.__sig = sig;
  c.className = `status-card st-${cls} span`;
  c.querySelector('.sc-i').textContent = icon;
  c.querySelector('.sc-t').textContent = title;
  c.querySelector('.sc-h').textContent = hint;
}
/** Chỉ báo kết nối + độ mới của dữ liệu. Gọi mỗi giây để "cập nhật N giây trước" luôn đúng, số liệu cũ bị làm mờ. */
function renderStatus() {
  const pill = $('#pill'), st = S.status, stale = isStale(), age = dataAge();
  document.body.classList.toggle('stale', stale);
  const pc = 'pill ' + (st === 'online' && !stale ? 'on' : st === 'plc_fault' || st === 'online' || st === 'updating' || st === 'rebooting' ? 'warn' : 'off');
  const base = { nodata: '■ Không có dữ liệu', online: '● Trực tuyến', plc_fault: '▲ PLC mất liên lạc', connecting: '■ Đang kết nối', offline: serverUp() ? '■ Gateway offline' : '■ Mất kết nối', updating: '⟳ Đang cập nhật firmware', rebooting: '⟳ Đang khởi động lại' }[st] || st;
  const via = st === 'online' ? window.DevicesUi?.activeLink?.() : '';
  const pt0 = st === 'online' && stale ? (age != null ? `▲ Dữ liệu cũ · ${ageText(age)}` : '▲ Chờ dữ liệu') : st === 'online' && age != null ? `${base} · ${ageText(age)} trước` : base;
  const pt = via ? `${pt0} · ${via}` : pt0;
  if (pill.className !== pc) pill.className = pc;
  if (pill.textContent !== pt) pill.textContent = pt;   // chỉ ghi khi chữ đổi (mỗi giây gọi một lần)
  renderAlarmBar();
  renderStatusCard();
}
/** Danh sách sự kiện gần nhất: cảnh báo xuất hiện/hết, lệnh của bạn và kết quả, mất/khôi phục kết nối. */
function recentEvents(n = 8) {
  const out = [];
  let prev = 0;
  for (const [ts, mask] of alog) {
    for (const [m, t, sev] of ALARMS) {
      if ((mask & m) && !(prev & m)) out.push([ts, `${t} xuất hiện`, sev === 'crit' ? 'crit' : 'warn']);
      else if (!(mask & m) && (prev & m)) out.push([ts, `${t} đã hết`, 'ok']);
    }
    prev = mask;
  }
  for (const [ts, text, kind] of evlog) out.push([ts, text, kind]);
  return out.sort((a, b) => b[0] - a[0]).slice(0, n);
}
function renderEvents() {
  const box = $('#events');
  if (!box) return;
  const today = new Date().toDateString();
  const icon = { crit: '▲', warn: '▲', ok: '✔', info: '●' };
  box.replaceChildren(...(recentEvents().map(([ts, text, kind]) => {
    const row = document.createElement('div'); row.className = `ev ${kind}`;
    const t = document.createElement('span'); t.className = 'ev-t';
    t.textContent = new Date(ts).toDateString() === today ? clock(ts) : new Date(ts).toLocaleString('vi-VN');
    const i = document.createElement('span'); i.className = 'ev-i'; i.setAttribute('aria-hidden', 'true'); i.textContent = icon[kind] || '●';
    const x = document.createElement('span'); x.textContent = text;
    row.append(t, i, x);
    return row;
  })));
  if (!box.childElementCount) { const m = document.createElement('div'); m.className = 'muted'; m.textContent = 'Chưa có sự kiện.'; box.append(m); }
}
function render() {
  renderStatus();
  const visible = (t) => !$('#tab-' + t).hidden;
  const { regs } = S, di = regs[R.DI], dout = regs[R.DO], manual = regs[R.MODE] === 1;
  const inN = names(cfg.inNames, 'X'), outN = names(cfg.outNames, 'Y');

  if (visible('dash')) {
    renderWidgets();
    const chip = (n, on) => `<div class="chip ${on ? 'on' : ''}"><i></i>${n}</div>`;
    $('#ins').innerHTML = inN.map((n, i) => chip(n, di >> i & 1)).join('');
    $('#outs').innerHTML = outN.map((n, i) => chip(n, dout >> i & 1)).join('');
    const al = ALARMS.filter(([m]) => regs[R.ALARM] & m).map(([, t, sev]) => `<div class="al ${sev === 'warn' ? 'warn' : ''}"><span aria-hidden="true">▲</span> ${t}</div>`);
    $('#alarms').innerHTML = al.join('') || '<span class="muted">Không có cảnh báo</span>';
    $('#stamp').textContent = S.ts ? 'Cập nhật: ' + new Date(S.ts).toLocaleTimeString('vi-VN') : 'Chưa có dữ liệu';
    renderEvents();
  }
  if (visible('conv')) renderConv();
  if (visible('ctrl')) {
    $('#m-auto').classList.toggle('sel', !manual);
    $('#m-man').classList.toggle('sel', manual);
    $('#ctrl-hint').textContent = manual ? 'Thủ công: chạm để bật/tắt. Khoá liên động của PLC vẫn luôn có hiệu lực.'
      : 'Đang chạy tự động theo chương trình PLC. Chuyển sang thủ công để điều khiển.';
    $('#switches').innerHTML = outN.slice(0, 7).map((n, i) => {
      const on = regs[R.MAN] >> i & 1;
      return `<button class="sw ${on ? 'on' : ''}" data-i="${i}" aria-pressed="${on ? 'true' : 'false'}" ${manual && S.status === 'online' ? '' : 'disabled'}><span class="sw-l"><span class="sw-n">${esc(n)}</span>${n === `Y${i}` ? '' : `<small class="addr">Y${i}</small>`}</span><span class="sw-s">${on ? 'BẬT' : 'TẮT'}</span><b></b></button>`;
    }).join('');
  }
  if (visible('rep')) Dash.tick();
}

const CSTATES = [['Đã dừng', 'stop'], ['Đang chạy', 'run'], ['Đủ số lượng – đã dừng', 'done'], ['Dừng khẩn cấp', 'bad']];
function renderConv() {
  const { regs } = S, st = CSTATES[regs[R.CSTATE]] || CSTATES[0], tgt = regs[R.TARGET];
  $('#cnt').textContent = u32(R.COUNT);
  $('#cstate').textContent = st[0]; $('#cstate').className = 'state ' + st[1];
  const ok = S.status === 'online';
  $('#c-start').disabled = !ok || regs[R.RUN_REQ] === 1; $('#c-stop').disabled = !ok || regs[R.RUN_REQ] === 0;
  ctlLook($('#c-start'), $('#c-stop'), ok, regs[R.RUN_REQ] === 1);
  $('#ctarget').textContent = (tgt ? `Mục tiêu: ${tgt} (còn ${Math.max(0, tgt - u32(R.COUNT))})` : 'Không giới hạn') + ` · Tổng từ đầu: ${u32(R.TOTAL)}`;
  document.querySelectorAll('.conv-range button').forEach((b) => b.classList.toggle('sel', +b.dataset.h === rangeH));

  const pb = plcBuckets();
  let bars, times, per, src;
  if (rangeH === 1 || !pb) {                       // last hour: from this device's own 5-minute samples
    const step = 300e3, n = 12, end = Math.ceil(Date.now() / step) * step, t0 = end - n * step;
    bars = new Array(n).fill(0); times = bars.map((_, k) => t0 + k * step); per = '5 phút'; src = 'khi app mở';
    for (let i = 1; i < hist.length; i++) {
      const a = hist[i - 1], b = hist[i];
      if (a[4] == null || b[4] == null || b[0] < t0) continue;
      const k = Math.floor((b[0] - t0) / step);
      if (k >= 0 && k < n) bars[k] += Math.max(0, b[4] - a[4]);
    }
  } else {                                         // 6/24/48 h: hourly buckets kept by the PLC
    const sel = pb.slice(-rangeH); bars = sel.map((x) => x.c); times = sel.map((x) => x.t); per = 'giờ'; src = 'từ PLC';
  }
  drawBars($('#bars'), bars, times, '--acc', true);
  fillSpeed(); fillCtl();
  if (!simpleUi()) cumDraw('cumc', rangeH === 1 ? 1 : rangeH);
  const sum = bars.reduce((x, y) => x + y, 0), cnt = Math.max(1, bars.length);
  $('#cstats').innerHTML = `<tr><td>Tổng ${rangeH} giờ qua (${src})</td><td>${sum}</td></tr>` +
    `<tr><td>Trung bình / ${per}</td><td>${(sum / cnt).toFixed(1)}</td></tr><tr><td>Cao nhất / ${per}</td><td>${Math.max(0, ...bars)}</td></tr>`;
}

/* Hourly buckets oldest -> newest from the PLC history block. Slot start is derived from the PLC's
   "seconds into this hour" and our own clock, so no RTC is needed in the PLC. */
function plcBuckets() {
  const h = S.hist; if (!h) return null;
  const HOUR = 3600e3, start = S.histTs - h.s * 1000, avail = Math.min(48, h.n), out = [];
  for (let k = avail; k >= 1; k--) out.push({ t: start - k * HOUR, c: h.c[k] || 0, m: h.m[k] || 0, full: 60 });
  out.push({ t: start, c: h.c[0] || 0, m: Math.floor((h.r || 0) / 60), full: Math.max(1, h.s / 60), partial: true });
  return out;
}

function drawBars(cv, vals, times, colorVar, partialLast) {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = +cv.dataset.h || 200, n = Math.max(1, vals.length);
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement), mx = Math.max(5, ...vals), L = 34, B = 22, bw = (W - L - 6) / n;
  g.font = '11px system-ui'; g.fillStyle = css.getPropertyValue('--mut'); g.textBaseline = 'middle';
  g.fillText(Math.round(mx), 4, 12); g.fillText('0', 4, H - B);
  g.textBaseline = 'top'; g.textAlign = 'center';
  for (let k = 0; k < vals.length; k += Math.max(1, Math.round(n / 4))) g.fillText(new Date(times[k]).toTimeString().slice(0, 5), L + bw * (k + .5), H - B + 5);
  g.fillStyle = css.getPropertyValue(colorVar);
  vals.forEach((v, k) => {
    g.globalAlpha = partialLast && k === n - 1 && n > 1 ? .55 : 1;
    const h = v / mx * (H - B - 20); g.fillRect(L + bw * k + 1, H - B - h, Math.max(1, bw - 2), h);
  });
  g.globalAlpha = 1;
}

const cumLast = {};
function cumDraw(id, hours) {   // throttled: at most every 10 s, or at once when the range changes
  const k = cumLast[id] || (cumLast[id] = { t: 0, h: 0 });
  if (Date.now() - k.t < 10000 && k.h === hours) return;
  k.t = Date.now(); k.h = hours; Dash.cumInto(id, hours);
}
let cumH = LS.get('cumH', 6);
function renderWidgets() {
  const { regs } = S, st = CSTATES[regs[R.CSTATE]] || CSTATES[0];
  fillSpeed(); fillCtl();
  document.querySelectorAll('#cum-range button').forEach((b) => b.classList.toggle('sel', +b.dataset.h === cumH));
  if (!simpleUi()) cumDraw('wcum', cumH);
  $('#w-cnt').textContent = u32(R.COUNT); $('#w-state').textContent = st[0];
  const pb = plcBuckets(), put = (id, t, cls) => { const e = $(id); e.textContent = t; e.className = 'd ' + cls; };
  if (!pb) {
    ['#w-hour', '#w-24', '#w-runp'].forEach((i) => { $(i).textContent = '—'; });
    $('#w-note').textContent = 'Chưa nhận được lịch sử từ PLC (gateway gửi mỗi phút).';
    drawBars($('#wbars'), [], [], '--acc'); drawBars($('#wmin'), [], [], '--warn'); return;
  }
  const cur = pb[pb.length - 1], prev = pb[pb.length - 2], last24 = pb.slice(-24);
  $('#w-hour').textContent = cur.c;
  if (prev) { const d = cur.c - prev.c; put('#w-hourd', (d >= 0 ? '▲ ' : '▼ ') + Math.abs(d) + ' so với giờ trước', d >= 0 ? 'up' : 'down'); } else put('#w-hourd', '', '');
  const sum = last24.reduce((x, y) => x + y.c, 0), mins = last24.reduce((x, y) => x + y.m, 0), possible = last24.reduce((x, y) => x + y.full, 0);
  $('#w-24').textContent = sum; put('#w-24d', `${(sum / last24.length).toFixed(0)} / giờ`, '');
  const pct = Math.max(0, Math.min(100, Math.round(mins / possible * 100)));
  $('#w-runp').textContent = pct + '%'; $('#w-ring').style.setProperty('--p', pct); $('#w-rund').textContent = `${mins}/${Math.round(possible)} phút`;
  drawBars($('#wbars'), last24.map((x) => x.c), last24.map((x) => x.t), '--acc', true);
  drawBars($('#wmin'), last24.map((x) => x.m), last24.map((x) => x.t), '--warn', true);
  $('#w-note').textContent = 'Số liệu do PLC tự lưu, có đủ cả khi app đóng.';
}

/* ------------------------------------------------------------- wiring */
const dbName = () => `${cfg.site}-${cfg.dev}`;

/** Pull server MQTT history into IndexedDB for offline charts (when logged in). */
async function syncCloudHistory() {
  const session = LS.get('session', null);
  if (!session?.token ) return;
  const base = session.apiBase || location.origin;
  // Server plan window (3 days default; longer on paid plans, null = unlimited → cap at 2 years)
  const retentionMs = LS.get('retentionDays', 3) * 86400e3;
  let since = Number(await DB.kvGet('cloud_since')) || 0;
  const floor = Date.now() - retentionMs;
  if (since < floor) since = floor;

  let total = 0;
  for (let n = 0; n < 40; n++) {
    const url = `${base}/api/history/telemetry?site=${encodeURIComponent(cfg.site)}`
      + `&dev=${encodeURIComponent(cfg.dev)}&since=${since}&limit=5000`;
    let data;
    try {
      const r = await fetch(url, { headers: { Authorization: `Bearer ${session.token}` } });
      if (r.status === 401) return;
      if (!r.ok) break;
      data = await r.json();
      if (data.unlimited || data.retentionDays) LS.set('retentionDays', data.unlimited ? 730 : data.retentionDays);
    } catch { break; }
    const samples = data.samples || [];
    if (samples.length) {
      await DB.putMany('raw', samples.map((x) => ({
        t: x.t, o: x.o, i: x.i, a: x.a, c: x.c, s: x.s,
      })));
      total += samples.length;
      since = data.nextSince || samples[samples.length - 1].t;
      await DB.kvSet('cloud_since', since);
    }
    if (data.done || !samples.length) break;
  }
  if (total) {
    await DB.compact();
    console.log('cloud history synced', total, 'samples');
  }
}

async function openDb() {
  await DB.open(dbName());
  try { await syncCloudHistory(); } catch (e) { console.warn('syncCloudHistory', e); }
  const rows = await DB.range('raw', Date.now() - 3600e3, Date.now());
  hist = rows.map((r) => [r.t, r.o, r.i, r.a, r.c]);
}

/* Keep cfg.site/dev aligned with account binding so history sync is authorized. */
window.applySiteFromDevices = (site, gateway) => {
  // Thêm thiết bị (có thể là gateway khác) → lấy lại user/topicBase/topicBases từ server rồi nối lại MQTT, không cần tải lại trang.
  const before = JSON.stringify([cfg.site, cfg.dev, cfg.topicBase, cfg.topicBases]);
  if (site && cfg.site !== site) cfg.site = site;
  if (gateway && cfg.dev !== gateway) cfg.dev = gateway;
  return alignSiteDevFromSession().then(() => {
    if (before !== JSON.stringify([cfg.site, cfg.dev, cfg.topicBase, cfg.topicBases])) { LS.set('cfg', cfg); connect(); }
  });
};

const ME_TIMEOUT_MS = 8000;      // iPhone vừa thức: fetch có thể treo cả phút → bỏ, hỏi lại sau
let meOk = false, meAt = 0;       // lần hỏi /api/me gần nhất có tới được máy chủ không
async function alignSiteDevFromSession() {
  const session = LS.get('session', null);
  if (!session?.token) {
    return;
  }
  meAt = Date.now();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ME_TIMEOUT_MS);
  try {
    const r = await fetch(`${session.apiBase || location.origin}/api/me`, {
      headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store', signal: stop.signal,
    });
    if (!r.ok) { meOk = false; return; }
    const me = await r.json();
    meOk = true;
    S.dashboardAdmin = Boolean(me.dashboardAdmin);
    if (me.adminUrl) document.querySelectorAll('#admin-link a').forEach((a) => { a.href = me.adminUrl + 'admin-login.html'; a.target = '_blank'; a.rel = 'noopener'; });   // admin ở tên miền riêng
    applyRole(me.role);
    applySubscription(me.subscription);
    window.PlanUi?.update(me.subscription, null, me.username);
    const cur = LS.get('session', null);   // đọc lại: token có thể vừa được gia hạn, hoặc người dùng vừa đăng xuất
    if (cur) LS.set('session', { ...cur, role: me.role, dashboardAdmin: S.dashboardAdmin });
    let changed = false;
    if (me.mqtt) {
      const cv = me.mqtt.controlVia || 'mqtt'; if (cfg.controlVia !== cv) { cfg.controlVia = cv; changed = true; }
      if (cfg.user !== me.mqtt.user) { cfg.user = me.mqtt.user; changed = true; }
      if (cfg.pass !== me.mqtt.pass) { cfg.pass = me.mqtt.pass; changed = true; }
      if (cfg.site !== me.mqtt.site) { cfg.site = me.mqtt.site; changed = true; }
      if (cfg.dev !== me.mqtt.device) { cfg.dev = me.mqtt.device; changed = true; }
      if ((cfg.topicBase || '') !== (me.mqtt.topicBase || '')) { cfg.topicBase = me.mqtt.topicBase || ''; changed = true; }   // rời / gỡ gateway: bỏ topic cũ
      const bases = me.mqtt.topicBases;
      if (Array.isArray(bases) && JSON.stringify(cfg.topicBases) !== JSON.stringify(bases)) {
        cfg.topicBases = bases; changed = true;
      }
    } else if (me.notifySite) {
      if (cfg.site !== me.notifySite) { cfg.site = me.notifySite; changed = true; }
      if (cfg.dev !== me.notifyDevice) { cfg.dev = me.notifyDevice; changed = true; }
    }
    if (changed) LS.set('cfg', cfg);
  } catch { meOk = false; } finally { clearTimeout(timer); }
}
function connect() {
  if (window.AppLock?.isLocked()) return;
  if (link) link.stop();
  S.status = 'offline';
  const h = { status: onStatus, regs: onRegs, ack: onAck, history: onHist, tick: () => { S.ts = Date.now(); }, seen: (t) => { S.ts = t; } };
  link = new MqttLink(h);
  if (!connect.gwEv) { connect.gwEv = true; document.addEventListener('gw-active-changed', () => link?.restatus?.()); }
  link.start();
}
document.querySelectorAll('nav button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
$('#user-set-open')?.addEventListener('click', () => showTab('set'));
applyUi();
$('#m-auto').onclick = () => command('Chuyển chế độ Tự động', R.MODE, 0, ['Chuyển sang Tự động?', 'PLC sẽ tự chạy theo chương trình; các đầu ra bật tay sẽ không còn tác dụng.', 'Tự động']);
$('#m-man').onclick = () => command('Chuyển chế độ Thủ công', R.MODE, 1, ['Chuyển sang Thủ công?', 'Bạn sẽ bật/tắt từng đầu ra bằng tay. Khoá liên động của PLC vẫn có hiệu lực.', 'Thủ công']);
$('#switches').onclick = (e) => {
  const b = e.target.closest('.sw'); if (!b || b.disabled) return;
  const i = +b.dataset.i, n = names(cfg.outNames, 'Y')[i], turnOn = !(S.regs[R.MAN] >> i & 1);
  command(`${turnOn ? 'Bật' : 'Tắt'} ${n}`, R.MAN, S.regs[R.MAN] ^ (1 << i), [`${turnOn ? 'Bật' : 'Tắt'} ${n}?`, `Đầu ra Y${i} sẽ ${turnOn ? 'bật' : 'tắt'} ngay.`, turnOn ? 'Bật' : 'Tắt']);
};
document.querySelectorAll('.conv-range').forEach((el) => el.onclick = (e) => { if (e.target.dataset.h) { rangeH = +e.target.dataset.h; render(); } });
document.addEventListener('click', (e) => {   // machine control: same buttons on Tổng quan and in the dashboard panel
  const id = e.target.id;
  if (id === 'w-start' || id === 'dc-start') command('Chạy máy', R.RUN_REQ, 1, RUN_CF);
  else if (id === 'w-stop' || id === 'dc-stop') command('Dừng máy', R.RUN_REQ, 0, STOP_CF);
});
$('#cum-range').onclick = (e) => { if (e.target.dataset.h) { cumH = +e.target.dataset.h; LS.set('cumH', cumH); render(); } };
$('#c-start').onclick = () => command('Chạy máy', R.RUN_REQ, 1, RUN_CF);
$('#c-stop').onclick = () => command('Dừng máy', R.RUN_REQ, 0, STOP_CF);
$('#c-set').onclick = () => { const v = parseInt($('#target').value || '0', 10); if (v >= 0 && v <= 65535) sendReg(R.TARGET, v); else toast('Giá trị không hợp lệ. Hãy nhập số từ 0 đến 65535.', true); };
$('#c-reset').onclick = async () => { if (await window.IosUI.confirm('Xoá số đếm hiện tại về 0?')) sendReg(R.RESET, 1); };
$('#logout').onclick = async () => {
  if (!(await confirmAction('Đăng xuất?', 'Bạn sẽ phải đăng nhập lại để xem và điều khiển thiết bị.', 'Đăng xuất'))) return;
  toast('Đang đăng xuất…');
  const session = LS.get('session', null);
  // Gọi máy chủ tối đa 3 giây mỗi bước: mạng chậm/mất mạng vẫn đăng xuất được trên máy này, không bị treo.
  const post = (path, headers) => Promise.race([
    fetch(`${session.apiBase || location.origin}${path}`, { method: 'POST', headers, keepalive: true }).catch(() => {}),
    new Promise((r) => setTimeout(r, 3000)),
  ]);
  try {
    if (session?.token) {
      const ctl = LS.get('ctl', null);
      // thu hồi phiên điều khiển phía server rồi mới đăng xuất
      if (ctl?.token) await post('/api/control/lock', { Authorization: `Bearer ${session.token}`, 'X-Control-Token': ctl.token });
      await post('/api/logout', { Authorization: `Bearer ${session.token}` });
    }
  } catch {}
  await window.HistChart?.clear();
  LS.set('session', null);
  // token điều khiển, vé đăng ký và yêu cầu thiết bị dở dang không được ở lại sau khi đăng xuất
  try { ['session', 'ctl', 'enroll', 'devReq', 'plc.dash', ...Object.keys(localStorage).filter((k) => k.startsWith('scn:'))].forEach((k) => localStorage.removeItem(k)); } catch {}
  await window.BackNav?.settle();   // hộp xác nhận vừa đóng đang gỡ mục lịch sử: chờ xong mới chuyển trang
  location.replace('login.html?out=1'); // out=1: người dùng chủ động đăng xuất → không tự đăng nhập lại bằng vân tay
};
let hideTimer = null, hiddenAt = 0, visSyncAt = 0, visConnectAt = 0;   // hidden tab for 5 min -> release the broker connection; reconnect on return
document.addEventListener('app-locked', () => { link.stop(); S.status = 'offline'; });
window.addEventListener('online', () => { if (link && !link.stopped) link.kick(); });   // mạng vừa có lại: nối ngay, không chờ hết thời gian giãn
document.addEventListener('visibilitychange', () => {
  if (window.AppLock?.isLocked()) return;
  clearTimeout(hideTimer);
  if (document.hidden) { hiddenAt = Date.now(); hideTimer = setTimeout(() => { link.stop(); S.status = 'offline'; }, 300000); }
  else {
    // iOS đóng băng trang ở nền: socket có thể đã chết mà vẫn báo "mở". Ẩn quá 30 giây thì luôn dựng kết nối mới khi quay lại.
    // Tab chớp ẩn/hiện liên tục (khung xem trước) không được dựng lại kết nối MQTT mỗi lần: tối đa 1 lần / 8 giây
    // KHÔNG dựng lại kết nối chỉ vì đã ẩn lâu (mỗi lần = bắt tay TLS mới, chậm trên 4G): MqttLite tự ping thử socket cũ khi vừa thức dậy
    // và chỉ nối lại khi không ai trả lời (socket zombie của iOS). Ở đây chỉ dựng mới khi link đã bị dừng (ẩn > 5 phút / khoá app),
    // hoặc nối ngay nếu đang chờ thử lại.
    if (!link || link.stopped) { if (Date.now() - (visConnectAt || 0) > 8000) { visConnectAt = Date.now(); connect(); } }
    else link.kick();
    hiddenAt = 0;
    // Tab chớp ẩn/hiện liên tục (khung xem trước, đổi cửa sổ nhanh) không được kéo lịch sử mỗi lần: tối đa 1 lần / 60 giây
    if (Date.now() - (visSyncAt || 0) < 60000) return;
    visSyncAt = Date.now();
    syncCloudHistory().then(() => DB.range('raw', Date.now() - 3600e3, Date.now())).then((rows) => {
      if (rows?.length) hist = rows.map((r) => [r.t, r.o, r.i, r.a, r.c]);
    }).catch(() => {});
  }
});

/* ---- Tự nối lại: KHÔNG tin hoàn toàn vào visibilitychange — app trên Màn hình chính iPhone có lúc không báo hoặc báo sai thứ tự,
   khi đó kết nối đã bị dừng (ở nền > 5 phút) không ai dựng lại và app đứng mãi ở "Mất kết nối". */
const WATCH_MS = 3000, DOWN_REBUILD_MS = 20000, ME_RETRY_MS = 10000, SLEPT_MS = 15000;
let linkStarted = false, downSince = 0, watchTick = Date.now(), meBusy = null;
const linkSig = () => JSON.stringify([cfg.url, cfg.user, cfg.pass, cfg.topicBase, cfg.topicBases, cfg.site, cfg.dev]);
/** Hỏi lại tài khoản MQTT + danh sách gateway; khác trước thì dựng kết nối mới. Đang hỏi thì dùng chung lần đó. */
function refreshAccount() {
  if (meBusy) return meBusy;
  const before = linkSig();
  meBusy = alignSiteDevFromSession().then(() => {
    if (linkStarted && before !== linkSig() && !window.AppLock?.isLocked()) connect();
  }).finally(() => { meBusy = null; });
  return meBusy;
}
/** @param {boolean} [seen] người dùng vừa chạm vào app: chắc chắn đang hiện, dù document.hidden nói khác. */
function healLink(seen) {
  if (!linkStarted || (document.hidden && !seen) || window.AppLock?.isLocked()) return;
  const now = Date.now();
  if (!link || link.stopped) { downSince = now; connect(); refreshAccount(); return; }
  if (link.c.ready) {
    downSince = 0;
    if (!meOk && now - meAt >= ME_RETRY_MS) refreshAccount();
    return;
  }
  // MqttLite tự thử lại (giãn dần); quá lâu vẫn chưa được thì lấy lại tài khoản rồi dựng kết nối mới hoàn toàn
  downSince ||= now;
  if (now - downSince < DOWN_REBUILD_MS) return;
  downSince = now;
  const before = linkSig();
  refreshAccount().then(() => { if (before === linkSig() && !link?.c?.ready && !window.AppLock?.isLocked()) connect(); });
}
/** Đồng hồ bị đứng (máy ngủ / trang bị đóng băng) hoặc trang hiện lại: thử ngay, không chờ hết thời gian giãn. */
function wakeLink() {
  if (!linkStarted || document.hidden || window.AppLock?.isLocked()) return;
  downSince = 0;
  healLink();
  link?.kick();
  if (Date.now() - meAt >= ME_RETRY_MS) refreshAccount();
}
function reconnectNow() {
  if (!linkStarted || window.AppLock?.isLocked() || Date.now() - (reconnectNow.at || 0) < 3000) return;
  reconnectNow.at = downSince = Date.now();
  toast('Đang kết nối lại…');
  connect();
  refreshAccount();
}
setInterval(() => {
  const now = Date.now(), slept = now - watchTick > SLEPT_MS;
  watchTick = now;
  if (slept) wakeLink(); else healLink();
}, WATCH_MS);
window.addEventListener('pageshow', wakeLink);
// App trên Màn hình chính: giữ màn đợi tới khi CẢ HAI kết nối đã mở — /api/me trả lời (đường gửi lệnh điều khiển, TLS đã bắt tay) và MQTT
// đã nối (số liệu trực tiếp). Tài khoản chưa có gateway thì không có MQTT để chờ.
const netReady = () => linkStarted && meOk && Boolean(link && (link.c.ready || !link.bases.length));
// Mọi chế độ (app Màn hình chính lẫn trình duyệt): màn chờ chỉ mở khi ĐÃ sẵn sàng — /api/me trả lời, MQTT đã nối, danh sách thiết bị đã vẽ.
// Có danh sách lưu sẵn từ lần trước thì mở ngay (nút điều khiển khoá cho tới khi có danh sách mới, xem dưới).
window.IosUI?.hold?.(() => window.DevicesUi?.snapshotShown?.() || netReady());
/* Danh sách đang hiện là bản lưu sẵn (chưa phải số mới của máy chủ): KHOÁ nút điều khiển để không gửi lệnh theo dữ liệu cũ.
   Mở khoá khi danh sách mới về; tối đa 12 giây (máy chủ không trả lời thì lệnh cũng sẽ báo lỗi rõ ràng). */
let lockSince = 0;
const syncStartLock = () => {
  const snap = Boolean(window.DevicesUi?.snapshotShown?.());
  if (snap && !lockSince) lockSince = Date.now();
  document.body.classList.toggle('net-wait', snap && Date.now() - lockSince < 12000);
};
setInterval(syncStartLock, 250);
document.addEventListener('click', (e) => {
  if (!document.body.classList.contains('net-wait') || !e.target.closest?.('.dw-toggle, .dw-send, .dw-step, .dw-slider, .dw-cancel')) return;
  e.preventDefault(); e.stopImmediatePropagation();
  toast('Đang tải dữ liệu mới nhất… nút điều khiển mở sau giây lát.');
}, true);
window.addEventListener('plc-unreachable', () => { meOk = false; wakeLink(); });   // gửi lệnh không tới máy chủ (control.js)
window.addEventListener('focus', wakeLink);
document.addEventListener('resume', wakeLink);
document.addEventListener('pointerdown', () => { if (link?.stopped) healLink(true); }, { capture: true, passive: true });

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
applyDbLimits();
applyRole(LS.get('session', null)?.role);
// MQTT (số liệu trực tiếp) KHÔNG được chờ IndexedDB/đồng bộ lịch sử: trên icon Màn hình chính iPhone (bộ nhớ trống, IndexedDB chậm/lỗi) bước này có thể treo
// và khi đó webapp mãi mãi "Mất kết nối". Nối ngay; lịch sử mở song song, lỗi chỉ ghi cảnh báo.
let dashShown = false;
/** Vừa tải lại vì bấm "Cập nhật" (update.js đã lưu màn đang mở): mở lại đúng tab, các mục đang mở và vị trí cuộn thay vì về Tổng quan. */
function takeViewRestore() {
  try {
    const st = JSON.parse(sessionStorage.getItem('viewRestore') || 'null');
    sessionStorage.removeItem('viewRestore');
    if (st && Date.now() - st.t < 120_000 && tabs.includes(st.tab) && !(simpleUi() && ['ctrl', 'conv', 'rep'].includes(st.tab))) return st;
  } catch { /* */ }
  return null;
}
const showDash = () => {
  if (dashShown) return; dashShown = true;
  const back = takeViewRestore();
  try { showTab(back ? back.tab : 'dash'); } catch (e) { console.warn('showTab', e); }
  if (back) {
    for (const id of back.open || []) {
      const el = document.getElementById(id);
      if (el?.tagName === 'DETAILS') el.open = true; else if (el?.classList.contains('set-fold')) window.SettingsTabs?.expand?.(id);
    }
    const y = back.y | 0; [0, 300, 900].forEach((ms) => setTimeout(() => window.scrollTo(0, y), ms));   // nội dung vẽ dần: cuộn lại sau khi dựng xong
  }
  window.IosUI?.ready?.('app');
  window.AppShown = true;   // router.js: từ đây mới đi tới đích của đường link
};
alignSiteDevFromSession()
  .catch((e) => console.warn('align', e))
  .then(() => {
    connect();
    linkStarted = true;
    const fallback = setTimeout(showDash, 4000);   // IndexedDB treo: vẫn hiện trang chính sau 4 giây
    return openDb().catch((e) => console.warn('openDb', e)).then(() => { clearTimeout(fallback); showDash(); try { DB.compact(); } catch { /* */ } });
  });
setInterval(() => { if (!document.hidden) renderStatus(); }, 1000);
setInterval(() => { DB.compact().then(() => { if (!$('#tab-rep').hidden) Dash.refresh(true); }); }, 60000);
setInterval(() => { if (!document.hidden && !$('#tab-rep').hidden) Dash.refresh(false); }, 10000);
