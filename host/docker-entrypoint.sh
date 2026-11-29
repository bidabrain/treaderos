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

# 以普通用户启动（compose 里有 user:）又写不进数据目录：说清楚怎么改，而不是一屏 Node 报错。
# Started as a regular user (user: in compose) without write access to the data directory: say how to fix it
# instead of dumping a Node stack trace.
if ! touch "$DATA_DIR/.write-test" 2>/dev/null; then
  echo "TreaderOS host: cannot write to $DATA_DIR as uid $(id -u)." >&2
  echo "  Fix: remove the 'user:' line from docker-compose.yml so the container can fix ownership itself," >&2
  echo "  or run on the NAS: chown -R $(id -u):$(id -g) <your data folder>" >&2
  echo "  修复：删掉 docker-compose.yml 里的 user: 一行让容器自己改属主，或在 NAS 上执行 chown -R $(id -u):$(id -g) 数据文件夹" >&2
  exit 1
fi
rm -f "$DATA_DIR/.write-test"

exec node src/main.js
