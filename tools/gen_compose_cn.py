#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""从 host/docker-compose.yml 生成国内版 host/docker-compose.cn.yml：只把镜像地址换成国内能拉的公共镜像站，其余一字不改。
改官方 compose 后重新运行；CI 用 --check 确认两份同步。

Generate host/docker-compose.cn.yml from host/docker-compose.yml for users in mainland China: only image addresses
change, to public mirrors that pull well there; everything else stays byte for byte. Rerun after changing the official
compose; CI uses --check to make sure the two are in sync.

  python tools/gen_compose_cn.py           # 重新生成 / regenerate
  python tools/gen_compose_cn.py --check   # 只检查 / check only
"""
import os
import re
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
SRC = os.path.join(ROOT, "host", "docker-compose.yml")
OUT = os.path.join(ROOT, "host", "docker-compose.cn.yml")

# 镜像站（2026-12 国内实测）：ghcr.io 走南京大学开源镜像站（它限制境外下载，在国外测不通是正常的）；Docker Hub
# （地址里没有仓库域名的）走 dockerproxy.cool（拉下来的镜像和 Docker Hub 官方的指纹一致）。DaoCloud 和
# docker.1ms.run 都有白名单，个人项目的镜像拉不了，不用。都是第三方公益服务。
# Mirrors (tested in mainland China, 2026-12): ghcr.io goes through the Nanjing University mirror (it restricts
# downloads from abroad, so failing outside China is expected); Docker Hub (addresses without a registry host) through
# dockerproxy.cool (pulled images match Docker Hub's digests). DaoCloud and docker.1ms.run allow only listed images and
# cannot pull personal projects, so they are not used. Both are third-party public services.
GHCR = "ghcr.nju.edu.cn"
DOCKER_HUB = "dockerproxy.cool"

HEADER = """# 国内版：由 tools/gen_compose_cn.py 从 docker-compose.yml 生成，勿手改。和官方版只差镜像地址：
# 宿主走 {ghcr}（南京大学开源镜像站，代理 ghcr.io），番茄下载器走 {hub}（代理 Docker Hub）。
# 都是第三方公益镜像，偶尔可能限速或打不开；拉不动时给 Docker 配上代理，再改用官方版。
# 用法：存成 docker-compose.yml，其余步骤和官方版一样。
# Mainland China edition: generated from docker-compose.yml by tools/gen_compose_cn.py; do not edit. It differs from
# the official file only in image addresses: the host through {ghcr} (Nanjing University's mirror of ghcr.io) and
# the Tomato downloader through {hub} (a Docker Hub mirror). Both are third-party public mirrors and may be slow or
# down at times; if a pull stalls, set up a proxy for Docker and use the official file. Save it as
# docker-compose.yml; every other step is the same.
""".format(ghcr=GHCR, hub=DOCKER_HUB)


def mirror(image):
    if image.startswith("ghcr.io/"):
        return GHCR + image[len("ghcr.io"):]
    first = image.split("/", 1)[0]
    # 第一段带点或冒号是仓库域名；没有的是 Docker Hub。/ A first part with a dot or colon is a registry host; without
    # one it is Docker Hub.
    if "/" in image and ("." in first or ":" in first or first == "localhost"):
        return image
    return DOCKER_HUB + "/" + (image if "/" in image else "library/" + image)


def generate():
    src = open(SRC, encoding="utf-8").read()
    body = re.sub(r"(?m)^(\s*image:\s*)(\S+)", lambda m: m.group(1) + mirror(m.group(2)), src)
    return HEADER + body


def main():
    want = generate()
    if "--check" in sys.argv:
        have = open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else ""
        if have.replace("\r\n", "\n") != want:
            print("host/docker-compose.cn.yml 和 docker-compose.yml 不同步：运行 python tools/gen_compose_cn.py "
                  "/ out of sync: run python tools/gen_compose_cn.py")
            sys.exit(1)
        print("host/docker-compose.cn.yml in sync")
        return
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write(want)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
