# Build context = THƯ MỤC GỐC repo (docker-compose.yml: context ".."), vì app dùng gói dùng chung packages/security.
# Hai tầng: "build" có trình biên dịch (python3/make/g++ cho module native) — image chạy thật KHÔNG mang theo
# trình biên dịch, npm, curl (giảm bề mặt tấn công + CVE; Trivy quét image này ở cổng phát hành: quality/scan-web-vps.sh).
# Phiên bản công cụ cố định ở đây (đổi → chạy lại cổng phát hành).
ARG NODE_IMAGE=node:20-bookworm-slim
ARG DOCKER_CLI_VERSION=29.10.1

FROM ${NODE_IMAGE} AS build
ARG DOCKER_CLI_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
# docker CLI (app dùng để HUP broker) — bản tĩnh, mới. KHÔNG kèm docker compose: deploy-từ-web (DEPLOY_ENABLED) đang tắt,
# compose kéo theo hàng chục CVE Go; bật lại deploy thì deploySync báo lỗi rõ ràng và hướng dẫn SSH.
RUN curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_CLI_VERSION}.tgz" | tar -xz -C /tmp \
  && mkdir -p /out && mv /tmp/docker/docker /out/docker && chmod +x /out/docker
# Bố cục giống repo (/src/cloud/app + /src/packages/security) — package-lock ghi "file:../../packages/security".
COPY packages/security /src/packages/security
RUN cd /src/packages/security && npm ci --omit=dev --no-audit --no-fund
WORKDIR /src/cloud/app
# npm ci theo package-lock.json — đúng bản thư viện Trivy đã quét (không tự nâng khi build)
COPY cloud/app/package.json cloud/app/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund   && ln -sfn /packages/security node_modules/@plciot/security
# Trình chạy testcase script logic: cùng máy ảo Berry + lớp giới hạn với firmware board (packages/script-engine)
COPY packages/script-engine /src/packages/script-engine
RUN cd /src/packages/script-engine && gcc -std=gnu99 -O2 -w -Isrc src/*.c runner/main.c -lm -o /out/plc-script-test

FROM ${NODE_IMAGE}
# mosquitto: lệnh mosquitto_passwd; git: deploySync. Vá bảo mật Debian mới nhất lúc build.
RUN apt-get update && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends mosquitto git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /out/docker /usr/local/bin/docker
COPY --from=build /out/plc-script-test /usr/local/bin/plc-script-test
COPY --from=build /src/packages/security /packages/security
WORKDIR /app
COPY --from=build /src/cloud/app/node_modules ./node_modules
COPY cloud/app/package.json ./
COPY cloud/app/src ./src
COPY cloud/app/scripts ./scripts
# Cấu hình gói mặc định (plans.json); bản chạy thật nằm ở /app/data/plans.json (volume), nếu có thì được ưu tiên
COPY cloud/app/config ./config

ENV PORT=3080
ENV DATA_DIR=/app/data
ENV SHELL_DIR=/app/shell
ENV WEBAPP_SRC=/app/shell

EXPOSE 3080
CMD ["node", "src/server.js"]
