# tos_font

字形缓存与文字绘制，来自 Treader `main/font`（stb_truetype）。`settings.h` 是 TreaderOS 的桩，暂时固定用内置字体。
`assets/builtin.ttf` 是 ChillDuanSans VF 按 Treader 界面文字裁出的子集（SIL OFL-1.1）；TreaderOS 新增界面文字后要重新裁子集。
`stb_truetype.h` 是第三方单文件库（public domain / MIT），`fallback.h` 是生成的位图，都不要手改。

Glyph cache and text drawing from Treader `main/font` (stb_truetype). `settings.h` is a TreaderOS stub that pins the
built-in font for now. `assets/builtin.ttf` is a ChillDuanSans VF subset cut for Treader's UI text (SIL OFL-1.1);
re-subset it once TreaderOS adds UI text. `stb_truetype.h` is a third-party single-file library (public domain / MIT)
and `fallback.h` is a generated bitmap; do not edit either by hand.
