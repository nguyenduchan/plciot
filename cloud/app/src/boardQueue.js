/**
 * CÀI ĐẶT BOARD BẤT ĐỒNG BỘ — chủ trạm vẫn xem và lưu được khi board mất kết nối (docs/MOBILE-SETUP.md, "Khi board mất kết nối").
 *
 *   - Mỗi lần đọc được board, server giữ BẢN LƯU (trạng thái + thanh ghi từng thiết bị RS485). Board offline → webapp xem bản lưu.
 *   - Lưu / xoá khi board offline (hoặc không trả lời) → vào HÀNG CHỜ trong DB, không mất khi server khởi động lại.
 *   - Board trực tuyến lại → server tự gửi lần lượt, ghi kết quả (đã áp dụng / không áp dụng được) và đẩy thông báo cho người lưu.
 *   - Cấu hình trên board đã khác lúc người dùng lưu (kỹ thuật viên sửa tại chỗ…) → KHÔNG ghi đè, báo để làm lại.
 *
 * Chỉ cấu hình thiết bị. Lệnh ĐIỀU KHIỂN không bao giờ xếp hàng (bật bơm trễ vài giờ là nguy hiểm).
 */
const MAX_PENDING = 30;                 // mỗi gateway
const MAX_BODY = 12_000;
const EXPIRE_MS = 7 * 24 * 3600_000;    // quá 7 ngày chưa gửi được → bỏ, báo người dùng
const SHOW_DONE_MS = 24 * 3600_000;     // kết quả còn hiện trên webapp
const UNREACHABLE = new Set(['busy', 'clock_not_synced']);   // board chưa làm → giữ lại thử sau

export const QUEUED_MSG = 'Board đang mất kết nối — đã lưu, sẽ tự áp dụng khi board trực tuyến lại.';

