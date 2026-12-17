// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// GitHub 阅读器（设备部分）：第三方 GitHub 客户端，不是 GitHub 官方的。顶上分段“通知 | Issue | PR | 星标”，刷新在底栏
// 第一个，账号在第二个。
// - 登录：GitHub 的设备流程。设备上显示网址（带二维码）和 8 位码，用户在手机或电脑上打开、输入、授权；设备按 GitHub
//   给的间隔问宿主好了没有。令牌只在宿主上。
// - 通知：未读的有黑点；点开一条就标已读，Issue、PR、Release 直接打开详情，别的类型只标已读。可切“只看未读”。
// - Issue / PR：我参与的，分进行中、已关闭。详情页“正文 | 评论 N”，正文是宿主把 Markdown 转成的文字，评论卡片点开看
//   全文；能跳到仓库。
// - 星标：我点过星的仓库。仓库页“README | 文件”，文件夹一层层点进去，文本文件直接看；底栏能点星、取消星标。
// - 离线：每个列表存在设备上（每个最多 60 条，只存画列表的字段），打开详情页存进打包缓存，连不上时显示上次的。
// Reader for GitHub (device half): a third-party GitHub client, not GitHub's own. "通知 | Issue | PR | 星标" on top,
// refresh first in the dock and the account second.
// - Sign-in: GitHub's device flow. The device shows the address (with a QR code) and an 8-character code; the user
//   opens it on a phone or computer, enters the code and authorises, while the device asks the host at GitHub's
//   interval whether it is done. The token stays on the host.
// - Notifications: unread ones carry a dot; opening one marks it read, and issues, pull requests and releases open
//   their details while other kinds are only marked read. "只看未读" switches the filter.
// - Issues / pull requests: those I am involved in, open or closed. The detail page has "正文 | 评论 N"; the body is
//   the host's text from the Markdown, and a comment card opens in full; the repository is a tap away.
// - Stars: repositories I starred. A repository page has "README | 文件"; folders open level by level and text files
//   are read directly; the dock stars and unstars.
// - Offline: each list is kept on the device (at most 60 entries each, only the fields the list draws) and opened
//   details go into a pack cache, shown when the host cannot be reached.

// 多语言：界面文字写中文，用 t() 包起来（固件 0.0.28 起有 os.t；老固件原样显示中文）。/ Multilingual: UI text in
// Chinese wrapped in t() (os.t from firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const SEGS = [["notif", N_("通知")], ["issue", N_("Issue")], ["pr", N_("PR")], ["star", N_("星标")]];
const STATES = [["open", N_("进行中")], ["closed", N_("已关闭")]];
const STATE_NAMES = { open: N_("进行中"), closed: N_("已关闭"), merged: N_("已合并"), draft: N_("草稿"), not_planned: N_("不做了") };
const TYPE_NAMES = { Issue: N_("Issue"), PullRequest: N_("PR"), Release: N_("新版本"), Discussion: N_("讨论"), Commit: N_("提交"), CheckSuite: N_("检查") };
const REASONS = { mention: N_("提到你"), team_mention: N_("提到你的团队"), review_requested: N_("请你审查"), assign: N_("指派给你"), author: N_("你发起的"), comment: N_("你评论过"), subscribed: N_("关注的仓库"), state_change: N_("状态变了"), ci_activity: N_("CI"), security_alert: N_("安全提醒") };
const KEEP = 60;                 // 每个列表在设备上最多留几条 / The most entries kept per list on the device
const PACK = "data:gh.pack#";

let me = storage.get("me", "");
let seg = storage.get("seg", "notif");
let state = storage.get("state", "open");
let unreadOnly = storage.get("unreadOnly", true);
let lists = storage.get("lists", {});     // 列表名 → 条目 / list name → entries
let pages = storage.get("pages", {});     // 列表名 → 下一页（0 是没有了）/ list name → next page (0: no more)
let stack = [];          // 打开的页面，最上面的在最后 / Open pages, the top one last
let flow = null;         // 登录中：{code, url, until, interval} / Signing in
let busy = "";
let note = "";
let dialog = null;
let rate = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
const listKey = () => (seg === "notif" ? (unreadOnly ? "notif" : "notif:all") : seg === "star" ? "star" : seg + ":" + state);

function save() {
  storage.set("me", me);
  storage.set("seg", seg);
  storage.set("state", state);
  storage.set("unreadOnly", unreadOnly);
  storage.set("lists", lists);
  storage.set("pages", pages);
}

