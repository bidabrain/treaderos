# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# TreaderOS 应用宿主镜像：只用 Node 自带模块，没有 npm 依赖。以 root 启动后由 docker-entrypoint.sh 改好数据目录的
# 属主，再降成 PUID:PGID 运行。
# TreaderOS app host image: Node built-ins only, no npm dependencies. It starts as root; docker-entrypoint.sh fixes
# the data directory's owner and then runs as PUID:PGID.
FROM node:22-slim
LABEL org.opencontainers.image.source="https://github.com/bidabrain/treaderos"

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8090 \
    PUID=1000 \
    PGID=1000

WORKDIR /app
COPY package.json ./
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
