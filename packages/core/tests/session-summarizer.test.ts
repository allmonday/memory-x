import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryFile } from "../src/memory-file.ts";
import { candidateFingerprint } from "../src/sessions.ts";
import {
  collectSessionUpdateContext,
  installSummarizerHooks,
  pickSummaryModel,
  recordSessionSkeleton,
  sessionLeavesFor,
  summarizeOneSession,
} from "../../pi-extension/session-summarizer.ts";

function tmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mx-summarizer-"));
}

/** 最小 pi 替身：收集各事件 handler，便于手动驱动 */
function fakePi(): { pi: any; handlers: Map<string, Array<(e: any, c: any) => Promise<any>>> } {
  const handlers = new Map<string, Array<(e: any, c: any) => Promise<any>>>();
  return {
    handlers,
    pi: {
      on(name: string, fn: (e: any, c: any) => Promise<any>) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
        return () => {};
      },
      registerTool() {},
      registerCommand() {},
    },
  };
}

function fire(handlers: Map<string, any[]>, name: string, event: any, ctx: any): Promise<any> {
  const list = handlers.get(name) ?? [];
  return Promise.all(list.map((fn) => fn(event, ctx))).then((r) => r[0]);
}

/** 模型替身：按脚本返回 JSON，并记录收到的 prompt 长度 */
function fakeCtx(payload: unknown, opts: { modelId?: string } = {}): any {
  const calls: Array<{ systemPrompt: string; chars: number; prompt: string }> = [];
  const model = { id: opts.modelId ?? "deepseek-v4-1-flash", provider: "deepseek" };
  return {
    calls,
    model: { id: "some-big-model", provider: "x" },
    sessionManager: {
      getSessionId: () => SID,
      getSessionName: () => "修 schema 报错",
      getCwd: () => "/home/tangkikodo/memory-x",
    },
    modelRegistry: {
      getAvailable: () => [model],
      complete: async (_m: any, context: any) => {
        const prompt = context.messages[0].content as string;
        calls.push({ systemPrompt: context.systemPrompt, chars: prompt.length, prompt });
        return { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] };
      },
    },
    isIdle: () => true,
    ui: { notify() {} },
  };
}

const SID = "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8";

test("pickSummaryModel：env 指定优先，否则挑 flash，最后回退当前模型", () => {
  const flash = { id: "deepseek-v4-1-flash", provider: "deepseek" };
  const big = { id: "claude-big", provider: "anthropic" };
  const ctx = { model: big, modelRegistry: { getAvailable: () => [big, flash] } };
  assert.equal(pickSummaryModel(ctx).id, "deepseek-v4-1-flash");

  process.env.MEMORY_X_SUMMARY_MODEL = "anthropic/claude-big";
  assert.equal(pickSummaryModel(ctx).id, "claude-big");
  delete process.env.MEMORY_X_SUMMARY_MODEL;

  const bare = { model: big, modelRegistry: { getAvailable: () => [big] } };
  assert.equal(pickSummaryModel(bare).id, "claude-big");
});

test("recordSessionSkeleton：turn_end 落骨架，纯同步且不产生树版本", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  await mf.upsertNode("项目", "一条叶子");
  const before = mf.listRevisions(1000).length;
  const ctx = fakeCtx({}).sessionManager;
  recordSessionSkeleton(
    mf,
    SID,
    [
      { kind: "user", text: "帮我修一下" },
      { kind: "tool_result", text: "Successfully replaced 2 block(s) in /home/a/b.ts." },
    ],
    { sessionManager: ctx },
  );
  const detail = mf.getSessionDetail(SID)!;
  assert.equal(detail.session.events, 2);
  assert.equal(detail.session.userTurns, 1);
  assert.equal(detail.session.name, "修 schema 报错");
  assert.equal(detail.session.cwd, "/home/tangkikodo/memory-x");
  assert.deepEqual(detail.session.modifiedFiles, ["/home/a/b.ts"]);
  assert.equal(detail.session.dirty, true);
  assert.equal(mf.listRevisions(1000).length, before);
});

test("summarizeOneSession：微型会话不调模型直接落 brief", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 2, addUserTurns: 1 });
  mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "Reply one word: ok" }]);
  const ctx = fakeCtx({});
  const res = await summarizeOneSession(mf, SID, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.brief, true);
  assert.equal(ctx.calls.length, 0); // 零模型调用
  const s = mf.getSessionDetail(SID)!.session;
  assert.equal(s.outcome, "brief");
  assert.equal(s.dirty, false);
  assert.equal(s.title, "Reply one word: ok");
});

