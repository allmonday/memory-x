/**
 * 存量历史会话回填（方案 M 阶段 4）。
 *
 * 目标：把库里已有的历史会话补齐台账元数据（cwd / name / compaction 摘要），
 * 并为每个会话生成复盘卡片 + 候选记忆（pending，等人审）。
 *
 * 数据来源：
 *   1. `~/.pi/agent/sessions/*\/*.jsonl` —— 首行 header（id / cwd）、session_info（name）、compaction（summary）
 *   2. `episodes` 表 —— 事件数 / 起止时间 / 素材
 *
 * 用法：
 *   node scripts/backfill-sessions.ts --dir ~/memory-x/memory --dry-run
 *   node scripts/backfill-sessions.ts --limit 5 --concurrency 3
 *
 * 幂等：重复跑只会处理 `summary_watermark < max_episode_id` 的会话；
 * 已 `dismissed/accepted` 的候选靠 `UNIQUE(session_id, fingerprint)` 不诈尸。
 */
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MemoryFile,
  buildSessionMaterial,
  extractModifiedFilesFromText,
  parseSummaryResponse,
  tocDigest,
  type Episode,
  type SessionRow,
} from "../packages/core/src/index.ts";
import { SUMMARY_SYSTEM_PROMPT, sessionLeavesFor } from "../packages/pi-extension/session-summarizer.ts";
import { LlmClient } from "../eval/llm.ts";

export interface SessionMeta {
  cwd?: string;
  name?: string;
  compactionSummary?: string;
  /** compaction 条目时间（ISO），用于粗定位水位 */
  compactionAt?: string;
}

interface Args {
  dir: string;
  sessionsDir: string;
  model?: string;
  limit: number;
  concurrency: number;
  dryRun: boolean;
  /** 只处理指定会话（id 或前缀），调试用 */
  session?: string;
}

export function parseArgs(argv: string[]): Args {
  const out: Args = {
    dir: process.env.MEMORY_X_DIR || join(homedir(), "memory-x", "memory"),
    sessionsDir: join(homedir(), ".pi", "agent", "sessions"),
    limit: 0,
    concurrency: 3,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => argv[++i] ?? "";
    if (a === "--dir") out.dir = next();
    else if (a === "--sessions-dir") out.sessionsDir = next();
    else if (a === "--model") out.model = next();
    else if (a === "--limit") out.limit = Number(next()) || 0;
    else if (a === "--concurrency") out.concurrency = Math.max(1, Number(next()) || 1);
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--session") out.session = next();
    else if (a === "--help" || a === "-h") {
      console.log(
        "用法：node scripts/backfill-sessions.ts [--dir <memoryDir>] [--sessions-dir <dir>] [--model <m>] [--limit N] [--concurrency K] [--session <id前缀>] [--dry-run]",
      );
      process.exit(0);
    } else {
      console.warn(`未知参数已忽略：${a}`);
    }
  }
  return out;
}

/**
 * 选摘要用的 base/key/model。
 * 默认走 LlmClient.fromEnv；但 litellm 网关对部分模型名直接 404，
 * 而本机 magpie 代理（PI_PROVIDER=magpie）对同一模型名可用：探测到就优先用它。
 * 覆盖：MX_SUMMARY_BASE_URL / MX_SUMMARY_API_KEY / MX_SUMMARY_MODEL。
 */
export async function resolveSummaryBase(): Promise<{ base: string; key: string; model: string } | null> {
  const explicit = process.env.MX_SUMMARY_BASE_URL ?? process.env.EVAL_BASE_URL;
  const key =
    process.env.MX_SUMMARY_API_KEY ??
    process.env.EVAL_API_KEY ??
    process.env.LITELLM_API_KEY ??
    process.env.PI_RUNTIME_GATEWAY_API_KEY ??
    "";
  const rawModel = process.env.MX_SUMMARY_MODEL ?? process.env.EVAL_MODEL ?? process.env.PI_MODEL ?? "";
  const model = rawModel.includes("/") ? rawModel.slice(rawModel.lastIndexOf("/") + 1) : rawModel;
  const fallbackModel = model || "deepseek-v4-1-flash-1017";
  if (explicit) return { base: explicit.replace(/\/+$/, ""), key, model: fallbackModel };
  if (process.env.PI_PROVIDER !== "magpie") return null;
  // 本机 magpie 代理：与 pi 运行时同源，模型名/配额完全一致
  for (const port of [3425, 3426, 8080]) {
    const base = `http://127.0.0.1:${port}/v1`;
    try {
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(600),
      });
      if (res.ok) return { base, key, model: fallbackModel };
    } catch {
      // 这个端口没有 magpie
    }
  }
  return null;
}

