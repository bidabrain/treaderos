// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// GitHub 阅读器（设备部分）：第三方 GitHub 客户端，不是 GitHub 官方的，只读（能点星、通知标已读）。底栏照官方安卓应用
// 分页：主页、通知、搜索，后面是刷新和账号。
// - 登录：GitHub 的设备流程。设备上显示网址（带二维码）和 8 位码，用户在手机或电脑上打开、输入、授权；设备按 GitHub
//   给的间隔问宿主好了没有。令牌只在宿主上。
// - 主页：我的主页、我的仓库（自己的 / 全部）、星标、我的 Issue、我的 PR、组织，下面是最近看过的仓库。
// - 通知：未读的有黑点；点开一条就标已读，Issue、PR、Release 直接打开详情，别的类型只标已读。可切“只看未读”。
// - 搜索：仓库（可按星数排）、Issue、PR、用户，点进去看；记最近 10 次搜索。
// - 仓库页：“简介 | 文件”。简介有 Issue、PR、新版本、提交、贡献者、分支、所有者和“在手机上打开”（二维码），下面是
//   README；文件按选的分支一层层点进去，文本文件直接看。底栏能点星、取消星标。
// - 用户页：简介、仓库、星标。Issue / PR 详情页“正文 | 评论 N”，评论卡片点开看全文。
// - 离线：列表、详情都存进打包缓存（按账号分开），打开先显示上次的，再向宿主要新的。
// Reader for GitHub (device half): a third-party GitHub client, not GitHub's own, read only (apart from starring and
// marking notifications read). The dock pages follow the official Android app: home, notifications, search, then
// refresh and the account.
// - Sign-in: GitHub's device flow. The device shows the address (with a QR code) and an 8-character code; the user
//   opens it on a phone or computer, enters the code and authorises, while the device asks the host at GitHub's
//   interval whether it is done. The token stays on the host.
// - Home: my profile, my repositories (own / all), stars, my issues, my pull requests, organisations, then recently
//   viewed repositories.
// - Notifications: unread ones carry a dot; opening one marks it read, and issues, pull requests and releases open
//   their details while other kinds are only marked read. "只看未读" switches the filter.
// - Search: repositories (optionally by stars), issues, pull requests and users, each opening its page; the last 10
//   searches are kept.
// - A repository page has "简介 | 文件": the overview lists issues, pull requests, releases, commits, contributors,
//   branches, the owner and "open on a phone" (a QR code), then the README; files open level by level on the chosen
//   branch and text files are read directly. The dock stars and unstars.
// - A user page has the profile, repositories and stars. Issue / pull request pages have "正文 | 评论 N", and a comment
//   card opens in full.
// - Offline: lists and details go into the pack cache (per account); a page shows the last copy first, then asks the
//   host for a fresh one.

