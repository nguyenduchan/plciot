# Trang giới thiệu `site/` (dieukhientudong.net)

Trang tĩnh, phục vụ bởi `cloud/app/src/publicSite.js`; VPS gắn thư mục `site/` vào container nên chép file lên là thấy ngay.

- `index.html`, `du-an.html`, `bang-gia.html`, `huong-dan.html`; `giai-phap.html` + `gp-<mã>.html` (giải pháp, hình ở `img/` chụp từ giao diện thật với số liệu mẫu của spec); `kien-thuc.html` + `kt-<mã>.html`. Chép lên VPS dùng `scp -r`.
- Bài hướng dẫn từng bước: `hd-{tai-khoan,giam-sat,cai-dat,board,android}.html`, hình ở `img/hd/` chụp từ webapp (máy chủ tạm, số liệu mẫu) và từ trang `/m` trong `gateway-mcu/src/mobile_page.h` (board giả lập). Giao diện đổi thì chụp lại. `hd-android.html` chưa có hình màn native của app.
- Ô tìm bài: `site/site.js` tự đọc các trang mục lục (`HUBS`) và trang được liên kết từ đó; bài mới chỉ cần có liên kết từ một mục lục là tìm được.
- Số điện thoại / Zalo / email: `CONTACT` trong `site/site.js`.
- Chủ dự án (08/12/2026): **chưa có bài hướng dẫn hoàn chỉnh thì chưa đăng**. Bản nháp ở `docs/site-nhap/`, chưa kiểm trên thiết bị thật.
- Đăng video YouTube sau này phải thêm `frame-src https://www.youtube-nocookie.com` vào CSP trong `publicSite.js` rồi `sync-vps.ps1 -Build`.
