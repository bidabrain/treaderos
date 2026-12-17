// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// GitHub 阅读器（宿主部分），对着一个模拟的 GitHub（不真连网）：设备流程登录（等待、放慢、拿到令牌、令牌不交给设备）、
// 请求头、ETag 缓存（304 用存的、短时间内不再问）、限流和 401 的说法、通知和标已读、我参与的 Issue / PR、详情和评论、
// 星标、仓库 README / 目录 / 文件、二进制和超大文件、退出登录清缓存；还有 Markdown 转文字。
// Reader for GitHub (host half) against a fake GitHub (no real network): device-flow sign-in (pending, slow_down,
// the token, which never reaches the device), request headers, the ETag cache (304s served from it, no repeat within
// a short time), rate-limit and 401 messages, notifications and marking read, my issues / pull requests, details and
// comments, stars, a repository's README / folders / files, binary and oversized files, sign-out clearing the cache;
// and Markdown into text.

import assert from "node:assert/strict";
import { test } from "node:test";

const gh = await import("../../apps/dev.github/server.js");
const { mdText } = await import("../../apps/dev.github/md.js");

const TOKEN = "gho_testtoken";
const b64 = (s) => Buffer.from(s).toString("base64");

function fakeGitHub() {
  const seen = [];
  const f = { seen, clientIds: [], polls: 0, rateLimited: false, revoked: false, starred: false, notifEtag: '"n1"' };
  f.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || "GET";
    const h = opts.headers || {};
    seen.push(method + " " + u.hostname + u.pathname + u.search);
    if (u.hostname === "github.com") {
      assert.equal(h.accept, "application/json");
      const body = JSON.parse(opts.body);
      if (u.pathname === "/login/device/code") {
        if (body.client_id === "bad") return Response.json({ error: "Not Found" }, { status: 404 });
        if (body.client_id === "nodf") return Response.json({ error: "device_flow_disabled" });
        assert.equal(body.scope, "notifications public_repo");
        f.clientIds.push(body.client_id);
        return Response.json({ device_code: "DEV123", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 899, interval: 5 });
      }
      if (u.pathname === "/login/oauth/access_token") {
        assert.equal(body.device_code, "DEV123");
        assert.equal(body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
        f.polls++;
        if (f.polls === 1) return Response.json({ error: "authorization_pending" });
        if (f.polls === 2) return Response.json({ error: "slow_down", interval: 10 });
        return Response.json({ access_token: TOKEN, token_type: "bearer", scope: "notifications,public_repo" });
      }
    }
    assert.equal(u.hostname, "api.github.com");
    assert.equal(h.authorization, "Bearer " + TOKEN);
    assert.equal(h["x-github-api-version"], "2022-11-28");
    assert.ok(h["user-agent"]);
    if (f.revoked) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (f.rateLimited)
      return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) } });
    const rl = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4990", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) };
    const p = u.pathname;
    if (p === "/user") return Response.json({ login: "octo", name: "Octo Person" }, { headers: rl });
    if (p === "/notifications") {
      if (h["if-none-match"] === f.notifEtag) return new Response(null, { status: 304, headers: rl });
      return Response.json([
        { id: "101", unread: true, reason: "mention", updated_at: "2026-12-17T08:00:00Z", subject: { title: "Crash on start", type: "Issue", url: "https://api.github.com/repos/acme/tool/issues/7" }, repository: { full_name: "acme/tool" } },
        { id: "102", unread: true, reason: "subscribed", updated_at: "2026-12-16T08:00:00Z", subject: { title: "v2.0", type: "Release", url: "https://api.github.com/repos/acme/tool/releases/555" }, repository: { full_name: "acme/tool" } },
        { id: "103", unread: false, reason: "ci_activity", updated_at: "2026-12-15T08:00:00Z", subject: { title: "CI failed", type: "CheckSuite", url: null }, repository: { full_name: "acme/tool" } },
      ], { headers: { ...rl, etag: f.notifEtag, link: '<https://api.github.com/notifications?page=2>; rel="next"' } });
    }
    if (p === "/notifications/threads/101" && method === "PATCH") return new Response(null, { status: 205, headers: rl });
    if (p === "/search/issues" && !u.searchParams.get("q").startsWith("involves:")) {
      assert.equal(u.searchParams.get("q"), "crash 中文 is:issue");
      return Response.json({ total_count: 1, items: [{ number: 3, title: "Crash", state: "closed", comments: 0, updated_at: "2026-12-01T00:00:00Z", repository_url: "https://api.github.com/repos/other/lib", user: { login: "zed" } }] }, { headers: rl });
    }
    if (p === "/search/repositories") {
      assert.equal(u.searchParams.get("q"), "tool");
      f.repoSort = u.searchParams.get("sort");
      return Response.json({ total_count: 1, items: [{ full_name: "acme/tool", description: "A tool", language: "Go", stargazers_count: 42, pushed_at: "2026-12-01T00:00:00Z" }] }, { headers: { ...rl, link: '<https://api.github.com/search/repositories?page=2>; rel="next"' } });
    }
    if (p === "/search/users") return Response.json({ items: [{ login: "octo", type: "User" }, { login: "acme", type: "Organization" }, { login: "bad/name", type: "User" }] }, { headers: rl });
    if (p === "/user/repos") {
      f.affiliation = u.searchParams.get("affiliation");
      return Response.json([{ full_name: "octo/secret", private: true, fork: false, stargazers_count: 0, pushed_at: "2026-12-02T00:00:00Z" }, { full_name: "octo/fork", fork: true }], { headers: rl });
    }
    if (p === "/user/orgs") return Response.json([{ login: "acme", description: "Acme Inc" }], { headers: rl });
    if (p === "/users/octo") return Response.json({ login: "octo", name: "Octo Person", type: "User", bio: "Hi", public_repos: 5, followers: 10, following: 2 }, { headers: rl });
    if (p === "/users/acme") return Response.json({ login: "acme", type: "Organization", public_repos: 30 }, { headers: rl });
    if (p === "/orgs/acme/repos") return Response.json([{ full_name: "acme/tool" }], { headers: rl });
    if (p === "/users/octo/repos" || p === "/users/octo/starred") return Response.json([{ full_name: "octo/pub" }], { headers: rl });
    if (p === "/repos/acme/tool/issues") return Response.json([
      { number: 7, title: "Crash on start", state: "open", comments: 2, user: { login: "octo" }, updated_at: "2026-12-17T08:00:00Z" },
      { number: 9, title: "Add feature", state: "open", pull_request: {}, user: { login: "amy" } },
    ], { headers: rl });
    if (p === "/repos/acme/tool/pulls") return Response.json([{ number: 9, title: "Add feature", state: "closed", merged_at: "2026-12-12T00:00:00Z", head: {}, user: { login: "amy" } }], { headers: rl });
    if (p === "/repos/acme/tool/releases") return Response.json([{ id: 555, name: "", tag_name: "v2.0", prerelease: true, published_at: "2026-12-16T08:00:00Z" }], { headers: rl });
    if (p === "/repos/acme/tool/commits") {
      f.commitSha = u.searchParams.get("sha");
      return Response.json([{ sha: "abcdef1234567", author: null, commit: { message: "Fix crash\n\nLonger text", author: { name: "Amy", date: "2026-12-12T00:00:00Z" } } }], { headers: rl });
    }
    if (p === "/repos/acme/tool/contributors") return Response.json([{ login: "amy", contributions: 12 }], { headers: rl });
    if (p === "/repos/acme/empty/contributors") return new Response(null, { status: 204, headers: rl });
    if (p === "/repos/acme/tool/branches") return Response.json([{ name: "main" }, { name: "feat/x" }], { headers: rl });
    if (p === "/search/issues") {
      const q = u.searchParams.get("q");
      assert.match(q, /^involves:octo is:(issue|pr) is:open archived:false$/);
      const pr = q.includes("is:pr");
      return Response.json({ total_count: 1, items: [{
        number: pr ? 9 : 7, title: pr ? "Add feature" : "Crash on start", state: "open", comments: 2, updated_at: "2026-12-17T08:00:00Z",
        repository_url: "https://api.github.com/repos/acme/tool", user: { login: "octo" }, ...(pr ? { pull_request: { merged_at: null }, draft: true } : {}),
      }] }, { headers: rl });
    }
    if (p === "/repos/acme/tool/issues/7") return Response.json({ number: 7, title: "Crash on start", state: "open", user: { login: "octo" }, created_at: "2026-12-10T08:00:00Z", comments: 2, labels: [{ name: "bug" }], body: "## Steps\n\n1. Open it\n2. **Crash**\n\n![shot](https://user-images.githubusercontent.com/1.png)" }, { headers: rl });
    if (p === "/repos/acme/tool/issues/9") return Response.json({ number: 9, title: "Add feature", state: "open", user: { login: "amy" }, created_at: "2026-12-11T08:00:00Z", comments: 0, labels: [], body: "", pull_request: {} }, { headers: rl });
    if (p === "/repos/acme/tool/pulls/9") return Response.json({ merged: true, draft: false, head: { label: "amy:feat" }, base: { ref: "main" }, commits: 3, changed_files: 4, additions: 120, deletions: 8 }, { headers: rl });
    if (p === "/repos/acme/tool/issues/7/comments") return Response.json([{ user: { login: "amy" }, created_at: "2026-12-11T09:00:00Z", body: "Same here `v1.2`" }], { headers: rl });
    if (p === "/repos/acme/tool/releases/555") return Response.json({ name: "", tag_name: "v2.0", prerelease: false, author: { login: "octo" }, published_at: "2026-12-16T08:00:00Z", body: "- Faster\n- Smaller" }, { headers: rl });
    if (p === "/user/starred") return Response.json([{ full_name: "acme/tool", description: "A tool", language: "Go", stargazers_count: 42, pushed_at: "2026-12-01T00:00:00Z" }], { headers: rl });
    if (p === "/user/starred/acme/tool") {
      if (method === "PUT") { f.starred = true; return new Response(null, { status: 204, headers: rl }); }
      if (method === "DELETE") { f.starred = false; return new Response(null, { status: 204, headers: rl }); }
      return new Response(null, { status: f.starred ? 204 : 404, headers: rl });
    }
    if (p === "/repos/acme/tool") return Response.json({ full_name: "acme/tool", description: "A tool", language: "Go", stargazers_count: 42, forks_count: 3, open_issues_count: 1, default_branch: "main", pushed_at: "2026-12-01T00:00:00Z" }, { headers: rl });
    if (p === "/repos/acme/tool/readme") return Response.json({ name: "README.md", size: 30, content: b64("# Tool\n\nDoes [things](https://x.y).\n") }, { headers: rl });
    if (p === "/repos/acme/empty/readme") return Response.json({ message: "Not Found" }, { status: 404, headers: rl });
    if (p === "/repos/acme/empty") return Response.json({ full_name: "acme/empty" }, { headers: rl });
    if (p === "/repos/acme/tool/contents/" && u.searchParams.get("ref") === "feat/x") return Response.json([{ name: "new.txt", path: "new.txt", type: "file", size: 3 }], { headers: rl });
    if (p === "/repos/acme/tool/contents/") return Response.json([
      { name: "src", path: "src", type: "dir", size: 0 }, { name: "README.md", path: "README.md", type: "file", size: 30 }, { name: "a.go", path: "a.go", type: "file", size: 20 },
    ], { headers: rl });
    if (p === "/repos/acme/tool/contents/a.go") return Response.json({ type: "file", name: "a.go", size: 20, content: b64("package a\n\tfunc A() {}\n") }, { headers: rl });
    if (p === "/repos/acme/tool/contents/logo.png") return Response.json({ type: "file", name: "logo.png", size: 4, content: b64("\x89PNG\x00\x00") }, { headers: rl });
    if (p === "/repos/acme/tool/contents/huge.txt") return Response.json({ type: "file", name: "huge.txt", size: 300000, content: b64("z".repeat(300000)) }, { headers: rl });
    if (p === "/repos/acme/tool/contents/big.bin") return Response.json({ type: "file", name: "big.bin", size: 5 * 1048576, content: "" }, { headers: rl });
    return Response.json({ message: "Not Found" }, { status: 404, headers: rl });
  };
  return f;
}

