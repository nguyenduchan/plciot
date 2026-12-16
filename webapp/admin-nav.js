'use strict';
/* Thanh điều hướng chung cho trang quản trị riêng: Khách hàng / Gateway / Hỗ trợ / Hệ thống / Tài khoản của tôi / Đăng xuất + giữ phiên khi ĐANG thao tác + tự đăng xuất khi bỏ máy. */
(function () {
  let s = null;
  try { s = JSON.parse(localStorage.getItem('session')); } catch {}
  const params = new URLSearchParams(location.search);
  const here = (location.pathname.split('/').pop() || 'admin.html') + (params.get('view') === 'gateways' ? '?view=gateways' : '');
  const framed = window.top !== window;   // trang nằm trong khung của thanh tab cha: không dựng thanh riêng
  const items = [['admin.html', 'Khách hàng'], ['admin.html?view=gateways', 'Gateway'], ['admin-incidents.html', 'Sự cố'], ['admin-chat.html', 'Hỗ trợ'], ['admin-system.html', 'Hệ thống'], ['admin-settings.html', 'Tài khoản của tôi']];
  // trang nhúng trong một tab (thẻ gateway, trang Hệ thống): bỏ tiêu đề, danh sách chọn và thẻ nhận diện trùng
  if (params.get('embed')) document.body.classList.add('embed');

  // Kiểu riêng của trang quản trị. Thanh dùng <div role="navigation"> chứ KHÔNG dùng <nav>: style.css của app có luật `nav{…}`
  // (thanh đáy trên điện thoại / cột bên cao 100vh trên máy tính) từng biến thanh này thành một khối cao hết màn hình, đẩy nội dung xuống dưới.
  const css = document.createElement('style');
  css.textContent = `
    .admin-bar{position:sticky;top:0;z-index:20;display:flex;gap:4px;flex-wrap:wrap;align-items:center;margin:0 0 16px;padding:6px 8px;border-radius:12px;background:var(--card,#fff);box-shadow:0 0 0 1px var(--line,#ddd),0 2px 8px rgba(0,0,0,.06)}
    .admin-title{font-weight:700;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut,#667);margin:2px 4px 6px}
    .admin-bar a{padding:8px 12px;border-radius:9px;text-decoration:none;font-weight:600;font-size:14px;color:var(--mut,#667);white-space:nowrap}
    .admin-bar a:hover{background:var(--bg,#f2f2f2);color:var(--fg,#111)}
    .admin-bar a.on{background:var(--accbg,#e6f4f1);color:var(--acc,#0f766e)}
    .admin-bar .ab-sp{flex:1}
    .admin-bar .ab-user{font-size:13px;color:var(--mut,#667);padding:0 4px;white-space:nowrap}
    .admin-bar .ab-idle{font-size:12px;color:var(--warn,#9a6100);padding:0 4px;white-space:nowrap}
    .admin-bar button{width:auto;flex:none;padding:8px 12px;font-size:13px;border-radius:9px}
    /* việc không hoàn tác được (xoá, thu hồi) phải khác hẳn nút thường */
    button.danger{color:var(--bad,#c4262e);border:1.5px solid var(--bad,#c4262e);background:transparent;font-weight:600}
    button.danger:hover{background:var(--bad,#c4262e);color:#fff}
    /* dải tab cuộn ngang: bỏ thanh cuộn thô của hệ điều hành */
    .tabs{scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
    /* mục thu gọn / mở rộng (mọi .panel có tiêu đề h2 đầu tiên) */
    .panel>h2:first-child.adm-cl{cursor:pointer;user-select:none;display:flex;align-items:center;gap:6px}
    .panel>h2:first-child.adm-cl::before{content:'▾';font-size:12px;color:var(--mut,#667);transition:transform .15s;flex:none}
    .panel.adm-closed>h2:first-child.adm-cl::before{transform:rotate(-90deg)}
    .panel.adm-closed>:not(h2:first-child){display:none!important}
    .panel.adm-closed>h2:first-child{margin-bottom:0}
    @media(max-width:640px){.admin-bar .ab-brand{display:none}.admin-bar a{padding:7px 9px;font-size:13px}}
    body.embed{padding:8px!important;margin:0;max-width:none!important}
    body.embed>h1,body.embed>.top,body.embed #lg-gws{display:none!important}
    body.embed .lg-wrap{grid-template-columns:minmax(0,1fr)!important}
    body.embed #bd-card .who,body.embed #lg-info .who{display:none}`;
  document.head.appendChild(css);

  const bar = framed ? null : document.createElement('div');
  if (bar) {
    bar.className = 'admin-bar';
    bar.setAttribute('role', 'navigation');
    bar.setAttribute('aria-label', 'Quản trị');
    bar.innerHTML = ''
      + items.map(([h, t]) => `<a href="${h}"${h === here ? ' class="on" aria-current="page"' : ''}>${t}</a>`).join('')
      + '<span class="ab-sp"></span>'
      + '<button type="button" id="admin-fold" title="Thu gọn / mở rộng tất cả mục">⊟ Thu gọn</button>'
      + '<span class="ab-idle" id="admin-idle" hidden></span>'
      + `<span class="ab-user">${s?.username ? s.username.replace(/[<>&"]/g, '') : ''}</span>`
      + '<button type="button" id="admin-logout">Đăng xuất</button>';
    const ttl = document.createElement('div'); ttl.className = 'admin-title'; ttl.textContent = 'Quản trị PLC';
    document.body.insertBefore(bar, document.body.firstChild); bar.before(ttl);
  }

  // ---- thu gọn / mở rộng các mục để nhìn bao quát; nhớ trạng thái theo trang + tên mục
  const titleOf = (h) => h.textContent.replace(/\s*\(\d+\)\s*/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const ckey = (h) => `admc:${here}:${titleOf(h)}`;
  const panels = () => [...document.querySelectorAll('.panel')].filter((p) => p.firstElementChild?.tagName === 'H2');
  function enhance() {
    for (const p of panels()) {
      const h = p.firstElementChild; if (h.classList.contains('adm-cl')) continue;
      h.classList.add('adm-cl'); h.setAttribute('role', 'button'); h.tabIndex = 0;
      let saved = null; try { saved = localStorage.getItem(ckey(h)); } catch {}
      const closed = saved === null ? p.dataset.closed === '1' : saved === '1';
      p.classList.toggle('adm-closed', closed); h.setAttribute('aria-expanded', String(!closed));
    }
  }
  function fold(p, closed) {
    const h = p.firstElementChild; p.classList.toggle('adm-closed', closed); h.setAttribute('aria-expanded', String(!closed));
    try { localStorage.setItem(ckey(h), closed ? '1' : '0'); } catch {}
  }
  const hit = (e) => { const h = e.target.closest?.('.panel>h2:first-child.adm-cl'); return h && !e.target.closest('a,button,input,select,textarea') ? h.parentElement : null; };
  document.addEventListener('click', (e) => { const p = hit(e); if (p) fold(p, !p.classList.contains('adm-closed')); });
  document.addEventListener('keydown', (e) => { if (e.key !== 'Enter' && e.key !== ' ') return; const p = hit(e); if (p) { e.preventDefault(); fold(p, !p.classList.contains('adm-closed')); } });
  const foldAll = () => { const ps = panels(); const anyOpen = ps.some((p) => !p.classList.contains('adm-closed')); ps.forEach((p) => fold(p, anyOpen)); return anyOpen ? '⊞ Mở rộng' : '⊟ Thu gọn'; };
  window.__admFold = foldAll;
  const frames = {};
  const activeFrame = () => Object.values(frames).find((f) => !f.hidden) || null;
  document.getElementById('admin-fold')?.addEventListener('click', (e) => {
    const fr = activeFrame();
    e.target.textContent = fr?.contentWindow?.__admFold ? fr.contentWindow.__admFold() : foldAll();
  });
  let mo = null; const later = () => { clearTimeout(mo); mo = setTimeout(enhance, 150); };
  new MutationObserver(later).observe(document.body, { childList: true, subtree: true });
  enhance();

  // ---- bấm mục trên thanh: chỉ đổi nội dung (khung nhúng, giữ trạng thái từng trang), không tải lại / không mở cửa sổ khác
  if (bar) {
    const holder = document.createElement('div'); holder.className = 'adm-frames'; holder.hidden = true;
    bar.after(holder);
    const st = document.createElement('style');
    st.textContent = 'body.adm-fv>:not(.admin-bar):not(.admin-title):not(.adm-frames):not(script):not(style){display:none!important}.adm-frames iframe{width:100%;height:calc(100vh - 80px);border:0;background:transparent;display:block}.adm-frames iframe[hidden]{display:none}';
    document.head.appendChild(st);
    // địa chỉ của trang cha = link của màn đang xem: #<mục> kèm tham số mà trang trong khung đang dùng (vd. #admin?view=gateways&gw=site/device&tab=net)
    const keyOf = (h) => h.replace('.html', '');
    let cur = here;
    const mirror = () => {
      let tail = '';
      if (cur !== here) {
        const key = keyOf(cur);
        try {
          const l = frames[cur].contentWindow.location;
          const full = keyOf(l.pathname.split('/').pop() + l.search + l.hash);
          if (full.startsWith(key)) tail = full.slice(key.length);
        } catch { /* khung chưa nạp */ }
        if (!tail && frames[cur].contentWindow?.location.href === 'about:blank') return;   // chưa nạp xong: giữ địa chỉ đang có
        try { history.replaceState(null, '', `${location.pathname}${location.search}#${key}${tail}`); } catch {}
      } else if (location.hash) { try { history.replaceState(null, '', location.pathname + location.search); } catch {} }
    };
    const show = (h) => {
      cur = h;
      const other = h !== here;
      document.body.classList.toggle('adm-fv', other); holder.hidden = !other;
      for (const [k, f] of Object.entries(frames)) f.hidden = k !== h;
      if (other && !frames[h]) {
        const f = document.createElement('iframe'); f.src = h; f.title = h; holder.appendChild(f); frames[h] = f;
      }
      for (const a of bar.querySelectorAll('a[href]')) {
        const on = a.getAttribute('href') === h; a.classList.toggle('on', on);
        if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      }
      const fb = document.getElementById('admin-fold'); if (fb) fb.textContent = '⊟ Thu gọn';
      mirror();
    };
    bar.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]'); if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
      e.preventDefault(); show(a.getAttribute('href'));
    });
    // chuyển sang một mục và mở đúng địa chỉ trong đó (vd. từ thẻ khách hàng sang đúng gateway)
    window.__admGo = (item, url) => {
      if (item === here) { location.href = url; return; }
      cur = item;
      if (!frames[item]) { const f = document.createElement('iframe'); f.title = item; holder.appendChild(f); frames[item] = f; }
      frames[item].src = url; show(item);
    };
    const follow = () => {
      const hash = location.hash.slice(1);
      const want = items.filter(([h]) => hash === keyOf(h) || [...'?&#'].some((c) => hash.startsWith(keyOf(h) + c)))
        .sort((a, b) => b[0].length - a[0].length)[0];
      if (!want) return;
      const rest = hash.slice(keyOf(want[0]).length);
      if (!rest) show(want[0]);
      else window.__admGo(want[0], want[0] + (rest[0] === '#' ? rest : (want[0].includes('?') ? '&' : '?') + rest.slice(1)));
    };
    follow();
    window.addEventListener('hashchange', follow);
    setInterval(mirror, 700);
  }
  if (framed) window.__admGo = (item, url) => window.parent.__admGo?.(item, url);
  window.__admTouch = () => { lastActive = Date.now(); };
  let lastActive = Date.now();

  const auth = () => ({ Authorization: `Bearer ${s?.token || ''}` });
  async function logout(why) {
    try { await fetch('/api/logout', { method: 'POST', headers: auth() }); } catch {}
    try { localStorage.removeItem('session'); localStorage.removeItem('ctl'); } catch {}
    location.replace(`admin-login.html${why ? `?why=${why}` : ''}`);
  }
  document.getElementById('admin-logout')?.addEventListener('click', () => logout(''));

  // Số tin chưa đọc trên mục "Hỗ trợ"
  const chatLink = bar?.querySelector('a[href="admin-chat.html"]');
  const unread = () => fetch('/api/admin/support/threads', { headers: auth() }).then((r) => (r.ok ? r.json() : null)).then((j) => {
    if (j && chatLink) chatLink.textContent = j.unread ? `Hỗ trợ (${j.unread})` : 'Hỗ trợ';
  }).catch(() => {});
  if (s?.token && !framed) { unread(); setInterval(unread, 30000); }

  // Số sự cố đang mở trên mục "Sự cố" (đỏ khi có nguy kịch hoặc gateway mất kết nối)
  const incLink = bar?.querySelector('a[href="admin-incidents.html"]');
  const incidents = () => fetch('/api/admin/health-incidents/count', { headers: auth() }).then((r) => (r.ok ? r.json() : null)).then((j) => {
    if (!j || !incLink) return;
    incLink.textContent = j.total ? `Sự cố (${j.total})` : 'Sự cố';
    incLink.style.color = j.crit ? 'var(--bad,#c4262e)' : '';
  }).catch(() => {});
  if (s?.token && !framed) { incidents(); setInterval(incidents, 30000); }

  // Phiên quản trị (DB + cấp gói): chỉ gia hạn khi người quản trị ĐANG thao tác. Bỏ máy IDLE_MS → tự đăng xuất, có cảnh báo trước 1 phút.
  // Trước đây trang ping 60 giây/lần vô điều kiện nên một tab bỏ quên giữ phiên sống mãi.
  // Chế độ test tự động: localStorage 'adm.noIdle' = '1' (đặt tay trên máy quản trị) tắt tự đăng xuất khi nhàn rỗi; phiên vẫn hết hạn theo ADMIN_SESSION_HOURS ở server.
  const NO_IDLE = (() => { try { return localStorage.getItem('adm.noIdle') === '1'; } catch { return false; } })();
  const IDLE_MS = NO_IDLE ? Infinity : 15 * 60_000;
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'scroll', 'touchstart']) {
    document.addEventListener(ev, () => { lastActive = Date.now(); try { if (framed) window.top.__admTouch?.(); } catch {} }, { passive: true, capture: true });
  }
  if (s?.token && !framed) {
    setInterval(() => {
      const idle = Date.now() - lastActive;
      const note = document.getElementById('admin-idle');
      if (idle >= IDLE_MS) return logout('idle');
      if (note) {
        const left = Math.ceil((IDLE_MS - idle) / 1000);
        note.hidden = left > 60;
        if (left <= 60) note.textContent = `Tự đăng xuất sau ${left} giây`;
      }
    }, 1000);
    setInterval(() => {
      if (NO_IDLE || Date.now() - lastActive < 60_000) fetch('/api/login/activity', { method: 'POST', headers: auth() }).catch(() => {});
    }, 60000);
  }
})();
