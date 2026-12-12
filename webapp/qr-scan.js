'use strict';
/**
 * MỘT chỗ quét QR cho cả webapp (nút trên thanh trên cùng). Tự phân biệt mã:
 *   …/qr.html#c=<22>                  → đăng nhập máy tính (PcApprove: còn phải gõ 4 số)
 *   …/gateway-login.html#claim=<mã>   → thêm bộ điều khiển (board Waveshare mới) vào tài khoản
 *   …/gateway-login.html?code=<mã>    → duyệt đăng nhập cho gateway
 *   …/#join=<mã>                      → xin vào gateway được mời (AlertSettings.join; chủ còn phải đồng ý)
 * Chỉ lấy MÃ trong chuỗi quét được rồi mở trang của chính webapp — không bao giờ mở địa chỉ nằm trong mã. Mỗi trang đích vẫn hỏi xác nhận.
 * Nguồn: camera, ảnh đã lưu (QR board lưu trong máy), hoặc dán link.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);

  /** Chuỗi quét được → việc cần làm, hoặc null nếu không phải mã của hệ thống. */
  function classify(text) {
    const s = String(text || '').trim();
    let m = /\/gateway-login(?:\.html)?#claim=([A-Za-z0-9_-]{20,64})$/.exec(s);
    if (m) return { type: 'claim', id: m[1] };
    m = /\/gateway-login(?:\.html)?\?code=([0-9]{4}-?[0-9]{4})$/.exec(s);
    if (m) return { type: 'gwlogin', id: m[1] };
    m = /\/qr(?:\.html)?#c=([A-Za-z0-9_-]{22})$/.exec(s);
    if (m) return { type: 'pc', id: m[1] };
    m = /\/(?:index(?:\.html)?)?#join=([A-Za-z0-9_-]{22})$/.exec(s);
    if (m) return { type: 'join', id: m[1] };
    return null;
  }

  async function act(job) {
    close();
    await window.BackNav?.settle();   // back-nav gỡ mục lịch sử của khung quét xong mới chuyển trang, không thì history.back() huỷ mất
    if (job.type === 'pc') window.PcApprove?.open(job.id);
    else if (job.type === 'join') window.AlertSettings?.join(job.id);
    else if (job.type === 'claim') location.href = `gateway-login.html#claim=${job.id}`;
    else location.href = `gateway-login.html?code=${encodeURIComponent(job.id)}`;
  }

  let box = null; let stream = null; let timer = 0;
  function close() {
    clearTimeout(timer); timer = 0;
    stream?.getTracks().forEach((t) => t.stop()); stream = null;
    box?.remove(); box = null;
  }

  // ---------------------------------------------------------------- giải mã: BarcodeDetector của trình duyệt, không có thì jsQR (nạp khi cần)
  let detector; let jsqrLoading = null;
  async function nativeDetector() {
    if (detector !== undefined) return detector;
    detector = null;
    try {
      if (window.BarcodeDetector && (await window.BarcodeDetector.getSupportedFormats()).includes('qr_code')) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch { /* dùng jsQR */ }
    return detector;
  }
  function loadJsQr() {
    if (window.jsQR) return Promise.resolve();
    jsqrLoading ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = 'vendor/jsQR.js'; s.onload = ok; s.onerror = () => { jsqrLoading = null; s.remove(); no(new Error('jsqr')); };
      document.head.appendChild(s);
    });
    return jsqrLoading;
  }
  const canvas = document.createElement('canvas');
  async function decode(source, w, h) {
    const k = Math.min(1, 1200 / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * k)); canvas.height = Math.max(1, Math.round(h * k));
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.drawImage(source, 0, 0, canvas.width, canvas.height);
    const d = await nativeDetector();
    if (d) { try { const r = await d.detect(canvas); if (r.length) return r[0].rawValue; } catch { /* thử jsQR */ } }
    await loadJsQr();
    const img = g.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR(img.data, img.width, img.height)?.data || '';
  }

  // ---------------------------------------------------------------- giao diện
  const say = (t) => { const m = box && $('.qrd-msg', box); if (m) m.textContent = t || ''; };
  /** Đọc được chuỗi: mã của hệ thống thì làm ngay, không thì báo và quét tiếp. */
  function found(text) {
    if (!text) return false;
    const job = classify(text);
    if (!job) { say('Mã này không phải của hệ thống.'); return false; }
    act(job);
    return true;
  }

  async function camera() {
    const video = $('video', box);
    if (!navigator.mediaDevices?.getUserMedia) { video.hidden = true; say('Máy này không mở được camera. Chọn ảnh QR hoặc dán link bên dưới.'); return; }
    let s;
    try { s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); } catch {
      if (box) { video.hidden = true; say('Chưa được dùng camera. Cho phép camera rồi mở lại, hoặc chọn ảnh QR / dán link.'); }
      return;
    }
    if (!box) { s.getTracks().forEach((t) => t.stop()); return; }   // đã đóng trong lúc chờ cấp quyền
    stream = s; video.srcObject = s;
    await video.play().catch(() => {});
    const tick = async () => {
      if (!stream) return;
      let text = '';
      if (video.videoWidth) { try { text = await decode(video, video.videoWidth, video.videoHeight); } catch { say('Không tải được bộ đọc mã. Kiểm tra mạng rồi mở lại.'); } }
      if (stream && !found(text)) timer = setTimeout(tick, 250);
    };
    tick();
  }

  async function fromFile(file) {
    if (!file) return;
    say('Đang đọc ảnh…');
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; });
      const text = await decode(img, img.naturalWidth, img.naturalHeight);
      if (!text) say('Không thấy mã QR trong ảnh này.'); else found(text);
    } catch { say('Không đọc được ảnh này.'); } finally { URL.revokeObjectURL(url); }
  }

  function open() {
    close();
    box = document.createElement('div');
    box.className = 'qrd';
    box.innerHTML = `<style>
      .qrd{position:fixed;inset:0;z-index:190;background:#000c;display:flex;align-items:center;justify-content:center;padding:12px}
      .qrd .sheet{background:var(--card,#fff);color:var(--fg,#000);width:min(460px,100%);max-height:100%;overflow:auto;border-radius:22px;padding:18px}
      .qrd h3{margin:0 0 6px;font-size:20px}.qrd p{margin:6px 0;font-size:14px;color:var(--mut,#666);line-height:1.4}
      .qrd video{width:100%;aspect-ratio:1;object-fit:cover;background:#000;border-radius:16px;margin:8px 0}
      .qrd .qrd-msg{min-height:20px;font-weight:600}
      .qrd label.qrd-file{display:block;text-align:center;min-height:48px;line-height:48px;border-radius:14px;background:var(--fill,#f2f2f7);cursor:pointer;font-weight:600}
      .qrd input[type=file]{display:none}.qrd input[type=text]{width:100%;box-sizing:border-box;margin-top:8px}
      .qrd button{width:100%;min-height:46px;border-radius:14px;margin-top:8px}
    </style><div class="sheet" role="dialog" aria-modal="true" aria-label="Quét mã QR">
      <h3>Quét mã QR</h3><p>Đăng nhập máy tính, thêm bộ điều khiển mới, vào gateway được mời — đưa mã vào khung, ứng dụng tự nhận.</p>
      <video muted playsinline></video><p class="qrd-msg" role="status"></p>
      <label class="qrd-file">Chọn ảnh QR đã lưu<input type="file" accept="image/*"></label>
      <input type="text" placeholder="hoặc dán link vào đây" autocomplete="off" aria-label="Link chứa mã">
      <button type="button" data-x>Đóng</button></div>`;
    document.body.appendChild(box);
    $('[data-x]', box).onclick = close;
    box.addEventListener('click', (e) => { if (e.target === box) close(); });
    $('input[type=file]', box).onchange = (e) => fromFile(e.target.files[0]);
    $('input[type=text]', box).oninput = (e) => { if (e.target.value.trim()) found(e.target.value); else say(''); };
    camera();
  }

  document.addEventListener('visibilitychange', () => { if (document.hidden && stream) close(); });   // app xuống nền: tắt camera
  window.QrScan = { open, close, classify };
  document.addEventListener('DOMContentLoaded', () => { $('#qr-open')?.addEventListener('click', open); });
})();
