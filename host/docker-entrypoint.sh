#!/bin/sh
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# 以 root 启动时：把数据目录里属主不对的文件改成 PUID:PGID，再降成这个用户运行宿主。
# PUID=0 就一直用 root；容器本来就以普通用户启动（compose 里写了 user:）时什么都不改。
# Started as root: give anything in the data directory not owned by PUID:PGID to that user, then run the host as
# that user. PUID=0 keeps root; a container already started as a regular user (user: in compose) changes nothing.
set -e

DATA_DIR="${DATA_DIR:-/data}"
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$PUID" != "0" ]; then
    find "$DATA_DIR" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown "$PUID:$PGID" {} +
    exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- node src/main.js
  fi
fi

exec node src/main.js
