import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SID = "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8";

/** 最小 pi 替身：收集工具/命令/事件 */
function fakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => Promise<any>>>();
  return {
    tools,
    commands,
    handlers,
    pi: {
      registerTool(t: any) {
        tools.set(t.name, t);
      },
      registerCommand(name: string, cmd: any) {
        commands.set(name, cmd);
      },
      on(name: string, fn: (e: any, c: any) => Promise<any>) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
        return () => {};
      },
    },
  };
}

function fakeCtx(selectAnswer?: string): any {
  const notes: string[] = [];
  return {
    notes,
    hasUI: selectAnswer !== undefined,
    sessionManager: { getSessionId: () => SID, getSessionName: () => "会话名", getCwd: () => "/home/tangkikodo/memory-x" },
    ui: {
      notify(msg: string) {
        notes.push(msg);
      },
      async select() {
        return selectAnswer;
      },
    },
    isIdle: () => true,
  };
}

/** 起一个带台账数据的临时记忆仓 + 已接线的扩展 */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "mx-t32-"));
  const { MemoryFile } = await import("../src/memory-file.ts");
  const { candidateFingerprint, withDate } = await import("../src/sessions.ts");

  const seed = await MemoryFile.open(dir);
  await seed.upsertNode("tangkikodo/开发环境", "旧的 Gemini 配置约定");
  const epId = seed.captureEpisodes(SID, [{ role: "user", kind: "user", text: "为什么 400？" }])[0]!;
  seed.upsertSessionSkeleton({ id: SID, name: "会话名", cwd: "/home/tangkikodo/memory-x", addEvents: 5, addUserTurns: 3 });
  const fact = "Vertex Gemini 拒绝含同级字段的 anyOf 工具 schema";
  seed.completeSessionSummary({
    sessionId: SID,
    title: "修 Carbon 下 Gemini anyOf 400",
    outcome: "resolved",
    summaryMd: "### 背景与目标\n排查 400\n\n### 进展与根因\n- anyOf 被拒",
    watermark: epId,
    candidates: [
      { path: "tangkikodo/开发环境", op: "add", matchLeaf: null, fact, fingerprint: candidateFingerprint(fact), episodeId: epId, reason: "跨会话踩坑结论" },
    ],
  });
  // 给某条叶子挂来源，验证 memory_evidence 顺带返回所属会话
  seed.linkEvidence("tangkikodo/开发环境", "旧的 Gemini 配置约定", [epId]);

  process.env.MEMORY_X_DIR = dir;
  const ext = (await import("../../pi-extension/index.ts")).default;
  const { pi, tools, commands, handlers } = fakePi();
  ext(pi);
  return { dir, seed, epId, fact, tools, commands, handlers, withDate };
}

test("pi 扩展不注册已停用的 memory_diary", async () => {
  const ext = (await import("../../pi-extension/index.ts")).default;
  const { pi, tools } = fakePi();
  ext(pi);
  assert.equal(tools.has("memory_diary"), false);
  assert.equal(tools.has("memory_write_note"), true);
  assert.equal(tools.has("memory_session"), true);
});

test("memory_read：空路径只展示根与顶层目录", async () => {
  const { tools, epId } = await setup();
  const root = await tools.get("memory_read")!.execute("root", { path: "" });
  assert.match(root.content[0].text, /根目录（只读）/);
  assert.match(root.content[0].text, /顶层节点[\s\S]*tangkikodo/);
  assert.doesNotMatch(root.content[0].text, /旧的 Gemini 配置约定/);

  const child = await tools.get("memory_read")!.execute("child", { path: "tangkikodo/开发环境" });
  assert.match(child.content[0].text, /旧的 Gemini 配置约定/);
  const evidence = await tools.get("memory_link_evidence")!.execute("root-link", { path: "", leaf: "事实", episode_ids: [epId] });
  assert.match(evidence.content[0].text, /根目录只读/);
});

