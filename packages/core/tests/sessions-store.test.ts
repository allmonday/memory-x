import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFile } from "../src/memory-file.ts";
import { candidateFingerprint, withDate } from "../src/sessions.ts";

function tmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mx-sessions-"));
}

const SID = "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8";

test("台账写入零侵入：sessions / memory_candidates 全程不产生 revisions", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  await mf.upsertNode("项目/示例", "一条正常叶子");
  const before = mf.listRevisions(1000).length;
  assert.equal(before, 1);

  mf.upsertSessionSkeleton({ id: SID, name: "会话一", cwd: "/home/tangkikodo/memory-x", addEvents: 12, addUserTurns: 4, modifiedFiles: ["/a.ts"] });
  mf.saveCompactionSummary(SID, "前情提要", 100);
  const n = mf.completeSessionSummary({
    sessionId: SID,
    title: "修 schema 报错",
    outcome: "resolved",
    summaryMd: "### 背景与目标\n修 bug",
    watermark: 120,
    candidates: [
      { path: "tangkikodo/开发环境", op: "add", matchLeaf: null, fact: "Vertex Gemini 拒绝 anyOf schema", fingerprint: candidateFingerprint("Vertex Gemini 拒绝 anyOf schema"), episodeId: null, reason: "跨会话踩坑" },
    ],
  });
  assert.equal(n, 1);
  assert.equal(mf.pendingCandidateCount(), 1);

  // 台账读写后树版本数完全不变，且树内容不变
  assert.equal(mf.listRevisions(1000).length, before);
  const s = mf.getSessionDetail(SID);
  assert.ok(s);
  assert.equal(s.session.title, "修 schema 报错");
  assert.equal(s.session.outcome, "resolved");
  assert.equal(s.session.compactionWatermark, 100);
  assert.equal(s.session.summaryWatermark, 120);
  assert.equal(s.candidates.length, 1);
  assert.equal(mf.listRevisions(1000).length, before);
});

test("Inbox 入树闭环：acceptCandidate 产生 actor='inbox' 版本且 evidence 用同一条 stamped 命中", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  const epId = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "为什么会 400？" }])[0]!;
  const fact = "Vertex Gemini 拒绝含同级字段的 anyOf 工具 schema";
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1 });
  mf.completeSessionSummary({
    sessionId: SID,
    title: "t",
    outcome: "resolved",
    summaryMd: "md",
    watermark: epId,
    candidates: [
      { path: "tangkikodo/开发环境", op: "add", matchLeaf: null, fact, fingerprint: candidateFingerprint(fact), episodeId: epId, reason: "r" },
    ],
  });
  const cand = mf.listCandidates({ status: "pending" })[0]!;
  const res = await mf.acceptCandidate(cand.id);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.path, "tangkikodo/开发环境");

  // 版本上写着 actor=inbox
  const revs = mf.listRevisions(10);
  assert.equal(revs[0]!.actor, "inbox");
  assert.equal(Number(revs[0]!.id), Number(res.revision));

  // 溯源：同一条 stamped 命中（带 ← 日期尾巴，且与落库叶子逐字一致）
  const stamped = withDate(fact);
  const sec = mf.readSection("tangkikodo/开发环境")!;
  assert.ok(sec.node.leaves.includes(stamped), `落库叶子应为 ${stamped}，实际 ${JSON.stringify(sec.node.leaves)}`);
  const ev = mf.evidenceFor("tangkikodo/开发环境", stamped);
  assert.deepEqual(ev.map((x) => x.episodeId), [epId]);

  // 候选状态已落 accepted + 版本号
  const after = mf.getCandidate(cand.id)!;
  assert.equal(after.status, "accepted");
  assert.equal(after.acceptedRevisionId, Number(res.revision));

  // 二次确认被拒（幂等保护）
  const again = await mf.acceptCandidate(cand.id);
  assert.equal(again.ok, false);
});