function makeCtx(fake, settings = { clientId: "Iv1.abc" }) {
  const kv = {}, files = new Map();
  const ctx = {
    settings: () => settings,
    fetch: fake.fetch,
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; }, delete: async (k) => { delete kv[k]; } },
    files: {
      read: async (n) => { if (!files.has(n)) throw new Error("ENOENT"); return files.get(n); },
      write: async (n, d) => { files.set(n, Buffer.from(d)); },
      list: async () => [...files.keys()],
      remove: async (n) => { files.delete(n); },
    },
    log: () => {},
    warn: () => {},
  };
  return { ctx, kv, files };
}

// 跳过两次轮询之间要等的时间。/ Skip the wait GitHub asks for between polls.
async function poll(ctx, kv) {
  if (kv.pending) kv.pending.next = 0;
  return gh.loginPoll(ctx);
}

async function signedIn() {
  const fake = fakeGitHub();
  const c = makeCtx(fake);
  await gh.login(c.ctx);
  for (let i = 0; i < 3; i++) await poll(c.ctx, c.kv);
  return { fake, ...c };
}

test("device-flow sign-in waits, slows down, keeps the token on the host", async () => {
  const fake = fakeGitHub();
  const { ctx, kv } = makeCtx(fake);
  await assert.rejects(gh.notifications(ctx, {}), /还没登录/);
  const r = await gh.login(ctx);
  assert.deepEqual(r, { code: "WDJB-MJHT", url: "https://github.com/login/device", expires: 899, interval: 5 });
  assert.ok(!JSON.stringify(r).includes("DEV123"), "the device code stays on the host");
  assert.equal((await gh.loginPoll(ctx)).state, "pending", "too early: GitHub is not asked");
  assert.equal(fake.polls, 0);
  assert.equal((await poll(ctx, kv)).state, "pending");
  const slow = await poll(ctx, kv);
  assert.equal(slow.state, "pending");
  assert.equal(slow.interval, 10, "slow_down raises the interval");
  const done = await poll(ctx, kv);
  assert.deepEqual(done, { state: "done", login: "octo", name: "Octo Person" });
  assert.equal(kv.auth.token, TOKEN);
  assert.equal(kv.pending, undefined);
  const st = await gh.status(ctx);
  assert.equal(st.login, "octo");
  assert.ok(!JSON.stringify(st).includes(TOKEN), "status never carries the token");
});

