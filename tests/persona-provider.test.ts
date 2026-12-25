import { test } from "node:test";
import assert from "node:assert/strict";
import { personaProvider } from "../lib/persona-provider.js";

const base = { kernelId: "docs", blockId: "20261021000000-xxxxxxx" };
const key = `${base.kernelId}/${base.blockId}`;
const make = (params: Record<string, unknown> = {}) => {
  const state = { text: "起始", inner: base.blockId, writes: 0, ignore: false };
  const api = personaProvider({
    async invoke(name, args) {
      assert.equal(args.kernelId, "docs");
      if (name === "siyuan_rpc") {
        assert.equal(args.path, "/api/export/exportMdContent");
        assert.deepEqual(args.body, { id: base.blockId, addTitle: false, refMode: 3, yfm: false });
        return { summary: JSON.stringify({ status: 200, body: { code: 0, data: { content: "普通正文\n\n第二段" } } }) };
      }
      assert.equal(args.id, base.blockId);
      if (name === "siyuan_update") {
        state.writes++; if (!state.ignore) state.text = String(args.data);
        return { summary: "{}" };
      }
      const kramdown = state.text + `\n{: id="${state.inner}" updated="20261021000000"}`;
      return { summary: JSON.stringify({ id: base.blockId, kramdown }) };
    },
  }, { sources: [{ ...base, ...params }] });
  return { api, state };
};

test("普通思源文档直接提供多段 Markdown，文档根只读", async () => {
  const { api } = make();
  assert.equal((await api.read(key)).content, "普通正文\n\n第二段");
  assert.equal(api.list()[0]?.writable, false);
  assert.throws(() => make({ writable: true }), /文档/);
});

test("单块修订检查、读回和文档误选保护", async () => {
  const { api, state } = make({ kind: "block", writable: true });
  const before = await api.read(key);
  const change = { content: "新描述", revision: before.revision, format: "markdown" };
  const after = await api.write(key, change);
  assert.equal(after.content, change.content);
  await assert.rejects(api.write(key, change), /已改变/);
  assert.equal(state.writes, 1); state.ignore = true;
  await assert.rejects(api.write(key, { ...change, revision: after.revision, content: "改" }), /读回/);
  state.inner = "20261021000000-yyyyyyy";
  await assert.rejects(api.read(key), /单个/);
});

test("结构化制式将 YAML 载体还原为档案对象", async () => {
  const format = "DSH-SELF-v1";
  const { api, state } = make({ format, kind: "block", selfId: "demo", writable: true });
  state.text = "```yaml\nschemaVersion: DSH-SELF-v1\nsubject: {id: demo}\n```";
  const before = await api.read(key);
  const content = { schemaVersion: format, subject: { id: "demo", name: "新名" } };
  const after = await api.write(key, { format, content, revision: before.revision });
  assert.deepEqual(after.content, content);
});
