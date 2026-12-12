/* Giao diện theo GATEWAY: loại webapp do gateway quyết định (không theo user). Bundle của user chứa shell + giao diện của mọi
 * giải pháp mà các gateway của họ dùng (sol/<id>/…, bản khai solutions.json). devices.js phát 'plc-gw-active' khi người dùng chọn
 * tab gateway → ở đây gỡ giao diện cũ, nạp CSS/spec của giải pháp gateway đó và gắn engine (industry.js) chỉ với số liệu của gateway đó.
 * Gateway không có giải pháp (hoặc cơ bản) → bản shell cơ bản + tab Thiết bị của engine (spec { basic: true }), để đủ tab như giải pháp. */
window.PLCIOT_MULTI = true;   // báo cho engine: không tự chạy bản một giải pháp (CSP không cho script inline nên đặt cờ ở đây)
(function () {
  let manifest = null, loading = null;
  const loadManifest = () => manifest ? Promise.resolve(manifest)
    : (loading = loading || fetch('solutions.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
      .then((m) => { manifest = m && typeof m === 'object' ? m : {}; document.dispatchEvent(new Event('plc-sol-manifest')); return manifest; }));

  const loadJs = (src) => new Promise((res) => {
    const s = document.createElement('script');
    s.src = src; s.async = false; s.dataset.sol = '1';
    s.onload = () => res(true); s.onerror = () => res(false);
    document.body.appendChild(s);
  });
  const clearCss = () => document.querySelectorAll('link[data-sol]').forEach((l) => l.remove());
  const setCss = (list) => { clearCss(); for (const href of list || []) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; l.dataset.sol = '1'; document.head.appendChild(l); } };
  const themeMeta = () => document.querySelector('meta[name="theme-color"]');
  const baseTheme = themeMeta()?.content || '';

  /* Mỗi gateway có giải pháp đều có một engine: gateway đang chọn chạy đầy đủ (hiện giao diện), các gateway còn lại chạy NGẦM
   * (chỉ theo dõi số liệu/cảnh báo) để tổng cảnh báo chưa xem không bỏ sót gateway nào. */
  const specs = {}, inst = new Map();   // specs: id → spec đã nạp; inst: base → { id, full, h }
  let token = 0, queue = Promise.resolve();
  const dropAll = () => { for (const i of inst.values()) { try { i.h?.unmount(); } catch (e) { console.warn('sol unmount', e); } } inst.clear(); };
  const unmountOne = (base) => { const i = inst.get(base); if (i) { try { i.h?.unmount(); } catch (e) { console.warn('sol unmount', e); } inst.delete(base); } };
  let engineP = null;   // engine + CSS chung của mọi giải pháp: một bản ở shell, nạp lười khi có gateway dùng giải pháp
  const ensureEngine = () => engineP || (engineP = (async () => {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'industry.css?v=20261212fit'; document.head.appendChild(l);
    return window.IndustryEngine ? true : loadJs('industry-engine.js?v=20261212keep');
  })());
  const BASIC = '_basic';
  specs[BASIC] = { basic: true };
  async function ensureSpec(id, m, my) {
    if (id === BASIC) return ensureEngine();
    if (specs[id]) return true;
    if (!(await ensureEngine())) return false;
    for (const src of m.js || []) {
      await loadJs(src);
      if (my !== token) return false;
    }
    if (!window.INDUSTRY) return false;
    specs[id] = window.INDUSTRY;
    return true;
  }
  async function run(all, active, my) {
    if (my !== token) return;
    let man = await loadManifest();
    if (all.some((g) => g.solution && !man[g.solution])) { manifest = null; loading = null; man = await loadManifest(); }   // vừa đổi giao diện / lần trước tải hỏng: hỏi lại
    if (my !== token) return;
    const want = new Map();   // base → id
    const cur = active?.base || '';
    for (const g of all) {
      if (!g.base) continue;
      if (g.solution && man[g.solution]) want.set(g.base, g.solution);
      else if (g.base === cur) want.set(g.base, BASIC);   // cơ bản: không có cảnh báo riêng nên không cần chạy ngầm
    }
    if (!all.length) want.set('', BASIC);   // chưa có gateway: vẫn đủ tab
    const bindsOf = (base) => all.find((g) => g.base === base)?.binds || {};   // thiết bị gắn vào vị trí của giao diện mẫu
    const hiddenOf = (base) => all.find((g) => g.base === base)?.hidden || [];   // mục chủ gateway đã ẩn
    const lookOf = (base) => JSON.stringify(bindsOf(base));
    for (const base of [...inst.keys()]) if (want.get(base) !== inst.get(base).id || lookOf(base) !== inst.get(base).look) unmountOne(base);   // gateway mất / đổi giải pháp / đổi bảng gắn
    const am = active?.solution && man[active.solution] ? man[active.solution] : null;
    setCss(am?.css || []);
    const t = themeMeta(); if (t && baseTheme) t.content = (am && am.themeColor) || baseTheme;
    // gỡ engine đầy đủ cũ nếu không còn là gateway đang chọn, rồi dựng lại ở chế độ ngầm
    for (const [base, i] of [...inst]) if (i.full !== (base === cur)) unmountOne(base);
    for (const [base, id] of want) {
      const cur0 = inst.get(base);
      if (cur0) {   // chỉ đổi mục ẩn: cập nhật tại chỗ
        const hid = JSON.stringify(hiddenOf(base));
        if (cur0.hid !== hid) { cur0.hid = hid; cur0.h?.setHidden?.(hiddenOf(base)); }
      }
      if (inst.has(base)) continue;
      if (!(await ensureSpec(id, man[id], my))) { if (my !== token) return; continue; }
      if (my !== token || !window.IndustryEngine) return;
      const full = base === cur;
      inst.set(base, { id, full, look: lookOf(base), hid: JSON.stringify(hiddenOf(base)), h: window.IndustryEngine.mount(specs[id], { base, headless: !full, binds: bindsOf(base), hidden: hiddenOf(base) }) });
      document.dispatchEvent(new Event('plc-sol-spec'));
    }
  }

  document.addEventListener('plc-gw-active', (e) => {
    const my = ++token, all = e.detail?.all || [], active = e.detail?.gw || null;
    queue = queue.then(() => run(all, active, my)).catch((err) => console.warn('sol-multi', err));
  });
  // chưa có gateway nào thì không có 'plc-gw-active' → dựng bản cơ bản sau khi trang nạp xong
  window.addEventListener('load', () => { if (!token) queue = queue.then(() => run([], null, 0)).catch((err) => console.warn('sol-multi', err)); });
  window.SolMulti = { spec: (id) => specs[id] || null, title: (id) => (id && manifest?.[id]?.title) || '' };
  loadManifest();
})();
