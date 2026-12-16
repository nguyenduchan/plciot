/* GENERATED từ packages/security/client/device-proof.js bằng "npm run sync-client". KHÔNG sửa ở đây. */
'use strict';
(function () {
  const OPEN_TIMEOUT_MS = 4000;
  let pendingKey;
  const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function deviceKey() {
    if (pendingKey) return pendingKey;
    pendingKey = new Promise((resolve, reject) => {
      // Safari (app trên Màn hình chính) đôi khi treo IndexedDB khi mở lại: không báo thành công cũng không báo lỗi. Không giới hạn thời gian
      // thì MỌI lệnh gọi API chờ khoá thiết bị sẽ treo theo — lệnh điều khiển không bao giờ rời điện thoại. Hết hạn: báo lỗi, lần sau thử lại.
      const hang = setTimeout(() => reject(new Error('device_storage_unavailable')), OPEN_TIMEOUT_MS);
      const opened = () => clearTimeout(hang);
      if (!window.isSecureContext || !crypto.subtle || !window.indexedDB) { reject(new Error('secure_context_required')); return; }
      const request = indexedDB.open('security-device', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('keys');
      request.onerror = () => { opened(); reject(new Error('device_storage_unavailable')); };
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction('keys').objectStore('keys').get('current');
        read.onerror = () => { opened(); db.close(); reject(new Error('device_storage_unavailable')); };
        read.onsuccess = async () => {
          opened();   // đã đọc được: phần tạo khoá mới (nếu có) không bị giới hạn này cắt ngang
          if (read.result) { db.close(); try { localStorage.setItem('devId', JSON.stringify(read.result.id)); } catch {} resolve(read.result); return; }
          try {
            let id;
            try { id = localStorage.getItem('devId') && JSON.parse(localStorage.getItem('devId')); } catch {}
            id ||= crypto.randomUUID();
            const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
            const record = { id, privateKey: keys.privateKey, publicKey: await crypto.subtle.exportKey('jwk', keys.publicKey) };
            const transaction = db.transaction('keys', 'readwrite');
            let selected = record;
            const store = transaction.objectStore('keys');
            const existing = store.get('current');
            existing.onsuccess = () => { if (existing.result) selected = existing.result; else store.put(record, 'current'); };
            transaction.oncomplete = () => { db.close(); try { localStorage.setItem('devId', JSON.stringify(selected.id)); } catch {} resolve(selected); };
            transaction.onerror = () => { db.close(); reject(new Error('device_storage_unavailable')); };
          } catch { db.close(); reject(new Error('device_storage_unavailable')); }
        };
      };
    }).catch((error) => { pendingKey = null; throw error; });
    return pendingKey;
  }
  async function proof(subject, action) {
    const key = await deviceKey();
    const deviceProof = { timestamp: Date.now(), nonce: encode(crypto.getRandomValues(new Uint8Array(24))) };
    const message = new TextEncoder().encode(JSON.stringify([String(subject), key.id, action, deviceProof.timestamp, deviceProof.nonce]));
    deviceProof.signature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, message));
    const publicKey = { kty: 'EC', crv: 'P-256', x: key.publicKey.x, y: key.publicKey.y };
    return { deviceId: key.id, publicKey, deviceProof };
  }
  /** Chờ khoá thiết bị sẵn sàng. Mã thiết bị thật nằm trong IndexedDB; localStorage.devId chỉ được đồng bộ theo nó khi khoá được đọc,
   *  nên mọi request cần mã thiết bị phải chờ hàm này (nếu không, máy từng có khoá cũ sẽ gửi mã lệch → login_step_up_required). */
  const ready = () => deviceKey().then((key) => key.id);
  window.SecurityDevice = { proof, ready };
  ready().catch(() => {});
})();