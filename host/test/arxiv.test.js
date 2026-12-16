// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// arXiv 应用的宿主部分：RSS、搜索结果、分类页的解析，搜索词，列表缓存，收藏，面板页的三级选择。数据是照 arXiv 格式
// 写的小样本，不联网。/ The arXiv app's host half: parsing RSS, search results and the taxonomy page, the query,
// list caching, favourites and the three-step panel pick. The data are small samples in arXiv's formats; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as ax from "../../apps/arxiv.papers/server.js";

ax.setGap(0);

const RSS = `<?xml version='1.0' encoding='UTF-8'?>
<rss xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0"><channel>
<item><title>Sparse Experts &amp; Long Context</title><link>https://arxiv.org/abs/2612.00001</link>
<description>arXiv:2612.00001v1 Announce Type: new
Abstract: We study sparse &lt;b&gt;experts&lt;/b&gt;.</description>
<category>cs.CL</category><category>cs.LG</category><pubDate>Thu, 03 Dec 2026 00:00:00 -0500</pubDate>
<arxiv:announce_type>new</arxiv:announce_type><dc:creator>A. One, B. Two, C. Three, D. Four</dc:creator></item>
<item><title>Galaxy Shapes</title><link>https://arxiv.org/abs/2612.00002</link>
<description>arXiv:2612.00002v1 Announce Type: cross
Abstract: Galaxies are round.</description>
<category>astro-ph.GA</category><pubDate>Thu, 03 Dec 2026 00:00:00 -0500</pubDate>
<arxiv:announce_type>cross</arxiv:announce_type><dc:creator>E. Five and F. Six</dc:creator></item>
<item><title>Old Paper v3</title><link>https://arxiv.org/abs/2501.00003</link>
<description>arXiv:2501.00003v3 Announce Type: replace
Abstract: Updated.</description><category>cs.CL</category><pubDate>Thu, 03 Dec 2026 00:00:00 -0500</pubDate>
<arxiv:announce_type>replace</arxiv:announce_type><dc:creator>G. Seven</dc:creator></item>
</channel></rss>`;

const ATOM = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
<opensearch:totalResults>42</opensearch:totalResults>
<entry><id>http://arxiv.org/abs/2107.06724v1</id><title>Federated
  Mixture of Experts</title><summary> Federated learning. </summary>
<category term="cs.DC" scheme="x"/><category term="cs.LG" scheme="x"/><published>2021-07-14T14:15:24Z</published>
<arxiv:primary_category term="cs.LG"/><author><name>M. Reisser</name></author><author><name>C. Louizos</name></author></entry>
</feed>`;

const TAX = `<div id="category_taxonomy_list"><h2 class="accordion-head" id="accordion-head-grp_cs">
<button type="button"><span class="accordion-caret"></span>
      Computer Science
    </button></h2><div class="accordion-body"><div class="columns divided"><div class="column is-one-fifth">
