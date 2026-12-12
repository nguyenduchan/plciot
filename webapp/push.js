/* Cảnh báo trên CHÍNH máy đang dùng (Web Push) — BẬT MẶC ĐỊNH: đã cho phép thì tự đăng ký; chưa hỏi thì hỏi quyền MỘT lần khi người dùng
   bấm thanh tab dưới (trình duyệt bắt buộc có thao tác của người dùng). Cài đặt gateway → Cảnh báo chỉ hiện gì đó khi máy CHƯA nhận được
   (PushNotify.mount). Server không lưu số điện thoại/email. */
(() => {
  let box = null;   // chỗ đang hiện nút (vẽ lại cùng khung cảnh báo của gateway)
  const msg = (t) => { const el = box?.querySelector('[data-push-msg]'); if (el) el.textContent = t; };
  const session = () => { try { return JSON.parse(localStorage.getItem('session') || 'null'); } catch { return null; } };
  const tok = () => session()?.token || '';
  const api = async (path, opt = {}) => {
    const r = await fetch(path, { ...opt, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok()}`, ...(opt.headers || {}) } });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
  };
  const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  async function current() {
    if (!supported) return null;
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }
  async function refresh() {
    if (!box) return;
    const on = box.querySelector('[data-push-act="on"]');
    if (!supported) { on.hidden = true; msg('Máy này chưa nhận được thông báo đẩy. Trên iPhone: bấm Chia sẻ → Thêm vào Màn hình chính rồi mở từ biểu tượng.'); return; }
    if (Notification.permission === 'denied') { on.hidden = true; msg('Bạn đang chặn thông báo của trang này. Bật lại trong cài đặt trình duyệt.'); return; }
    on.hidden = Notification.permission === 'granted';   // đã cho phép thì tự đăng ký, không cần nút
    msg(on.hidden ? '' : 'Máy này chưa nhận thông báo.');
  }
  /** Đăng ký máy này nhận thông báo (đã có quyền). Gọi lại nhiều lần vô hại. */
  async function subscribe() {
    try {
      if (!tok() || (await current())) return;
      const k = await api('/api/push/key');
      if (!k.ok) return;
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(k.body.publicKey) });
      const r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
      if (!r.ok) { await sub.unsubscribe(); msg('Máy chủ từ chối đăng ký: ' + (r.body.error || r.status)); }
    } catch (e) { msg('Lỗi: ' + e.message); }
  }
  async function enable() {
    if ((await Notification.requestPermission()) === 'granted') await subscribe();
    refresh();
  }
  const ASKED = 'pushAsked';
  function askOnce(e) {
    if (!e.target.closest?.('#nav button') || !tok() || Notification.permission !== 'default') return;
    document.removeEventListener('click', askOnce, true);
    try { if (localStorage.getItem(ASKED)) return; localStorage.setItem(ASKED, '1'); } catch { return; }
    enable();
  }
  document.addEventListener('DOMContentLoaded', () => {
    if (!supported) return;
    if (Notification.permission === 'granted') subscribe();
    else document.addEventListener('click', askOnce, true);
  });
  /** Trong Cài đặt gateway → Cảnh báo: chỉ hiện khi máy này chưa nhận được thông báo. */
  function mount(el) {
    if (!el) return;
    box = el;
    el.innerHTML = '<p class="muted" data-push-msg></p><button type="button" class="primary" data-push-act="on" hidden>Bật thông báo trên máy này</button>';
    el.querySelector('[data-push-act="on"]').onclick = () => enable();
    refresh();
  }
  window.PushNotify = { mount };
})();