test("Inbox：update 型候选原地替换旧叶子；match 未唯一命中则不改树", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  await mf.upsertNode("状态", "Plan #119 待动工");
  const epId = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "方案 M 已定稿" }])[0]!;
  mf.upsertSessionSkeleton({ id: SID, addEvents: 2, addUserTurns: 1 });
  const fact = "Plan #120 方案 M 已定稿";
  mf.completeSessionSummary({
    sessionId: SID,
    title: "t",
    outcome: "in_progress",
    summaryMd: "md",
    watermark: 5,
    candidates: [
      { path: "状态", op: "update", matchLeaf: "不存在的旧叶子", fact, fingerprint: candidateFingerprint(fact), episodeId: epId, reason: null },
    ],
  });
  const bad = mf.listCandidates({ status: "pending" })[0]!;
  const r1 = await mf.acceptCandidate(bad.id);
  assert.equal(r1.ok, false);
  assert.equal(mf.getCandidate(bad.id)!.status, "pending"); // 失败不改状态，可人工修正重试
  assert.ok(mf.readSection("状态")!.node.leaves.includes("Plan #119 待动工"));

  // 人工在 Inbox 里把 match_leaf 改成真实旧叶子后成功
  const r2 = await mf.acceptCandidate(bad.id, { matchLeaf: "Plan #119 待动工" });
  assert.equal(r2.ok, true, r2.error);
  const leaves = mf.readSection("状态")!.node.leaves;
  assert.ok(leaves.includes(withDate(fact)));
  assert.ok(!leaves.includes("Plan #119 待动工"));
});

test("Inbox：候选在移动、改值、重复旧句或来源无效时不写树", async (t) => {
  const path = "个人/开发偏好";
  const old = "我默认用 Postgres";
  const fact = "我默认用 SQLite";
  const cases = ["移动", "改值", "重复", "跨会话来源", "助手来源", "空来源"] as const;
  for (const kind of cases) await t.test(kind, async () => {
    const mf = await MemoryFile.open(await tmpDir());
    const original = `${old} ← 2026-11-20`;
    await mf.upsertNode(path, original);
    mf.upsertSessionSkeleton({ id: SID });
    const role = kind === "助手来源" ? "assistant" : "user";
    const epId = mf.captureEpisodes(kind === "跨会话来源" ? "other" : SID, [{ role, kind: role, text: "我把默认数据库改成 SQLite" }])[0]!;
    mf.completeSessionSummary({ sessionId: SID, title: "t", outcome: "resolved", summaryMd: "md", watermark: epId,
      candidates: [{ path, op: "update", matchLeaf: old, fact, fingerprint: candidateFingerprint(fact), episodeId: kind === "空来源" ? null : epId, reason: null }],
    });
    const cand = mf.listCandidates({ status: "pending" })[0]!;
    const writer = await MemoryFile.open(mf.dir);
    if (kind === "移动") {
      await writer.applyOps([{ op: "rename", path, title: "开发偏见" }]);
      assert.equal(writer.readSection(path)?.node.title, "开发偏见", "普通模糊定位能命中，但 Inbox 不得写它");
    }
    if (kind === "改值") await writer.updateNode(path, old, "我默认用 MySQL");
    if (kind === "重复") await writer.upsertNode(path, `${old} ← 2026-11-22`);
    const revisions = writer.listRevisions();
    const oldTree = (await MemoryFile.open(mf.dir)).root;
    const res = await mf.acceptCandidate(cand.id);
    assert.equal(res.ok, false);
    assert.match(res.error!, /已过期或冲突|用户来源/);
    assert.deepEqual((await MemoryFile.open(mf.dir)).root, oldTree);
    assert.deepEqual(mf.listRevisions(), revisions);
    assert.equal(mf.getCandidate(cand.id)?.status, "pending");
  });
});

test("Inbox：dismissCandidate 只改状态不碰树；同 fingerprint 不诈尸", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1 });
  const fact = "一条会被忽略的候选结论";
  const input = {
    sessionId: SID,
    title: "t",
    outcome: "resolved" as const,
    summaryMd: "md",
    watermark: 3,
    candidates: [{ path: "a/b", op: "add" as const, matchLeaf: null, fact, fingerprint: candidateFingerprint(fact), episodeId: null, reason: null }],
  };
  mf.completeSessionSummary(input);
  const c = mf.listCandidates({ status: "pending" })[0]!;
  const before = mf.listRevisions(1000).length;
  assert.deepEqual(mf.dismissCandidate(c.id), { ok: true });
  assert.equal(mf.getCandidate(c.id)!.status, "dismissed");
  assert.equal(mf.listRevisions(1000).length, before);
  assert.equal(mf.listCandidates({ status: "pending" }).length, 0);

  // 同一会话再次摘要（模型又提名同一条）→ UNIQUE(session_id, fingerprint) 拦住
  assert.equal(mf.completeSessionSummary(input), 0);
  assert.equal(mf.listCandidates({}).length, 1);
  assert.equal(mf.listCandidates({})[0]!.status, "dismissed");
});

