/**
 * Memory X Web UI（零依赖：node:http + 单文件 HTML）。
 *
 * 设计约束：
 * - 树是只读的：编辑经 Agent（pi 会话）进行；仅 **Inbox 确认/忽略** 是受控写路径（本地回环 + Origin 校验）
 * - server 是 core 之上的 JSON 薄壳；数据形状与 core 概念一一对应
 * - factory 注入 MemoryFile：扩展内复用同一实例（实时），
 *   独立运行时每次重开（跨进程新鲜度）
 * - 仅绑定 127.0.0.1
 */
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryFile, diffLines, diffStats, effectiveSummary, formatDiff, lintTree } from "../core/src/index.ts";
import { serializeMarkdown } from "../core/src/serializer.ts";
import { MemoryStore } from "../core/src/store.ts";
import type { MemoryNode } from "../core/src/types.ts";

const PAGE = join(dirname(fileURLToPath(import.meta.url)), "page.html");

export interface UiOptions {
  port?: number;
  host?: string;
}

export interface UiServer {
  server: Server;
  port: number;
  url: string;
}

interface NodeJson {
  title: string;
  path: string;
  summary: string;
  leafTotal: number;
  leafCount: number;
  hasContent: boolean;
  leaves: string[];
  content: string | null;
  children: NodeJson[];
}