test("summarizeOneSession：正常会话走模型 → 落摘要 + 候选（pending，不动树）", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 6, addUserTurns: 3 });
  const epIds = mf.captureEpisodes(SID, [
    { role: "user", kind: "user", text: "Carbon 上切 Gemini 就 400，为什么？" },
    { role: "assistant", kind: "assistant", text: "定位到 anyOf schema 被拒" },
    { role: "user", kind: "user", text: "那怎么改？" },
    { role: "assistant", kind: "assistant", text: "关掉 supportsStrictMode" },
    { role: "user", kind: "user", text: "验证一下" },
    { role: "tool", kind: "tool_result", toolName: "bash", text: "ok" },
  ]);
  const payload = {
    title: "修 Carbon 下 Gemini anyOf 400 报错",
    outcome: "resolved",
    summary: { goal: "排查并修复 400", progress: ["定位 anyOf", "关 strict"], open_items: [] },
    candidates: [
      {
        op: "add",
        path: "tangkikodo/开发环境",
        match_leaf: null,
        fact: "Vertex Gemini 拒绝含同级字段的 anyOf 工具 schema，pi 侧需设 compat.supportsStrictMode=false。",
        episode_id: epIds[1],
        reason: "跨会话踩坑结论",
      },
    ],
  };
  const ctx = fakeCtx(payload);
  const revsBefore = mf.listRevisions(1000).length;
  const res = await summarizeOneSession(mf, SID, ctx);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.title, "修 Carbon 下 Gemini anyOf 400 报错");
  assert.equal(res.newCandidates, 1);
  assert.equal(ctx.calls.length, 1);
  assert.ok(ctx.calls[0]!.systemPrompt.includes("会话复盘记录员"));

  const d = mf.getSessionDetail(SID)!;
  assert.equal(d.session.outcome, "resolved");
  assert.ok(d.session.summaryMd!.includes("### 进展与根因"));
  assert.equal(d.session.dirty, false);
  assert.equal(d.candidates.length, 1);
  assert.equal(d.candidates[0]!.status, "pending");
  assert.equal(d.candidates[0]!.episodeId, epIds[1]);
  assert.equal(d.candidates[0]!.fingerprint, candidateFingerprint(payload.candidates[0]!.fact));
  // 候选只是候选：树完全没动
  assert.equal(mf.listRevisions(1000).length, revsBefore);
});

test("M2：Pi 摘要从早于本会话的叶子提出替换，确认后留历史和用户证据", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  const path = "个人/开发偏好";
  const old = "我默认用 Postgres ← 2026-11-20";
  const fact = "我默认用 SQLite";
  const text = "我把默认数据库改成 SQLite。";
  await mf.upsertNode(path, old);
  const db = new DatabaseSync(mf.dbPath);
  try { db.exec("UPDATE revisions SET created_at='2026-11-20 00:00:00'"); } finally { db.close(); }
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1 });
  const epId = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text }])[0]!;
  assert.deepEqual(sessionLeavesFor(mf, mf.getSessionDetail(SID)!.session), []);
  const ctx = fakeCtx({ title: "更新默认数据库", candidates: [
    { op: "update", path, match_leaf: old, fact, episode_id: epId, reason: "全局默认数据库已替换" },
  ] });
  const revBefore = mf.listRevisions()[0]!.id;
  const res = await summarizeOneSession(mf, SID, ctx);
  assert.equal(res.newCandidates, 1, res.error);
  assert.equal(ctx.calls.length, 1);
  assert.match(ctx.calls[0].prompt, /可能被取代的当前旧叶子与用户来源/);
  assert.ok(ctx.calls[0].prompt.includes(old) && ctx.calls[0].prompt.includes(path));
  assert.ok(ctx.calls[0].chars <= 24_000);
  assert.equal(mf.listRevisions()[0]!.id, revBefore);
  assert.deepEqual(mf.readSection(path)!.node.leaves, [old]);
  const [cand] = mf.listCandidates({ status: "pending" });
  assert.equal(mf.candidateUserSources([cand!]).get(cand!.id)?.text, text);
  assert.equal((await mf.acceptCandidate(cand!.id)).ok, true);
  const [current, ...rest] = mf.readSection(path)!.node.leaves;
  assert.match(current!, /^我默认用 SQLite/);
  assert.deepEqual(rest, []);
  assert.ok(mf.nodeHistory(path).rows.some((r) => r.value === old));
  assert.deepEqual(mf.evidenceFor(path, current).map((e) => e.episodeId), [epId]);
  assert.deepEqual(mf.search("Postgres"), []);
  assert.ok(mf.search("SQLite").some((h) => h.path === path));
});

