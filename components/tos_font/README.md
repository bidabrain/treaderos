# tos_font

字形缓存与文字绘制，来自 Treader `main/font`（stb_truetype）。`settings.h` 是 TreaderOS 的桩，暂时固定用内置字体。
`assets/builtin.ttf` 是思源宋体可变字体（Noto Serif CJK SC VF，SIL OFL-1.1，授权见 `assets/OFL.txt`）的中日韩常用字子集：GB2312、JIS X 0208、KS X 1001 全部字符加上源码里出现的所有字，字重固定在 500、去掉 wght 轴（省约 4.5 MB，粗体由固件按像素加粗）；用 `python tools/make_builtin_font.py <NotoSerifCJKsc-VF.ttf>` 生成，界面加了这三套以外的字要重新生成。
`stb_truetype.h` 是第三方单文件库（public domain / MIT），`fallback.h` 是生成的位图，都不要手改。

Glyph cache and text drawing from Treader `main/font` (stb_truetype). `settings.h` is a TreaderOS stub that pins the
built-in font for now. `assets/builtin.ttf` is a CJK common-character subset of the variable Noto Serif CJK SC (SIL
OFL-1.1, licence in `assets/OFL.txt`): all of GB2312, JIS X 0208 and KS X 1001 plus every character in the sources, pinned
at weight 500 without the wght axis (saving about 4.5 MB; bold is emboldened by the firmware); build it with `python tools/make_builtin_font.py <NotoSerifCJKsc-VF.ttf>` and rebuild when the UI gains
characters outside those sets. `stb_truetype.h` is a third-party single-file library (public domain / MIT)
and `fallback.h` is a generated bitmap; do not edit either by hand.
