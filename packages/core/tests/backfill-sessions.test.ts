import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compactionWatermark, parseArgs, scanSessionMeta } from "../../../scripts/backfill-sessions.ts";
import { MemoryFile, type Episode } from "../src/index.ts";

const execFileP = promisify(execFile);

function ep(id: number, createdAt: string): Episode {
  return { id, sessionId: "s", seq: id, role: "user", kind: "user", text: "x", toolName: null, createdAt };
}

test("scanSessionMeta：从 jsonl 还原 cwd / compaction，无 session_info 也不报错", async () => {
  const root = await mkdtemp(join(tmpdir(), "mx-backfill-"));
  const dir = join(root, "--home-x--");
  await mkdir(dir, { recursive: true });
  const sid = "01a2596d-a9e2-77de-a8b2-6262f2b8e2b8";
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-10T01:00:00.000Z", cwd: "/home/x" }),
    JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
    JSON.stringify({ type: "compaction", timestamp: "2026-12-10T03:00:00.000Z", summary: "前情摘要" }),
    JSON.stringify({ type: "session_info", name: "某个名字" }),
    "",
  ];
  await writeFile(join(dir, `2026-12-10T01-00-00-000Z_${sid}.jsonl`), lines.join("\n"));
  // 一个没有 session 首行的文件：应靠文件名兜底
  const sid2 = "01a26000-0000-7000-8000-000000000000";
  await writeFile(join(dir, `2026-12-11T01-00-00-000Z_${sid2}.jsonl`), `${JSON.stringify({ type: "message" })}\n`);

  const meta = await scanSessionMeta(root);
  assert.equal(meta.get(sid)?.cwd, "/home/x");
  assert.equal(meta.get(sid)?.compactionSummary, "前情摘要");
  assert.equal(meta.get(sid)?.name, "某个名字");
  assert.ok(meta.has(sid2), "文件名兜底应识别出会话 id");
});

test("scanSessionMeta：目录不存在时返回空表（不抛异常）", async () => {
  const meta = await scanSessionMeta(join(tmpdir(), "mx-not-exist-" + Date.now()));
  assert.equal(meta.size, 0);
});

test("compactionWatermark：取 compaction 时间点之前的最后一条事件 id", () => {
  const episodes = [ep(10, "2026-12-10 01:00:00"), ep(11, "2026-12-10 02:00:00"), ep(12, "2026-12-10 04:00:00")];
  assert.equal(compactionWatermark(episodes, "2026-12-10T03:00:00.000Z"), 11);
  assert.equal(compactionWatermark(episodes, "2026-12-09T00:00:00.000Z"), 0);
  assert.equal(compactionWatermark(episodes, undefined), 0);
});

test("parseArgs：默认值与各开关", () => {
  const a = parseArgs(["--dir", "/tmp/m", "--limit", "5", "--concurrency", "2", "--session", "01a25", "--dry-run"]);
  assert.equal(a.dir, "/tmp/m");
  assert.equal(a.limit, 5);
  assert.equal(a.concurrency, 2);
  assert.equal(a.session, "01a25");
  assert.equal(a.dryRun, true);
  const b = parseArgs([]);
  assert.ok(b.dir.includes("memory"));
  assert.equal(b.dryRun, false);
  assert.equal(b.concurrency, 3);
});

test("回填脚本实跑微型会话：补齐 cwd / modifiedFiles 并把微型会话直接落 brief", async () => {
  const memDir = await mkdtemp(join(tmpdir(), "mx-bf-mem-"));
  const sessRoot = await mkdtemp(join(tmpdir(), "mx-bf-sess-"));
  const bucket = join(sessRoot, "--home-proj--");
  await mkdir(bucket, { recursive: true });
  const sid = "01a27000-1111-7000-8000-000000000001";
  await writeFile(
    join(bucket, `2026-12-10T01-00-00-000Z_${sid}.jsonl`),
    JSON.stringify({ type: "session", version: 3, id: sid, cwd: "/home/proj" }) + "\n",
  );

  const mf = await MemoryFile.open(memDir);
  mf.captureEpisodes(sid, [
    { role: "user", kind: "user", text: "改一下配置" },
    { role: "tool", kind: "tool_result", toolName: "edit", text: "Successfully replaced 1 block(s) in /home/proj/a.ts." },
  ]);

  const scriptPath = join(process.cwd(), "scripts/backfill-sessions.ts");
  await execFileP(process.execPath, ["--experimental-strip-types", scriptPath, "--dir", memDir, "--sessions-dir", sessRoot]);

  const reopened = await MemoryFile.open(memDir);
  const d = reopened.getSessionDetail(sid)!;
  assert.equal(d.session.cwd, "/home/proj");
  assert.deepEqual(d.session.modifiedFiles, ["/home/proj/a.ts"]);
  assert.equal(d.session.outcome, "brief");
  assert.equal(d.session.dirty, false);
});
