# Caddy kèm plugin DNS Cloudflare: xin/gia hạn chứng chỉ bằng DNS-01 nên gia hạn được cả khi bản ghi
# đang ở chế độ Cloudflare và VPS đóng cổng 80/443 (docs/WEB-DIRECT.md).
FROM caddy:2-builder-alpine AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