<h4>cs.AI <span>(Artificial Intelligence)</span></h4>
</div>
<div class="column"><p>Covers AI.</p></div></div><div class="columns divided"><div class="column is-one-fifth">
<h4>cs.CL <span>(Computation and Language)</span></h4>
</div>
<div class="column"><p>Covers NLP.</p></div></div></div>
<h2 class="accordion-head" id="accordion-head-grp_physics"><button type="button">Physics</button></h2>
<h3>Astrophysics<br><span>(astro-ph)</span></h3><div class="columns divided"><div class="column is-one-fifth">
<h4>astro-ph.GA <span>(Astrophysics of Galaxies)</span></h4>
</div>
<div class="column"><p>Galaxies.</p></div></div>
<h3>Quantum Physics<br><span>(quant-ph)</span></h3><div class="columns divided"><div class="column is-one-fifth">
<h4>quant-ph <span>(Quantum Physics)</span></h4>
</div>
<div class="column"><p>Quantum.</p></div></div></div>`;

function fakeCtx(routes) {
  const kv = {};
  const asked = [];
  return {
    store: kv, asked,
    settings: () => ({}),
    warn() {},
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    async fetch(url) {
      asked.push(url);
      for (const [re, body] of routes) if (re.test(url)) return new Response(body);
      return new Response("nope", { status: 404 });
    },
  };
}

test("arxiv: RSS keeps new and cross-listed papers, drops replacements", () => {
  const items = ax.parseRss(RSS);
  assert.deepEqual(items.map((p) => p.id), ["2612.00001", "2612.00002"]);
  assert.equal(items[0].t, "Sparse Experts & Long Context");
  assert.equal(items[0].abs, "We study sparse experts.");
  assert.deepEqual(items[0].c, ["cs.CL", "cs.LG"]);
  assert.equal(items[0].x, false);
  assert.equal(items[1].x, true);
  assert.deepEqual(items[1].au, ["E. Five", "F. Six"]);
  assert.equal(ax.shortAuthors(items[0].au), "A. One, B. Two, C. Three 等 4 人");
});

test("arxiv: search results put the primary category first and date old papers with the year", () => {
  const r = ax.parseAtom(ATOM);
  assert.equal(r.total, 42);
  assert.equal(r.items[0].t, "Federated Mixture of Experts");
  assert.deepEqual(r.items[0].c, ["cs.LG", "cs.DC"]);
  assert.equal(r.items[0].abs, "Federated learning.");
  assert.equal(ax.day("2021-07-14T14:15:24Z", Date.parse("2026-12-03")), "2021年7月14日");
  assert.equal(ax.day("2026-12-03T05:00:00Z", Date.parse("2026-12-03")), "12月3日");
  assert.equal(ax.query('"mixture of experts" sparse', "ti"), 'ti:"mixture of experts" AND ti:sparse');
  assert.equal(ax.query("a(b):c", "bogus"), "all:abc");
});

test("arxiv: taxonomy groups, archives and categories", () => {
  const g = ax.parseTaxonomy(TAX);
  assert.deepEqual(g.map((x) => x.name), ["Computer Science", "Physics"]);
  assert.deepEqual(g[0].archives.map((a) => a.id), ["cs"]);
  assert.deepEqual(g[0].archives[0].cats.map((c) => c.code), ["cs.AI", "cs.CL"]);
  assert.equal(g[0].archives[0].cats[1].desc, "Covers NLP.");
  assert.deepEqual(g[1].archives.map((a) => a.id + ":" + a.cats.map((c) => c.code).join(",")), ["astro-ph:astro-ph.GA", "quant-ph:quant-ph"]);
  assert.equal(g[1].archives[0].name, "Astrophysics");
});

test("arxiv: panel picks group, archive and category, then the list follows the subscriptions", async () => {
  const ctx = fakeCtx([[/category_taxonomy/, TAX], [/rss\.arxiv\.org\/rss\/cs\.CL\+astro-ph$/, RSS]]);
  let p = await ax.panel(ctx);
  assert.ok(p.blocks.some((b) => b.type === "select" && b.key === "group"));
  // 计算机只有一个子类：没有子类那一级。/ Computer Science has one archive: no archive step.
  assert.ok(!p.blocks.some((b) => b.key === "archive"));
  await ax.addSub(ctx, { values: { code: "cs.CL" } });
  await ax.pickGroup(ctx, { values: { group: "Physics" } });
  p = await ax.panel(ctx);
  const arch = p.blocks.find((b) => b.key === "archive");
  assert.deepEqual(arch.options.map((o) => o.value), ["astro-ph", "quant-ph"]);
  const code = p.blocks.find((b) => b.key === "code");
  assert.equal(code.options[0].value, "astro-ph");   // “全部”在最前 / "全部" comes first
  assert.match(code.options[0].label, /^全部/);
  await ax.addSub(ctx, { values: { code: "astro-ph" } });
  assert.match((await ax.addSub(ctx, { values: { code: "astro-ph" } })).message, /已经订阅/);
  assert.match((await ax.addSub(ctx, { values: { code: "x<y" } })).message, /不对/);
  p = await ax.panel(ctx);
  assert.deepEqual(p.blocks.filter((b) => b.type === "row").map((b) => b.text), ["cs.CL", "astro-ph"]);

  const r = await ax.list(ctx, {});
  assert.deepEqual(r.items.map((x) => x.id), ["2612.00001", "2612.00002"]);
  assert.equal(r.items[0].a, "A. One, B. Two, C. Three 等 4 人");
  assert.equal(r.items[0].abs, undefined);   // 设备上的列表不带摘要 / Device lists carry no abstracts
  // 半小时内再要不重新取；点刷新在两分钟内也不取。/ Within half an hour no refetch, nor on a refresh within two minutes.
  const n = ctx.asked.length;
  await ax.list(ctx, {});
  await ax.list(ctx, { fresh: true });
  assert.equal(ctx.asked.length, n);

  // 摘要从列表缓存里拿，不联网。/ Abstracts come from the list cache, offline.
  const a = await ax.abstract(ctx, { id: "2612.00002" });
  assert.equal(a.abs, "Galaxies are round.");
  assert.equal(ctx.asked.length, n);

  await ax.removeSub(ctx, { code: "astro-ph", values: {} });   // 宿主把按钮的 args 摊平传进来 / args arrive flattened
  assert.deepEqual(ctx.store.subs, ["cs.CL"]);
});

test("arxiv: favourites are kept on the host with their abstracts", async () => {
  const ctx = fakeCtx([[/rss\.arxiv\.org/, RSS], [/export\.arxiv\.org.*id_list=2107\.06724/, ATOM]]);
  await ax.addSub(ctx, { values: { code: "cs.CL" } });
  await ax.list(ctx, {});
  let r = await ax.fav(ctx, { id: "2612.00001", on: true });
  r = await ax.fav(ctx, { id: "2107.06724", on: true });   // 不在列表里：按编号去取 / Not listed: fetched by id
  assert.deepEqual(r.items.map((x) => x.id), ["2107.06724", "2612.00001"]);
  assert.equal(ctx.store.favs[1].abs, "We study sparse experts.");
  r = await ax.fav(ctx, { id: "2612.00001", on: false });
  assert.deepEqual((await ax.favs(ctx)).items.map((x) => x.id), ["2107.06724"]);
  await assert.rejects(ax.abstract(ctx, { id: "../etc" }), /编号不对/);
});

test("arxiv: an empty weekend feed keeps the previous list", async () => {
  let body = RSS;
  const ctx = fakeCtx([[/rss\.arxiv\.org/, { toString: () => body }]]);
  ctx.fetch = async () => new Response(body);
  await ax.addSub(ctx, { values: { code: "cs.CL" } });
  await ax.list(ctx, {});
  body = "<rss><channel></channel></rss>";
  ctx.store.list.at = 0;
  const r = await ax.list(ctx, {});
  assert.equal(r.items.length, 2);
});

test("arxiv: full text downloads only the paper's own pictures and layout CSS, scripts removed", async () => {
  const { download } = await import("../../apps/arxiv.papers/render.js");
  const html = `<html><head><link rel="stylesheet" href="/static/browse/0.3.4/css/arxiv-html-papers.css">