test("sign-in uses the built-in OAuth App unless one is set, and explains a wrong one or a disabled device flow", async () => {
  const fake = fakeGitHub();
  assert.equal((await gh.login(makeCtx(fake, {}).ctx)).code, "WDJB-MJHT", "no setting needed");
  assert.deepEqual(fake.clientIds, ["Ov23limh67woXYKuIogw"]);
  await assert.rejects(gh.login(makeCtx(fakeGitHub(), { clientId: "bad" }).ctx), /Client ID 不对/);
  await assert.rejects(gh.login(makeCtx(fakeGitHub(), { clientId: "nodf" }).ctx), /Enable Device Flow/);
  const { ctx } = makeCtx(fakeGitHub());
  assert.equal((await gh.loginPoll(ctx)).state, "expired", "no pending sign-in");
});

test("notifications: mapped, cached briefly, then revalidated with the ETag; marking read", async () => {
  const { fake, ctx } = await signedIn();
  const r = await gh.notifications(ctx, {});
  assert.equal(r.next, true);
  assert.deepEqual(r.items[0], { id: "101", title: "Crash on start", type: "Issue", repo: "acme/tool", reason: "mention", unread: true, time: gh.when("2026-12-17T08:00:00Z"), num: 7 });
  assert.equal(r.items[1].rel, "555");
  assert.equal(r.items[2].num, undefined);
  const n = fake.seen.length;
  await gh.notifications(ctx, {});
  assert.equal(fake.seen.length, n, "within a few minutes GitHub is not asked again");
  const again = await gh.notifications(ctx, { fresh: true });
  assert.equal(fake.seen.length, n + 1, "a refresh asks GitHub");
  assert.deepEqual(again.items, r.items, "the 304 answer comes from the cache");
  assert.deepEqual(await gh.markRead(ctx, { id: "101" }), { ok: true });
  assert.ok(fake.seen.includes("PATCH api.github.com/notifications/threads/101"));
  await assert.rejects(gh.markRead(ctx, { id: "1/2" }), /编号/);
});