// 多语言：界面文字写中文，用 t() 包起来（固件 0.0.28 起有 os.t；老固件原样显示中文）。/ Multilingual: UI text in
// Chinese wrapped in t() (os.t from firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const STATES = [["open", N_("进行中")], ["closed", N_("已关闭")]];
const STATE_NAMES = { open: N_("进行中"), closed: N_("已关闭"), merged: N_("已合并"), draft: N_("草稿"), not_planned: N_("不做了") };
const TYPE_NAMES = { Issue: N_("Issue"), PullRequest: N_("PR"), Release: N_("新版本"), Discussion: N_("讨论"), Commit: N_("提交"), CheckSuite: N_("检查") };
const REASONS = { mention: N_("提到你"), team_mention: N_("提到你的团队"), review_requested: N_("请你审查"), assign: N_("指派给你"), author: N_("你发起的"), comment: N_("你评论过"), subscribed: N_("关注的仓库"), state_change: N_("状态变了"), ci_activity: N_("CI"), security_alert: N_("安全提醒") };
const SEARCH_TYPES = [["repo", N_("仓库")], ["issue", N_("Issue")], ["pr", N_("PR")], ["user", N_("用户")]];
// 列表页的种类：fn 是宿主函数，row 是一行怎么画，filters 是顶上的分段（arg 是交给宿主的参数名），fixed 是固定参数。
// List page kinds: fn is the host function, row how a line is drawn, filters the tabs on top (arg the parameter
// name for the host), fixed the fixed arguments.
const LISTS = {
  myrepos: { fn: "myRepos", title: N_("我的仓库"), row: "repo", filters: [["own", N_("自己的")], ["all", N_("全部")]], arg: "type" },
  star: { fn: "starred", title: N_("星标"), row: "repo" },
  issue: { fn: "search", title: N_("我的 Issue"), row: "issue", filters: STATES, arg: "state", fixed: { kind: "issue" } },
  pr: { fn: "search", title: N_("我的 PR"), row: "issue", filters: STATES, arg: "state", fixed: { kind: "pr" } },
  orgs: { fn: "orgs", title: N_("组织"), row: "user" },
  userRepos: { fn: "userRepos", title: N_("仓库"), row: "repo" },
  userStars: { fn: "userStarred", title: N_("星标"), row: "repo" },
  repoIssues: { fn: "repoIssues", title: N_("Issue"), row: "issue", filters: STATES, arg: "state", fixed: { kind: "issue" } },
  repoPulls: { fn: "repoIssues", title: N_("PR"), row: "issue", filters: STATES, arg: "state", fixed: { kind: "pr" } },
  releases: { fn: "releases", title: N_("新版本"), row: "release" },
  commits: { fn: "commits", title: N_("提交"), row: "commit" },
  contributors: { fn: "contributors", title: N_("贡献者"), row: "user" },
  branches: { fn: "branches", title: N_("分支"), row: "branch" },
};
const KEEP = 60;                 // 每个列表在设备上最多留几条 / The most entries kept per list on the device
const RECENT = 10;               // 最近看过的仓库、最近的搜索各留几条 / Recent repositories and searches kept
const PACK = "data:gh.pack#";

let me = storage.get("me", "");
let tab = storage.get("tab", "home");             // 底栏的页：home、notif、search / The dock page
let unreadOnly = storage.get("unreadOnly", true);
let recent = storage.get("recent", []);           // 最近看过的仓库 / Recently viewed repositories
let searches = storage.get("searches", []);       // 最近的搜索 / Recent searches
let stype = storage.get("stype", "repo");         // 搜索的种类 / Search kind
let byStars = storage.get("byStars", false);      // 仓库搜索按星数排 / Repository search by stars
let stack = [];          // 打开的页面，最上面的在最后 / Open pages, the top one last
let notif = null;        // 通知 {items, next}（打包缓存里有上次的）/ Notifications (the last ones in the pack cache)
let found = null;        // 搜索结果 {q, type, items, next, total} / Search results
let query = "";
let flow = null;         // 登录中：{code, url, until, interval} / Signing in
let busy = "";
let note = "";
let dialog = null;
let rate = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");

function save() {
  storage.set("me", me);
  storage.set("tab", tab);
  storage.set("unreadOnly", unreadOnly);
  storage.set("recent", recent);
  storage.set("searches", searches);
  storage.set("stype", stype);
  storage.set("byStars", byStars);
}