test("台账查询：listSessions 带待审数、按日期与 cwd 过滤、会话时间窗版本对照", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  const epId = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "hi" }])[0]!;
  mf.upsertSessionSkeleton({
    id: SID,
    name: "会话一",
    cwd: "/home/tangkikodo/memory-x",
    startedAt: "2026-12-10 01:00:00",
    endedAt: "2026-12-10 02:00:00",
    addEvents: 1,
    addUserTurns: 1,
  });
  mf.completeSessionSummary({
    sessionId: SID,
    title: "t",
    outcome: "resolved",
    summaryMd: "md",
    watermark: epId,
    candidates: [{ path: "a/b", op: "add", matchLeaf: null, fact: "一条待审候选事实", fingerprint: candidateFingerprint("一条待审候选事实"), episodeId: epId, reason: null }],
  });
  const all = mf.listSessions();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.pendingCandidates, 1);
  assert.equal(all[0]!.modifiedFiles.length, 0);
  assert.equal(mf.listSessions({ date: "2026-12-10" }).length, 1);
  assert.equal(mf.listSessions({ date: "2026-12-11" }).length, 0);
  assert.equal(mf.listSessions({ cwd: "memory-x" }).length, 1);
  assert.equal(mf.listSessions({ cwd: "ubichat3" }).length, 0);
  assert.equal(mf.listSessions({ query: "会话一" }).length, 1);
  // 前缀查询与不存在的会话
  assert.equal(mf.getSessionDetail("01a2596d")?.session.id, SID);
  assert.equal(mf.getSessionDetail("ffffffff"), null);
  // 会话时间窗内没有树版本（台账不产生版本）
  assert.equal(mf.getSessionDetail(SID)!.revisions.length, 0);
  assert.equal(mf.episodesForSession(SID).length, 1);
  assert.equal(mf.maxEpisodeIdForSession(SID), epId);
  assert.equal(mf.listEpisodeSessions().length, 1);
});

test("租约：claimDirtySession 抢占后不可重入，release 后可再抢", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, addEvents: 3, addUserTurns: 1 });
  const first = mf.claimDirtySession("other-session");
  assert.equal(first?.id, SID);
  assert.equal(mf.claimDirtySession("other-session"), null); // 租约期内不可重入
  mf.releaseSessionClaim(SID);
  assert.equal(mf.claimDirtySession("other-session")?.id, SID);
  // 排除当前会话时不会被抢
  mf.releaseSessionClaim(SID);
  assert.equal(mf.claimDirtySession(SID), null);

  // claimSessionById：指定会话互斥抢占
  assert.equal(mf.claimSessionById(SID), true);
  assert.equal(mf.claimSessionById(SID), false);
  mf.releaseSessionClaim(SID);
  assert.equal(mf.claimSessionById(SID), true);
});

test("水位竞态保护：摘要飞行期间若有新 episode 落库，completeSessionSummary 保持 dirty=1", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  const ep1 = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "q1" }])[0]!;
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1, dirty: true });

  // 模拟：摘要器在 watermark=ep1 时开始调模型，返回前又有新 turn 写入 ep2
  const ep2 = mf.captureEpisodes(SID, [{ role: "user", kind: "user", text: "q2" }])[0]!;
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1, addUserTurns: 1, dirty: true });

  mf.completeSessionSummary({
    sessionId: SID,
    title: "第一阶段复盘",
    outcome: "in_progress",
    summaryMd: "md",
    watermark: ep1,
    candidates: [],
  });
  const s1 = mf.getSessionDetail(SID)!.session;
  assert.equal(s1.summaryWatermark, ep1);
  assert.equal(s1.dirty, true, "尚有 ep2 未纳入复盘，dirty 必须保持为 true");

  // 下一轮补算追平到 ep2 后，dirty 才归零
  mf.completeSessionSummary({
    sessionId: SID,
    title: "第二阶段复盘",
    outcome: "resolved",
    summaryMd: "md2",
    watermark: ep2,
    candidates: [],
  });
  assert.equal(mf.getSessionDetail(SID)!.session.dirty, false);
});

test("会话名更新：传 null 可清空旧名，不传 name 则保留原名", async () => {
  const mf = await MemoryFile.open(await tmpDir());
  mf.upsertSessionSkeleton({ id: SID, name: "初始名字", addEvents: 1 });
  assert.equal(mf.getSessionDetail(SID)!.session.name, "初始名字");

  // 未传 name（undefined）→ 保留原名
  mf.upsertSessionSkeleton({ id: SID, addEvents: 1 });
  assert.equal(mf.getSessionDetail(SID)!.session.name, "初始名字");

  // 显式传 null（/name 清空）→ 置 null
  mf.upsertSessionSkeleton({ id: SID, name: null });
  assert.equal(mf.getSessionDetail(SID)!.session.name, null);
});