// 长正文合成几块 text：一页最多 32 块（0.0.36 以前 16 块），多的不画。代码文件按行接（sep 是 "\n"）。/ Long text
// joined into a few text blocks: a page draws at most 32 (16 before 0.0.36). Code files join by lines (sep "\n").
function chunks(parts, sep = "\n\n", max = 3000) {
  const out = [];
  let cur = "";
  for (let p of parts) {
    // 一段太长（整个代码文件）就按行再切。/ A part too long (a whole code file) is cut again by lines.
    while (p.length > max) {
      let at = p.lastIndexOf("\n", max);
      if (at < max / 2) at = max;
      if (cur) out.push(cur);
      cur = "";
      out.push(p.slice(0, at));
      p = p.slice(at).replace(/^\n/, "");
    }
    if (cur && cur.length + p.length > max) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? cur + sep + p : p;
  }
  if (cur) out.push(cur);
  return out.slice(0, 28);
}

// 打包缓存的键：字母数字，不能有“/”，最长 47 个字符。/ A pack-cache key: letters and digits, no "/", 47 characters at
// most.
function key(kind, s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return PACK + kind + h.toString(16) + "-" + s.length;
}
function kept(k) {
  try {
    return JSON.parse(fs.readText(k) || "null");
  } catch {
    return null;
  }
}

/* ---- 登录 / Sign-in ---- */

async function checkStatus() {
  try {
    const r = await remote.call("status", {});
    rate = r.rate;
    if (r.login !== me) {
      // 换了账号或退出了：上一个账号的列表不留。/ A different account or signed out: the last account's lists go.
      if (me) {
        lists = {};
        pages = {};
      }
      me = r.login;
      stack = [];
      save();
    }
    return true;
  } catch (e) {
    if (!me) note = t("连不上宿主：{why}", { why: e.message });
    return false;
  }
}

async function startLogin() {
  busy = t("正在向 GitHub 要登录码…");
  note = "";
  draw();
  try {
    const r = await remote.call("login", {});
    flow = { code: r.code, url: r.url, until: Date.now() + r.expires * 1000, interval: r.interval || 5 };
    busy = "";
    draw();
    pollLogin(flow);
  } catch (e) {
    busy = "";
    note = e.message;
    draw();
  }
}

async function pollLogin(f) {
  while (flow === f) {
    await sleep(Math.max(5, f.interval) * 1000);
    if (flow !== f) return;
    if (Date.now() > f.until) {
      flow = null;
      note = t("登录码过期了，请重新登录。");
      return draw();
    }
    try {
      const r = await remote.call("loginPoll", {});
      if (flow !== f) return;
      if (r.state === "pending") {
        if (r.interval) f.interval = r.interval;
        if (note) {
          note = "";
          draw();
        }
        continue;
      }
      flow = null;
      if (r.state === "done") {
        note = "";
        await checkStatus();
        if (!me) me = r.login || "?";
        save();
        draw();
        return loadList(false);
      }
      note = r.error || t("登录没成功，请重新登录。");
      return draw();
    } catch (e) {
      // 宿主一时连不上就接着等，码还有效。/ If the host is briefly unreachable keep waiting; the code is still valid.
      note = t("暂时连不上宿主：{why}", { why: e.message });
      draw();
    }
  }
}

function loginPage() {
  const body = [];
  if (flow) {
    const left = Math.max(1, Math.round((flow.until - Date.now()) / 60000));
    body.push(
      { type: "section", text: t("1. 在手机或电脑上打开") },
      { type: "text", text: flow.url },
      { type: "qr", value: flow.url, size: 220 },
      { type: "section", text: t("2. 输入这个码，再点授权") },
      { type: "text", style: "heading", text: flow.code },
      { type: "text", text: t("{n} 分钟内有效。授权好了这里会自己进去。", { n: left }) },
    );
    if (note) body.push({ type: "text", text: note });
    body.push({ type: "button", text: t("取消"), onTap() { flow = null; note = ""; draw(); } });
  } else {
    body.push({ type: "text", text: t("第三方 GitHub 客户端（不是 GitHub 官方的）：看通知、我参与的 Issue 和 PR、星标仓库。") });
    body.push({ type: "text", text: t("登录用 GitHub 的设备授权：点下面的按钮，再在手机或电脑上打开网址、输入设备上显示的码。登录令牌只存在宿主上，不进设备。") });
    if (busy) body.push({ type: "text", text: busy });
    if (note) body.push({ type: "text", text: note });
    body.push({ type: "button", text: t("登录 GitHub"), primary: true, disabled: !!busy, onTap: startLogin });
  }
  ui.render({ title: t("GitHub 阅读器"), back: true, body });
}

