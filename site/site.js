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

/**
 * Ô tìm bài viết. Không có danh sách viết tay: lúc người xem bắt đầu tìm mới đọc các trang mục lục, theo liên kết *.html trong đó
 * rồi đọc chữ của từng trang, nên bài mới thêm vào mục lục là tìm được ngay. Gõ không dấu cũng ra; gõ có dấu thì so đúng dấu.
 * Chỉ khớp từ đầu một từ ("tom" không khớp "aptomat").
 */
const HUBS = ['index.html', 'huong-dan.html', 'kien-thuc.html', 'giai-phap.html', 'du-an.html', 'bang-gia.html'];
/** Chữ thường, các từ cách nhau một dấu cách, có dấu cách đầu: tìm " " + từ = khớp từ đầu một từ. */
const words = (s) => ` ${s.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')}`;
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\u0111/g, 'd');

async function readPage(name) {
  const r = await fetch(name);
  if (!r.ok) return null;
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  const links = [...doc.querySelectorAll('a[href]')].map((a) => a.getAttribute('href').split('#')[0]).filter((h) => /^[\w-]+\.html$/.test(h));
  doc.querySelectorAll('.top, footer, #lien-he, script, .muc, .crumb, .next').forEach((e) => e.remove());
  doc.querySelectorAll('h1, h2, h3, p, li, summary, td, th, figcaption, a').forEach((e) => e.append(' '));
  const title = (doc.querySelector('h1')?.textContent || doc.title).trim();
  const text = doc.body.textContent.replace(/\s+/g, ' ').trim();
  return { name, title, text, links, desc: doc.querySelector('meta[name="description"]')?.content || '', t: words(title), x: words(text) };
}

async function readSite() {
  const hubs = (await Promise.all(HUBS.map((n) => readPage(n).catch(() => null)))).filter(Boolean);
  const more = [...new Set(hubs.flatMap((p) => p.links))].filter((n) => !HUBS.includes(n));
  const rest = (await Promise.all(more.map((n) => readPage(n).catch(() => null)))).filter(Boolean);
  return [...rest, ...hubs.filter((p) => p.name !== 'index.html')];
}

function search(pages, query) {
  const typed = words(query);
  const fold = plain(typed) === typed ? plain : (x) => x;
  const list = typed.trim().split(' ').filter(Boolean).map((w) => ` ${fold(w)}`);
  if (!list.length) return [];
  const phrase = fold(typed);
  return pages
    .map((p) => ({ p, t: fold(p.t), x: fold(p.x) }))
    .filter(({ t, x }) => list.every((w) => t.includes(w) || x.includes(w)))
    .map(({ p, t, x }) => ({ p, score: (t.includes(phrase) ? 100 : 0) + list.filter((w) => t.includes(w)).length * 10 + (x.includes(phrase) ? 5 : 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((r) => r.p);
}

document.addEventListener('DOMContentLoaded', () => {
  const top = document.querySelector('.top');
  if (!top) return;
  const wrap = Object.assign(document.createElement('div'), { className: 'tim in' });
  const input = Object.assign(document.createElement('input'), { type: 'search', placeholder: 'Tìm bài viết, hướng dẫn…', autocomplete: 'off' });
  input.setAttribute('aria-label', 'Tìm bài viết');
  const out = Object.assign(document.createElement('div'), { className: 'tim-kq' });
  out.setAttribute('aria-live', 'polite');
  wrap.append(input, out);
  top.after(wrap);

  let pages = null;
  const load = () => (pages ||= readSite());
  const show = async () => {
    const q = input.value.trim();
    if (q.length < 2) { out.replaceChildren(); return; }
    const found = search(await load(), q);
    if (q !== input.value.trim()) return;
    if (!found.length) { out.replaceChildren(Object.assign(document.createElement('p'), { className: 'note center', textContent: 'Không tìm thấy bài nào.' })); return; }
    out.replaceChildren(...found.map((p) => {
      const a = Object.assign(document.createElement('a'), { href: p.name });
      a.append(Object.assign(document.createElement('b'), { textContent: p.title }), Object.assign(document.createElement('span'), { textContent: p.desc }));
      return a;
    }));
  };
  input.addEventListener('focus', load, { once: true });
  input.addEventListener('input', show);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { input.value = ''; out.replaceChildren(); }
    if (e.key === 'Enter') out.querySelector('a')?.click();
  });
});