test("issues and pull requests I am in, details with Markdown as text, comments", async () => {
  const { ctx } = await signedIn();
  const is = await gh.search(ctx, { kind: "issue" });
  assert.deepEqual(is.items[0], { id: "acme/tool#7", repo: "acme/tool", number: 7, title: "Crash on start", user: "octo", state: "open", comments: 2, time: gh.when("2026-12-17T08:00:00Z"), pr: false });
  const prs = await gh.search(ctx, { kind: "pr" });
  assert.equal(prs.items[0].state, "draft");
  assert.equal(prs.items[0].pr, true);
  await assert.rejects(gh.search(ctx, { kind: "x" }));
  const d = await gh.issue(ctx, { repo: "acme/tool", number: 7 });
  assert.deepEqual(d.body, ["【Steps】", "1. Open it\n2. Crash", "〔图：shot〕"]);
  assert.deepEqual(d.labels, ["bug"]);
  assert.equal(d.pr, undefined);
  const p = await gh.issue(ctx, { repo: "acme/tool", number: 9 });
  assert.equal(p.state, "merged");
  assert.deepEqual(p.pr, { head: "amy:feat", base: "main", commits: 3, files: 4, add: 120, del: 8 });
  const c = await gh.comments(ctx, { repo: "acme/tool", number: 7 });
  assert.deepEqual(c.list, [{ u: "amy", t: gh.when("2026-12-11T09:00:00Z"), c: "Same here v1.2" }]);
  const rel = await gh.release(ctx, { repo: "acme/tool", id: "555" });
  assert.equal(rel.title, "v2.0");
  assert.deepEqual(rel.body, ["· Faster\n· Smaller"]);
  await assert.rejects(gh.issue(ctx, { repo: "../etc", number: 1 }), /仓库名/);
  await assert.rejects(gh.issue(ctx, { repo: "acme/tool", number: "x" }), /编号/);
});

