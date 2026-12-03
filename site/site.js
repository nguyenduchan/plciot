'use strict';
/**
 * Thông tin liên hệ của trang giới thiệu: ĐIỀN VÀO ĐÂY. Để trống thì nút "Liên hệ" mở webapp (nhắn qua khung chat hỗ trợ).
 */
const CONTACT = { phone: '', zalo: '', email: '' };

document.addEventListener('DOMContentLoaded', () => {
  const box = document.getElementById('contact-list');
  const items = [];
  if (CONTACT.phone) items.push([`Gọi ${CONTACT.phone}`, `tel:${CONTACT.phone.replace(/\s/g, '')}`]);
  if (CONTACT.zalo) items.push(['Nhắn Zalo', `https://zalo.me/${CONTACT.zalo.replace(/\D/g, '')}`]);
  if (CONTACT.email) items.push(['Gửi email', `mailto:${CONTACT.email}`]);
  if (!box || !items.length) return;
  box.replaceChildren(...items.map(([text, href]) => Object.assign(document.createElement('a'), { className: 'btn', textContent: text, href })));
});
