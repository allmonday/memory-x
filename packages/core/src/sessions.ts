/**
 * 会话台账（Session Ledger）+ 候选记忆收件箱（Inbox）的**纯逻辑层**。
 *
 * 铁律：本文件零 IO、零外部依赖、零 LLM 客户端。
 * 只做数据整形、预算裁剪与 JSON 校验，便于单测闭环；
 * 模型调用只能出现在 `packages/pi-extension` 或 `scripts/`。
 */
import { createHash } from "node:crypto";
import { stripDateMark } from "./ops.ts";
import type { Episode } from "./store.ts";

// ---------- 类型 ----------

/** 会话结局：已解决 / 进行中 / 调研性 / 简短（微型会话短路） */
export type SessionOutcome = "resolved" | "in_progress" | "exploratory" | "brief";

/** 候选记忆的处理状态 */
export type CandidateStatus = "pending" | "accepted" | "dismissed";

/** 候选记忆的落树动作 */
export type CandidateOp = "add" | "update";

/** 会话台账行（sessions 表的内存形态；时间均为 UTC 文本） */
export interface SessionRow {
  id: string;
  name: string | null;
  title: string | null;
  cwd: string | null;
  startedAt: string;
  endedAt: string;
  events: number;
  userTurns: number;
  modifiedFiles: string[];
  outcome: SessionOutcome;
  summaryMd: string | null;
  compactionSummary: string | null;
  compactionWatermark: number;
  summaryWatermark: number;
  dirty: boolean;
  summarizingSince: string | null;
  updatedAt: string;
}

