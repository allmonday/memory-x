import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFile } from "../src/memory-file.ts";
import { candidateFingerprint } from "../src/sessions.ts";
import { startUiServer } from "../../ui/server.ts";

async function seededServer() {
  const dir = await mkdtemp(join(tmpdir(), "mx-ui-"));
  const mf = await MemoryFile.open(dir);
  await mf.upsertNode("工作/pi调研", "RPC 与 SDK 共享 core 层");
  await mf.upsertNode("生活/健康", "每周三体检");
  const { server, port, url } = await startUiServer(() => MemoryFile.open(dir), { port: 0 });
  return { dir, mf, server, port, url };
}

test("UI server：页面与各 API 端点", async () => {
  const { server, port, url } = await seededServer();

  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Memory X/);

  const tree = (await (await fetch(`${url}/api/tree`)).json()).tree;
  assert.equal(tree[0].title, "工作");
  assert.equal(tree[0].children[0].path, "工作/pi调研");
  assert.deepEqual(tree[0].children[0].leaves, ["RPC 与 SDK 共享 core 层"]);

  const hits = (await (await fetch(`${url}/api/search?q=${encodeURIComponent("体检")}`)).json()).hits;
  assert.equal(hits[0].path, "生活/健康");

  const revs = (await (await fetch(`${url}/api/revisions`)).json()).revisions;
  assert.equal(revs.length, 2);
  assert.equal(revs[0].op, "upsert");

  const diff = await (await fetch(`${url}/api/revisions/diff?id=2`)).json();
  assert.ok(typeof diff.added === "number");
  assert.match(diff.diff, /体检|生活|健康/);

  const changes = (await (await fetch(`${url}/api/changes?revisionId=2`)).json()).changes;
  assert.ok(changes.length > 0);
  assert.ok(changes.every((c: any) => c.revisionId === 2 && c.revOp === "upsert"));
  assert.ok(changes.some((c: any) => c.op === "add" && c.toText.includes("体检")));

  const lint = (await (await fetch(`${url}/api/lint`)).json()).issues;
  assert.ok(Array.isArray(lint));

  const ping = await (await fetch(`${url}/api/ping`)).json();
  assert.equal(ping.latest, 2);

  // 版本探针：启动器靠它识别「端口上跑的是旧代码」
  const health = await (await fetch(`${url}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.ok(health.features.includes("sessions"));
  assert.ok(health.features.includes("inbox"));

  assert.equal((await fetch(`${url}/api/nope`)).status, 404);

  server.close();
  server.closeAllConnections();
});

test("UI server：跨进程写入后新鲜度（factory 每次重开）", async () => {
  const { dir, server, url } = await seededServer();
  // 模拟另一进程写入
  const other = await MemoryFile.open(dir);
  await other.upsertNode("新域", "新事实");

  const tree = (await (await fetch(`${url}/api/tree`)).json()).tree;
  assert.ok(tree.some((n: any) => n.title === "新域"));
  server.close();
  server.closeAllConnections();
});

test("UI server：复用同一实例（pi 内嵌 /memory ui）也能看到别的 session 的写入", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mx-ui-embed-"));
  const shared = await MemoryFile.open(dir); // 模拟扩展里常驻的缓存实例
  await shared.upsertNode("工作/pi调研", "RPC 与 SDK 共享 core 层");
  const { server, url } = await startUiServer(() => Promise.resolve(shared), { port: 0 });

  // 另一个 session（独立实例）写入
  const other = await MemoryFile.open(dir);
  await other.upsertNode("新域", "新事实");

  // /api/tree 应重载后返回最新树，而非复用实例里的陈旧 root
  const tree = (await (await fetch(`${url}/api/tree`)).json()).tree;
  assert.ok(tree.some((n: any) => n.title === "新域"));
  // 复用实例本身也被刷新（避免后续整树覆盖）
  assert.ok(shared.root.children.some((c) => c.title === "新域"));

  server.close();
  server.closeAllConnections();
});

/** 带台账 + 候选的 UI server（会话/Inbox 用例） */
async function seededSessionServer() {
  const dir = await mkdtemp(join(tmpdir(), "mx-ui-sessions-"));
  const mf = await MemoryFile.open(dir);
  await mf.upsertNode("tangkikodo/开发环境", "旧的 Gemini 配置约定");
  const epId = mf.captureEpisodes("01a2596d-a9e2-77de-a8b2-6262f2b8e2b8", [
    { role: "user", kind: "user", text: "为什么 400？" },
  ])[0]!;
  mf.upsertSessionSkeleton({
    id: "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8",
    name: "会话名",
    cwd: "/home/tangkikodo/memory-x",
    addEvents: 1,
    addUserTurns: 1,
  });
  const fact = "Vertex Gemini 拒绝含同级字段的 anyOf 工具 schema";
  mf.completeSessionSummary({
    sessionId: "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8",
    title: "修 Carbon 下 Gemini anyOf 400",
    outcome: "resolved",
    summaryMd: "### 背景与目标\n排查 400",
    watermark: epId,
    candidates: [
      { path: "tangkikodo/开发环境", op: "add", matchLeaf: null, fact, fingerprint: candidateFingerprint(fact), episodeId: epId, reason: "跨会话踩坑" },
    ],
  });
  const { server, port, url } = await startUiServer(() => MemoryFile.open(dir), { port: 0 });
  return { dir, mf, server, port, url, fact, epId };
}

test("UI server：/api/sessions 与 /api/sessions/:id 返回台账与候选", async () => {
  const { server, url } = await seededSessionServer();
  const list = await (await fetch(`${url}/api/sessions`)).json();
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].title, "修 Carbon 下 Gemini anyOf 400");
  assert.equal(list.sessions[0].pendingCandidates, 1);
  assert.equal(list.pendingTotal, 1);
  assert.deepEqual(list.projects, ["/home/tangkikodo/memory-x"]);

  const detail = await (await fetch(`${url}/api/sessions/01a2596d`)).json();
  assert.equal(detail.session.outcome, "resolved");
  assert.equal(detail.candidates.length, 1);
  assert.ok(Array.isArray(detail.revisions));

  assert.equal((await fetch(`${url}/api/sessions/deadbeef`)).status, 404);
  server.close();
  server.closeAllConnections();
});

test("UI server：/api/inbox 读 + POST accept 入树（actor=inbox）", async () => {
  const { server, url, dir, fact, epId } = await seededSessionServer();
  const inbox = await (await fetch(`${url}/api/inbox`)).json();
  assert.equal(inbox.candidates.length, 1);
  assert.equal(inbox.candidates[0].sessionTitle, "修 Carbon 下 Gemini anyOf 400");
  assert.equal(inbox.candidates[0].sessionCwd, "/home/tangkikodo/memory-x");
  const id = inbox.candidates[0].id;

  const res = await fetch(`${url}/api/inbox/${id}/accept`, { method: "POST" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.path, "tangkikodo/开发环境");

  const mf = await MemoryFile.open(dir);
  assert.equal(mf.getCandidate(id)!.status, "accepted");
  assert.ok(mf.readSection("tangkikodo/开发环境")!.node.leaves.some((l) => l.includes(fact)));
  assert.equal(mf.listRevisions(5)[0]!.actor, "inbox");
  // 溯源闭环
  const stamped = mf.readSection("tangkikodo/开发环境")!.node.leaves.find((l) => l.includes(fact))!;
  assert.deepEqual(mf.evidenceFor("tangkikodo/开发环境", stamped).map((e) => e.episodeId), [epId]);

  const after = await (await fetch(`${url}/api/inbox`)).json();
  assert.equal(after.candidates.length, 0);
  assert.equal(after.pendingTotal, 0);

  server.close();
  server.closeAllConnections();
});

test("UI Inbox：update 显示完整旧句、用户来源并走精确替换", async () => {
  const { server, url, mf, epId } = await seededSessionServer();
  try {
    const path = "tangkikodo/开发环境";
    const old = "旧的 Gemini 配置约定";
    const fact = "Gemini 改用不含 strict 的配置";
    const sid = "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8";
    mf.completeSessionSummary({ sessionId: sid, title: "更新 Gemini", outcome: "resolved", summaryMd: "md", watermark: epId,
      candidates: [{ path, op: "update", matchLeaf: old, fact, fingerprint: candidateFingerprint(fact), episodeId: epId, reason: "同一全局配置" }],
    });
    const inbox = await (await fetch(`${url}/api/inbox`)).json();
    const cand = inbox.candidates.find((c: any) => c.op === "update");
    assert.equal(cand.matchLeaf, old);
    assert.equal(cand.fact, fact);
    assert.equal(cand.userSource, "为什么 400？");
    const detail = await (await fetch(`${url}/api/sessions/01a2596d`)).json();
    assert.equal(detail.candidates.find((c: any) => c.id === cand.id).userSource, cand.userSource);
    const html = await (await fetch(url)).text();
    assert.match(html, /esc\(c\.matchLeaf/);
    assert.match(html, /esc\(c\.userSource\)/);
    const res = await fetch(`${url}/api/inbox/${cand.id}/accept`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.match(mf.readSection(path)!.node.leaves[0]!, /^Gemini 改用不含 strict 的配置/);
    assert.ok(!mf.readSection(path)!.node.leaves.includes(old));
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("UI server：POST dismiss 只改状态；非 POST 405；跨站 Origin 403", async () => {
  const { server, url, dir } = await seededSessionServer();
  const inbox = await (await fetch(`${url}/api/inbox`)).json();
  const id = inbox.candidates[0].id;

  assert.equal((await fetch(`${url}/api/inbox/${id}/accept`)).status, 405);

  const evil = await fetch(`${url}/api/inbox/${id}/accept`, {
    method: "POST",
    headers: { origin: "http://evil.com" },
  });
  assert.equal(evil.status, 403);
  let mf = await MemoryFile.open(dir);
  assert.equal(mf.getCandidate(id)!.status, "pending"); // 未被执行

  const ok = await fetch(`${url}/api/inbox/${id}/dismiss`, {
    method: "POST",
    headers: { origin: url },
  });
  assert.equal(ok.status, 200);
  mf = await MemoryFile.open(dir);
  assert.equal(mf.getCandidate(id)!.status, "dismissed");
  // 忽略不碰树
  assert.equal(mf.listRevisions(1000).length, 1);

  // 已处理的候选再次 accept → 400
  const again = await fetch(`${url}/api/inbox/${id}/accept`, { method: "POST" });
  assert.equal(again.status, 400);

  server.close();
  server.closeAllConnections();
});

test("UI 页面：含 [记忆树 | 会话台账 | 待审 Inbox] 导航与两个新视图容器", async () => {
  const { server, url } = await seededSessionServer();
  const html = await (await fetch(url)).text();
  assert.ok(html.includes('data-mode="tree"'));
  assert.ok(html.includes('data-mode="sessions"'));
  assert.ok(html.includes('data-mode="inbox"'));
  assert.ok(html.includes('id="v-sessions"'));
  assert.ok(html.includes('id="v-inbox"'));
  assert.ok(html.includes('id="side-sessions"'));
  // update 候选微调控件（op 切换 + matchLeaf）与关联版本点击跳转
  assert.ok(html.includes("cand-op"));
  assert.ok(html.includes("cand-match"));
  assert.ok(html.includes("rev-mini[data-rev]"));
  assert.ok(html.includes("function syncTreeNav"));
  // 侧边栏双击展开/折叠能力未被破坏
  assert.ok(html.includes("row.ondblclick"));
  assert.ok(html.includes("function toggleOpen") || html.includes("const toggleOpen"));
  server.close();
  server.closeAllConnections();
});