<link rel="stylesheet" href="https://static.arxiv.org/static/design-system/latest/fonts.css">
<link rel="stylesheet" href="https://use.typekit.net/x.css"><link rel="icon" href="/favicon.ico">
<script src="https://static.arxiv.org/x.js"></script><script>alert(1)</script></head>
<body><img src="https://static.arxiv.org/static/design-system/latest/logos/arxiv-logo.svg">
<img src="2612.00001v1/Figure_1.png"><img src="https://evil.example/x.png"></body></html>`;
  const asked = [];
  const src = await download({ warn() {} }, "2612.00001",
    async (u) => ({ url: "https://arxiv.org/html/2612.00001", text: html }),
    async (u) => { asked.push(u); return { type: "x", body: Buffer.from(u) }; });
  assert.deepEqual(asked.sort(), ["https://arxiv.org/html/2612.00001v1/Figure_1.png", "https://arxiv.org/static/browse/0.3.4/css/arxiv-html-papers.css"]);
  const page = String(src.files["https://arxiv.org/html/2612.00001"].body);
  assert.ok(!/<script/i.test(page));
});

test("arxiv: the PNG decoder matches sharp's gray output", async () => {
  const { default: sharp } = await import("sharp");
  const { pngGray } = await import("../../apps/arxiv.papers/png.js");
  const w = 37, h = 23, raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 37 + (i % 7) * 11) & 0xff;
  for (const opts of [{ channels: 3 }, { channels: 4 }]) {
    let img = sharp(raw, { raw: { width: w, height: h, channels: 3 } });
    if (opts.channels === 4) img = img.ensureAlpha(1);
    const png = await img.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
    const g = pngGray(png);
    assert.equal(g.width, w);
    assert.equal(g.height, h);
    for (let i = 0; i < w * h; i++) {
      const want = (raw[i * 3] * 299 + raw[i * 3 + 1] * 587 + raw[i * 3 + 2] * 114) / 1000;
      assert.ok(Math.abs(g.gray[i] - want) <= 1, "pixel " + i);
    }
  }
});
