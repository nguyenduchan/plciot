'use strict';
/* Cài đặt → Thông tin tài khoản → "Họ tên & địa chỉ" (tuỳ chọn; server: cloud/app/src/userContact.js). */
(function () {
  const $ = (s) => document.querySelector(s);
  const name = $('#ct-name'); const address = $('#ct-address'); const save = $('#ct-save');
  if (!name || !address || !save) return;
  const say = (t) => { $('#ct-msg').textContent = t; };
  const fill = (c) => { name.value = c.fullName || ''; address.value = c.address || ''; };
  let loaded = false;   // chưa đọc được giá trị cũ thì không cho lưu (tránh ghi đè bằng ô trống)

  async function load() {
    if (loaded || !window.Security) return;
    save.disabled = true;
    try {
      const r = await window.Security.api('GET', '/api/account/contact');
      if (r.ok) { fill(r.body); loaded = true; save.disabled = false; say(''); }
    } catch { say('Chưa đọc được dữ liệu, đóng mở lại mục này.'); }
  }
  $('#ct-sec').addEventListener('toggle', (e) => { if (e.target.open) load(); });
  save.addEventListener('click', async () => {
    save.disabled = true; say('Đang lưu…');
    try {
      const r = await window.Security.api('PUT', '/api/account/contact', { fullName: name.value, address: address.value });
      if (r.ok) { fill(r.body); say('Đã lưu.'); } else say('Không lưu được, thử lại.');
    } catch { say('Không kết nối được máy chủ.'); }
    save.disabled = false;
  });
}());
