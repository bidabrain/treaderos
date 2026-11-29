# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# TreaderOS 应用宿主镜像：宿主只提供通用能力，具体功能都在应用包里。npm 依赖：sharp（图片处理）、playwright-core
# （server.js 连浏览器）、noVNC（面板的远程画面）。系统包：Chromium、Xvfb、x11vnc、中日韩字体（浏览器和远程画面），
# python3 和 venv（应用的 Python 脚本，各自的虚拟环境）。以 root 启动后由 docker-entrypoint.sh 改好数据目录的属主，
# 再降成 PUID:PGID 运行。
# TreaderOS app host image: the host provides general abilities only and features live in app packages. npm: sharp
# (image processing), playwright-core (server.js reaches the browser) and noVNC (the panel's remote screen). System
# packages: Chromium, Xvfb, x11vnc and CJK fonts (browser and remote screen), python3 and venv (apps' Python scripts,
# each in its own environment). It starts as root; docker-entrypoint.sh fixes the data directory's owner and then runs
# as PUID:PGID.
FROM node:22-slim
LABEL org.opencontainers.image.source="https://github.com/bidabrain/treaderos"

ENV NODE_ENV=production \
    CHROMIUM_PATH=/usr/bin/chromium \
    DATA_DIR=/data \
    PORT=8090 \
    PUID=1000 \
    PGID=1000

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium xvfb x11vnc fonts-noto-cjk fonts-noto-color-emoji ca-certificates \
      python3 python3-venv python3-pip \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# 外网隧道用的 cloudflared，固定版本（和 Treader 小红书服务器一样），宿主在面板里开关。/ cloudflared for the outside
# tunnel, pinned (same as Treader's rednote server); the host switches it from the panel.
ARG CLOUDFLARED_VERSION=2026.10.7
ARG TARGETARCH=amd64
ADD https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${TARGETARCH} /usr/local/bin/cloudflared
RUN chmod 0755 /usr/local/bin/cloudflared && cloudflared --version

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY panel ./panel
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# setpriv 来自 util-linux，基础镜像里就有；这里确认一下。/ setpriv comes with util-linux in the base image; check it.
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh && setpriv --version && mkdir -p /data

EXPOSE 8090
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8090) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
