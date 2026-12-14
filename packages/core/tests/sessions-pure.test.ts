import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SESSION_MATERIAL_BUDGET,
  buildSessionMaterial,
  candidateFingerprint,
  extractModifiedFilesFromText,
  parseSummaryResponse,
  withDate,
  type Episode,
} from "../src/index.ts";

function ep(id: number, kind: string, text: string, toolName: string | null = null): Episode {
  return { id, sessionId: "01a2596d", seq: id, role: kind, kind, text, toolName, createdAt: "2026-12-10 08:00:00" };
}

/** 造一个 1,810 事件的极值会话：41 user / 349 assistant / 1,420 tool_result */
function extremeSession(): Episode[] {
  const out: Episode[] = [];
  let id = 10_000;
  for (let i = 0; i < 41; i++) out.push(ep(id++, "user", `第 ${i} 轮提问：${"请修一下这个 bug ".repeat(60)}`));
  for (let i = 0; i < 349; i++)
    out.push(ep(id++, "assistant", `第 ${i} 步结论：${"定位到 schema 被拒绝的原因 ".repeat(40)}\n\`\`\`ts\n${"x".repeat(800)}\n\`\`\``));
  for (let i = 0; i < 1420; i++) {
    const isErr = i % 100 === 0;
    out.push(ep(id++, "tool_result", isErr ? `error: command failed with exit code 1 ${"e".repeat(500)}` : `ok ${"o".repeat(500)}`, i % 3 === 0 ? "bash" : "edit"));
  }
  return out;
}

test("buildSessionMaterial：1,810 事件极值会话输出严格 ≤ 24,000 字符且保留首尾", () => {
  const episodes = extremeSession();
  assert.equal(episodes.length, 1810);
  const m = buildSessionMaterial({ sessionId: "01a2596d", episodes, toc: "目录".repeat(2000) });
  assert.equal(m.brief, false);
  if (m.brief) throw new Error("unreachable");
  assert.ok(m.promptText.length <= SESSION_MATERIAL_BUDGET, `实际 ${m.promptText.length}`);
  assert.equal(m.userTurns, 41);
  assert.equal(m.maxEpisodeId, 10_000 + 1809);
  // 首两条用户输入与最新尾部轨迹都在（tool_result 不单独列出，故尾部是最后一条 assistant）
  assert.ok(m.promptText.includes("[ep#10000] USER:"));
  assert.ok(m.promptText.includes("[ep#10001] USER:"));
  assert.ok(m.promptText.includes("[ep#10389] ASSISTANT:"));
  // 中间大量事件被省略
  assert.ok(m.promptText.includes("中间省略"));
  // tool_result 不逐条出现，只留频次与报错片段
  assert.ok(m.promptText.includes("【工具调用频次】"));
  assert.ok(m.promptText.split("TOOL_ERR(").length - 1 <= 10);
  // episode id 校验集合完整
  assert.equal(m.validEpisodeIds.size, 1810);
});

test("buildSessionMaterial：微型会话短路（不拼素材、不调模型）", () => {
  const episodes = [ep(1, "user", "帮我看看这个\n第二行"), ep(2, "assistant", "好的")];
  const m = buildSessionMaterial({ sessionId: "s1", episodes });
  assert.equal(m.brief, true);
  if (!m.brief) throw new Error("unreachable");
  assert.equal(m.title, "帮我看看这个 第二行");
  assert.equal(m.summaryMd, "帮我看看这个\n第二行");
  assert.equal(m.userTurns, 1);
});

test("buildSessionMaterial：compaction 分段只取水位之后的尾部事件", () => {
  const episodes = [ep(1, "user", "旧问题 A"), ep(2, "assistant", "旧结论 B"), ep(3, "user", "新问题 C"), ep(4, "assistant", "新结论 D")];
  const m = buildSessionMaterial({
    sessionId: "s2",
    episodes,
    compactionSummary: "前情：已经定位到 schema 问题",
    compactionWatermark: 2,
  });
  if (m.brief) throw new Error("unreachable");
  assert.ok(m.promptText.includes("【前序压缩摘要】"));
  assert.ok(m.promptText.includes("前情：已经定位到 schema 问题"));
  assert.ok(!m.promptText.includes("[ep#1]"));
  assert.ok(m.promptText.includes("[ep#3] USER: 新问题 C"));
  assert.equal(m.validEpisodeIds.size, 4); // 校验集合仍覆盖全会话（模型可能引用被压缩段的行号）
});

test("buildSessionMaterial：跨日会话按 id 归并（不按日历日截断）", () => {
  const episodes = [
    { ...ep(1, "user", "12-10 的问题"), createdAt: "2026-12-10 23:59:00" },
    { ...ep(2, "assistant", "12-10 的结论"), createdAt: "2026-12-10 23:59:30" },
    { ...ep(3, "user", "12-11 续问"), createdAt: "2026-12-11 00:01:00" },
    { ...ep(4, "assistant", "12-11 结论"), createdAt: "2026-12-11 00:02:00" },
  ];
  const m = buildSessionMaterial({ sessionId: "01a25dcf", episodes });
  if (m.brief) throw new Error("unreachable");
  assert.equal(m.userTurns, 2);
  assert.ok(m.promptText.includes("12-10 的问题"));
  assert.ok(m.promptText.includes("12-11 续问"));
});