export async function startUiServer(mfFactory: () => Promise<MemoryFile>, opts: UiOptions = {}): Promise<UiServer> {
  const port = opts.port ?? Number(process.env.MEMORY_X_UI_PORT ?? 7320);
  const host = opts.host ?? "127.0.0.1";

  const json = (res: any, code: number, body: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };

  /** 受控写接口的跨站防护：Origin 必须与本机 Host 同源且为回环地址 */
  const originAllowed = (req: any): boolean => {
    const origin = req.headers.origin;
    if (!origin) return true; // 同源 fetch（部分浏览器场景不带 Origin）/ curl
    try {
      const u = new URL(origin);
      const host = String(req.headers.host ?? "");
      if (u.host !== host) return false;
      return u.hostname === "127.0.0.1" || u.hostname === "localhost";
    } catch {
      return false;
    }
  };

  /** 读 JSON body（限长 64KB，超限直接断连接） */
  const readJsonBody = (req: any): Promise<any> =>
    new Promise((resolve, reject) => {
      const MAX = 64 * 1024;
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX) {
          reject(new Error("请求体过大（上限 64KB）"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw === "") return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error("请求体不是合法 JSON"));
        }
      });
      req.on("error", reject);
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    try {
      const mf = await mfFactory();
      // 复用实例（pi 内嵌 /memory ui）时，另一个 session 可能已写入：应答前按 DB 版本号重载
      mf.reloadIfStale();

      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(await readFile(PAGE, "utf8"));
        return;
      }
      if (url.pathname === "/api/tree") {
        return json(res, 200, { tree: toJson(mf.root) });
      }
      if (url.pathname === "/api/stats") {
        return json(res, 200, { ...collect(mf.root), dir: mf.dir });
      }
      if (url.pathname === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        const scope = url.searchParams.get("scope") ?? undefined;
        return json(res, 200, { hits: q ? mf.search(q, 10, scope) : [] });
      }
      if (url.pathname === "/api/lint") {
        return json(res, 200, { issues: lintTree(mf.root) });
      }
      if (url.pathname === "/api/revisions") {
        return json(res, 200, { revisions: mf.listRevisions(Number(url.searchParams.get("limit") ?? 100)) });
      }
      if (url.pathname === "/api/changes") {
        const revId = url.searchParams.get("revisionId");
        const limit = Number(url.searchParams.get("limit") ?? 200);
        const changes = mf.listChanges(revId ? { revisionId: Number(revId), limit } : { limit });
        return json(res, 200, { changes });
      }
      if (url.pathname === "/api/revisions/diff") {
        const id = Number(url.searchParams.get("id"));
        const store = MemoryStore.open(mf.dir);
        try {
          const cur = await revisionMarkdown(store, id);
          const prev = await revisionMarkdown(store, id - 1);
          const diff = diffLines(prev.split("\n"), cur.split("\n"));
          return json(res, 200, { id, ...diffStats(diff), diff: formatDiff(diff, 400) });
        } finally {
          store.close();
        }
      }
      if (url.pathname === "/api/ping") {
        return json(res, 200, { latest: mf.listRevisions(1)[0]?.id ?? 0 });
      }

      // 版本探针：前端/启动器用它判断「端口上跑的是不是旧代码」
      if (url.pathname === "/api/health") {
        return json(res, 200, {
          ok: true,
          features: ["sessions", "inbox", "history-open"],
          latest: mf.listRevisions(1)[0]?.id ?? 0,
        });
      }

      // ---------- 会话台账（Session Ledger）----------
      if (url.pathname === "/api/sessions") {
        const sessions = mf.listSessions({
          cwd: url.searchParams.get("cwd") ?? undefined,
          date: url.searchParams.get("date") ?? undefined,
          query: url.searchParams.get("q") ?? undefined,
          limit: Number(url.searchParams.get("limit") ?? 40),
        });
        const all = mf.listSessions({ limit: 500 });
        const projects = [...new Set(all.map((s) => s.cwd).filter((c): c is string => c != null))].sort();
        return json(res, 200, { sessions, projects, pendingTotal: mf.pendingCandidateCount() });
      }
      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const detail = mf.getSessionDetail(decodeURIComponent(sessionMatch[1]!));
        if (!detail) return json(res, 404, { error: "会话不存在" });
        const sources = mf.candidateUserSources(detail.candidates.filter((c) => c.op === "update"));
        return json(res, 200, {
          ...detail,
          candidates: detail.candidates.map((c) => ({ ...c, userSource: sources.get(c.id)?.text.slice(0, 1000) ?? null })),
        });
      }

      // ---------- 待审 Inbox ----------
      if (url.pathname === "/api/inbox") {
        const status = (url.searchParams.get("status") ?? "pending") as any;
        const candidates = mf.listCandidates({ status, limit: Number(url.searchParams.get("limit") ?? 100) });
        const sources = mf.candidateUserSources(candidates.filter((c) => c.op === "update"));
        return json(res, 200, {
          candidates: candidates.map((c) => ({ ...c, userSource: sources.get(c.id)?.text.slice(0, 1000) ?? null })),
          pendingTotal: mf.pendingCandidateCount(),
        });
      }

      // ---------- 受控写接口（仅本地回环 + POST）----------
      const inboxMatch = url.pathname.match(/^\/api\/inbox\/(\d+)\/(accept|dismiss)$/);
      if (inboxMatch) {
        if (req.method !== "POST") return json(res, 405, { error: "只接受 POST" });
        if (!originAllowed(req)) return json(res, 403, { error: "跨站请求已拒绝（Origin 非本机回环）" });
        const id = Number(inboxMatch[1]);
        const action = inboxMatch[2];
        let body: any = {};
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
        if (action === "dismiss") {
          const r = mf.dismissCandidate(id);
          return json(res, r.ok ? 200 : 400, r);
        }
        const r = await mf.acceptCandidate(id, {
          path: typeof body?.path === "string" ? body.path : undefined,
          fact: typeof body?.fact === "string" ? body.fact : undefined,
          op: body?.op === "update" || body?.op === "add" ? body.op : undefined,
          matchLeaf: typeof body?.matchLeaf === "string" ? body.matchLeaf : undefined,
        });
        return json(res, r.ok ? 200 : 400, r);
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      return json(res, 500, { error: (e as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const actualPort = (server.address() as { port: number }).port;
  return { server, port: actualPort, url: `http://${host}:${actualPort}` };
}

/** 物化路径（含 [n] 消歧）的树 JSON——与 store.saveTree 同一套消歧规则 */
function toJson(root: MemoryNode): NodeJson[] {
  const countLeaves = (n: MemoryNode): number =>
    n.leaves.length + n.children.reduce((s, c) => s + countLeaves(c), 0);
  const walk = (n: MemoryNode, path: string): NodeJson => {
    const counts = new Map<string, number>();
    return {
      title: n.title,
      path,
      summary: effectiveSummary(n, { childTitles: false }),
      leafTotal: countLeaves(n),
      leafCount: n.leaves.length,
      hasContent: n.content != null,
      leaves: n.leaves,
      content: n.content ?? null,
      children: n.children.map((c) => {
        const seen = (counts.get(c.title) ?? 0) + 1;
        counts.set(c.title, seen);
        const seg = seen > 1 ? `${c.title}[${seen}]` : c.title;
        return walk(c, path === "" ? seg : `${path}/${seg}`);
      }),
    };
  };
  const topCounts = new Map<string, number>();
  return root.children.map((c) => {
    const seen = (topCounts.get(c.title) ?? 0) + 1;
    topCounts.set(c.title, seen);
    const seg = seen > 1 ? `${c.title}[${seen}]` : c.title;
    return walk(c, seg);
  });
}

async function revisionMarkdown(store: MemoryStore, id: number): Promise<string> {
  if (id < 1) return "# Memory\n";
  const tree = store.materializeTree(id);
  return tree ? serializeMarkdown(tree) : "# Memory\n";
}

function collect(root: MemoryNode): { nodes: number; leaves: number; depth: number } {
  let nodes = 0;
  let leaves = 0;
  let depth = 0;
  const walk = (n: MemoryNode, d: number) => {
    nodes++;
    leaves += n.leaves.length;
    depth = Math.max(depth, d);
    for (const c of n.children) walk(c, d + 1);
  };
  for (const c of root.children) walk(c, 1);
  return { nodes, leaves, depth };
}
