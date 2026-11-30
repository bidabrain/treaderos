# 社区应用 / Community apps

这里收大家写的 TreaderOS 应用。每个应用一个文件夹，文件夹名就是应用的 `id`。投稿流程见
[CONTRIBUTING.md](../CONTRIBUTING.md)；写法参考 [官方应用](../apps/README.md) 和 [应用开发指南](../docs/APP_GUIDE.md)。

Apps written by the community. One folder per app, named after the app's `id`. See [CONTRIBUTING.md](../CONTRIBUTING.md)
for how to submit, and the [official apps](../apps/README.md) and the [app guide](../docs/APP_GUIDE.md) for how to write
one.

## 目录 / Layout

```
community/
└── <你的应用 id>/          例如 yourname.weather / e.g. yourname.weather
    ├── manifest.json        必须 / required
    ├── app.js               必须，设备端 / required, device side
    ├── server.js            需要宿主时才有 / only when it needs the host
    ├── README.md            必须：做什么、需不需要宿主、要填什么设置 / required: what it does, host needs, settings
    └── assets/ …            图标等 / icons and other assets
```

## 要求 / Requirements

- `id` 用 `你的名字.应用名` 这种形式（小写字母、数字和 `. _ -`），不能和 `apps/`、`community/` 里已有的重复；发布后不要改。
- 能用 `python tools/tpk.py pack community/<id>` 打包；PR 里的自动检查会跑这一步和 JS 语法检查。
- 访问外网一律走 `server.js` 里的 `ctx.fetch`，并在 `server.hosts` 如实列出域名（见指南 4.1）。
- 不收集、不上传用户数据；密钥和账号只放在应用设置里，不写进代码。
- 对网站有礼貌：请求少而慢，不绕过验证码，不做批量下载、刷量这类事。
- 不放受版权保护的内容（图片、字体、书）；第三方代码保留原许可声明。
- 界面放得下三档显示大小（正常、大、特大），按钮放底栏。

- Use an `id` like `yourname.appname` (lowercase letters, digits and `. _ -`), unique across `apps/` and `community/`,
  and never change it once published.
- It must pack with `python tools/tpk.py pack community/<id>`; the PR check runs this and a JS syntax check.
- Reach the internet only through `ctx.fetch` in `server.js`, listing every domain honestly in `server.hosts` (guide 4.1).
- Collect and upload no user data; keys and accounts belong in the app's settings, never in code.
- Be polite to websites: few, slow requests, no CAPTCHA bypassing, no bulk downloading or fake engagement.
- No copyrighted content (pictures, fonts, books); keep third-party license notices.
- The UI fits all three display sizes (normal, large, extra large), with actions in the dock.

## 安装别人的应用 / Installing an app from here

宿主上的应用和设备上的应用一样能跑任意代码（见指南 4.1“它管不到的地方”）。装之前看一眼它的 `manifest.json` 和
`server.js`，只装信得过的。打包后在宿主面板上传，或把 `.tpk` 拷进 TF 卡的 `Apps/.inbox/`。

Apps run real code on your host (see guide 4.1, "what it does not cover"). Read the `manifest.json` and `server.js`
before installing, and install only what you trust. Pack it, then upload it in the host panel or copy the `.tpk` into
`Apps/.inbox/` on the TF card.
