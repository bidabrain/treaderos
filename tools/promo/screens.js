// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 中文：宣传片里的演示页面（社交动态、资讯、书城、书的详情），用系统真实的积木画；不点名任何平台，图片是 CC0 照片。
// tools/render 的 TOS_PROMO 模式在前面加一行 const SCREEN = "...";，每次画一页。
// English: Demo pages for the promo (a social feed, news, a bookstore, a book's details) drawn with the system's real
// blocks; no platform is named and the pictures are CC0 photos. tools/render's TOS_PROMO mode prepends
// const SCREEN = "..."; and draws one page per run.
/* global SCREEN */
const POSTS = [
  { author: "山野漫游", meta: "2 小时前 · 3 张图", img: "lake", likes: "1.2万", comments: "345",
    text: "周末去山里走了一圈。湖面安静得像一面镜子，对岸的雪山倒映在水里，坐在石头上发了半个小时呆，回来的路上天都黑了。" },
  { author: "咖啡与猫", meta: "今天 09:12", img: "coffee", likes: "862", comments: "41",
    text: "巷子里新开的小店，拿铁的拉花有点歪，但豆子很香。窗边的位置晒得到太阳，适合带一本书坐一上午。" },
  { author: "夜行者", meta: "昨天 22:40 · 2 张图", img: "city-night", likes: "3,105", comments: "128",
    text: "下班路过老城区，雪后的街灯特别暖。" },
  { author: "面包日记", meta: "昨天 07:05", img: "bread", likes: "590", comments: "36",
    text: "第三次做酸种面包，终于烤出了漂亮的开口。配方放在评论区。" },
];
const NEWS = [
  { src: "本地生活", img: "snow-bike", text: "初雪过后，城里的骑行道清扫完毕，冬天也能骑车上班" },
  { src: "出行", img: "station", text: "慢火车重新流行：一张硬座票，看完整条山谷" },
  { src: "健康", img: "hiking", text: "研究发现：每周三次徒步，睡眠质量明显改善" },
  { src: "美食", img: "tea", text: "一杯热奶茶里的城市记忆" },
  { src: "天气", img: "umbrella", text: "本周后半段有雨，出门记得带伞" },
];
const BOOKS = [["manman", "慢慢读"], ["beiying", "背影"], ["hetang", "荷塘月色"], ["xiyouji", "西游记"], ["liaozhai", "聊斋志异"],
  ["honglou", "红楼梦"], ["sanguo", "三国演义"], ["shuihu", "水浒传"], ["laocan", "老残游记"]];

const post = (p, full) => ({ type: "post", author: p.author, meta: p.meta, text: p.text, lines: full ? 0 : 3,
  image: "data:feed/" + p.img + ".jpg", foot: "赞 " + p.likes + " · 评论 " + p.comments, dot: !full && p.author === "夜行者" });

const pages = {
  feed: () => ({ title: "动态", actions: [{ text: "刷新", icon: "refresh" }],
    body: [{ type: "tabs", items: ["关注", "推荐", "附近"], value: 0 }, ...POSTS.map((p) => post(p))] }),
  post: () => ({ title: "动态", back: true,
    body: [post(POSTS[0], true), { type: "section", text: "评论 345" },
      { type: "post", avatar: false, author: "晴天", meta: "1 小时前", text: "这是哪里？好想去！" },
      { type: "post", avatar: false, author: "山野漫游", meta: "1 小时前", text: "城北两个小时车程，路上有一段土路，慢点开。" },
      { type: "post", avatar: false, author: "阿树", meta: "40 分钟前", text: "第三张的光太好了。" }] }),
  news: () => ({ title: "资讯", actions: [{ text: "刷新", icon: "refresh" }],
    body: [{ type: "tabs", items: ["推荐", "城市", "出行", "生活"], value: 0 },
      ...NEWS.map((n) => ({ type: "post", avatar: false, author: n.src, meta: "今天", text: n.text, lines: 3, image: "data:feed/" + n.img + "-tall.jpg", imageLeft: true }))] }),
  store: () => ({ title: "书城", actions: [{ text: "搜索", icon: "search" }],
    body: [{ type: "tabs", items: ["推荐", "排行", "分类", "完本"], value: 0 }, { type: "section", text: "公版经典" },
      { type: "grid", cells: BOOKS.map(([k, t]) => ({ text: t, image: "data:covers/" + k + ".jpg" })) }] }),
  detail: () => ({ title: "慢慢读", back: true,
    body: [{ type: "post", avatar: false, author: "示例文章", meta: "随笔 · 两章 · 约一千字", image: "data:covers/manman.jpg", imageLeft: true, lines: 0,
      text: "一个人放下手机，带着一台墨水屏阅读器过完一天：地铁上的游记、午休时的存稿、雨里的漫画。写给想读得慢一点的人。" },
      { type: "stack", items: [{ type: "button", text: "加入书架" }, { type: "button", text: "开始阅读", primary: true }] },
      { type: "section", text: "目录" }, { type: "row", text: "第一章 慢下来", chevron: true },
      { type: "row", text: "第二章 留白", chevron: true }] }),
  // 架构那一章里代码示例画出来的样子（和片中代码一字不差）。/ What the code sample in the architecture chapter draws
  // (exactly the code shown in the film).
  hello: () => ({
    title: "今天",
    body: [
      { type: "section", text: "上海 · 晴" },
      { type: "text", text: "23° 微风，适合出门走走。" },
      { type: "button", text: "刷新", primary: true, onTap: () => {} },
    ],
  }),
};

if (SCREEN === "reader_big") ui.read({ src: "data:慢慢读.txt", px: 44 });
else ui.render(pages[SCREEN](), { nav: true });