test("stars, a repository's README, folders and files", async () => {
  const { fake, ctx } = await signedIn();
  const s = await gh.starred(ctx, {});
  assert.deepEqual(s.items[0], { id: "acme/tool", repo: "acme/tool", desc: "A tool", lang: "Go", stars: 42, time: gh.when("2026-12-01T00:00:00Z"), priv: false, fork: false });
  const r = await gh.repo(ctx, { repo: "acme/tool" });
  assert.deepEqual(r.readme, ["【Tool】", "Does things."]);
  assert.equal(r.starred, false);
  assert.deepEqual(await gh.star(ctx, { repo: "acme/tool", on: true }), { starred: true });
  assert.ok(fake.seen.includes("PUT api.github.com/user/starred/acme/tool"));
  assert.equal((await gh.repo(ctx, { repo: "acme/tool" })).starred, true, "the star check is never served stale");
  assert.equal((await gh.repo(ctx, { repo: "acme/empty" })).readme.length, 0, "no README is not an error");
  const tr = await gh.tree(ctx, { repo: "acme/tool", path: "" });
  assert.deepEqual(tr.items.map((x) => x.name), ["src", "a.go", "README.md"], "folders first");
  const f = await gh.file(ctx, { repo: "acme/tool", path: "a.go" });
  assert.deepEqual(f.text, ["package a\n  func A() {}"]);
  assert.equal(f.md, false);
  await assert.rejects(gh.file(ctx, { repo: "acme/tool", path: "logo.png" }), /二进制/);
  await assert.rejects(gh.file(ctx, { repo: "acme/tool", path: "big.bin" }), /太大/);
  await assert.rejects(gh.file(ctx, { repo: "acme/tool", path: "../x" }), /路径/);
});

