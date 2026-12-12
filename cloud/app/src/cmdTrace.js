/**
 * THỜI GIAN TỪNG ĐOẠN của một lệnh điều khiển (chẩn đoán độ trễ): webapp → server → broker → board → ghi đầu ra → board → server → webapp.
 * Mỗi lệnh có một dòng log `[lat] …`; webapp hỏi GET /api/control/trace/:id để hiện cùng số đó.
 *
 * Đồng hồ: board gửi mốc millis() của chính nó (ack.m = [lúc nhận lệnh, lúc tạo phản hồi]), server không cần board đúng giờ. Độ lệch hai đồng hồ
 * ước lượng như NTP: lấy mẫu có vòng đi-về mạng NGẮN NHẤT trong 15 phút (sai số ≤ nửa vòng đó) → tách được chiều đi và chiều về.
 */
const MAX_ITEMS = 200;
const MAX_SAMPLES = 20;
const SAMPLE_AGE_MS = 15 * 60_000;
const LOG_AFTER_ACK_MS = 3000;     // chờ thêm số của board (board → modem) và của webapp rồi mới ghi dòng log
const NO_ACK_MS = 30_000;
const MAX_SPLIT_ERR_MS = 300;      // sai số lớn hơn (chưa có mẫu đồng hồ đủ nhanh) thì không chia chiều đi / về — chỉ báo cả vòng

const items = new Map();           // id lệnh → bản ghi
const clocks = new Map();          // mqttId → [{ offset, delay, at }]

export function traceStart(id, { mqttId, userId, tIn }) {
  if (!id || !mqttId) return;
  const it = { id, mqttId, userId, tIn, s1: Date.now(), resent: 0 };
  items.set(id, it);
  while (items.size > MAX_ITEMS) drop(items.keys().next().value);
  it.timer = setTimeout(() => log(it), NO_ACK_MS);
  it.timer.unref?.();
}
function drop(id) { clearTimeout(items.get(id)?.timer); items.delete(id); }

export function tracePublished(id) { const it = items.get(id); if (it && !it.pubAt) it.pubAt = Date.now(); }
export function traceResent(id) { const it = items.get(id); if (it) it.resent += 1; }

/** Cặp mốc server (s1, s2) + board (b1, b2): trả { offset, err } tốt nhất hiện có; đồng hồ board nhảy (khởi động lại) → bỏ mẫu cũ. */
export function clockSample(mqttId, { s1, s2, b1, b2 }, retried, now = Date.now()) {
  const delay = Math.max(0, (s2 - s1) - (b2 - b1));
  const offset = ((b1 - s1) + (b2 - s2)) / 2;
  let list = (clocks.get(mqttId) || []).filter((x) => now - x.at < SAMPLE_AGE_MS);
  let best = list.reduce((a, x) => (!a || x.delay < a.delay ? x : a), null);
  if (best && Math.abs(offset - best.offset) > delay / 2 + best.delay / 2 + 2000) { list = []; best = null; }
  if (!retried) list.push({ offset, delay, at: now });   // lệnh phát lại: chiều đi bị cộng thời gian chờ phát lại → không dùng làm mẫu
  clocks.set(mqttId, list.slice(-MAX_SAMPLES));
  if (!retried && (!best || delay < best.delay)) best = { offset, delay };
  return best ? { offset: best.offset, err: Math.round(best.delay / 2) } : null;
}

export function traceAck(mqttId, buf) {
  let a; try { a = JSON.parse(Buffer.from(buf).toString('utf8')); } catch { return; }
  const it = items.get(a?.id);
  if (!it || it.mqttId !== mqttId || it.s2) return;
  it.s2 = Date.now();
  it.ok = a.ok === true;
  if (!it.ok) { it.err = String(a.err || a.error || '').slice(0, 40) || undefined; it.waitMs = Number(a.waitMs) || undefined; }
  const m = Array.isArray(a.m) ? a.m.map(Number) : null;
  if (Array.isArray(a.t)) { it.sigMs = Number(a.t[0]); it.writeMs = Number(a.t[1]); }
  if (m && m.length === 2 && m.every(Number.isFinite)) {
    it.boardMs = Math.max(0, m[1] - m[0]);
    const c = clockSample(mqttId, { s1: it.s1, s2: it.s2, b1: m[0], b2: m[1] }, it.resent > 0);
    if (c) {
      it.downMs = Math.round(m[0] - c.offset - it.s1);
      it.upMs = Math.round(it.s2 - (m[1] - c.offset));
      it.errMs = c.err;
    }
  }
  clearTimeout(it.timer);
  it.timer = setTimeout(() => log(it), LOG_AFTER_ACK_MS);
  it.timer.unref?.();
}