/* ---- 列表 / Lists ---- */

async function loadList(fresh, more) {
  const k = listKey();
  const pg = more ? pages[k] : 1;
  if (!me || !pg) return draw();
  const here = seg;
  busy = more ? t("正在取更多…") : t("正在取…");
  note = "";
  draw();
  try {
    let r;
    if (here === "notif") r = await remote.call("notifications", { all: !unreadOnly, page: pg, fresh });
    else if (here === "star") r = await remote.call("starred", { page: pg, fresh });
    else r = await remote.call("search", { kind: here, state, page: pg, fresh });
    const old = more ? lists[k] || [] : [];
    const have = new Set(old.map((x) => x.id));
    lists[k] = [...old, ...r.items.filter((x) => !have.has(x.id))].slice(0, KEEP);
    pages[k] = r.next && lists[k].length < KEEP ? pg + 1 : 0;
    if (!more && fresh) note = r.items.length ? "" : t("没有内容。");
    save();
  } catch (e) {
    note = t("没取到：{why}", { why: e.message });
    await checkStatus();
  }
  busy = "";
  draw();
}

function openNotif(n) {
  if (n.unread) {
    n.unread = false;
    save();
    remote.call("markRead", { id: n.id }).catch((e) => {
      n.unread = true;
      note = t("没标成已读：{why}", { why: e.message });
      save();
      draw();
    });
  }
  if (n.num) return openIssue({ repo: n.repo, number: n.num, title: n.title, pr: n.type === "PullRequest" });
  if (n.rel) return openRelease({ repo: n.repo, id: n.rel, title: n.title });
  note = t("已标为已读。这类通知（{type}）设备上看不了详情。", { type: t(TYPE_NAMES[n.type] || n.type) });
  draw();
}

function notifCard(n) {
  return {
    type: "post",
    author: n.repo,
    meta: join([t(TYPE_NAMES[n.type] || n.type), REASONS[n.reason] ? t(REASONS[n.reason]) : "", n.time]),
    text: n.title,
    lines: 3,
    dot: n.unread,   // 黑点画在头像上，所以通知卡片留着头像 / The dot sits on the avatar, so notification cards keep it
    onTap() { openNotif(n); },
  };
}

function issueCard(x) {
  return {
    type: "post",
    author: x.repo + "#" + x.number,
    meta: join([t(STATE_NAMES[x.state] || x.state), x.user, x.time]),
    text: x.title,
    lines: 3,
    avatar: false,
    foot: x.comments ? t("评论 {n}", { n: x.comments }) : undefined,
    onTap() { openIssue({ repo: x.repo, number: x.number, title: x.title, pr: x.pr }); },
  };
}

function starRow(x) {
  return {
    type: "row",
    text: x.repo,
    sub: join([x.lang, "★ " + x.stars, x.desc]),
    chevron: true,
    onTap() { openRepo(x.repo); },
  };
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, s]) => t(s)),
    value: Math.max(0, SEGS.findIndex(([id]) => id === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      if (!lists[listKey()]) loadList(false);
      else draw();
    },
  }];
  if (seg === "notif") {
    body.push({ type: "toggle", text: t("只看未读"), value: unreadOnly, onChange(v) { unreadOnly = v; save(); if (!lists[listKey()]) loadList(false); else draw(); } });
  } else if (seg !== "star") {
    body.push({
      type: "tabs",
      items: STATES.map(([, s]) => t(s)),
      value: Math.max(0, STATES.findIndex(([id]) => id === state)),
      onChange(i) {
        state = STATES[i][0];
        save();
        if (!lists[listKey()]) loadList(false);
        else draw();
      },
    });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const k = listKey();
  const items = lists[k] || [];
  if (!items.length && !busy && !note) {
    body.push({ type: "text", text: seg === "notif" ? (unreadOnly ? t("没有未读通知。") : t("没有通知。")) : seg === "star" ? t("还没有点过星的仓库。") : t("没有内容。") });
  }
  for (const x of items) body.push(seg === "notif" ? notifCard(x) : seg === "star" ? starRow(x) : issueCard(x));
  if (items.length && !busy && pages[k]) body.push({ type: "button", text: t("加载更多"), onTap: () => loadList(false, true) });
  const dock = [
    { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap: () => loadList(true) },
    { text: t("账号"), icon: "gear", onTap: openAccount },
  ];
  ui.render({ title: t("GitHub 阅读器"), back: true, body, dock, dialog: dialog || undefined }, { keepPage: "list-" + k });
}