test("M2：补充、项目范围、证据不足或助手发言不触发替换", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  const path = "个人/开发偏好";
  const old = "我默认用 Postgres";
  await mf.upsertNode(path, old);
  mf.upsertSessionSkeleton({ id: SID, addEvents: 4, addUserTurns: 3 });
  const [project, local, opinion, assistant] = mf.captureEpisodes(SID, [
    { role: "user", kind: "user", text: "这个项目用 SQLite。" },
    { role: "user", kind: "user", text: "我还会用 SQLite 做本地测试。" },
    { role: "user", kind: "user", text: "SQLite 也不错。" },
    { role: "assistant", kind: "assistant", text: "我把默认数据库改成 SQLite。" },
  ]);
  const episodes = mf.episodesForSession(SID);
  assert.deepEqual(collectSessionUpdateContext(mf, episodes, 0), []);
  const template = { op: "update", path, match_leaf: old, fact: "我默认用 SQLite" };
  const ctx = fakeCtx({ title: "SQLite 用途", candidates: [
    ...[project, local, opinion, assistant].map((episode_id) => ({ ...template, episode_id })),
    { op: "add", path: "项目/数据库", fact: "项目数据库使用 SQLite。", episode_id: project },
  ] });
  const res = await summarizeOneSession(mf, SID, ctx);
  assert.equal(res.newCandidates, 1, res.error);
  assert.equal(mf.getSessionDetail(SID)!.session.title, "SQLite 用途");
  assert.deepEqual(mf.listCandidates({ status: "pending" }).map((c) => [c.op, c.path]), [["add", "项目/数据库"]]);
  assert.deepEqual(mf.readSection(path)!.node.leaves, [old]);
});

test("summarizeOneSession：模型输出不可解析 → 释放租约、保留 dirty 等下次重试", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 6, addUserTurns: 3 });
  mf.captureEpisodes(SID, [
    { role: "user", kind: "user", text: "q1" },
    { role: "assistant", kind: "assistant", text: "a1" },
    { role: "user", kind: "user", text: "q2" },
    { role: "assistant", kind: "assistant", text: "a2" },
    { role: "user", kind: "user", text: "q3" },
    { role: "assistant", kind: "assistant", text: "a3" },
  ]);
  mf.claimDirtySession("other");
  const res = await summarizeOneSession(mf, SID, fakeCtx("模型跑偏了，没有 JSON"));
  assert.equal(res.ok, false);
  const s = mf.getSessionDetail(SID)!.session;
  assert.equal(s.dirty, true);
  assert.equal(s.summarizingSince, null); // 租约已释放，可被再次抢占
  assert.equal(mf.claimDirtySession("other")?.id, SID);
});

test("钩子接线：session_compact 便车存摘要；session_shutdown 不同步调模型", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1 });
  const epId = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "hi" }])[0]!;
  const { pi, handlers } = fakePi();
  installSummarizerHooks(pi, { memory: async () => mf, toc: () => "目录" });
  for (const name of [
    "before_agent_start",
    "session_compact",
    "session_info_changed",
    "agent_settled",
    "session_shutdown",
    "session_start",
  ]) {
    assert.ok((handlers.get(name) ?? []).length > 0, `未注册 ${name}`);
  }

  const ctx = fakeCtx({});
  await fire(handlers, "session_compact", { compactionEntry: { summary: "前情：已定位 schema" } }, ctx);
  const s = mf.getSessionDetail(SID)!.session;
  assert.equal(s.compactionSummary, "前情：已定位 schema");
  assert.equal(s.compactionWatermark, epId);

  await fire(handlers, "session_info_changed", { name: "新名字" }, ctx);
  assert.equal(mf.getSessionDetail(SID)!.session.name, "新名字");

  // /name 清空（event.name === undefined）→ 置 null
  await fire(handlers, "session_info_changed", { name: undefined }, ctx);
  assert.equal(mf.getSessionDetail(SID)!.session.name, null);

  // 首轮发言前改名（尚无骨架行）也能落盘且 dirty=false
  const newSid = "01a26999-0000-7000-8000-000000000000";
  const ctx2 = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => newSid } };
  await fire(handlers, "session_info_changed", { name: "预命名会话" }, ctx2);
  assert.equal(mf.getSessionDetail(newSid)!.session.name, "预命名会话");
  assert.equal(mf.getSessionDetail(newSid)!.session.dirty, false);

  // session_start 启动后若立即 session_shutdown，不应残留未清的启动定时器
  await fire(handlers, "session_start", { reason: "startup" }, ctx);
  const callsBefore = ctx.calls.length;
  await fire(handlers, "session_shutdown", { reason: "quit" }, ctx);
  assert.equal(ctx.calls.length, callsBefore);
});

test("sessionLeavesFor：按会话时段内真实 revision 取叶子，不受全局 500 条变更上限截断", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  await mf.upsertNode("架构", "会话期间写入的关键结论");
  const revTime = mf.listRevisions(1)[0]!.createdAt;
  mf.upsertSessionSkeleton({
    id: SID,
    startedAt: revTime,
    endedAt: revTime,
    addEvents: 2,
    addUserTurns: 1,
  });
  const leaves = sessionLeavesFor(mf, mf.getSessionDetail(SID)!.session);
  assert.ok(leaves.includes("会话期间写入的关键结论"), JSON.stringify(leaves));
});
