# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# TreaderOS 应用宿主镜像：只用 Node 自带模块，没有 npm 依赖。/ TreaderOS app host image: Node built-ins only, no npm
# dependencies.
FROM node:22-slim
LABEL org.opencontainers.image.source="https://github.com/bidabrain/treaderos"

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8090

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY panel ./panel

RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 8090
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8090) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/main.js"]