/** 扫描 pi 会话文件，建立 sessionId → 元数据映射 */
export async function scanSessionMeta(sessionsDir: string): Promise<Map<string, SessionMeta>> {
  const out = new Map<string, SessionMeta>();
  if (!existsSync(sessionsDir)) return out;
  const buckets = await readdir(sessionsDir, { withFileTypes: true });
  for (const b of buckets) {
    if (!b.isDirectory()) continue;
    const dir = join(sessionsDir, b.name);
    let files: string[] = [];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      let raw: string;
      try {
        raw = await readFile(join(dir, f), "utf8");
      } catch {
        continue;
      }
      let meta: SessionMeta | null = null;
      for (const line of raw.split("\n")) {
        if (line.trim() === "") continue;
        let obj: any;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const type = obj?.type;
        if (type === "session") {
          const id: string | undefined = obj?.id ?? obj?.sessionId;
          if (typeof id === "string" && id !== "") {
            meta = out.get(id) ?? {};
            if (typeof obj.cwd === "string") meta.cwd = obj.cwd;
            out.set(id, meta);
          }
        } else if (meta && type === "session_info") {
          if (typeof obj?.name === "string") meta.name = obj.name;
        } else if (meta && type === "compaction") {
          if (typeof obj?.summary === "string" && obj.summary.trim() !== "") {
            meta.compactionSummary = obj.summary;
            if (typeof obj?.timestamp === "string") meta.compactionAt = obj.timestamp;
          }
        }
      }
      // 文件名兜底：`<时间>_<sessionId>.jsonl`
      if (!meta) {
        const m = basename(f).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/);
        if (m?.[1]) out.set(m[1], {});
      }
    }
  }
  return out;
}

/** compaction 时间戳 → 该会话的 episode 水位（近似：取 occurred 之前最后一条事件） */
export function compactionWatermark(episodes: Episode[], compactionAt?: string): number {
  if (!compactionAt) return 0;
  const ts = compactionAt.replace("T", " ").slice(0, 19);
  let mark = 0;
  for (const e of episodes) if (e.createdAt <= ts && e.id > mark) mark = e.id;
  return mark;
}

interface PendingSession {
  row: SessionRow;
  episodes: Episode[];
  watermark: number;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  console.log(`记忆仓：${args.dir}`);
  console.log(`会话目录：${args.sessionsDir}`);
  console.log(`模式：${args.dryRun ? "dry-run（不调模型、不写库）" : "实跑"}`);
  if (!args.dryRun) {
    const b = await resolveSummaryBase();
    console.log(
      b
        ? `模型端点：${b.base} · ${args.model ?? b.model}（自动探测，可用 MX_SUMMARY_BASE_URL/MODEL 覆盖）`
        : `模型端点：LlmClient.fromEnv（默认为运行时网关；直连 404 时可设 MX_SUMMARY_BASE_URL=http://127.0.0.1:3425/v1）`,
    );
  }

  const mf = await MemoryFile.open(args.dir);
  const meta = await scanSessionMeta(args.sessionsDir);
  console.log(`会话元数据匹配：${meta.size} 个 pi 会话文件`);

  const sessions = mf.listEpisodeSessions();
  console.log(`episodes 里的会话：${sessions.length} 个`);