export function initBoardQueueTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_cfg_ops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      body TEXT NOT NULL,
      target TEXT NOT NULL,
      label TEXT NOT NULL,
      base TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      message TEXT,
      created_at INTEGER NOT NULL,
      done_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_board_cfg_ops ON board_cfg_ops(site, device, status);
    CREATE TABLE IF NOT EXISTS board_cfg_snapshots (
      site TEXT NOT NULL,
      device TEXT NOT NULL,
      key TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      body TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (site, device, key)
    );
  `);
}

const parse = (s) => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
const reply = (status, body) => ({ status, body: JSON.stringify(body) });

/** Phần cấu hình (bỏ giá trị đo) của một thiết bị trong /api/m/state. */
const entryPrint = (d) => (d ? { Title: d.Title, Unit: d.Unit ?? null, Model: d.Model || '', Icon: d.Icon || '', Fields: (d.Fields || []).map(({ Value: _v, ...f }) => f) } : null);
const portPrint = (p) => (p ? { Baud: p.Baud, Parity: p.Parity, PollMs: p.PollMs } : null);
const regsPrint = (r) => (r?.Fields ? r.Fields.map((f) => [f.key, f.label, f.unit || '', Number(f.addr), Number(f.fc), f.type, Number(f.scale)]) : null);
const dioEntry = (state, kind, ch) => (state?.Devices || []).find((d) => d.Kind === 'dio' && d.Ch === (kind === 'do' ? ch : -ch));
const byChild = (state, child) => (state?.Devices || []).find((d) => d.Child === child);

/**
 * deps: db · rpc({site, device, userId, method, path, body}) → {status, body} · offline(site, device) · owns(userId, site, device) ·
 *       templates() → mẫu RS485 · notify(userId, site, device, {done, failed}) · audit(userId, chuỗi)
 */
export function createBoardQueue({ db, rpc, offline, owns, templates = () => [], notify = () => {}, audit = () => {}, now = () => Date.now(), warmDelayMs = 3000 }) {
  initBoardQueueTables(db);
  const busy = new Set();    // site/device đang gửi hàng chờ
  const warming = new Set(); // site/device đang chép thanh ghi vào bản lưu

  const snapRow = (site, device, key) => db.prepare('SELECT * FROM board_cfg_snapshots WHERE site = ? AND device = ? AND key = ?').get(site, device, key);
  /** Bản lưu của đúng người này (đổi chủ thì người mới không thấy bản lưu của chủ cũ). */
  const snap = (site, device, key, userId) => { const r = snapRow(site, device, key); return r && r.user_id === userId && r.body ? { data: parse(r.body), at: r.at } : null; };
  const save = (site, device, key, userId, data) => db.prepare(`INSERT INTO board_cfg_snapshots (site, device, key, user_id, body, at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(site, device, key) DO UPDATE SET user_id = excluded.user_id, body = excluded.body, at = excluded.at`).run(site, device, key, userId, data ? JSON.stringify(data) : null, now());

  const pendingOps = (site, device) => db.prepare("SELECT * FROM board_cfg_ops WHERE site = ? AND device = ? AND status = 'pending' ORDER BY id").all(site, device);
  const dropPending = (site, device, target) => db.prepare("DELETE FROM board_cfg_ops WHERE site = ? AND device = ? AND target = ? AND status = 'pending'").run(site, device, target);
  const finish = (op, status, message = '') => db.prepare('UPDATE board_cfg_ops SET status = ?, message = ?, done_at = ? WHERE id = ?').run(status, message.slice(0, 300), now(), op.id);

  function list(site, device, userId) {
    return db.prepare("SELECT * FROM board_cfg_ops WHERE site = ? AND device = ? AND user_id = ? AND (status = 'pending' OR done_at > ?) ORDER BY id").all(site, device, userId, now() - SHOW_DONE_MS)
      .map((o) => ({ id: o.id, status: o.status, label: o.label, message: o.message || '', target: o.target, at: o.created_at, doneAt: o.done_at }));
  }
  function cancel(site, device, userId, id) {
    return db.prepare('DELETE FROM board_cfg_ops WHERE id = ? AND site = ? AND device = ? AND user_id = ?').run(Number(id) || 0, site, device, userId).changes > 0;
  }

  /** Đích của một thao tác (lưu lần hai cùng đích thì thay lần trước). */
  function targetOf(path, b, state) {
    if (path === '/api/m/port') return 'port';
    if (path === '/api/m/dio') return `dio:${b.Kind}:${Number(b.Ch)}`;
    const d = path === '/api/m/remove' && byChild(state, b.Child);
    if (d?.Kind === 'dio' && d.Ch) return `dio:${d.Ch > 0 ? 'do' : 'di'}:${Math.abs(d.Ch)}`;
    return b.Child ? `dev:${b.Child}` : `add:${Number(b.Unit)}`;
  }
  function labelOf(path, b, state) {
    const old = byChild(state, b.Child)?.Title || b.Child;
    if (path === '/api/m/port') return `Cổng RS485 ${Number(b.Baud)} baud, đọc mỗi ${Number(b.PollMs) / 1000} giây`;
    if (path === '/api/m/dio') return `${String(b.Kind).toUpperCase()}${Number(b.Ch)} = "${b.Title || ''}"`;
    if (path === '/api/m/remove') return `Xoá "${old}"`;
    return `${b.Child ? 'Sửa' : 'Thêm'} thiết bị "${b.Title || old || 'RS485'}" (ID ${Number(b.Unit)})`;
  }
  /** Cấu hình của đích lúc người dùng bấm lưu; null = không biết (chưa có bản lưu) → không kiểm xung đột. */
  function baseOf(target, state, regs) {
    if (!state) return null;
    const [kind, a, b] = target.split(':');
    if (kind === 'port') return JSON.stringify({ e: portPrint(state.Port) });
    if (kind === 'dio') return JSON.stringify({ e: entryPrint(dioEntry(state, a, Number(b))) });
    if (kind === 'dev') return JSON.stringify({ e: entryPrint(byChild(state, a)), r: regsPrint(regs) });
    return null;
  }

  function enqueue({ site, device, userId, method, path, body }) {
    if (body.length > MAX_BODY) return reply(413, { Ok: false, Err: 'too_large', Msg: 'Cấu hình quá lớn.' });
    const b = parse(body); delete b.Rev;   // Rev của board không còn ý nghĩa khi gửi muộn — xung đột kiểm bằng nội dung (baseOf)
    const state = snap(site, device, 'state', userId)?.data;
    const target = targetOf(path, b, state);
    // đang sửa một đích đã chờ sẵn: giữ mốc so sánh của lần đầu (board vẫn đang ở cấu hình đó)
    const prev = db.prepare("SELECT * FROM board_cfg_ops WHERE site = ? AND device = ? AND target = ? AND status = 'pending'").get(site, device, target);
    if (!prev && pendingOps(site, device).length >= MAX_PENDING) return reply(409, { Ok: false, Err: 'queue_full', Msg: 'Quá nhiều thay đổi đang chờ — huỷ bớt rồi lưu lại.' });
    const base = prev ? prev.base : baseOf(target, state, b.Child ? snap(site, device, `regs:${b.Child}`, userId)?.data : null);
    dropPending(site, device, target);
    db.prepare('INSERT INTO board_cfg_ops (site, device, user_id, method, path, body, target, label, base, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(site, device, userId, method, path, JSON.stringify(b), target, labelOf(path, b, state).slice(0, 120), base, now());
    if (!snapRow(site, device, 'state')) save(site, device, 'state', userId, null);
    audit(userId, `xếp hàng ${method} ${path} ${site}/${device}`);
    return reply(200, { Ok: true, Queued: true, Msg: QUEUED_MSG });
  }

  /** Trả lời thay board khi không tới được board. */
  function offlineAnswer(req) {
    const { site, device, userId, method, path, body } = req;
    const key = `${method} ${path}`;
    if (key === 'GET /api/m/state') {
      const s = snap(site, device, 'state', userId);
      if (!s) save(site, device, 'state', userId, null);   // ghi nhớ: board trở lại thì chép bản lưu cho người này
      const st = s ? s.data : { Ok: true, Custom: true, Devices: [], NoCache: true };
      return reply(200, { ...st, Ok: true, Offline: true, CachedAt: s?.at || null, Queue: list(site, device, userId) });
    }
    if (key === 'POST /api/m/catalog') return reply(200, { Ok: true, Templates: templates() });
    if (key === 'POST /api/m/regs') {
      const child = String(parse(body).Child || '');
      const op = pendingOps(site, device).find((o) => o.target === `dev:${child}` && o.path === '/api/m/device' && o.user_id === userId);
      const w = op && parse(op.body);
      if (w?.Custom) return reply(200, { Ok: true, Child: child, Title: w.Title, Unit: w.Unit, Fields: w.Custom.fields });   // mở lại đúng bản đang chờ
      const s = snap(site, device, `regs:${child}`, userId);
      if (s) return reply(200, s.data);
      return reply(504, { Ok: false, Err: 'gateway_offline', Msg: 'Board đang mất kết nối và chưa có bản lưu thanh ghi của thiết bị này — chờ board trực tuyến rồi sửa.' });
    }
    if (key === 'POST /api/m/probe') return reply(504, { Ok: false, Err: 'gateway_offline', Msg: 'Board đang mất kết nối nên chưa đọc thử được.' });
    return enqueue(req);
  }

  /** Giữ bản lưu từ câu trả lời thật của board. */
  function remember({ site, device, userId, method, path, body }, res) {
    if (res.status !== 200) return null;
    const j = parse(res.body);
    if (j.Ok === false) return null;
    if (method === 'GET' && path === '/api/m/state') { save(site, device, 'state', userId, j); return j; }
    if (path === '/api/m/regs') { const child = parse(body).Child; if (child) save(site, device, `regs:${child}`, userId, j); }
    return null;
  }

  /** Chép sẵn thanh ghi của thiết bị RS485 (để còn sửa được khi board mất mạng) — chỉ khi chưa có hoặc thiết bị đã đổi. */
  async function warm(site, device, userId, state) {
    const k = `${site}/${device}`;
    if (!state?.Custom || warming.has(k)) return;
    warming.add(k);
    try {
      for (const d of (state.Devices || []).filter((x) => x.Kind === 'rs485')) {
        const old = snap(site, device, `regs:${d.Child}`, userId);
        const print = JSON.stringify(entryPrint(d));
        if (old && old.data.of === print) continue;
        const r = await rpc({ site, device, userId, method: 'POST', path: '/api/m/regs', body: JSON.stringify({ Child: d.Child }) });
        const j = parse(r.body);
        if (r.status !== 200 || j.Ok === false) break;
        save(site, device, `regs:${d.Child}`, userId, { ...j, of: print });
      }
    } finally { warming.delete(k); }
  }

  /** Một yêu cầu /api/m/* của chủ trạm. */
  async function handle(req) {
    const { site, device, userId, method, path, body } = req;
    if (offline(site, device)) return offlineAnswer(req);
    // lưu trực tiếp lúc board đang sống: thay đổi cũ còn chờ cho cùng đích không được gửi đè sau đó
    const isWrite = !['GET /api/m/state', 'POST /api/m/catalog', 'POST /api/m/regs', 'POST /api/m/probe'].includes(`${method} ${path}`);
    const target = isWrite ? targetOf(path, parse(body), snap(site, device, 'state', userId)?.data) : '';
    const res = await rpc(req);
    if (res.status === 504) return offlineAnswer(req);
    if (isWrite && parse(res.body).Ok !== false && res.status === 200) dropPending(site, device, target);
    const state = remember(req, res);
    if (!state) return res;
    setTimeout(() => { warm(site, device, userId, state).catch((e) => console.error('[boardQueue] warm', e.message)); }, warmDelayMs).unref?.();
    return reply(200, { ...state, Queue: list(site, device, userId) });
  }

  /** Thay đổi đã có trên board chưa (lần gửi trước tới nơi nhưng mất câu trả lời). */
  function satisfied(op, b, state, regs) {
    if (op.path === '/api/m/port') return b.Baud === state.Port?.Baud && b.Parity === state.Port?.Parity && b.PollMs === state.Port?.PollMs;
    const [kind, a, c] = op.target.split(':');
    if (op.path === '/api/m/remove') return kind === 'dio' ? !dioEntry(state, a, Number(c)) : !byChild(state, b.Child);
    if (kind === 'dio') { const d = dioEntry(state, a, Number(c)); return Boolean(d) && d.Title === b.Title; }
    const same = (d) => d.Title === b.Title && d.Unit === b.Unit;
    if (kind === 'add') return (state.Devices || []).some((d) => d.Kind === 'rs485' && same(d));
    const d = byChild(state, b.Child);
    return Boolean(d) && same(d) && (!b.Custom || JSON.stringify(regsPrint(regs)) === JSON.stringify(regsPrint(b.Custom)));
  }

  /** Gửi một thao tác đang chờ. Trả 'done' | 'failed' | 'later'. */
  async function applyOne(op) {
    const at = { site: op.site, device: op.device, userId: op.user_id };
    const send = (method, path, body) => rpc({ ...at, method, path, body: body ? JSON.stringify(body) : '' });
    const st = await send('GET', '/api/m/state');
    const state = parse(st.body);
    if (st.status !== 200 || state.Ok === false) return 'later';
    save(op.site, op.device, 'state', op.user_id, state);
    const b = parse(op.body);
    let regs = null;
    if (op.target.startsWith('dev:') && byChild(state, b.Child)?.Kind === 'rs485') {
      const r = await send('POST', '/api/m/regs', { Child: b.Child });
      if (r.status === 504 || r.status === 503) return 'later';
      if (r.status === 200) regs = parse(r.body);
    }
    if (satisfied(op, b, state, regs)) { finish(op, 'done'); return 'done'; }
    if (op.base) {
      const was = parse(op.base);
      const cur = parse(baseOf(op.target, state, regs));
      const changed = JSON.stringify(was.e) !== JSON.stringify(cur.e) || (was.r && cur.r && JSON.stringify(was.r) !== JSON.stringify(cur.r));
      if (changed) { finish(op, 'failed', 'Cấu hình trên board đã được sửa ở nơi khác sau khi bạn lưu — không ghi đè. Kiểm tra rồi sửa lại.'); return 'failed'; }
    }
    const r = await send(op.method, op.path, b);
    const j = parse(r.body);
    if (r.status === 504 || r.status === 503 || UNREACHABLE.has(j.Err)) return 'later';
    if (r.status === 200 && j.Ok !== false) { finish(op, 'done'); return 'done'; }
    finish(op, 'failed', String(j.Msg || j.Err || 'Board từ chối.'));
    return 'failed';
  }

  /** Board vừa trở lại (hoặc tới hạn thử lại): gửi hàng chờ, rồi làm mới bản lưu. */
  async function drain(site, device) {
    const k = `${site}/${device}`;
    if (busy.has(k) || offline(site, device)) return;
    busy.add(k);
    const sum = new Map();   // userId → {done, failed}
    const count = (uid, key) => { const s = sum.get(uid) || { done: 0, failed: 0 }; s[key] += 1; sum.set(uid, s); };
    try {
      for (const first of pendingOps(site, device)) {
        const op = db.prepare("SELECT * FROM board_cfg_ops WHERE id = ? AND status = 'pending'").get(first.id);   // có thể vừa bị huỷ / thay
        if (!op) continue;
        if (!owns(op.user_id, site, device)) { db.prepare('DELETE FROM board_cfg_ops WHERE id = ?').run(op.id); continue; }
        if (now() - op.created_at > EXPIRE_MS) { finish(op, 'failed', 'Quá 7 ngày board không trực tuyến — đã bỏ. Lưu lại nếu còn cần.'); count(op.user_id, 'failed'); continue; }
        const r = await applyOne(op);
        if (r === 'later') break;
        count(op.user_id, r);
        audit(op.user_id, `áp dụng sau ${op.method} ${op.path} ${site}/${device} → ${r}`);
      }
      // làm mới bản lưu cho người đã từng mở cài đặt (kể cả người mở lúc board đang mất mạng)
      const row = snapRow(site, device, 'state');
      if (row && owns(row.user_id, site, device)) {
        const st = await rpc({ site, device, userId: row.user_id, method: 'GET', path: '/api/m/state', body: '' });
        const state = remember({ site, device, userId: row.user_id, method: 'GET', path: '/api/m/state' }, st);
        if (state) await warm(site, device, row.user_id, state);
      }
    } finally {
      busy.delete(k);
      for (const [uid, s] of sum) notify(uid, site, device, s);
    }
  }

  /** Thử lại định kỳ: board "trực tuyến" mà lần trước không trả lời, hoặc server vừa khởi động lại. */
  async function tick() {
    for (const g of db.prepare("SELECT DISTINCT site, device FROM board_cfg_ops WHERE status = 'pending'").all()) await drain(g.site, g.device);
  }

  return { handle, drain, tick, list, cancel, warm };
}