/* ---- 详情页 / Detail pages ---- */

const top = () => stack[stack.length - 1];

// 取一个页面的内容：先显示缓存里的，再向宿主要新的；没取到时留着旧的并说一声。/ Load a page's content: show the
// cached copy first, then ask the host for a fresh one; on failure keep the old one and say so.
async function fill(p, fn, args, fresh) {
  if (!p.data) p.data = kept(p.key);
  busy = t("正在取…");
  note = "";
  draw();
  try {
    const d = await remote.call(fn, { ...args, fresh });
    p.data = d;
    fs.writeText(p.key, JSON.stringify(d));
    if (fresh) note = "";
  } catch (e) {
    note = p.data ? t("没取到最新的（{why}），显示的是之前存的。", { why: e.message }) : t("没取到：{why}", { why: e.message });
    // 登录失效了就回登录页。/ Back to the sign-in page if the sign-in has lapsed.
    if ((await checkStatus()) && !me) return draw();
  }
  if (top() !== p) return;
  busy = "";
  draw();
}

function openIssue(x) {
  const p = { kind: "issue", repo: x.repo, number: x.number, title: x.title, pr: x.pr, tab: 0, comments: null, cnext: 0, key: key("i", x.repo + "#" + x.number) };
  stack.push(p);
  note = "";
  fill(p, "issue", { repo: x.repo, number: x.number }, false);
}

function openRelease(x) {
  const p = { kind: "release", repo: x.repo, id: x.id, title: x.title, key: key("r", x.repo + "@" + x.id) };
  stack.push(p);
  note = "";
  fill(p, "release", { repo: x.repo, id: x.id }, false);
}

function openRepo(repo) {
  const p = { kind: "repo", repo, tab: 0, dir: "", dirs: {}, key: key("p", repo) };
  stack.push(p);
  note = "";
  fill(p, "repo", { repo }, false);
}

function openFile(repo, path) {
  const p = { kind: "file", repo, path, key: key("f", repo + ":" + path) };
  stack.push(p);
  note = "";
  fill(p, "file", { repo, path }, false);
}

async function loadComments(p, more) {
  busy = t("正在取评论…");
  draw();
  try {
    const pg = more ? p.cnext : 1;
    const r = await remote.call("comments", { repo: p.repo, number: p.number, page: pg });
    p.comments = more ? [...(p.comments || []), ...r.list] : r.list;
    p.cnext = r.next && p.comments.length < 300 ? pg + 1 : 0;
  } catch (e) {
    note = t("评论没取到：{why}", { why: e.message });
  }
  if (top() !== p) return;
  busy = "";
  draw();
}

function header(p) {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  return body;
}

function issuePage(p) {
  const d = p.data;
  const ncom = d ? d.comments : 0;
  const body = [{
    type: "tabs",
    items: [t("正文"), t("评论 {n}", { n: ncom })],
    value: p.tab,
    onChange(i) {
      p.tab = i;
      note = "";
      if (i === 1 && !p.comments) loadComments(p, false);
      else draw();
    },
  }, ...header(p)];
  if (p.tab === 0) {
    body.push({ type: "post", avatar: false, author: p.repo + "#" + p.number, meta: d ? join([t(STATE_NAMES[d.state] || d.state), d.author, d.time]) : "", text: (d && d.title) || p.title, lines: 0 });
    if (d) {
      if (d.labels.length) body.push({ type: "text", text: t("标签：{list}", { list: d.labels.join(", ") }) });
      if (d.pr) body.push({ type: "text", text: t("{head} 合并到 {base} · {commits} 个提交 · {files} 个文件 · +{add} -{del}", d.pr) });
      for (const c of chunks(d.body)) body.push({ type: "text", text: c });
      if (!d.body.length) body.push({ type: "text", text: t("（没有正文）") });
      if (d.cut) body.push({ type: "text", text: t("正文太长，只显示了前面一部分。") });
      body.push({ type: "row", text: p.repo, sub: t("打开仓库"), chevron: true, onTap() { openRepo(p.repo); } });
    }
  } else {
    const list = p.comments || [];
    if (p.comments && !list.length) body.push({ type: "text", text: t("还没有评论。") });
    for (const c of list) {
      body.push({ type: "post", avatar: false, author: c.u, meta: c.t, text: c.c, lines: 10, onTap() { stack.push({ kind: "comment", c, title: p.title }); note = ""; draw(); } });
    }
    if (p.cnext && !busy) body.push({ type: "button", text: t("加载更多"), onTap: () => loadComments(p, true) });
  }
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { if (p.tab === 1) loadComments(p, false); else fill(p, "issue", { repo: p.repo, number: p.number }, true); } }];
  ui.render({ title: p.pr ? t("PR #{n}", { n: p.number }) : t("Issue #{n}", { n: p.number }), back: true, body, dock }, { keepPage: "i-" + p.key + "-" + p.tab });
}

