// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 用共享浏览器的内容应用：假的浏览器页面（按网址给出页面数据）测小红书的取列表、详情、暂停和防风控限制，以及图片打包。
// Feed apps on the shared browser: a fake browser page (page data by URL) tests Xiaohongshu lists, details, pausing
// and anti-risk limits, plus image packing.

import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { grayJpeg, imageSize, StripPager } from "../src/image.js";
import { unzip, zipStored } from "../src/zip.js";

const ref = (v) => ({ _value: v, __v_isRef: true });

function fakeCtx(pages, settings) {
  const kv = {};
  const blobs = new Map();
  const tasks = [];
  const running = new Set();
  const visited = [];
  const files = new Map();
  const warns = [];
  let human = null;
  const ctx = {
    settings: () => settings,
    warn: (m) => warns.push(m),
    files: {
      read: async (n) => { if (!files.has(n)) throw new Error("ENOENT " + n); return files.get(n); },
      write: async (n, d) => { files.set(n, Buffer.from(d)); },
      list: async () => [...files.keys()].map((n) => n.replace(/\//g, "\\")),
      remove: async (n) => { files.delete(n); },
    },
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    blob: {
      put: async (d) => { const sha = String(blobs.size + 1).padStart(64, "0"); blobs.set(sha, Buffer.from(d)); return { $blob: sha }; },
      remove: async (r) => blobs.delete(r.$blob || r),
    },
    image: { gray: grayJpeg, size: imageSize, stripPager: (o) => new StripPager(o) },
    zip: (f) => zipStored(f),
    async fetch(url) {
      return new Response(await sharp({ create: { width: 300, height: 400, channels: 3, background: "#888" } }).jpeg().toBuffer());
    },
    background(key, fn) { running.add(key); tasks.push(Promise.resolve().then(fn).finally(() => running.delete(key))); return true; },
    isRunning: (k) => running.has(k),
    browser: {
      async use(fn) {
        let cur = "";
        const page = {
          async goto(url) { cur = url; visited.push(url); },
          url: () => cur,
          waitForFunction: async () => {},
          mouse: { wheel: async () => {} },
          async evaluate(f, arg) {
            globalThis.window = { __INITIAL_STATE__: pages(cur) };
            try { return f(arg); } finally { delete globalThis.window; }
          },
        };
        return fn(page);
      },
      needHuman: (reason, o) => { human = { reason, ...o }; },
      done: () => { human = null; },
    },
  };
  return { ctx, kv, blobs, tasks, visited, files, warns, human: () => human };
}

const card = (id, title, type = "normal") => ({ id, xsecToken: "tok" + id, noteCard: { type, displayTitle: title, user: { nickname: "作者" }, interactInfo: { likedCount: "12" }, cover: { width: 300, height: 400, urlDefault: "http://sns-web-i10.rednotecdn.com/202612011322/0123456789abcdef0123456789abcdef/spectrum/1040g" + id + "!nc_n_webp_mw_1" } } });

test("xiaohongshu: follow round, recommendations, details, images, pause and limits", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js");
  xhs.__setTimeScale(0);
  const A = "a".repeat(24), B = "b".repeat(24), N1 = "1".repeat(24), N2 = "2".repeat(24), V = "3".repeat(24), R1 = "4".repeat(24);
  let loggedIn = true;
  const f = fakeCtx((url) => {
    const user = { loggedIn: ref(loggedIn) };
    if (url.includes("/user/profile/" + A)) return { user: { ...user, notes: ref([[card(N1, "第一条"), card(V, "视频", "video")]]) } };
    if (url.includes("/user/profile/" + B)) return { user: { ...user, notes: ref([[card(N2, "第二条")]]) } };
    if (url.endsWith("/explore")) return { user, feed: { feeds: ref([card(R1, "推荐一")]) } };
    if (url.includes("/explore/" + N1)) {
      return { user, note: { noteDetailMap: ref({ [N1]: { note: { type: "normal", title: "第一条全文", desc: "正文内容", imageList: [{ urlDefault: "https://sns-img.xhscdn.com/a" }, { urlDefault: "https://sns-img.xhscdn.com/b" }], interactInfo: { likedCount: "99" } }, comments: { list: [{ content: "好看", userInfo: { nickname: "路人" }, likeCount: 3 }] } } }) } };
    }
    return { user };
  }, { creators: `https://www.xiaohongshu.com/user/profile/${A}?xsec_token=t1\nhttps://www.xiaohongshu.com/user/profile/${B}` });

  assert.equal((await xhs.refresh(f.ctx, { seg: "follow" })).started, true);
  await Promise.all(f.tasks);
  let feed = await xhs.feed(f.ctx, { seg: "follow" });
  assert.deepEqual(feed.notes.map((n) => n.title).sort(), ["第一条", "第二条"], "videos dropped");
  assert.ok(f.visited[0].includes("xsec_token=t1"));
  // 防风控：刚刷过的关注不再刷。/ Anti-risk: a fresh follow round is not repeated.
  const again = await xhs.refresh(f.ctx, { seg: "follow" });
  assert.equal(again.started, false);
  assert.match(again.message, /分钟后/);

  await xhs.refresh(f.ctx, { seg: "rec" });
  await Promise.all(f.tasks);
  assert.equal((await xhs.feed(f.ctx, { seg: "rec" })).notes[0].title, "推荐一");
  assert.equal((await xhs.refresh(f.ctx, { seg: "rec" })).started, false, "recommendations cached for 10 minutes");

  assert.equal((await xhs.note(f.ctx, { id: N1 })).pending, true);
  await Promise.all(f.tasks);
  const d = await xhs.note(f.ctx, { id: N1 });
  assert.equal(d.note.body, "正文内容");
  assert.equal(d.note.images, 2);
  assert.equal(d.note.comments[0].user, "路人");
  assert.equal((await xhs.images(f.ctx, { id: N1 })).state, "working");
  await Promise.all(f.tasks);
  const im = await xhs.images(f.ctx, { id: N1 });
  assert.equal(im.state, "done");
  assert.equal(im.pages, 2);
  assert.equal([...unzip(f.blobs.get(im.blob.$blob)).keys()].length, 2);
  await xhs.release(f.ctx, { id: N1 });
  assert.equal(f.blobs.size, 0);
  // 设备没取走的图包 6 小时后删掉。/ A pack the device never collected is deleted after 6 hours.
  await xhs.images(f.ctx, { id: N1 });
  await Promise.all(f.tasks);
  assert.equal(f.blobs.size, 1);
  const ready = await f.ctx.kv.get("ready");
  ready[N1].t = Date.now() - 7 * 3600 * 1000;
  await f.ctx.kv.set("ready", ready);
  assert.equal((await xhs.images(f.ctx, { id: "nope" })).state === "done", false);
  assert.equal(f.blobs.size, 0, "an uncollected pack expires");

  // 登录掉了：暂停，请人处理，之后的刷新都不动；继续以后恢复。/ Signed out: pause, ask for a person, and refreshes
  // stay off until resumed.
  loggedIn = false;
  assert.equal((await xhs.note(f.ctx, { id: N2 })).pending, true);
  await Promise.all(f.tasks);
  await assert.rejects(xhs.note(f.ctx, { id: N2 }), /暂停/);
  assert.match(f.human().reason, /小红书需要处理/);
  assert.equal(f.human().loginUrl, "https://www.xiaohongshu.com/explore");
  assert.match((await xhs.status(f.ctx)).paused, /没登录/);
  assert.equal((await xhs.refresh(f.ctx, { seg: "rec" })).started, false);
  assert.ok((await xhs.status(f.ctx)).retryAt > Date.now(), "a pause says when it retries");
  // 没到时间，定时拉取不动。/ Before the retry time the scheduled pull stays put.
  assert.match((await xhs.pull(f.ctx)).message, /已暂停/);
  // 暂停够 6 小时：定时拉取自己清掉暂停再试一次。/ After 6 hours of pause the scheduled pull clears it and tries again.
  const st = await f.ctx.kv.get("state");
  st.pausedAt = Date.now() - 6 * 3600 * 1000 - 1000;
  await f.ctx.kv.set("state", st);
  const retry = await xhs.pull(f.ctx);
  assert.notEqual(retry.message && /已暂停/.test(retry.message), true, "the pause is lifted for the retry");
  assert.equal(f.human(), null);
  await Promise.all(f.tasks);
  // 还没登录：又暂停，从现在再等 6 小时。/ Still signed out: paused again, waiting another 6 hours from now.
  assert.match((await xhs.status(f.ctx)).paused, /没登录|暂停|登录/);
  assert.ok((await xhs.status(f.ctx)).retryAt > Date.now() + 5 * 3600 * 1000);
  await xhs.resume(f.ctx);
  assert.equal((await xhs.status(f.ctx)).paused, "");
  assert.equal(f.human(), null);
});

test("weibo: visitor cookie from the browser, follow and hot rounds, long text, comments, captcha pause", async () => {
  const wb = await import("../../apps/weibo.posts/server.js");
  wb.__setTimeScale(0);
  const calls = [];
  let captcha = false;
  const mblog = (id, text, extra = {}) => ({ id, text, user: { screen_name: "博主" }, created_at: "Mon Jan 01 10:00:00 +0800 2024", attitudes_count: 5, comments_count: 2, reposts_count: 1, pics: [{ large: { url: "https://wx1.sinaimg.cn/large/a.jpg" } }], ...extra });
  const f = fakeCtx(() => ({}), { uids: "https://m.weibo.cn/u/1234567 7654321" });
  f.ctx.browser.use = async (fn) => fn({ goto: async () => {} }, { cookies: async () => [{ name: "SUB", value: "s1" }, { name: "XSRF-TOKEN", value: "x1" }] });
  f.ctx.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname.endsWith("sinaimg.cn")) return new Response(await sharp({ create: { width: 200, height: 300, channels: 3, background: "#777" } }).jpeg().toBuffer());
    calls.push(u.pathname + u.search + " " + (opts.headers.cookie || ""));
    if (captcha) return Response.json({ ok: 0, url: "https://m.weibo.cn/captcha?x=1" });
    const cid = u.searchParams.get("containerid") || "";
    if (cid.startsWith("2304131234567")) return Response.json({ ok: 1, data: { cards: [{ mblog: mblog("5000000001", "第一条<br/>第二行", { isLongText: true }) }, { mblog: mblog("5000000002", "视频", { page_info: { type: "video" } }) }] } });
    if (cid.startsWith("2304137654321")) return Response.json({ ok: 1, data: { cards: [{ card_group: [{ mblog: mblog("5000000003", "第三条") }] }] } });
    if (cid.startsWith("102803")) return Response.json({ ok: 1, data: { cards: [{ mblog: mblog("5000000009", "热门一") }, { mblog: mblog("5000000010", "热门二", { pics: { 0: { large: { url: "https://wx1.sinaimg.cn/large/b.jpg" } }, 1: { url: "https://wx1.sinaimg.cn/orj360/c.jpg" } } }) }] } });
    if (u.pathname === "/statuses/extend") return Response.json({ ok: 1, data: { longTextContent: "第一条的全文&amp;更多" } });
    if (u.pathname === "/api/comments/show") return Response.json({ ok: 1, data: { data: [{ user: { screen_name: "网友" }, text: "说得好", like_count: 3 }] } });
    return Response.json({ ok: 0 });
  };
  assert.equal((await wb.refresh(f.ctx, { seg: "follow" })).started, true);
  await Promise.all(f.tasks);
  const feed = await wb.feed(f.ctx, { seg: "follow" });
  assert.deepEqual(feed.posts.map((p) => p.id).sort(), ["5000000001", "5000000003"], "video skipped");
  assert.deepEqual([...f.files.keys()].sort(), ["thumbs/5000000001.jpg", "thumbs/5000000003.jpg"], "thumbnails made while pulling");
  assert.ok(calls[0].endsWith("SUB=s1; XSRF-TOKEN=x1"), "visitor cookie from the browser");
  assert.equal((await wb.refresh(f.ctx, { seg: "follow" })).started, false, "rounds at least 30 minutes apart");
  await wb.refresh(f.ctx, { seg: "hot" });
  await Promise.all(f.tasks);
  const hot = (await wb.feed(f.ctx, { seg: "hot" })).posts;
  assert.equal(hot[0].title, "热门一");
  // pics 是对象（不是数组）的也能解析。/ pics given as an object (not an array) parses too.
  assert.equal(hot[1].title, "热门二");
  assert.equal(hot[1].images, 2);
  assert.equal((await wb.note(f.ctx, { id: "5000000001" })).pending, true);
  await Promise.all(f.tasks);
  const d = (await wb.note(f.ctx, { id: "5000000001" })).post;
  assert.equal(d.text, "第一条的全文&更多");
  assert.equal(d.comments[0].user, "网友");
  await wb.images(f.ctx, { id: "5000000001" });
  await Promise.all(f.tasks);
  assert.equal((await wb.images(f.ctx, { id: "5000000001" })).pages, 1);
  captcha = true;
  await wb.note(f.ctx, { id: "5000000003" });
  await Promise.all(f.tasks);
  await assert.rejects(wb.note(f.ctx, { id: "5000000003" }), /验证码/);
  assert.equal(f.human().loginUrl, "https://m.weibo.cn/captcha?x=1");
  await wb.resume(f.ctx);
  assert.equal((await wb.status(f.ctx)).paused, "");
});