/** Board báo sau khi khung phản hồi đã lên modem 4G: fwq {q:"lat", id, tx} (ms từ lúc tạo phản hồi tới lúc phát lên modem). */
export function traceBoardTx(mqttId, q) {
  const it = items.get(q?.id);
  if (it && it.mqttId === mqttId && Number.isFinite(Number(q.tx))) it.modemMs = Number(q.tx);
}

/** Số đo của webapp: total = bấm → nhận phản hồi, http = bấm → server trả lời POST. */
export function traceReport(id, userId, web) {
  const it = items.get(id);
  if (!it || it.userId !== userId) return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : undefined);
  it.webTotal = n(web?.total) ?? it.webTotal;
  it.webHttp = n(web?.http) ?? it.webHttp;
  return view(it);
}

export function view(it) {
  const split = it.errMs != null && it.errMs <= MAX_SPLIT_ERR_MS;
  const down = split ? it.downMs : undefined;
  const serverMs = it.s2 ? it.s2 - it.tIn : undefined;   // server nhận lệnh → server nhận phản hồi
  // CHIỀU ĐI: bấm → board nhận lệnh = webapp→server (nửa vòng HTTP đã trừ phần server giữ) + server chuẩn bị phát + server→board
  const webUpMs = it.webHttp != null && it.pubAt ? Math.max(0, Math.round((it.webHttp - (it.pubAt - it.tIn)) / 2)) : undefined;
  const toBoardMs = webUpMs != null && down != null ? webUpMs + (it.s1 - it.tIn) + down : undefined;
  return {
    id: it.id, ok: it.ok, err: it.err, waitMs: it.waitMs, resent: it.resent, webUpMs, toBoardMs,
    totalMs: it.webTotal,
    webNetMs: it.webTotal != null && serverMs != null ? Math.max(0, it.webTotal - serverMs) : undefined,   // webapp ↔ server, cả hai chiều
    serverMs: it.pubAt ? it.pubAt - it.tIn : undefined,      // server xử lý + broker nhận lệnh
    downMs: down, boardMs: it.boardMs, upMs: split ? it.upMs : undefined, errMs: split ? it.errMs : undefined,
    modemMs: it.modemMs,                                     // phần của upMs: nằm chờ trong board trước khi lên modem
    writeMs: it.writeMs,                                     // phần của boardMs: ghi đầu ra
    roundMs: it.s2 ? it.s2 - it.s1 : undefined,              // server phát lệnh → nhận phản hồi
  };
}

function log(it) {
  clearTimeout(it.timer);
  if (it.logged) return;
  it.logged = true;
  const v = view(it);
  const f = (x) => (x == null ? '?' : `${x}ms`);
  console.log(it.s2
    ? `[lat] id=${it.id} gw=${it.mqttId} webapp→gateway=${f(v.toBoardMs)} (webapp→server=${f(v.webUpMs)} server→board=${f(v.downMs)}) | tổng=${f(v.totalMs)} webapp↔server=${f(v.webNetMs)} server=${f(v.serverMs)} server→board=${f(v.downMs)} board=${f(v.boardMs)} (ghi=${f(v.writeMs)}) board→server=${f(v.upMs)} (chờ modem=${f(v.modemMs)}) ±${f(v.errMs)} server↔board=${f(v.roundMs)} gửi_lại=${v.resent}`
    : `[lat] id=${it.id} gw=${it.mqttId} KHÔNG có phản hồi sau ${NO_ACK_MS / 1000}s, gửi_lại=${v.resent}`);
}