function commentPage(p) {
  const body = [{ type: "post", avatar: false, author: p.c.u, meta: p.c.t, text: p.title, lines: 2 }];
  for (const c of chunks([p.c.c])) body.push({ type: "text", text: c });
  ui.render({ title: t("评论"), back: true, body });
}

function releasePage(p) {
  const d = p.data;
  const body = header(p);
  body.push({ type: "post", avatar: false, author: p.repo, meta: d ? join([d.tag, d.pre ? t("预发布") : "", d.author, d.time]) : "", text: (d && d.title) || p.title, lines: 0 });
  if (d) {
    for (const c of chunks(d.body)) body.push({ type: "text", text: c });
    if (!d.body.length) body.push({ type: "text", text: t("（没有说明）") });
    if (d.cut) body.push({ type: "text", text: t("正文太长，只显示了前面一部分。") });
    body.push({ type: "row", text: p.repo, sub: t("打开仓库"), chevron: true, onTap() { openRepo(p.repo); } });
  }
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { fill(p, "release", { repo: p.repo, id: p.id }, true); } }];
  ui.render({ title: t("新版本"), back: true, body, dock });
}

async function loadDir(p, dir, fresh) {
  p.dir = dir;
  busy = t("正在取…");
  note = "";
  draw();
  try {
    const r = await remote.call("tree", { repo: p.repo, path: dir, fresh });
    p.dirs[dir] = r.items;
  } catch (e) {
    note = t("没取到：{why}", { why: e.message });
  }
  if (top() !== p) return;
  busy = "";
  draw();
}

async function toggleStar(p) {
  const d = p.data;
  if (!d) return;
  const on = !d.starred;
  busy = on ? t("正在点星…") : t("正在取消星标…");
  draw();
  try {
    await remote.call("star", { repo: p.repo, on });
    d.starred = on;
    d.stars += on ? 1 : -1;
    fs.writeText(p.key, JSON.stringify(d));
    // 星标列表下次回去时重新取。/ The star list is fetched again on return.
    delete lists.star;
    delete pages.star;
    save();
    note = on ? t("已点星。") : t("已取消星标。");
  } catch (e) {
    note = t("没改成：{why}", { why: e.message });
  }
  if (top() !== p) return;
  busy = "";
  draw();
}

const size = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? Math.round(n / 1024) + " KB" : n + " B");