test("my repositories, organisations, users, search, and a repository's lists", async () => {
  const { fake, ctx } = await signedIn();
  const mine = await gh.myRepos(ctx, {});
  assert.equal(fake.affiliation, "owner");
  assert.deepEqual(mine.items.map((x) => [x.repo, x.priv, x.fork]), [["octo/secret", true, false], ["octo/fork", false, true]]);
  await gh.myRepos(ctx, { type: "all" });
  assert.equal(fake.affiliation, "owner,collaborator,organization_member");
  assert.deepEqual((await gh.orgs(ctx, {})).items, [{ id: "acme", login: "acme", desc: "Acme Inc" }]);
  const u = await gh.user(ctx, { login: "octo" });
  assert.equal(u.followers, 10);
  assert.equal(u.org, false);
  assert.equal(u.url, "https://github.com/octo");
  assert.equal((await gh.user(ctx, { login: "acme" })).org, true);
  await assert.rejects(gh.user(ctx, { login: "../x" }), /用户名/);
  assert.equal((await gh.userRepos(ctx, { user: "acme", org: true })).items[0].repo, "acme/tool");
  assert.equal((await gh.userRepos(ctx, { user: "octo" })).items[0].repo, "octo/pub");
  assert.equal((await gh.userStarred(ctx, { user: "octo" })).items[0].repo, "octo/pub");

  const sr = await gh.searchRepos(ctx, { q: " tool " });
  assert.equal(sr.items[0].repo, "acme/tool");
  assert.equal(sr.next, true);
  assert.equal(fake.repoSort, null, "relevance by default");
  await gh.searchRepos(ctx, { q: "tool", stars: true });
  assert.equal(fake.repoSort, "stars");
  await assert.rejects(gh.searchRepos(ctx, { q: "  " }), /搜索词/);
  await assert.rejects(gh.searchRepos(ctx, { q: "x".repeat(201) }), /搜索词/);
  const si = await gh.searchIssues(ctx, { q: "crash  中文", kind: "issue" });
  assert.deepEqual([si.items[0].id, si.items[0].state, si.total], ["other/lib#3", "closed", 1]);
  assert.deepEqual((await gh.searchUsers(ctx, { q: "o" })).items, [{ id: "octo", login: "octo", org: false }, { id: "acme", login: "acme", org: true }]);

  const ri = await gh.repoIssues(ctx, { repo: "acme/tool" });
  assert.deepEqual(ri.items.map((x) => x.number), [7], "pull requests are left out of issues");
  const rp = await gh.repoIssues(ctx, { repo: "acme/tool", kind: "pr", state: "closed" });
  assert.deepEqual([rp.items[0].state, rp.items[0].pr, rp.items[0].repo], ["merged", true, "acme/tool"]);
  assert.deepEqual((await gh.releases(ctx, { repo: "acme/tool" })).items[0], { id: "555", title: "v2.0", tag: "v2.0", pre: true, draft: false, time: gh.when("2026-12-16T08:00:00Z") });
  const cm = await gh.commits(ctx, { repo: "acme/tool", branch: "feat/x" });
  assert.equal(fake.commitSha, "feat/x");
  assert.deepEqual([cm.items[0].sha, cm.items[0].author, cm.items[0].msg], ["abcdef1", "Amy", "Fix crash\n\nLonger text"]);
  await assert.rejects(gh.commits(ctx, { repo: "acme/tool", branch: "../main" }), /分支/);
  assert.deepEqual((await gh.contributors(ctx, { repo: "acme/tool" })).items, [{ id: "amy", login: "amy", n: 12 }]);
  assert.deepEqual((await gh.contributors(ctx, { repo: "acme/empty" })).items, [], "an empty repository has none");
  assert.deepEqual((await gh.branches(ctx, { repo: "acme/tool" })).items.map((x) => x.name), ["main", "feat/x"]);
  assert.deepEqual((await gh.tree(ctx, { repo: "acme/tool", ref: "feat/x" })).items.map((x) => x.name), ["new.txt"]);
  assert.ok(fake.seen.includes("GET api.github.com/repos/acme/tool/contents/?ref=feat%2Fx"));
});