test("withDate：已带日期尾巴不重复追加，MEMORY_X_DATE/override 生效", () => {
  assert.equal(withDate("叶子 ← 2026-01-01"), "叶子 ← 2026-01-01");
  assert.equal(withDate("叶子", "2026-03-04"), "叶子 ← 2026-03-04");
  const old = process.env.MEMORY_X_DATE;
  process.env.MEMORY_X_DATE = "2026-05-06";
  assert.equal(withDate("叶子"), "叶子 ← 2026-05-06");
  if (old === undefined) delete process.env.MEMORY_X_DATE;
  else process.env.MEMORY_X_DATE = old;
});

test("candidateFingerprint：忽略标点空白与日期尾巴", () => {
  const a = candidateFingerprint("Vertex Gemini 拒绝 anyOf schema。");
  assert.equal(a, candidateFingerprint("vertex gemini 拒绝 anyOf schema"));
  assert.equal(a, candidateFingerprint("Vertex Gemini 拒绝 anyOf schema。← 2026-12-11"));
  assert.notEqual(a, candidateFingerprint("另一个完全不同的结论"));
});

test("extractModifiedFilesFromText：兼容自然语言提示与旧版 tool_use JSON", () => {
  assert.deepEqual(extractModifiedFilesFromText("Successfully replaced 3 block(s) in /home/a/b.ts.\nSuccessfully wrote to /tmp/x.ts"), [
    "/home/a/b.ts",
    "/tmp/x.ts",
  ]);
  assert.deepEqual(extractModifiedFilesFromText('[tool_use edit] {"path":"/home/a/c.md"}'), ["/home/a/c.md"]);
  assert.deepEqual(extractModifiedFilesFromText("没有任何文件改动"), []);
});

test("parseSummaryResponse：脏 JSON 容错返回 null", () => {
  const v = new Set([1, 2, 3]);
  assert.equal(parseSummaryResponse("模型跑偏了，没有 JSON", v), null);
  assert.equal(parseSummaryResponse('{"title": "半截', v), null);
});

test("parseSummaryResponse：字段归一化（标题截断/outcome 回退/假 episode_id 置空）", () => {
  const v = new Set([100, 200]);
  const raw = JSON.stringify({
    title: "这是一个特别特别长的会话标题超过了三十个字符的限制应当被截断掉",
    outcome: "weird",
    summary: { goal: "目标", progress: ["进展 1", ""], open_items: [] },
    candidates: [
      { op: "add", path: "/tangkikodo/开发环境/", fact: "太短", episode_id: 100 },
      { op: "add", path: "/tangkikodo/开发环境", fact: "Vertex Gemini 拒绝 anyOf schema。", episode_id: 999 },
      { op: "update", path: "tangkikodo/开发环境", fact: "缺少 match_leaf 的 update 应直接丢弃。", match_leaf: null, episode_id: 200 },
      { op: "add", path: "a/b", fact: "保留的第二条合法候选。", episode_id: 100 },
      { op: "add", path: "a/b/c", fact: "保留的第三条合法候选。", episode_id: 100 },
      { op: "add", path: "a/b/c/d", fact: "超过候选上限，应被丢弃。", episode_id: 100 },
    ],
  });
  const r = parseSummaryResponse(raw, v);
  assert.ok(r);
  if (!r) throw new Error("unreachable");
  assert.equal(r.title.length, 30);
  assert.equal(r.outcome, "in_progress");
  assert.ok(r.summaryMd.startsWith("### 背景与目标"));
  assert.equal(r.candidates.length, 3);
  assert.equal(r.candidates[0]!.path, "tangkikodo/开发环境");
  assert.equal(r.candidates[0]!.episodeId, null); // 999 不在本会话
  assert.deepEqual(r.candidates.map((c) => c.path), ["tangkikodo/开发环境", "a/b", "a/b/c"]);
  assert.ok(r.candidates.every((c) => c.op === "add" && c.matchLeaf === null));
  assert.ok(r.candidates.every((c) => c.fingerprint.length === 16));
});

test("parseSummaryResponse：更新须绑定真实的旧值上下文和对应用户事件", () => {
  const path = "个人/开发偏好";
  const leaf = "我默认用 Postgres ← 2026-11-20";
  const base = { op: "update", path, match_leaf: "我默认用 Postgres", fact: "我默认用 SQLite", episode_id: 1 };
  const context = [{ episodeId: 1, userText: "我把默认数据库改成 SQLite", leaves: [{ path, leaf }] }];
  const validIds = new Set([1, 2]);
  const parse = (overrides: object, provided = context) => parseSummaryResponse(JSON.stringify({
    title: "更新默认数据库", candidates: [{ ...base, ...overrides }],
  }), validIds, provided)!;
  assert.equal(parse({}).candidates[0]?.op, "update");
  for (const bad of [
    { match_leaf: null }, { path: "个人/相近偏好" }, { match_leaf: "未提供的旧句" },
    { episode_id: 2 }, { episode_id: null }, { episode_id: 42 }, { fact: "我默认用 Postgres" },
  ]) {
    const result = parse(bad);
    assert.equal(result.title, "更新默认数据库");
    assert.deepEqual(result.candidates, [], JSON.stringify(bad));
  }
  assert.deepEqual(parse({}, []).candidates, [], "没有上下文（如批量历史回填）不产生替换");
});