test("memory_session：不给 id 返回清单、给 id 返回复盘卡片", async () => {
  const { tools } = await setup();
  const tool = tools.get("memory_session")!;
  assert.ok(tool, "未注册 memory_session");

  const list = await tool.execute("call-1", {});
  const listText = list.content[0].text as string;
  assert.ok(listText.includes("会话清单"));
  assert.ok(listText.includes("01a2596d"), listText);
  assert.ok(listText.includes("修 Carbon 下 Gemini anyOf 400"), listText);
  assert.ok(listText.includes("待审候选 1 条"), listText);

  const card = await tool.execute("call-2", { id: "01a2596d" });
  const cardText = card.content[0].text as string;
  assert.ok(cardText.includes("# 修 Carbon 下 Gemini anyOf 400"));
  assert.ok(cardText.includes("✓ 已解决"));
  assert.ok(cardText.includes("/home/tangkikodo/memory-x"));
  assert.ok(cardText.includes("### 进展与根因"));
  assert.ok(cardText.includes("1 条待审"));
  assert.ok(/该时段(无树版本变更|树版本：)/.test(cardText), cardText);

  const miss = await tool.execute("call-3", { id: "deadbeef" });
  assert.ok((miss.content[0].text as string).includes("未找到会话"));

  // schema 必须是扁平可选字段（Carbon/Gemini strict 模式不接受 anyOf）
  assert.equal(tool.parameters.type, "object");
  assert.deepEqual(tool.parameters.required, []);
  for (const v of Object.values(tool.parameters.properties) as any[]) assert.equal(typeof v.type, "string");
});

test("memory_evidence：来源末尾附所属会话标题（可跳 memory_session）", async () => {
  const { tools, epId } = await setup();
  const tool = tools.get("memory_evidence")!;
  const res = await tool.execute("call-1", { path: "tangkikodo/开发环境", leaf: "旧的 Gemini 配置约定" });
  const t = res.content[0].text as string;
  assert.ok(t.includes(`#${epId}`), t);
  assert.ok(t.includes("所属会话：01a2596d"), t);
  assert.ok(t.includes("修 Carbon 下 Gemini anyOf 400"), t);
});

test("/memory sessions 与 /memory session <id>：CLI 视图可用", async () => {
  const { commands } = await setup();
  const cmd = commands.get("memory")!;
  assert.ok(cmd.description.includes("sessions"));

  const ctx1 = fakeCtx();
  await cmd.handler("sessions", ctx1);
  const sessionsOut = ctx1.notes.join("\n");
  assert.ok(sessionsOut.includes("最近会话"), sessionsOut);
  assert.ok(sessionsOut.includes("01a2596d"), sessionsOut);

  const ctx2 = fakeCtx();
  await cmd.handler("session 01a2596d", ctx2);
  const cardOut = ctx2.notes.join("\n");
  assert.ok(cardOut.includes("# 修 Carbon 下 Gemini anyOf 400"), cardOut);
  assert.ok(cardOut.includes("ep#"), cardOut);

  const ctx3 = fakeCtx();
  await cmd.handler("session deadbeef", ctx3);
  assert.ok(ctx3.notes.join("\n").includes("未找到会话"));
});

test("/memory inbox：逐条确认入树（actor=inbox，树新增一条叶子）", async () => {
  const { commands, seed, fact, withDate } = await setup();
  const cmd = commands.get("memory")!;

  const ctx = fakeCtx("✓ 确认入树");
  await cmd.handler("inbox", ctx);
  const out = ctx.notes.join("\n");
  assert.ok(out.includes("已入树 tangkikodo/开发环境"), out);

  const reopened = await (await import("../src/memory-file.ts")).MemoryFile.open(process.env.MEMORY_X_DIR!);
  const leaves = reopened.readSection("tangkikodo/开发环境")!.node.leaves;
  assert.ok(leaves.includes(withDate(fact)), JSON.stringify(leaves));
  assert.equal(reopened.listRevisions(5)[0]!.actor, "inbox");
  assert.equal(reopened.pendingCandidateCount(), 0);
  // 溯源闭环（入树用同一条 stamped）
  assert.equal(reopened.evidenceFor("tangkikodo/开发环境", withDate(fact)).length, 1);
  void seed;
});

test("/memory inbox：忽略候选不碰树；空 Inbox 给出明确提示", async () => {
  const { commands, seed } = await setup();
  const cmd = commands.get("memory")!;
  const revsBefore = seed.listRevisions(1000).length;

  const ctx = fakeCtx("× 忽略");
  await cmd.handler("inbox", ctx);
  assert.ok(ctx.notes.join("\n").includes("已忽略"));
  const reopened = await (await import("../src/memory-file.ts")).MemoryFile.open(process.env.MEMORY_X_DIR!);
  assert.equal(reopened.listRevisions(1000).length, revsBefore);
  assert.equal(reopened.pendingCandidateCount(), 0);

  const ctx2 = fakeCtx("✓ 确认入树");
  await cmd.handler("inbox", ctx2);
  assert.ok(ctx2.notes.join("\n").includes("Inbox 为空"));
});
