import { test } from "node:test";
import assert from "node:assert/strict";
import { personaProvider, readTaggedPersonas } from "../lib/persona-provider.js";
import type { KernelPush } from "../lib/push.js";

const doc = "20261021000000-xxxxxxx", child = "20261021000000-zzzzzzz", key = `local/${doc}`;
const signal = new AbortController().signal;
function fixture(tag = "#agent-persona#") {
  const state = { tag, text: "原文", count: 1, writes: 0, ignore: false, kernel: "local", block: child };
  let push: ((event: KernelPush) => void) | undefined;
  const provider = personaProvider({
    skillKernel: () => state.kernel,
    watchKernels(listener) { push = listener; return async () => { push = undefined; }; },
    async personaDocuments(kernel, request, only) {
      request.throwIfAborted();
      return readTaggedPersonas(async (path, payload) => {
        if (path === "/api/query/sql") {
          assert.match(String(payload.stmt), /type = 'd'.*#agent-persona#/);
          if (only) assert.ok(String(payload.stmt).includes(only));
          return [{ id: doc, tag: state.tag, title: "示例" }];
        }
        if (path === "/api/export/exportMdContent") {
          assert.deepEqual(payload, { id: doc, refMode: 3, addTitle: false, yfm: false });
          return { content: "第一段\n\n第二段" };
        }
        if (path === "/api/block/getChildBlocks") return Array.from({ length: state.count }, () =>
          ({ id: state.block, type: state.tag.includes("-self") ? "c" : "p" }));
        assert.equal(path, "/api/block/getBlockKramdown");
        return { id: state.block, kramdown: state.text + `\n{: id="${state.block}"}` };
      }, kernel, text => text, only);
    },
    async invoke(name, args) {
      assert.equal(name, "siyuan_update"); assert.equal(args.id, child);
      state.writes++; if (!state.ignore) state.text = String(args.data);
      return { summary: "{}" };
    },
  });
  return { provider, state, emit: (event: KernelPush) => push?.(event) };
}

test("标签即发现，多段文档只读；目录响应标签、正文、重连和默认核心变化，卸载退订", async () => {
  const { provider, state, emit } = fixture();
  const [source] = await provider.list(signal);
  assert.equal(source?.writable, false); assert.equal(source?.format, "markdown");
  assert.equal((await provider.read(key, signal)).content, "第一段\n\n第二段");
  let notices = 0;
  const stop = provider.subscribe(() => notices++);
  const change = (id: string, data = "正文") => emit({ kernelId: "local", kind: "change", roots: [id], operations: [{ action: "update", data }] });
  change(child); assert.equal(notices, 0); change(doc); change(child, "agent-persona");
  emit({ kernelId: "local", kind: "ready" }); assert.equal(notices, 3);
  state.tag = "#agent-persona-other#"; assert.deepEqual(await provider.list(signal), []);
  state.kernel = "other"; emit({ kernelId: "local", kind: "offline" });
  await stop(); change(doc); assert.equal(notices, 4);
});

test("断线时显式报告来源失联；重连后再读取，取消标签才返回空目录", async () => {
  const { provider, state, emit } = fixture();
  let notices = 0;
  const stop = provider.subscribe(() => notices++);
  await provider.list(signal);
  emit({ kernelId: "local", kind: "offline" });
  assert.equal(notices, 1);
  await assert.rejects(provider.list(signal), /离线/);
  emit({ kernelId: "local", kind: "ready" });
  assert.equal(notices, 2);
  assert.equal((await provider.list(signal)).length, 1);
  state.tag = ""; assert.deepEqual(await provider.list(signal), []);
  await stop();
});

test("单块写回校验修订、范围和编辑标签，拒绝越界、静默未写入与多段目标", async () => {
  const { provider, state } = fixture("#agent-persona-text# #persona-editable#");
  await provider.list(signal); const before = await provider.read(key, signal);
  const change = (revision: string, content: string) => provider.write(key, { format: "text", revision, content }, signal);
  const after = await change(before.revision, "新版");
  assert.equal(after.content, "新版"); await assert.rejects(change(before.revision, "冲突"), /已改变/);
  assert.equal(state.writes, 1); state.ignore = true;
  await assert.rejects(change(after.revision, "未写入"), /读回/); state.count = 2;
  await assert.rejects(change(after.revision, "越界"), /已改变/); state.count = 1;
  state.tag = "#agent-persona-text#"; await assert.rejects(change(after.revision, "撤销"), /权限/);
  assert.equal(state.writes, 2);
});

test("结构化标签在文档中识别唯一 YAML 块，允许原位写回", async () => {
  const { provider, state } = fixture("#agent-persona-self# #persona-editable#");
  state.text = "```yaml\nschemaVersion: DSH-SELF-v1\nsubject: {id: demo}\n```";
  const [item] = await provider.list(signal); assert.equal(item?.selfId, "demo");
  const before = await provider.read(key, signal);
  const format = "DSH-SELF-v1";
  const content = { schemaVersion: format, subject: { id: "demo", name: "新名称" } };
  const after = await provider.write(key, { format, content, revision: before.revision }, signal);
  assert.deepEqual(after.content, content);
});