function repoPage(p) {
  const d = p.data;
  const body = [{
    type: "tabs",
    items: ["README", t("文件")],
    value: p.tab,
    onChange(i) {
      p.tab = i;
      note = "";
      if (i === 1 && !p.dirs[p.dir]) loadDir(p, p.dir, false);
      else draw();
    },
  }, ...header(p)];
  if (p.tab === 0) {
    body.push({
      type: "post",
      avatar: false,
      author: p.repo,
      meta: d ? join([d.lang, "★ " + d.stars, d.starred ? t("已点星") : "", d.archived ? t("已归档") : "", d.time ? t("更新于 {time}", { time: d.time }) : ""]) : "",
      text: (d && d.desc) || "",
      lines: 0,
    });
    if (d) {
      for (const c of chunks(d.readme)) body.push({ type: "text", text: c });
      if (!d.readme.length) body.push({ type: "text", text: t("这个仓库没有 README。") });
      if (d.cut) body.push({ type: "text", text: t("README 太长，只显示了前面一部分。") });
    }
  } else {
    body.push({ type: "section", text: p.repo + "/" + p.dir });
    if (p.dir) {
      const up = p.dir.split("/").slice(0, -1).join("/");
      body.push({ type: "row", text: t("‹ 上一级"), onTap() { if (p.dirs[up]) { p.dir = up; draw(); } else loadDir(p, up, false); } });
    }
    for (const e of p.dirs[p.dir] || []) {
      if (e.dir) body.push({ type: "row", text: e.name + "/", chevron: true, onTap() { if (p.dirs[e.path]) { p.dir = e.path; draw(); } else loadDir(p, e.path, false); } });
      else body.push({ type: "row", text: e.name, value: size(e.size), onTap() { openFile(p.repo, e.path); } });
    }
  }
  const dock = [
    { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { if (p.tab === 1) loadDir(p, p.dir, true); else fill(p, "repo", { repo: p.repo }, true); } },
    { text: d && d.starred ? t("取消星标") : t("点星"), icon: "heart", disabled: !!busy || !d, onTap() { toggleStar(p); } },
  ];
  ui.render({ title: p.repo.split("/")[1] || p.repo, back: true, body, dock }, { keepPage: "p-" + p.key + "-" + p.tab + "-" + p.dir });
}

function filePage(p) {
  const d = p.data;
  const body = [{ type: "section", text: p.repo + "/" + p.path }, ...header(p)];
  if (d) {
    for (const c of d.md ? chunks(d.text) : chunks(d.text, "\n")) body.push({ type: "text", text: c });
    if (!d.text.length || (d.text.length === 1 && !d.text[0])) body.push({ type: "text", text: t("（空文件）") });
    if (d.cut) body.push({ type: "text", text: t("文件太长，只显示了前面一部分。") });
  }
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { fill(p, "file", { repo: p.repo, path: p.path }, true); } }];
  ui.render({ title: p.path.split("/").pop(), back: true, body, dock }, { keepPage: "f-" + p.key });
}

/* ---- 账号 / Account ---- */

async function openAccount() {
  stack.push({ kind: "account" });
  note = "";
  draw();
  await checkStatus();
  if (top() && top().kind === "account") draw();
}

function accountPage() {
  const body = [
    { type: "row", text: me, sub: t("已登录 GitHub") },
  ];
  if (rate) body.push({ type: "row", text: t("这个小时的请求额度"), value: rate.remaining + " / " + rate.limit });
  body.push({ type: "text", text: t("这是第三方客户端，不是 GitHub 官方的。登录令牌只存在宿主上。退出登录会删掉宿主上的令牌和缓存；要在 GitHub 上也撤销授权，去 github.com/settings/applications。") });
  if (note) body.push({ type: "text", text: note });
  body.push({
    type: "button",
    text: t("退出登录"),
    onTap() {
      dialog = {
        title: t("退出登录？"),
        text: t("宿主上的令牌和缓存会删掉，设备上存的列表也清掉，之后要重新登录。"),
        buttons: [
          { text: t("取消"), onTap() { dialog = null; draw(); } },
          { text: t("退出登录"), primary: true, onTap: logout },
        ],
      };
      draw();
    },
  });
  ui.render({ title: t("账号"), back: true, body, dialog: dialog || undefined });
}

async function logout() {
  dialog = null;
  busy = t("正在退出…");
  draw();
  try {
    await remote.call("logout", {});
    me = "";
    lists = {};
    pages = {};
    stack = [];
    note = "";
    save();
  } catch (e) {
    note = t("没退出成功：{why}", { why: e.message });
  }
  busy = "";
  draw();
}

/* ---- 画页面 / Drawing ---- */

function draw() {
  if (!me) return loginPage();
  const p = top();
  if (!p) return mainPage();
  if (p.kind === "issue") return issuePage(p);
  if (p.kind === "comment") return commentPage(p);
  if (p.kind === "release") return releasePage(p);
  if (p.kind === "repo") return repoPage(p);
  if (p.kind === "file") return filePage(p);
  return accountPage();
}

app.onBack(() => {
  if (dialog) {
    dialog = null;
    return draw();
  }
  if (!me && flow) {
    flow = null;
    note = "";
    return draw();
  }
  if (me && stack.length) {
    stack.pop();
    busy = "";
    note = "";
    return draw();
  }
  app.exit();
});

draw();
(async () => {
  const ok = await checkStatus();
  draw();
  if (ok && me && !lists[listKey()]) loadList(false);
})();
