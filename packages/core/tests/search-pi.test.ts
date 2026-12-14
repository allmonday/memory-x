import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import memoryExtension from "../../pi-extension/index.ts";
import { MemoryFile } from "../src/memory-file.ts";

test("Pi memory_search：五个 UC-3 用例返回实际命中片段", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mx-search-pi-"));
  const originalDir = process.env.MEMORY_X_DIR;
  process.env.MEMORY_X_DIR = dir;
  try {
    const mf = await MemoryFile.open(dir);
    await mf.upsertNode("工作/架构", "台账使用 SQLite");
    await mf.writeNote("工作/架构", "部署说明见内部文档");
    await mf.upsertNode("标题独有火星旅馆", "空白占位");
    await mf.upsertNode("技术目录/层次", "通用信息");
    await mf.upsertNode("手册", "占位");
    await mf.writeNote("手册", "这是一段正文，包含玄霜龙果。");

    const tools = new Map<string, any>();
    memoryExtension({ on() {}, registerCommand() {}, registerTool(t) { tools.set(t.name, t); } });
    const tool = tools.get("memory_search");
    const cases = [
      { query: "台账", path: "工作/架构", via: "like", snippet: /台账使用 SQLite/ },
      { query: "火星旅馆", path: "标题独有火星旅馆", via: "fts", snippet: /火星旅馆/ },
      { query: "技术目录", scope: "技术目录/层次", path: "技术目录/层次", via: "fts", snippet: /技术目录/ },
      { query: "玄霜龙果", path: "手册", via: "fts", snippet: /玄霜龙果/ },
      { query: "台账 SQLite", path: "工作/架构", via: "fts", snippet: /SQLite/ },
    ];
    for (const { query, scope, path, via, snippet } of cases) {
      const output = (await tool.execute("uc3", { query, scope })).content[0].text;
      const lines = output.split("\n");
      assert.equal(lines[0], "命中 1 条：", query);
      assert.ok(lines[1].includes(path.split("/").join(" › ")), output);
      assert.match(lines.at(-2)!, snippet, output);
      assert.deepEqual(mf.search(query, 5, scope).map((h) => [h.path, h.via]), [[path, via]]);
      if (query === "台账") assert.equal(lines[2].trim(), "部署说明见内部文档");
    }
    assert.deepEqual(mf.search("台"), [], "不改变单字词行为");
    assert.equal(mf.search("技术目录", 1).length, 1, "Top K 仍生效");
  } finally {
    if (originalDir === undefined) delete process.env.MEMORY_X_DIR;
    else process.env.MEMORY_X_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  }
});