/** 候选记忆行（memory_candidates 表的内存形态） */
export interface CandidateRow {
  id: number;
  sessionId: string;
  path: string;
  op: CandidateOp;
  matchLeaf: string | null;
  fact: string;
  fingerprint: string;
  episodeId: number | null;
  reason: string | null;
  status: CandidateStatus;
  acceptedRevisionId: number | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** 摘要器输出的候选（落库前形态） */
export interface ParsedCandidate {
  op: CandidateOp;
  path: string;
  matchLeaf: string | null;
  fact: string;
  fingerprint: string;
  episodeId: number | null;
  reason: string | null;
}

/** 素材组装：微型会话短路（不调模型） */
export interface SessionMaterialBrief {
  brief: true;
  title: string;
  summaryMd: string;
  modifiedFiles: string[];
  userTurns: number;
  maxEpisodeId: number;
}

export interface SessionUpdateContext {
  episodeId: number;
  userText: string;
  leaves: Array<{ path: string; leaf: string }>;
}

/** 素材组装：完整素材（送模型） */
export interface SessionMaterialFull {
  brief: false;
  promptText: string;
  modifiedFiles: string[];
  userTurns: number;
  maxEpisodeId: number;
  /** 本会话真实存在的 episode id 集合（校验模型给的 episode_id 是否造假） */
  validEpisodeIds: Set<number>;
  /** 仅包含已给模型看的旧叶子与对应用户发言。 */
  updateContext: SessionUpdateContext[];
}

export type SessionMaterial = SessionMaterialBrief | SessionMaterialFull;

// ---------- 常量 ----------

/** 送模型的素材硬预算（≈6k～8k tokens） */
export const SESSION_MATERIAL_BUDGET = 24_000;
/** 微型会话短路阈值 */
export const BRIEF_MAX_USER_TURNS = 2;
export const BRIEF_MAX_EVENTS = 6;
/** 单条事件裁剪上限 */
const USER_CAP = 600;
const ASSISTANT_CAP = 400;
const TOOL_ERR_CAP = 200;
/** 报错片段最多保留条数 */
const TOOL_ERR_KEEP = 10;
/** compaction 摘要入素材的上限 */
const COMPACTION_CAP = 6_000;
/** 三段正文总长上限 */
export const SUMMARY_MD_CAP = 4_000;
/** 标题上限 */
export const TITLE_CAP = 30;
/** 候选条数上限 */
export const CANDIDATE_MAX = 3;
/** 候选事实最短字数 */
export const CANDIDATE_MIN_FACT = 6;

// ---------- 日期戳（写入侧唯一实现，pi-extension / scripts / inbox 共用） ----------

/**
 * 新叶子末尾机械附加日期（已含则不重复）——时间锚点不依赖模型自觉。
 * `MEMORY_X_DATE` 可显式指定「今天」（replay/测试用）；`dateOverride` 优先级最高。
 */
export function withDate(leaf: string, dateOverride?: string): string {
  if (/←\s*\d{4}-\d{2}-\d{2}/.test(leaf)) return leaf;
  const env = process.env.MEMORY_X_DATE;
  let today: string;
  if (dateOverride && /^\d{4}-\d{2}-\d{2}$/.test(dateOverride)) today = dateOverride;
  else if (env && /^\d{4}-\d{2}-\d{2}$/.test(env)) today = env;
  else {
    const d = new Date();
    today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  return `${leaf.trim()} ← ${today}`;
}

// ---------- 候选去重指纹 ----------

/** 归一化候选事实：剥日期尾巴 → 去空白与标点 → 小写（同义改写也能压到同一指纹） */
function normalizeFact(fact: string): string {
  return stripDateMark(fact)
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, "");
}

/**
 * 候选去重指纹：忽略标点、空白与末尾日期尾巴，取 sha1 前 16 位。
 * 配合 `UNIQUE(session_id, fingerprint)` 保证已忽略/已采纳过的同义候选绝不诈尸。
 */
export function candidateFingerprint(fact: string): string {
  return createHash("sha1").update(normalizeFact(fact)).digest("hex").slice(0, 16);
}

// ---------- 从事件文本里抽取改动过的文件 ----------

/** 工具结果里出现过的文件路径（edit / write 成功提示、旧版 `[tool_use ...]` JSON） */
const FILE_PATH_PATTERNS: RegExp[] = [
  /Successfully replaced \d+ block\(s\) in (.+?)\s*$/gm,
  /Successfully wrote to (.+?)\s*$/gm,
  /Successfully created (.+?)\s*$/gm,
];
const TOOL_USE_JSON = /\[tool_use (?:edit|write)\]\s*(\{[\s\S]*?\})\s*$/gm;

function cleanPath(p: string): string {
  return p.trim().replace(/^["']|["']$/g, "").replace(/\.$/, "");
}

/**
 * 从一段事件文本里抽取被写/改的文件路径，去重保序。
 * 兼容两种格式：工具结果的自然语言提示、以及旧版 `[tool_use edit] {json}` 结构。
 */
export function extractModifiedFilesFromText(text: string): string[] {
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    if (raw == null) return;
    const p = cleanPath(raw);
    if (p === "" || !/[./]/.test(p)) return;
    if (!out.includes(p)) out.push(p);
  };
  for (const re of FILE_PATH_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) push(m[1]);
  }
  TOOL_USE_JSON.lastIndex = 0;
  let j: RegExpExecArray | null;
  while ((j = TOOL_USE_JSON.exec(text)) !== null) {
    try {
      const obj = JSON.parse(j[1] ?? "") as Record<string, unknown>;
      const p = obj["path"] ?? obj["file_path"] ?? obj["filePath"];
      if (typeof p === "string") push(p);
    } catch {
      // 结构不合法就跳过，绝不因抽文件失败影响主流程
    }
  }
  return out;
}

// ---------- 素材组装（T1.2 起） ----------

/** 素材入参 */
export interface BuildSessionMaterialOptions {
  sessionId: string;
  /** 该会话全量 episode（按 id 升序） */
  episodes: Episode[];
  /** Pi 原生压缩摘要（`session_compact` 便车），无则空 */
  compactionSummary?: string | null;
  /** compaction 摘要覆盖到的最后一条 episode id */
  compactionWatermark?: number;
  /** 记忆树目录摘要（供模型选准目标 path） */
  toc?: string;
  /** 本会话已入树的结论文本（严禁重复提名） */
  existingSessionLeaves?: string[];
  /** 定向检索到的现行旧值，用于建议替换，不是已入树的会话结论。 */
  updateContext?: SessionUpdateContext[];
  /** 硬预算（默认 SESSION_MATERIAL_BUDGET） */
  budgetChars?: number;
}

/** 摘要器解析结果 */
export interface ParsedSummary {
  title: string;
  outcome: SessionOutcome;
  summaryMd: string;
  candidates: ParsedCandidate[];
}

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "（代码块已省略）");
}

function oneLine(text: string, cap: number): string {
  return text.trim().replace(/\s+/g, " ").slice(0, cap);
}

/**
 * 组装送模型的会话素材（纯函数，无 IO）。
 *
 * - 微型会话短路（user_turns < 2 且 events < 6）→ 不调模型，直接出标题与正文；
 * - 长会话走 compaction 分段：前半程用 Pi 原生压缩摘要，尾部只取 `id > compaction_watermark`；
 * - `tool_result` 不逐条保留（只记工具频次 + 最多 10 条报错片段）；
 * - 硬预算：超出时保留首 2 条用户输入 + 最新尾部轨迹，中间以省略标记代替。
 */
