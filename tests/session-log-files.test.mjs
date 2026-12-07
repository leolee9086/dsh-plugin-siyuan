import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { SessionLogFiles } from "../lib/session-log-files.js";
import { readStoredSessionParts } from "../lib/session-log.js";

const header = { id: "fixture-session", version: 4, cwd: tmpdir(), createdAt: 1, isSeeded: false, delegationDepth: 0 };
const physical = (version, fields = {}) => JSON.stringify({ ...header, type: "session", version, ...fields }) + "\n";

async function withLogs(use) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-siyuan-log-files-test-"));
  try { await use(dir); }
  finally { await rm(dir, { recursive: true, maxRetries: 3 }); }
}

for (const [names, selected] of [
  [["session.jsonl"], "session.jsonl"],
  [["session.jsonl", "session.v3.jsonl"], "session.v3.jsonl"],
  [["session.v3.jsonl.zstd", "session.v4.jsonl.zstd"], "session.v4.jsonl.zstd"],
]) {
  test(`只清理原会话的规范世代：${names.join("、")}`, () => withLogs(async dir => {
    for (const name of names) {
      const line = physical(Number(/\.v(\d+)/.exec(name)?.[1] ?? 0));
      await writeFile(join(dir, name), name.endsWith(".zstd") ? zstdCompressSync(line) : line);
    }
    const unrelated = ["session.v01.jsonl", "session.v01.jsonl.zstd", "session.jsonl.tmp", "notes.txt"];
    for (const name of unrelated) await writeFile(join(dir, name), "keep");
    const logs = await SessionLogFiles.capture(join(dir, selected), header);
    assert.deepEqual((await readdir(dir)).sort(), [...names, ...unrelated].sort());
    logs.remove();
    assert.deepEqual((await readdir(dir)).sort(), unrelated.sort());
  }));
}

test("较早世代文件头不是同一会话时，不删任何日志", () => withLogs(async dir => {
  await writeFile(join(dir, "session.jsonl"), physical(0, { id: "other-session" }));
  const selected = join(dir, "session.v4.jsonl");
  await writeFile(selected, physical(4));
  await assert.rejects(SessionLogFiles.capture(selected, header), /文件头与当前会话不符/);
  assert.deepEqual((await readdir(dir)).sort(), ["session.jsonl", "session.v4.jsonl"]);
}));

for (const change of ["append", "new-generation"]) {
  test(`迁移期间日志变化时，预检确保原日志不被部分删除：${change}`, () => withLogs(async dir => {
    const old = "session.v3.jsonl";
    const current = "session.v4.jsonl";
    await writeFile(join(dir, old), physical(3));
    await writeFile(join(dir, current), physical(4));
    const logs = await SessionLogFiles.capture(join(dir, current), header);
    if (change === "append") await writeFile(join(dir, current), "{}\n", { flag: "a" });
    else await writeFile(join(dir, "session.v5.jsonl"), physical(5));
    assert.throws(() => logs.remove(), /导入期间发生变化/);
    const remaining = await readdir(dir);
    assert.ok(remaining.includes(old) && remaining.includes(current));
  }));
}

for (const count of [0, 10_000]) {
  test(`从一个只读句柄保留会话头且不生成空尾页：${count} 个事件`, async () => {
    const events = Array.from({ length: count }, (_, seq) => ({ seq }));
    let opens = 0;
    let closed = false;
    const parts = await readStoredSessionParts({
      async open(id, access) {
        opens++;
        assert.equal(id, header.id);
        assert.equal(access, "read");
        return { header, async read(offset, limit) { return { events: events.slice(offset, offset + limit) }; },
          async close() { closed = true; } };
      },
    }, header.id);
    assert.deepEqual(parts, [{ header, events }]);
    assert.equal(opens, 1);
    assert.equal(closed, true);
  });
}