// 关注帖子多、超过上限时，当前热门里的帖子不能被删（以前拉到过的热门沿用旧时间，排在最旧，一拉回来就被删）。
// Over the cap with many follow posts, posts on the current hot list must stay (a hot post seen before kept its old
// time, sorted as oldest and was dropped right after being fetched).
test("weibo: pruning keeps the current hot list", async () => {
  const wb = await import("../../apps/weibo.posts/server.js?prune");
  wb.__setTimeScale(0);
  const mblog = (id, text) => ({ id, text, user: { screen_name: "博主" }, created_at: "Mon Jan 01 10:00:00 +0800 2024" });
  const f = fakeCtx(() => ({}), { uids: "1234567", keep: 2 });
  f.ctx.browser.use = async (fn) => fn({ goto: async () => {} }, { cookies: async () => [{ name: "SUB", value: "s1" }] });
  f.ctx.fetch = async (url) => {
    const cid = new URL(url).searchParams.get("containerid") || "";
    if (cid.startsWith("2304131234567")) return Response.json({ ok: 1, data: { cards: [{ mblog: mblog("5000000001", "关注一") }, { mblog: mblog("5000000002", "关注二") }] } });
    if (cid.startsWith("102803")) return Response.json({ ok: 1, data: { cards: [{ mblog: mblog("5000000009", "热门一") }, { mblog: mblog("5000000010", "热门二") }] } });
    return Response.json({ ok: 0 });
  };
  await wb.refresh(f.ctx, { seg: "hot" });
  await Promise.all(f.tasks);
  await new Promise((r) => setTimeout(r, 5));
  await wb.refresh(f.ctx, { seg: "follow" });
  await Promise.all(f.tasks);
  const hot = (await wb.feed(f.ctx, { seg: "hot" })).posts;
  assert.deepEqual(hot.map((p) => p.title), ["热门一", "热门二"], "hot posts survive pruning");
});