// 长正文合成几块 text：一页最多 32 块（0.0.36 以前 16 块），多的不画。代码文件按行接（sep 是 "\n"）。most 是最多
// 几块。/ Long text joined into a few text blocks: a page draws at most 32 (16 before 0.0.36). Code files join by
// lines (sep "\n"); most caps the blocks.
function chunks(parts, sep = "\n\n", max = 3000, most = 26) {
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
  return out.slice(0, most);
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
const notifKey = () => key("n", me + (unreadOnly ? ":unread" : ":all"));

/* ---- 登录 / Sign-in ---- */

async function checkStatus() {
  try {
    const r = await remote.call("status", {});
    rate = r.rate;
    if (r.login !== me) {
      // 换了账号或退出了：上一个账号的“最近”不留，列表缓存按账号分开。/ A different account or signed out: the last
      // account's recent lists go; list caches are kept per account.
      if (me) {
        recent = [];
        searches = [];
      }
      me = r.login;
      notif = null;
      found = null;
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
        tab = "home";
        save();
        return draw();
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
    body.push({ type: "text", text: t("第三方 GitHub 客户端（不是 GitHub 官方的）：看通知、自己的仓库、我参与的 Issue 和 PR、星标，搜索任意仓库和用户。") });
    body.push({ type: "text", text: t("登录用 GitHub 的设备授权：点下面的按钮，再在手机或电脑上打开网址、输入设备上显示的码。登录令牌只存在宿主上，不进设备。") });
    if (busy) body.push({ type: "text", text: busy });
    if (note) body.push({ type: "text", text: note });
    body.push({ type: "button", text: t("登录 GitHub"), primary: true, disabled: !!busy, onTap: startLogin });
  }
  ui.render({ title: t("GitHub 阅读器"), back: true, body });
}

/* ---- 底栏的三页：主页、通知、搜索 / The three dock pages: home, notifications, search ---- */

function dockTabs(refresh, canRefresh) {
  const go = (to) => () => {
    stack = [];
    tab = to;
    note = "";
    save();
    if (to === "notif" && !notif) loadNotif(false);
    else draw();
  };
  return [
    { text: t("主页"), icon: "apps", onTap: go("home") },
    { text: t("通知"), icon: "bubble", onTap: go("notif") },
    { text: t("搜索"), icon: "search", onTap: go("search") },
    { text: t("刷新"), icon: "refresh", disabled: !!busy || !canRefresh, onTap: refresh },
    { text: t("账号"), icon: "gear", onTap: openAccount },
  ];
}

function homePage() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  body.push(
    { type: "row", icon: "app", text: me, sub: t("我的主页"), chevron: true, onTap() { openUser(me); } },
    { type: "row", icon: "folder", text: t("我的仓库"), chevron: true, onTap() { openList("myrepos", {}); } },
    { type: "row", icon: "heart", text: t("星标"), chevron: true, onTap() { openList("star", {}); } },
    { type: "row", icon: "bubble", text: t("我的 Issue"), chevron: true, onTap() { openList("issue", {}); } },
    { type: "row", icon: "list", text: t("我的 PR"), chevron: true, onTap() { openList("pr", {}); } },
    { type: "row", icon: "apps", text: t("组织"), chevron: true, onTap() { openList("orgs", {}); } },
  );
  if (recent.length) {
    body.push({ type: "section", text: t("最近看过") });
    for (const r of recent) body.push({ type: "row", text: r, chevron: true, onTap() { openRepo(r); } });
  }
  ui.render({ title: t("GitHub 阅读器"), back: true, body, dock: dockTabs(() => checkStatus().then(draw), true), dialog: dialog || undefined }, { keepPage: "home" });
}

/* ---- 通知 / Notifications ---- */

async function loadNotif(fresh, more) {
  if (!notif) notif = kept(notifKey()) || null;
  const pg = more ? notif && notif.next : 1;
  if (!pg) return draw();
  busy = more ? t("正在取更多…") : t("正在取…");
  note = "";
  draw();
  try {
    const r = await remote.call("notifications", { all: !unreadOnly, page: pg, fresh });
    const old = more ? notif.items : [];
    const have = new Set(old.map((x) => x.id));
    const items = [...old, ...r.items.filter((x) => !have.has(x.id))].slice(0, KEEP);
    notif = { items, next: r.next && items.length < KEEP ? pg + 1 : 0 };
    fs.writeText(notifKey(), JSON.stringify(notif));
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
    fs.writeText(notifKey(), JSON.stringify(notif));
    remote.call("markRead", { id: n.id }).catch((e) => {
      n.unread = true;
      note = t("没标成已读：{why}", { why: e.message });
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

function notifPage() {
  const body = [{
    type: "toggle",
    text: t("只看未读"),
    value: unreadOnly,
    onChange(v) {
      unreadOnly = v;
      notif = null;
      save();
      loadNotif(false);
    },
  }];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const items = (notif && notif.items) || [];
  if (notif && !items.length && !busy && !note) body.push({ type: "text", text: unreadOnly ? t("没有未读通知。") : t("没有通知。") });
  for (const n of items) body.push(notifCard(n));
  if (items.length && !busy && notif.next) body.push({ type: "button", text: t("加载更多"), onTap: () => loadNotif(false, true) });
  ui.render({ title: t("通知"), back: true, body, dock: dockTabs(() => loadNotif(true), true) }, { keepPage: "notif-" + unreadOnly });
}

/* ---- 搜索 / Search ---- */

async function runSearch(q, more) {
  q = String(q || "").trim();
  if (!q) return draw();
  query = q;
  if (!more) {
    searches = [q, ...searches.filter((x) => x !== q)].slice(0, RECENT);
    found = { q, type: stype, items: [], next: 1, total: 0 };
    save();
  }
  const f = found;
  const pg = f.next;
  if (!pg) return;
  busy = t("正在搜索…");
  note = "";
  draw();
  try {
    let r;
    if (f.type === "repo") r = await remote.call("searchRepos", { q, stars: byStars, page: pg });
    else if (f.type === "user") r = await remote.call("searchUsers", { q, page: pg });
    else r = await remote.call("searchIssues", { q, kind: f.type, page: pg });
    if (found !== f) return;
    const have = new Set(f.items.map((x) => x.id));
    f.items = [...f.items, ...r.items.filter((x) => !have.has(x.id))].slice(0, 300);
    f.next = r.next && f.items.length < 300 ? pg + 1 : 0;
    if (!f.items.length) note = t("没搜到。");
  } catch (e) {
    note = t("没搜成：{why}", { why: e.message });
  }
  busy = "";
  draw();
}

function searchPage() {
  const body = [
    { type: "input", text: t("搜索词"), value: query, chinese: true, placeholder: t("仓库名、关键词或用户名"), onSubmit(v) { runSearch(v); } },
    {
      type: "tabs",
      items: SEARCH_TYPES.map(([, s]) => t(s)),
      value: Math.max(0, SEARCH_TYPES.findIndex(([id]) => id === stype)),
      onChange(i) {
        stype = SEARCH_TYPES[i][0];
        save();
        if (query) runSearch(query);
        else draw();
      },
    },
  ];
  if (stype === "repo") body.push({ type: "toggle", text: t("按星数排"), value: byStars, onChange(v) { byStars = v; save(); if (query) runSearch(query); else draw(); } });
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (found && found.items.length) {
    for (const x of found.items) body.push(rowFor(found.type === "user" ? "user" : found.type === "repo" ? "repo" : "issue", x, null));
    if (found.next && !busy) body.push({ type: "button", text: t("加载更多"), onTap: () => runSearch(found.q, true) });
  } else if (!busy && searches.length) {
    body.push({ type: "section", text: t("最近的搜索") });
    for (const q of searches) body.push({ type: "row", text: q, chevron: true, onTap() { runSearch(q); } });
  }
  ui.render({ title: t("搜索"), back: true, body, dock: dockTabs(() => runSearch(query), !!query) }, { keepPage: "search-" + (found ? found.q + found.type : "") });
}

/* ---- 通用列表页 / The general list page ---- */

function listArgs(p) {
  const s = LISTS[p.spec];
  const a = { ...(s.fixed || {}), ...p.args };
  if (s.arg) a[s.arg] = p.filter;
  return a;
}
const listKey = (p) => key("l", me + ":" + p.spec + JSON.stringify(listArgs(p)));

// 打开一个列表：先显示打包缓存里上次的，再向宿主要（宿主几分钟内的重复请求不去 GitHub）。sub 是列表上方的小标题
// （仓库名、用户名），pick 是分支列表选中一个时调的。/ Open a list: show the last copy from the pack cache first, then
// ask the host (which does not go to GitHub for a repeat within a few minutes). sub is the small heading above the
// list (a repository or user name); pick is called when a branch is chosen.
function openList(spec, args, sub, pick) {
  const s = LISTS[spec];
  const p = { kind: "list", spec, args, sub: sub || "", pick, filter: s.filters ? s.filters[0][0] : "", items: null, next: 0 };
  stack.push(p);
  note = "";
  loadList(p, false, false);
}

async function loadList(p, fresh, more) {
  const s = LISTS[p.spec];
  if (!more && !p.items) {
    const c = kept(listKey(p));
    if (c) {
      p.items = c.items;
      p.next = c.next;
    }
  }
  const pg = more ? p.next : 1;
  if (!pg) return draw();
  busy = more ? t("正在取更多…") : t("正在取…");
  note = "";
  draw();
  const k = listKey(p);
  try {
    const r = await remote.call(s.fn, { ...listArgs(p), page: pg, fresh });
    if (listKey(p) !== k) return;    // 取的时候换了分段 / The tab changed meanwhile
    const old = more ? p.items || [] : [];
    const have = new Set(old.map((x) => x.id));
    p.items = [...old, ...r.items.filter((x) => !have.has(x.id))].slice(0, KEEP * 5);
    p.next = r.next && p.items.length < KEEP * 5 ? pg + 1 : 0;
    fs.writeText(k, JSON.stringify({ items: p.items.slice(0, KEEP), next: p.items.length > KEEP ? 0 : p.next }));
  } catch (e) {
    note = p.items ? t("没取到最新的（{why}），显示的是之前存的。", { why: e.message }) : t("没取到：{why}", { why: e.message });
    if ((await checkStatus()) && !me) return draw();
  }
  busy = "";
  if (top() === p) draw();
}

// 列表里一行怎么画。/ How one line of a list is drawn.
function rowFor(kind, x, p) {
  if (kind === "repo") {
    return { type: "row", text: x.repo, sub: join([x.priv ? t("私有") : "", x.fork ? t("复刻") : "", x.lang, "★ " + x.stars, x.desc]), chevron: true, onTap() { openRepo(x.repo); } };
  }
  if (kind === "issue") {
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
  if (kind === "user") {
    return { type: "row", text: x.login, sub: x.n ? t("{n} 次提交", { n: x.n }) : x.org ? t("组织") : x.desc || undefined, chevron: true, onTap() { openUser(x.login); } };
  }
  if (kind === "release") {
    return { type: "row", text: x.title || x.tag, sub: join([x.tag, x.pre ? t("预发布") : "", x.time]), chevron: true, onTap() { openRelease({ repo: p.args.repo, id: x.id, title: x.title }); } };
  }
  if (kind === "commit") {
    const first = x.msg.split("\n")[0];
    return {
      type: "post",
      avatar: false,
      author: x.author || "?",
      meta: join([x.sha, x.time]),
      text: first,
      lines: 2,
      onTap() { stack.push({ kind: "comment", head: t("提交"), c: { u: x.author, t: join([x.sha, x.time]), c: x.msg } }); note = ""; draw(); },
    };
  }
  // 分支：选中的打勾，点一个就回仓库页换成它。/ Branches: the chosen one is ticked; tapping one goes back to the
  // repository page with it.
  return { type: "row", text: x.name, check: p.args.current === x.name, onTap() { stack.pop(); if (p.pick) p.pick(x.name); else draw(); } };
}

function listPage(p) {
  const s = LISTS[p.spec];
  const body = [];
  if (p.sub) body.push({ type: "section", text: p.sub });
  if (s.filters) {
    body.push({
      type: "tabs",
      items: s.filters.map(([, x]) => t(x)),
      value: Math.max(0, s.filters.findIndex(([id]) => id === p.filter)),
      onChange(i) {
        p.filter = s.filters[i][0];
        p.items = null;
        p.next = 0;
        loadList(p, false, false);
      },
    });
  }
  body.push(...header());
  const items = p.items || [];
  if (p.items && !items.length && !busy && !note) body.push({ type: "text", text: t("没有内容。") });
  for (const x of items) body.push(rowFor(s.row, x, p));
  if (items.length && !busy && p.next) body.push({ type: "button", text: t("加载更多"), onTap: () => loadList(p, false, true) });
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap: () => loadList(p, true, false) }];
  ui.render({ title: t(s.title), back: true, body, dock }, { keepPage: "l-" + listKey(p) });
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
  const p = { kind: "repo", repo, tab: 0, dir: "", dirs: {}, branch: "", key: key("p", repo) };
  recent = [repo, ...recent.filter((x) => x !== repo)].slice(0, RECENT);
  save();
  stack.push(p);
  note = "";
  fill(p, "repo", { repo }, false);
}

function openFile(repo, path, ref) {
  const p = { kind: "file", repo, path, ref: ref || "", key: key("f", repo + "@" + (ref || "") + ":" + path) };
  stack.push(p);
  note = "";
  fill(p, "file", { repo, path, ref: p.ref }, false);
}

function openUser(login) {
  const p = { kind: "user", login, key: key("u", login) };
  stack.push(p);
  note = "";
  fill(p, "user", { login }, false);
}

// 在手机上打开：显示网址的二维码。/ Open on a phone: a QR code of the address.
function openQr(title, url) {
  stack.push({ kind: "qr", title, url });
  note = "";
  draw();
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

function header() {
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
  }, ...header()];
  if (p.tab === 0) {
    body.push({ type: "post", avatar: false, author: p.repo + "#" + p.number, meta: d ? join([t(STATE_NAMES[d.state] || d.state), d.author, d.time]) : "", text: (d && d.title) || p.title, lines: 0 });
    if (d) {
      if (d.labels.length) body.push({ type: "text", text: t("标签：{list}", { list: d.labels.join(", ") }) });
      if (d.pr) body.push({ type: "text", text: t("{head} 合并到 {base} · {commits} 个提交 · {files} 个文件 · +{add} -{del}", d.pr) });
      for (const c of chunks(d.body)) body.push({ type: "text", text: c });
      if (!d.body.length) body.push({ type: "text", text: t("（没有正文）") });
      if (d.cut) body.push({ type: "text", text: t("正文太长，只显示了前面一部分。") });
      body.push({ type: "row", text: p.repo, sub: t("打开仓库"), chevron: true, onTap() { openRepo(p.repo); } });
      if (d.url) body.push({ type: "row", text: t("在手机上打开"), sub: t("显示网址的二维码"), chevron: true, onTap() { openQr(p.title || d.title, d.url); } });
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
  const body = [{ type: "post", avatar: false, author: p.c.u, meta: p.c.t, text: p.title || "", lines: 2 }];
  for (const c of chunks([p.c.c])) body.push({ type: "text", text: c });
  ui.render({ title: p.head || t("评论"), back: true, body });
}

function releasePage(p) {
  const d = p.data;
  const body = header();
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
    const r = await remote.call("tree", { repo: p.repo, path: dir, ref: p.branch, fresh });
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
  const br = p.branch || (d && d.branch) || "";
  const body = [{
    type: "tabs",
    items: [t("简介"), t("文件")],
    value: p.tab,
    onChange(i) {
      p.tab = i;
      note = "";
      if (i === 1 && !p.dirs[p.dir]) loadDir(p, p.dir, false);
      else draw();
    },
  }, ...header()];
  if (p.tab === 0) {
    body.push({
      type: "post",
      avatar: false,
      author: p.repo,
      meta: d ? join([d.private ? t("私有") : "", d.lang, "★ " + d.stars, d.starred ? t("已点星") : "", d.archived ? t("已归档") : ""]) : "",
      text: (d && d.desc) || "",
      lines: 0,
    });
    if (d) {
      const facts = join([t("{n} 个复刻", { n: d.forks }), t("{n} 人关注", { n: d.watchers || 0 }), d.license, d.time ? t("更新于 {time}", { time: d.time }) : ""]);
      body.push({ type: "text", text: [facts, d.parent ? t("复刻自 {repo}", { repo: d.parent }) : "", d.homepage].filter(Boolean).join("\n") });
      const repo = p.repo;
      body.push(
        { type: "row", text: t("Issue"), chevron: true, onTap() { openList("repoIssues", { repo }, repo); } },
        { type: "row", text: t("PR"), chevron: true, onTap() { openList("repoPulls", { repo }, repo); } },
        { type: "row", text: t("新版本"), chevron: true, onTap() { openList("releases", { repo }, repo); } },
        { type: "row", text: t("提交"), value: br, chevron: true, onTap() { openList("commits", { repo, branch: p.branch }, repo + "@" + br); } },
        { type: "row", text: t("贡献者"), chevron: true, onTap() { openList("contributors", { repo }, repo); } },
        {
          type: "row",
          text: t("分支"),
          value: br,
          chevron: true,
          onTap() {
            openList("branches", { repo, current: br }, repo, (name) => {
              p.branch = name === d.branch ? "" : name;
              p.dirs = {};
              p.dir = "";
              draw();
            });
          },
        },
      );
      if (d.owner) body.push({ type: "row", text: d.owner, sub: d.ownerOrg ? t("所属组织") : t("所有者"), chevron: true, onTap() { openUser(d.owner); } });
      body.push({ type: "row", text: t("在手机上打开"), sub: t("显示网址的二维码"), chevron: true, onTap() { openQr(p.repo, d.url || "https://github.com/" + p.repo); } });
      body.push({ type: "section", text: "README" });
      for (const c of chunks(d.readme, "\n\n", 3000, 20)) body.push({ type: "text", text: c });
      if (!d.readme.length) body.push({ type: "text", text: t("这个仓库没有 README。") });
      if (d.cut) body.push({ type: "text", text: t("README 太长，只显示了前面一部分。") });
    }
  } else {
    body.push({ type: "section", text: p.repo + (p.branch ? "@" + p.branch : "") + "/" + p.dir });
    if (p.dir) {
      const up = p.dir.split("/").slice(0, -1).join("/");
      body.push({ type: "row", text: t("‹ 上一级"), onTap() { if (p.dirs[up]) { p.dir = up; draw(); } else loadDir(p, up, false); } });
    }
    for (const e of p.dirs[p.dir] || []) {
      if (e.dir) body.push({ type: "row", text: e.name + "/", chevron: true, onTap() { if (p.dirs[e.path]) { p.dir = e.path; draw(); } else loadDir(p, e.path, false); } });
      else body.push({ type: "row", text: e.name, value: size(e.size), onTap() { openFile(p.repo, e.path, p.branch); } });
    }
  }
  const dock = [
    { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { if (p.tab === 1) loadDir(p, p.dir, true); else fill(p, "repo", { repo: p.repo }, true); } },
    { text: d && d.starred ? t("取消星标") : t("点星"), icon: "heart", disabled: !!busy || !d, onTap() { toggleStar(p); } },
  ];
  ui.render({ title: p.repo.split("/")[1] || p.repo, back: true, body, dock }, { keepPage: "p-" + p.key + "-" + p.tab + "-" + p.branch + "-" + p.dir });
}

function userPage(p) {
  const d = p.data;
  const body = header();
  body.push({
    type: "post",
    author: p.login,
    meta: d ? join([d.name, d.org ? t("组织") : "", d.company, d.location]) : "",
    text: (d && d.bio) || "",
    lines: 0,
  });
  if (d) {
    const facts = d.org ? t("{n} 个公开仓库", { n: d.repos }) : join([t("{n} 个公开仓库", { n: d.repos }), t("{n} 个关注者", { n: d.followers }), t("关注了 {n} 人", { n: d.following })]);
    body.push({ type: "text", text: [facts, d.blog].filter(Boolean).join("\n") });
    const login = p.login;
    body.push({ type: "row", icon: "folder", text: t("仓库"), chevron: true, onTap() { openList("userRepos", { user: login, org: d.org }, login); } });
    if (!d.org) body.push({ type: "row", icon: "heart", text: t("星标"), chevron: true, onTap() { openList("userStars", { user: login }, login); } });
    body.push({ type: "row", text: t("在手机上打开"), sub: t("显示网址的二维码"), chevron: true, onTap() { openQr(login, d.url); } });
  }
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { fill(p, "user", { login: p.login }, true); } }];
  ui.render({ title: p.login, back: true, body, dock });
}

function qrPage(p) {
  ui.render({
    title: t("在手机上打开"),
    back: true,
    body: [
      { type: "section", text: p.title },
      { type: "qr", value: p.url, size: 320 },
      { type: "text", text: p.url },
      { type: "text", text: t("用手机扫码，在浏览器或 GitHub 应用里接着看。") },
    ],
  });
}

function filePage(p) {
  const d = p.data;
  const body = [{ type: "section", text: p.repo + (p.ref ? "@" + p.ref : "") + "/" + p.path }, ...header()];
  if (d) {
    for (const c of d.md ? chunks(d.text) : chunks(d.text, "\n")) body.push({ type: "text", text: c });
    if (!d.text.length || (d.text.length === 1 && !d.text[0])) body.push({ type: "text", text: t("（空文件）") });
    if (d.cut) body.push({ type: "text", text: t("文件太长，只显示了前面一部分。") });
  }
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { fill(p, "file", { repo: p.repo, path: p.path, ref: p.ref }, true); } }];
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
    recent = [];
    searches = [];
    notif = null;
    found = null;
    query = "";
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
  if (!p) return tab === "notif" ? notifPage() : tab === "search" ? searchPage() : homePage();
  if (p.kind === "list") return listPage(p);
  if (p.kind === "user") return userPage(p);
  if (p.kind === "qr") return qrPage(p);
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
  if (ok && me && tab === "notif") loadNotif(false);
})();