  // 1) 补齐台账骨架 + 2) 挑出需要生成摘要的会话
  let skeleton = 0;
  const pending: PendingSession[] = [];
  for (const s of sessions) {
    const m = meta.get(s.sessionId) ?? {};
    const episodes = mf.episodesForSession(s.sessionId);
    const watermark = episodes.reduce((mx, e) => (e.id > mx ? e.id : mx), 0);
    const wm = compactionWatermark(episodes, m.compactionAt);
    const cur = mf.getSessionDetail(s.sessionId)?.session ?? null;
    const files: string[] = [];
    for (const e of episodes) {
      for (const p of extractModifiedFilesFromText(e.text)) if (!files.includes(p)) files.push(p);
    }
    const alreadySummarized = (cur?.summaryWatermark ?? 0) >= watermark && cur?.dirty === false;

    if (!args.dryRun) {
      mf.upsertSessionSkeleton({
        id: s.sessionId,
        ...(m.name !== undefined ? { name: m.name } : {}),
        cwd: m.cwd ?? null,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        addEvents: Math.max(0, s.events - (cur?.events ?? 0)),
        addUserTurns: Math.max(0, episodes.filter((e) => e.kind === "user").length - (cur?.userTurns ?? 0)),
        modifiedFiles: files,
        dirty: !alreadySummarized,
      });
      if (m.compactionSummary && wm > 0 && cur?.compactionSummary !== m.compactionSummary) {
        mf.saveCompactionSummary(s.sessionId, m.compactionSummary, wm);
      }
    }
    skeleton++;

    const row: SessionRow = cur
      ? { ...cur, modifiedFiles: files.length > 0 ? files : cur.modifiedFiles }
      : {
          id: s.sessionId,
          name: m.name ?? null,
          title: null,
          cwd: m.cwd ?? null,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          events: s.events,
          userTurns: episodes.filter((e) => e.kind === "user").length,
          modifiedFiles: files,
          outcome: "in_progress",
          summaryMd: null,
          compactionSummary: m.compactionSummary ?? null,
          compactionWatermark: wm,
          summaryWatermark: 0,
          dirty: true,
          summarizingSince: null,
          updatedAt: s.endedAt,
        };
    if (row.summaryWatermark >= watermark) continue;
    pending.push({ row, episodes, watermark });
  }
  console.log(`台账骨架：${skeleton} 个会话${args.dryRun ? "（dry-run 未写入）" : "已对齐"}`);

  pending.sort((a, b) => b.row.endedAt.localeCompare(a.row.endedAt));
  const filtered = args.session ? pending.filter((p) => p.row.id.startsWith(args.session!)) : pending;
  const todo = args.limit > 0 ? filtered.slice(0, args.limit) : filtered;
  console.log(`待摘要会话：${todo.length} 个（已摘要 ${sessions.length - pending.length} 个）`);

  const toc = tocDigest(mf.root, { maxChars: 1600 });
  // 模型候选链：--model > MX_SUMMARY_MODEL > EVAL_MODEL > PI_MODEL > LlmClient 默认
  // （网关常见 404/403 → 换下个模型；429/5xx → 退避重试同一模型）
  const rawModels = (
    args.model ??
    process.env.MX_SUMMARY_MODEL ??
    process.env.EVAL_MODEL ??
    process.env.PI_MODEL ??
    ""
  )
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  // 带上 provider 前缀的 ID（如 ubisoft-litellm/x）直连网关会 403：同时试去掉前缀的裸名
  const modelList: string[] = [];
  for (const m of rawModels) {
    if (!modelList.includes(m)) modelList.push(m);
    const bare = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : "";
    if (bare !== "" && !modelList.includes(bare)) modelList.push(bare);
  }
  const clients = new Map<string, LlmClient>();
  const resolvedBase = await resolveSummaryBase();
  const getLlm = (model?: string): LlmClient => {
    const key = model ?? "";
    let c = clients.get(key);
    if (!c) {
      const effort = process.env.MX_SUMMARY_REASONING ?? "low";
      c = resolvedBase
        ? new LlmClient(resolvedBase.base, resolvedBase.key, model ?? resolvedBase.model, { reasoningEffort: effort })
        : LlmClient.fromEnv(model, { reasoningEffort: effort });
      clients.set(key, c);
    }
    return c;
  };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** 调一次摘要模型：模型链轮换（404/403/400 换下个模型）；LlmClient 自带 429/5xx 退避重试 */
  const callSummary = async (
    promptText: string,
    maxTokens = 3000,
  ): Promise<{ raw: string } | { error: string }> => {
    const chain = modelList.length > 0 ? modelList : [undefined];
    let last = "未知错误";
    for (const model of chain) {
      try {
        return { raw: await getLlm(model).chat(SUMMARY_SYSTEM_PROMPT, promptText, maxTokens) };
      } catch (e: any) {
        last = String(e?.message ?? e);
        const transient = /\b(429|500|502|503|504)\b|No deployments available|InternalServerError|aborted|timed? ?out/i.test(last);
        // 瞬时错误：本模型已有内部退避过，换下个模型再试一轮
        if (!transient) continue;
        await sleep(2000);
      }
    }
    return { error: last };
  };

  let briefCount = 0;
  let llmOk = 0;
  let llmFail = 0;
  let newCandidates = 0;
  const printed: string[] = [];