export function buildSessionMaterial(opts: BuildSessionMaterialOptions): SessionMaterial {
  const budget = opts.budgetChars ?? SESSION_MATERIAL_BUDGET;
  const episodes = [...opts.episodes].sort((a, b) => a.id - b.id);
  const userTurns = episodes.filter((e) => e.kind === "user").length;
  const maxEpisodeId = episodes.reduce((m, e) => (e.id > m ? e.id : m), 0);
  const validEpisodeIds = new Set(episodes.map((e) => e.id));

  const modifiedFiles: string[] = [];
  for (const e of episodes) {
    for (const p of extractModifiedFilesFromText(e.text)) if (!modifiedFiles.includes(p)) modifiedFiles.push(p);
  }

  const firstUser = episodes.find((e) => e.kind === "user")?.text ?? "";

  // 有真实旧值上下文时，显式改口的一轮会话也要能进入 Inbox。普通微型会话仍短路。
  if (userTurns < BRIEF_MAX_USER_TURNS && episodes.length < BRIEF_MAX_EVENTS && !opts.updateContext?.length) {
    return {
      brief: true,
      title: oneLine(firstUser, 24) || "简短会话",
      summaryMd: firstUser.trim().slice(0, 300),
      modifiedFiles,
      userTurns,
      maxEpisodeId,
    };
  }

  const cw = opts.compactionWatermark ?? 0;
  const cs = (opts.compactionSummary ?? "").trim();
  const useCompaction = cs !== "" && cw > 0;
  const tailEpisodes = useCompaction ? episodes.filter((e) => e.id > cw) : episodes;

  const header: string[] = [`【会话 ${opts.sessionId}】共 ${episodes.length} 条事件 / ${userTurns} 轮用户输入`];
  const updateContext: SessionUpdateContext[] = [];
  // 只纳入完整的旧值记录，避免把截断的旧句当成可用于替换的原文。
  let updateSection = "";
  for (const entry of (opts.updateContext ?? []).slice(0, 4)) {
    const line = JSON.stringify(entry);
    if (updateSection.length + line.length + 1 > Math.min(3000, Math.floor(budget / 4))) continue;
    updateContext.push(entry);
    updateSection += `\n${line}`;
  }
  if (updateSection) header.push(`【可能被取代的当前旧叶子与用户来源】${updateSection}`);
  if (useCompaction) header.push(`【前序压缩摘要】\n${cs.slice(0, COMPACTION_CAP)}`);

  const toolCount = new Map<string, number>();
  const errSamples: string[] = [];
  const items: Array<{ kind: string; s: string }> = [];
  for (const e of tailEpisodes) {
    if (e.kind === "user") {
      items.push({ kind: "user", s: `[ep#${e.id}] USER: ${e.text.trim().slice(0, USER_CAP)}` });
    } else if (e.kind === "assistant") {
      const body = stripCodeBlocks(e.text).trim().slice(0, ASSISTANT_CAP);
      if (body !== "") items.push({ kind: "assistant", s: `[ep#${e.id}] ASSISTANT: ${body}` });
    } else {
      const tn = e.toolName ?? "tool";
      toolCount.set(tn, (toolCount.get(tn) ?? 0) + 1);
      if (errSamples.length < TOOL_ERR_KEEP && /error|fail|exception|exit code [1-9]/i.test(e.text)) {
        errSamples.push(`[ep#${e.id}] TOOL_ERR(${tn}): ${oneLine(e.text, TOOL_ERR_CAP)}`);
      }
    }
  }

  let toc = (opts.toc ?? "").trim();
  let leavesText = (opts.existingSessionLeaves ?? []).join("\n").trim();

  const footer = (): string[] => {
    const f: string[] = [];
    const stat = [...toolCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}×${v}`)
      .join(", ");
    if (stat !== "") f.push(`【工具调用频次】${stat}`);
    if (errSamples.length > 0) f.push(`【报错片段】\n${errSamples.join("\n")}`);
    if (toc !== "") f.push(`【当前记忆树目录】\n${toc}`);
    if (leavesText !== "") f.push(`【本会话已入树结论（严禁重复提名）】\n${leavesText}`);
    return f;
  };

  const SEP = "\n\n";
  let kept: string[] = [];
  let omitted = 0;
  const render = (): string =>
    [...header, ...(omitted > 0 ? [`…（中间省略 ${omitted} 条事件，仅保留开头与最近轨迹）…`] : []), ...kept, ...footer()].join(
      SEP,
    );

  // 首选保留：前 2 条用户输入 + 从尾部向前填满预算
  const headIdx: number[] = [];
  for (let i = 0; i < items.length && headIdx.length < 2; i++) if (items[i]!.kind === "user") headIdx.push(i);
  if (headIdx.length === 0) for (let i = 0; i < Math.min(2, items.length); i++) headIdx.push(i);

  const headPick = headIdx.map((i) => items[i]!.s);
  const baseLen = header.join(SEP).length + footer().join(SEP).length;
  let len = baseLen + headPick.reduce((a, s) => a + s.length + SEP.length, 0);
  const tailIdx: number[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (headIdx.includes(i)) continue;
    const add = items[i]!.s.length + SEP.length;
    if (len + add > budget) break;
    len += add;
    tailIdx.push(i);
  }
  tailIdx.reverse();
  const pickSet = new Set([...headIdx, ...tailIdx]);
  kept = items.filter((_, i) => pickSet.has(i)).map((it) => it.s);
  omitted = items.length - kept.length;

  let out = render();
  if (out.length > budget) {
    // 兜底：先砍目录与已入树清单，再硬切（保证硬预算不被突破）
    toc = toc.slice(0, 600);
    leavesText = leavesText.slice(0, 600);
    out = render();
  }
  if (out.length > budget) out = out.slice(0, budget);

  return {
    brief: false,
    promptText: out,
    modifiedFiles,
    userTurns,
    maxEpisodeId,
    validEpisodeIds,
    updateContext: updateSection && out.includes(updateSection) ? updateContext : [],
  };
}

const OUTCOME_SET = new Set<SessionOutcome>(["resolved", "in_progress", "exploratory"]);

/**
 * 容错解析模型返回的 JSON 摘要并硬校验。
 * 任何结构性错误返回 `null`（调用方保留 dirty 下次重试），单字段异常则就地归一化。
 */
export function parseSummaryResponse(
  rawText: string,
  validEpisodeIds: Set<number>,
  updateContext: readonly SessionUpdateContext[] = [],
): ParsedSummary | null {
  const start = rawText.indexOf("{");
  const end = rawText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(rawText.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj == null || typeof obj !== "object") return null;

  const rawTitle = typeof obj["title"] === "string" ? obj["title"].trim() : "";
  const title = rawTitle === "" ? "未命名会话" : rawTitle.slice(0, TITLE_CAP);

  const rawOutcome = typeof obj["outcome"] === "string" ? (obj["outcome"] as SessionOutcome) : "in_progress";
  const outcome: SessionOutcome = OUTCOME_SET.has(rawOutcome) ? rawOutcome : "in_progress";

  const summary = (obj["summary"] ?? {}) as Record<string, unknown>;
  const goal = typeof summary["goal"] === "string" ? summary["goal"].trim() : "";
  const progress = Array.isArray(summary["progress"])
    ? summary["progress"].filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim())
    : [];
  const open = Array.isArray(summary["open_items"])
    ? summary["open_items"].filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim())
    : [];
  const summaryMd = [
    "### 背景与目标",
    goal === "" ? "（模型未给出）" : goal,
    "",
    "### 进展与根因",
    progress.length > 0 ? progress.map((p) => `- ${p}`).join("\n") : "- （模型未给出）",
    "",
    "### 遗留未完成",
    open.length > 0 ? open.map((p) => `- ${p}`).join("\n") : "- 无",
  ]
    .join("\n")
    .slice(0, SUMMARY_MD_CAP);

  const rawCands = Array.isArray(obj["candidates"]) ? obj["candidates"] : [];
  const candidates: ParsedCandidate[] = [];
  for (const c of rawCands) {
    if (candidates.length >= CANDIDATE_MAX) break;
    if (c == null || typeof c !== "object") continue;
    const cand = c as Record<string, unknown>;
    const fact = typeof cand["fact"] === "string" ? cand["fact"].trim() : "";
    if (fact.length < CANDIDATE_MIN_FACT) continue;
    const rawPath = typeof cand["path"] === "string" ? cand["path"].trim() : "";
    const path = rawPath.replace(/^\/+|\/+$/g, "");
    if (path === "") continue;
    const rawMatch = typeof cand["match_leaf"] === "string" ? cand["match_leaf"].trim() : "";
    const op = cand["op"];
    if (op !== "update" && op !== "add") continue;
    const rawEp = cand["episode_id"];
    const epNum = typeof rawEp === "number" ? rawEp : typeof rawEp === "string" ? Number(rawEp) : NaN;
    const episodeId = Number.isInteger(epNum) && validEpisodeIds.has(epNum) ? epNum : null;
    if (op === "update" && (
      !rawMatch || rawPath !== path || episodeId === null || stripDateMark(rawMatch) === stripDateMark(fact) ||
      !updateContext.some((c) => c.episodeId === episodeId && c.leaves.some((l) =>
        l.path === path && stripDateMark(l.leaf) === stripDateMark(rawMatch)))
    )) continue; // 无效更新只丢候选，绝不降为 add。
    const matchLeaf = op === "update" ? rawMatch : null;
    const reason = typeof cand["reason"] === "string" && cand["reason"].trim() !== "" ? cand["reason"].trim() : null;
    candidates.push({ op, path, matchLeaf, fact, fingerprint: candidateFingerprint(fact), episodeId, reason });
  }

  return { title, outcome, summaryMd, candidates };
}
