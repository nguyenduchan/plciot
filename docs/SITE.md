# Trang giới thiệu `site/` (dieukhientudong.net)

Trang tĩnh, phục vụ bởi `cloud/app/src/publicSite.js`; VPS gắn thư mục `site/` vào container nên chép file lên là thấy ngay.

- `index.html`, `du-an.html`, `bang-gia.html`, `huong-dan.html`; `giai-phap.html` + `gp-<mã>.html` (giải pháp, hình ở `img/` chụp từ giao diện thật với số liệu mẫu của spec); `kien-thuc.html` + `kt-<mã>.html`. Chép lên VPS dùng `scp -r`.
- Số điện thoại / Zalo / email: `CONTACT` trong `site/site.js`.
- Chủ dự án (08/12/2026): **chưa có bài hướng dẫn hoàn chỉnh thì chưa đăng**. Bản nháp ở `docs/site-nhap/`, chưa kiểm trên thiết bị thật.
- Đăng video YouTube sau này phải thêm `frame-src https://www.youtube-nocookie.com` vào CSP trong `publicSite.js` rồi `sync-vps.ps1 -Build`.