test("x: timeline from captured GraphQL, ads dropped, retweets, replies, pauses and the sleep window", async () => {
  const x = await import("../../apps/x.posts/server.js");
  x.__setTimeScale(0);
  x.__configure({ sleepStart: 0, sleepEnd: 0 });
  const user = (name, screen) => ({ core: { user_results: { result: { core: { name, screen_name: screen } } } } });
  const tweet = (id, text, extra = {}) => ({ __typename: "Tweet", rest_id: id, ...user("作者" + id, "u" + id), legacy: { full_text: text, created_at: "Mon Jan 01 10:00:00 +0000 2024", favorite_count: 7, reply_count: 1, retweet_count: 2, quote_count: 1, display_text_range: [0, [...text].length], extended_entities: { media: [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/a.jpg", original_info: { width: 100, height: 100 } }] }, ...extra } });
  const entry = (eid, t, extra = {}) => ({ entryId: eid, content: { itemContent: { itemType: "TimelineTweet", ...extra, tweet_results: { result: t } } } });
  const timeline = { data: { home: { home_timeline_urt: { instructions: [{ entries: [
    entry("tweet-1", tweet("1001", "普通帖子")),
    entry("promoted-tweet-2", tweet("1002", "广告")),
    entry("tweet-3", tweet("1003", "也是广告"), { promotedMetadata: {} }),
    entry("tweet-4", { __typename: "TweetWithVisibilityResults", tweet: tweet("1004", "RT", { retweeted_status_result: { result: tweet("1005", "原帖内容") } }) }),
    { entryId: "cursor-bottom-1", content: {} },
  ] }] } } } };
  const detail = { data: { threaded_conversation_with_injections_v2: { instructions: [{ entries: [
    { entryId: "conversationthread-9", content: { items: [{ item: { itemContent: { tweet_results: { result: tweet("2001", "一条回复") } } } }] } },
  ] }] } } };
  let path = "/home";
  const f = fakeCtx(() => ({}), {});
  f.ctx.browser.use = async (fn) => {
    const handlers = [];
    const page = {
      on: (ev, h) => handlers.push(h),
      async goto(url) {
        if (url === "about:blank" || path !== "/home") return;
        const isDetail = new URL(url).pathname.startsWith("/i/status/");
        const name = isDetail ? "TweetDetail" : "HomeLatestTimeline";
        for (const h of handlers) await h({ url: () => "https://x.com/i/api/graphql/abc/" + name + "?v=1", status: () => 200, json: async () => (isDetail ? detail : timeline) });
      },
      url: () => "https://x.com" + path,
      locator: () => ({ first: () => ({ waitFor: async () => {} }), nth: () => ({ getAttribute: async () => "false", click: async () => {} }) }),
      mouse: { move: async () => {}, wheel: async () => {} },
    };
    return fn(page);
  };
  f.ctx.fetch = async () => new Response(await sharp({ create: { width: 100, height: 100, channels: 3, background: "#555" } }).jpeg().toBuffer());
  assert.equal((await x.refresh(f.ctx, { seg: "following" })).started, true);
  await Promise.all(f.tasks);
  const feed = await x.feed(f.ctx, { seg: "following" });
  assert.deepEqual(feed.posts.map((p) => p.id), ["1001", "1005"], "ads dropped, retweet keeps the original");
  assert.deepEqual([...f.files.keys()].sort(), ["thumbs/1001.jpg", "thumbs/1005.jpg"], "thumbnails made while pulling");
  assert.match(feed.posts[1].title, /原帖内容/);
  assert.equal((await x.refresh(f.ctx, { seg: "following" })).started, false, "at least 60 minutes apart");
  assert.equal((await x.note(f.ctx, { id: "1001" })).pending, true);
  await Promise.all(f.tasks);
  assert.equal((await x.note(f.ctx, { id: "1001" })).post.comments[0].text, "一条回复");
  // 掉登录：暂停，请人走登录模式。/ Signed out: pause and ask for login mode.
  path = "/i/flow/login";
  assert.equal((await x.refresh(f.ctx, { seg: "foryou" })).started, true);
  await Promise.all(f.tasks);
  assert.match((await x.status(f.ctx)).paused, /没登录/);
  assert.equal(f.human().loginUrl, "https://x.com/i/flow/login");
  await x.resume(f.ctx);
  // 睡眠时段不刷。/ No refreshing inside the sleep window.
  x.__configure({ sleepStart: 0, sleepEnd: 24 });
  assert.match((await x.refresh(f.ctx, { seg: "foryou" })).message, /不刷/);
});

// 面板页和定时任务：小红书的作者管理（链接、从推荐里挑、删除、批量导入）、微博的关注管理、X 的 Cookie 导入格式。
// Panel pages and scheduled pulls: Xiaohongshu creators (links, picks from recommendations, removal, bulk import),
// Weibo follows, and the cookie formats X imports.
test("x: X's 2026-12 layout (entry_id, details, counts, media_entities2, retweets and quotes moved)", async () => {
  const x = await import("../../apps/x.posts/server.js");
  const user = (name) => ({ user_results: { result: { __typename: "User", core: { name, screen_name: name.toLowerCase() } } } });
  const tweet = (id, name, text, extra = {}) => ({
    __typename: "Tweet", rest_id: id, core: user(name),
    details: { full_text: text, display_text_range: [0, [...text].length], created_at_ms: 1797855644000 },
    counts: { favorite_count: 7, reply_count: 2, retweet_count: 3, quote_count: 1 },
    legacy: { entities: {}, lang: "zh" }, media_entities2: [], url_entities: [], ...extra,
  });
  const item = (id, result) => ({ entry_id: "tweet-" + id, sort_index: id, content: { __typename: "TimelineTimelineItem",
    content: { __typename: "TimelineTweet", tweet_results: { rest_id: id, result } } } });
  const body = { data: { home: { home_timeline_urt: { instructions: [{ entries: [
    item("1", tweet("1", "Ann", "看图 https://t.co/u https://t.co/m", {
      media_entities2: [{ type: "photo", url: "https://t.co/m", media_url_https: "https://pbs.twimg.com/media/a.jpg", original_info: { width: 100, height: 100 } }],
      url_entities: [{ url: "https://t.co/u", expanded_url: "https://example.com/u" }],
    })),
    item("2", tweet("2", "Bob", "RT @Cat: 原帖", { legacy: { entities: {}, retweeted_status_results: { rest_id: "3", result: tweet("3", "Cat", "原帖全文") } } })),
    item("4", tweet("4", "Dan", "引用一下", { quoted_tweet_results: { rest_id: "5", result: tweet("5", "Eve", "被引用的") } })),
    { entry_id: "cursor-bottom-1", content: { __typename: "TimelineTimelineCursor", cursor_type: "Bottom", value: "c" } },
  ] }] } } } };
  const posts = x.parseTimeline([body]);
  assert.deepEqual(posts.map((p) => p.id), ["1", "3", "4"]);
  const [a, b, c] = posts;
  assert.equal(a.text, "看图 https://example.com/u", "url expanded, media link dropped");
  assert.deepEqual(a.images, ["https://pbs.twimg.com/media/a.jpg?name=medium"]);
  assert.equal(a.time, "Mon Dec 21 12:20:44 +0000 2026");
  assert.deepEqual([a.likes, a.replies, a.reposts, a.user, a.screen], ["7", "2", "4", "Ann", "ann"]);
  assert.deepEqual([b.text, b.user, b.rtBy], ["原帖全文", "Cat", "Bob"], "retweet keeps the original");
  assert.deepEqual(c.quote, { user: "Eve", text: "被引用的" });
});

test("x: post pages rendered on the server (2026-12): GraphQL bodies pulled out of the streamed page scripts", async () => {
  const x = await import("../../apps/x.posts/server.js");
  const body = { data: { threaded_conversation_with_injections_v2: { instructions: [{ entries: [{ entry_id: "tweet-1", note: "a</b>\"q\"\\ 中" }] }] } } };
  const lit = JSON.stringify(JSON.stringify(body)).replace(/</g, "\\x3C");
  const html = `<script>($R=>$R[49].next($R[50]={kind:1,requestId:3,key:"k",result:$R[51]={kind:0,value:${lit}}}))($R["tsr"])</script>` +
    `<script>($R=>$R[49].next($R[52]={kind:1,requestId:4,key:"s",result:$R[53]={kind:0,value:"{\\"data\\":{\\"sidebar\\":1}}"}}))($R["tsr"])</script>`;
  assert.deepEqual(x.streamedBodies(html), [body], "decoded, sidebar without instructions dropped");
  assert.deepEqual(x.streamedBodies("<html>no data</html>"), []);
});

test("xiaohongshu panel: creators by link, picks from recommendations, bulk import, scheduled pull", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js");
  xhs.__setTimeScale(0);
  const A = "c".repeat(24), B = "d".repeat(24), R = "5".repeat(24);
  const recCard = { id: R, xsecToken: "tr", noteCard: { type: "normal", displayTitle: "推荐的", user: { nickname: "新作者", userId: B, xsecToken: "ut" }, cover: {} } };
  const settings = { creators: "" };
  const f = fakeCtx((url) => (url.endsWith("/explore") ? { user: { loggedIn: ref(true) }, feed: { feeds: ref([recCard]) } } : { user: { loggedIn: ref(true), notes: ref([[]]) } }), settings);
  assert.equal(xhs.parseCreator("https://www.xiaohongshu.com/user/profile/" + A + "?xsec_token=x%3D1&xsec_source=pc").token, "x=1");
  assert.equal((await xhs.addCreator(f.ctx, { values: { link: "随便写的" } })).ok, false);
  assert.match((await xhs.addCreator(f.ctx, { values: { link: "https://www.xiaohongshu.com/user/profile/" + A } })).message, /已添加/);
  assert.match((await xhs.pull(f.ctx)).message, /开始拉 1 个作者/);
  await Promise.all(f.tasks);
  await xhs.refresh(f.ctx, { seg: "rec" });
  await Promise.all(f.tasks);
  let blocks = (await xhs.panel(f.ctx)).blocks;
  const pick = blocks.find((b) => b.type === "row" && b.text === "新作者");
  assert.ok(pick, "a recommended author can be picked");
  assert.deepEqual(pick.buttons[0].args, { id: B, token: "ut", name: "新作者" });
  await xhs.addCreator(f.ctx, pick.buttons[0].args);
  assert.equal((await f.ctx.kv.get("creators")).length, 2);
  await xhs.removeCreator(f.ctx, { id: A });
  settings.creators = "https://www.xiaohongshu.com/user/profile/" + "e".repeat(24) + "\nhttps://www.xiaohongshu.com/user/profile/" + B;
  blocks = (await xhs.panel(f.ctx)).blocks;
  assert.equal(blocks.find((b) => b.type === "section" && b.text.startsWith("关注的作者")).text, "关注的作者（2）", "bulk import merges once without duplicates");
  await xhs.removeCreator(f.ctx, { id: B });
  assert.equal((await f.ctx.kv.get("creators")).length, 1, "a removed creator stays removed while the import box is unchanged");
});

test("weibo panel: follows kept on the host, uids from links, bulk import", async () => {
  const wb = await import("../../apps/weibo.posts/server.js");
  assert.equal(wb.parseUid("https://m.weibo.cn/u/1669879400?x=1"), "1669879400");
  assert.equal(wb.parseUid("weibo.com/u/123"), "");
  const settings = { uids: "1111111 2222222" };
  const f = fakeCtx(() => ({}), settings);
  assert.match((await wb.addUser(f.ctx, { uid: "3333333", name: "小王" })).message, /小王/);
  assert.match((await wb.addUser(f.ctx, { values: { uid: "https://weibo.com/u/3333333" } })).message, /已经关注/);
  const blocks = (await wb.panel(f.ctx)).blocks;
  assert.equal(blocks.find((b) => b.type === "section").text, "关注的人（3）");
  await wb.removeUser(f.ctx, { uid: "1111111" });
  assert.deepEqual((await f.ctx.kv.get("users")).map((u) => u.uid), ["2222222", "3333333"]);
  assert.equal((await wb.status(f.ctx)).users, 2);
});

test("x cookies: Cookie-Editor JSON, cookies.txt and a header string; other sites dropped", async () => {
  const x = await import("../../apps/x.posts/server.js");
  const json = x.parseCookies(JSON.stringify([{ name: "auth_token", value: "a", domain: ".x.com", path: "/", expirationDate: 2e9, httpOnly: true }, { name: "z", value: "1", domain: ".evil.com" }]));
  assert.deepEqual(json.map((c) => [c.name, c.domain, c.expires]), [["auth_token", ".x.com", 2e9]]);
  const txt = x.parseCookies("# Netscape\n#HttpOnly_.x.com\tTRUE\t/\tTRUE\t2000000000\tauth_token\tb\n.x.com\tTRUE\t/\tTRUE\t0\tct0\tc");
  assert.deepEqual(txt.map((c) => [c.name, c.value, c.httpOnly]), [["auth_token", "b", true], ["ct0", "c", false]]);
  const hdr = x.parseCookies("auth_token=d; ct0=e");
  assert.deepEqual(hdr.map((c) => [c.name, c.value, c.domain]), [["auth_token", "d", ".x.com"], ["ct0", "e", ".x.com"]]);
});

test("xiaohongshu cookies: import into the browser, other sites dropped, pause lifted", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js");
  const json = xhs.parseCookies(JSON.stringify([{ name: "web_session", value: "a", domain: ".xiaohongshu.com", path: "/", expirationDate: 2e9, httpOnly: true }, { name: "z", value: "1", domain: ".evil.com" }, { name: "web_session", value: "r", domain: ".rednote.com" }]));
  assert.deepEqual(json.map((c) => [c.name, c.domain, c.expires]), [["web_session", ".xiaohongshu.com", 2e9], ["web_session", ".rednote.com", undefined]]);
  const txt = xhs.parseCookies("# Netscape\n#HttpOnly_.xiaohongshu.com\tTRUE\t/\tTRUE\t2000000000\tweb_session\tb\n.xiaohongshu.com\tTRUE\t/\tTRUE\t0\ta1\tc");
  assert.deepEqual(txt.map((c) => [c.name, c.value, c.httpOnly]), [["web_session", "b", true], ["a1", "c", false]]);
  const hdr = xhs.parseCookies("web_session=d; a1=e");
  assert.deepEqual(hdr.map((c) => [c.name, c.value, c.domain]), [["web_session", "d", ".xiaohongshu.com"], ["a1", "e", ".xiaohongshu.com"]]);
  // 导入：Cookie 进浏览器，记成已登录，“没登录”的暂停解除。/ Import: cookies reach the browser, the sign-in is
  // recorded and a not-signed-in pause lifts.
  const kv = new Map();
  const added = [];
  let done = 0;
  const ctx = {
    kv: { get: async (k) => kv.get(k), set: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k) },
    settings: () => ({}),
    log: () => {},
    browser: { use: async (fn) => fn({}, { addCookies: async (l) => added.push(...l) }), done: () => done++, needHuman: () => {} },
  };
  assert.equal((await xhs.importCookies(ctx, { values: { cookies: "a1=x" } })).ok, false);
  kv.set("state", { paused: "小红书没登录" });
  const r = await xhs.importCookies(ctx, { values: { cookies: "web_session=d; a1=e" } });
  assert.match(r.message, /导入了 2 个/);
  assert.deepEqual(added.map((c) => c.name), ["web_session", "a1"]);
  assert.equal((await kv.get("login")).ok, true);
  assert.equal((await kv.get("state")).paused, "");
  assert.equal(done, 1);
});

// WebDAV 备份和 Treader 同一个文件：Treader 写的能恢复，这边写的 Treader 能读（文件名、位置、字段都一样）。
// WebDAV backups share Treader's file: what Treader wrote restores here and what is written here reads in Treader
// (same name, place and fields).
test("webdav backups match Treader's rednote_backup.json and weibox_backup.json", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js");
  const wb = await import("../../apps/weibo.posts/server.js");
  const store = new Map();
  const dav = (settings) => {
    const f = fakeCtx(() => ({}), { davUrl: "https://dav.example.com/dav/treader/", davUser: "u", davPass: "p", ...settings });
    f.ctx.secret = (k) => (k === "cookie" ? "SUB=abc" : "");
    f.ctx.fetch = async (url, opts = {}) => {
      if (opts.method === "PUT") { store.set(url, String(opts.body)); return new Response(null, { status: 201 }); }
      return store.has(url) ? new Response(store.get(url), { status: 200 }) : new Response("", { status: 404 });
    };
    return f;
  };
  const A = "a".repeat(24);
  store.set("https://dav.example.com/dav/treader/rednote_backup.json", JSON.stringify({
    app: "rednote", version: 1, backup_time: "2026-11-01T10:00:00", creators: [{ user_id: A, nickname: "老作者", xsec_token: "t1" }],
  }));
  store.set("https://dav.example.com/dav/treader/weibox_backup.json", JSON.stringify({
    version: 2, backup_time: "2026-11-01T10:00:00", cookie: "", users: [{ id: "1669879400", screen_name: "老关注" }], special_followed: ["1669879400"],
  }));
  const fx = dav();
  assert.match((await xhs.restore(fx.ctx)).message, /恢复了 1/);
  assert.deepEqual((await fx.ctx.kv.get("creators")).map((c) => [c.id, c.name, c.token]), [[A, "老作者", "t1"]]);
  await xhs.backup(fx.ctx);
  const rb = JSON.parse(store.get("https://dav.example.com/dav/treader/rednote_backup.json"));
  assert.equal(rb.app, "rednote");
  assert.deepEqual(rb.creators, [{ user_id: A, nickname: "老作者", xsec_token: "t1" }]);
  assert.match(rb.backup_time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);

  const fw = dav();
  assert.match((await wb.restore(fw.ctx)).message, /恢复了 1/);
  const users = await fw.ctx.kv.get("users");
  assert.deepEqual([users[0].uid, users[0].name, users[0].special], ["1669879400", "老关注", true]);
  await wb.backup(fw.ctx);
  const wbk = JSON.parse(store.get("https://dav.example.com/dav/treader/weibox_backup.json"));
  assert.equal(wbk.version, 2);
  assert.equal(wbk.cookie, "SUB=abc");
  assert.equal(wbk.users[0].id, "1669879400");
  assert.equal(wbk.users[0].screen_name, "老关注");
  assert.deepEqual(wbk.special_followed, ["1669879400"]);
});

// 缩略图在拉取时就做好存在宿主上（小红书用图片编号拼的固定地址），设备要时直接给、不再下载；条目删掉缩略图跟着删；
// 没做到的设备要时现做并存下。/ Thumbnails are made while pulling and kept on the host (Xiaohongshu via the fixed
// address built from the image id); the device gets them without a download; they go with their items; missing ones
// are made on request and kept.
test("thumbnails: made while pulling, served from the host, removed with their items", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js?thumbs");
  xhs.__setTimeScale(0);
  const A = "a".repeat(24), N1 = "1".repeat(24), N2 = "2".repeat(24), N3 = "3".repeat(24);
  let notes = [card(N1, "一"), card(N2, "二")];
  const f = fakeCtx((url) => (url.includes("/user/profile/") ? { user: { loggedIn: ref(true), notes: ref([notes]) } } : { user: { loggedIn: ref(true) } }), { creators: A, keep: 2 });
  const fetched = [];
  const plain = f.ctx.fetch;
  f.ctx.fetch = async (url, o) => {
    fetched.push(url);
    return url.startsWith("https://ci.xiaohongshu.com/") ? plain(url, o) : new Response("", { status: 403 });
  };
  await xhs.refresh(f.ctx, { seg: "follow" });
  await Promise.all(f.tasks);
  assert.deepEqual([...f.files.keys()].sort(), ["thumbs/" + N1 + ".jpg", "thumbs/" + N2 + ".jpg"], "made while pulling");
  assert.ok(fetched.every((u) => u.startsWith("https://ci.xiaohongshu.com/spectrum/1040g")), "fixed address, not the signed one");
  fetched.length = 0;
  const got = await xhs.thumbs(f.ctx, { items: [{ id: N1 }, { id: N2 }] });
  assert.deepEqual(got.missing, []);
  assert.equal(fetched.length, 0, "served from the host without a download");
  assert.deepEqual([...unzip(f.blobs.get(got.blob.$blob)).keys()].sort(), [N1 + ".jpg", N2 + ".jpg"]);
  // 新笔记顶掉最旧的：它的缩略图跟着删。/ A new note pushes out the oldest: its thumbnail goes too.
  f.files.delete("thumbs/" + N2 + ".jpg");
  notes = [card(N3, "三")];
  await new Promise((r) => setTimeout(r, 5));
  const st = f.kv.state;
  st.lastRound = 0;
  await xhs.pull(f.ctx);
  await Promise.all(f.tasks);
  const kept = Object.keys(st.notes).sort();
  assert.equal(kept.length, 2);
  assert.deepEqual([...f.files.keys()].map((n) => n.slice(7, -4)).sort(), kept, "thumbnails follow the kept notes");
});