  const handle = async (p: PendingSession): Promise<void> => {
    const material = buildSessionMaterial({
      sessionId: p.row.id,
      episodes: p.episodes,
      compactionSummary: p.row.compactionSummary,
      compactionWatermark: p.row.compactionWatermark,
      toc,
      existingSessionLeaves: sessionLeavesFor(mf, p.row),
    });
    if (material.brief) {
      briefCount++;
      if (args.dryRun) {
        if (printed.length < 3) printed.push(`[brief] ${p.row.id.slice(0, 8)} ${p.row.events} 事件 → 「${material.title}」`);
      } else {
        mf.completeSessionSummary({
          sessionId: p.row.id,
          title: material.title,
          outcome: "brief",
          summaryMd: material.summaryMd,
          watermark: p.watermark,
          candidates: [],
        });
      }
      return;
    }
    if (args.dryRun) {
      if (printed.length < 3) {
        printed.push(
          `[full] ${p.row.id.slice(0, 8)} ${p.row.events} 事件 · 素材 ${material.promptText.length} 字符 · 改动文件 ${material.modifiedFiles.length} 个 · 用户轮 ${material.userTurns}`,
        );
      }
      return;
    }
    try {
      const res = await callSummary(material.promptText);
      if ("error" in res) {
        llmFail++;
        mf.releaseSessionClaim(p.row.id);
        console.warn(`  ✗ ${p.row.id.slice(0, 8)} LLM ${res.error.slice(0, 150)}`);
        return;
      }
      // 历史回填不拿旧会话与今天的记忆树判替换；未提供旧值上下文时，解析器拒绝 update。
      let parsed = parseSummaryResponse(res.raw, material.validEpisodeIds);
      if (!parsed) {
        // 思考型模型可能把 token 预算烧在推理上导致 JSON 截断：放大预算重试一次
        const retry = await callSummary(material.promptText, 8000);
        if (!("error" in retry)) parsed = parseSummaryResponse(retry.raw, material.validEpisodeIds);
      }
      if (!parsed) {
        llmFail++;
        mf.releaseSessionClaim(p.row.id);
        console.warn(`  ✗ ${p.row.id.slice(0, 8)} 模型输出无法解析：${res.raw.replace(/\s+/g, " ").slice(0, 220)}`);
        return;
      }
      const inserted = mf.completeSessionSummary({
        sessionId: p.row.id,
        title: parsed.title,
        outcome: parsed.outcome,
        summaryMd: parsed.summaryMd,
        watermark: p.watermark,
        candidates: parsed.candidates,
      });
      llmOk++;
      newCandidates += inserted;
      console.log(`  ✓ ${p.row.id.slice(0, 8)} 「${parsed.title}」候选 ${parsed.candidates.length}（新增 ${inserted}）`);
    } catch (e) {
      llmFail++;
      mf.releaseSessionClaim(p.row.id);
      console.warn(`  ✗ ${p.row.id.slice(0, 8)} ${(e as Error).message.slice(0, 160)}`);
    }
  };

  // 简单并发池
  let cursor = 0;
  const workers = Array.from({ length: Math.min(args.concurrency, Math.max(1, todo.length)) }, async () => {
    while (cursor < todo.length) {
      const idx = cursor++;
      await handle(todo[idx]!);
    }
  });
  await Promise.all(workers);

  if (args.dryRun && printed.length > 0) {
    console.log("\n素材样例（dry-run 前 3 个）：");
    for (const p of printed) console.log(`  ${p}`);
  }

  console.log("\n=== 汇总 ===");
  console.log(`会话总数 ${sessions.length} · 微型短路 ${briefCount} · LLM 成功 ${llmOk} · 失败 ${llmFail}`);
  console.log(`新增 Inbox 候选 ${newCandidates} 条（/memory inbox 或 UI 审阅）`);
  if (clients.size > 0) {
    const u = { calls: 0, prompt: 0, completion: 0, total: 0 };
    for (const c of clients.values()) {
      u.calls += c.usage.calls;
      u.prompt += c.usage.promptTokens;
      u.completion += c.usage.completionTokens;
      u.total += c.usage.totalTokens;
    }
    console.log(`LLM 调用 ${u.calls} 次 · prompt ${u.prompt} · completion ${u.completion} · 合计 ${u.total} tokens`);
  }
}

// 仅在作为脚本直接执行时跑主流程（被 import 时不产生副作用）
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
})();
if (invokedDirectly) await main();