test("rate limits say when to retry, a revoked token signs out, sign-out clears the cache", async () => {
  const { fake, ctx, kv, files } = await signedIn();
  await gh.starred(ctx, {});
  assert.ok([...files.keys()].some((n) => n.startsWith("e_")));
  fake.rateLimited = true;
  await assert.rejects(gh.starred(ctx, { fresh: true }), /限流.*\d\d:\d\d.*\d+ 分钟/);
  fake.rateLimited = false;
  fake.revoked = true;
  await assert.rejects(gh.search(ctx, { kind: "issue", fresh: true }), /登录失效/);
  assert.equal(kv.auth, undefined, "a 401 drops the token");
  const again = await signedIn();
  await gh.starred(again.ctx, {});
  const m = await gh.logout(again.ctx);
  assert.match(m.message, /settings\/applications/);
  assert.equal(again.kv.auth, undefined);
  assert.ok(![...again.files.keys()].some((n) => n.startsWith("e_")), "cached answers go on sign-out");
});

test("the cache is capped and swept", async () => {
  const { ctx, kv, files } = await signedIn();
  kv.cache = Object.fromEntries(Array.from({ length: 400 }, (_, i) => ["e_old" + i + ".json", Date.now() - (i < 10 ? 0 : 5 * 86400e3)]));
  for (const k of Object.keys(kv.cache)) files.set(k, Buffer.from("{}"));
  kv.swept = 0;
  await gh.starred(ctx, {});
  assert.ok(Object.keys(kv.cache).length <= 12, "old entries are dropped");
  assert.ok(!files.has("e_old100.json"));
  assert.ok(files.has("e_old1.json"));
  const orphan = "e_" + "0".repeat(32) + ".json";
  files.set(orphan, Buffer.from("{}"));
  kv.swept = 0;
  await gh.starred(ctx, { fresh: true });
  assert.ok(!files.has(orphan), "a cache file the index lost is swept too");
});

test("answers too big for the cache are not stored", async () => {
  const { fake, ctx, files } = await signedIn();
  const before = [...files.keys()].filter((n) => n.startsWith("e_")).length;
  const f = await gh.file(ctx, { repo: "acme/tool", path: "huge.txt" });
  assert.equal(f.cut, true);
  assert.equal([...files.keys()].filter((n) => n.startsWith("e_")).length, before, "not written to disk");
  const n = fake.seen.length;
  await gh.file(ctx, { repo: "acme/tool", path: "huge.txt" });
  assert.equal(fake.seen.length, n + 1, "so it is fetched again");
});

test("Markdown becomes plain paragraphs", () => {
  const md = [
    "# Title",
    "Some *em* and **bold** text with `code` and a [link](https://a.b/c_(d)).",
    "continued line",
    "",
    "> quoted",
    "",
    "- [ ] todo",
    "- [x] done",
    "  - nested",
    "",
    "| a | b |",
    "|---|:-:|",
    "| 1 | 2 |",
    "",
    "```js",
    "if (a) {",
    "\treturn 1;",
    "}",
    "```",
    "<p align=\"center\"><img src=\"x.png\" alt=\"logo\"></p>",
    "<!-- hidden -->",
    "中文第一行",
    "中文第二行",
    "",
    "---",
    "[ref]: https://example.com",
    "&lt;tag&gt; &amp; &#169;",
  ].join("\n");
  const r = mdText(md, { img: "图" });
  assert.deepEqual(r.paras, [
    "【Title】",
    "Some em and bold text with code and a link. continued line",
    "｜ quoted",
    "[ ] todo\n[x] done\n  · nested",
    "a | b\n1 | 2",
    "if (a) {\n  return 1;\n}",
    "〔图：logo〕",
    "中文第一行中文第二行",
    "———",
    "<tag> & ©",
  ]);
  assert.equal(r.cut, false);
  const long = mdText("x".repeat(100) + "\n\n" + "y".repeat(100), { max: 150 });
  assert.equal(long.cut, true);
  assert.equal(long.paras.join("").length, 150);
});
