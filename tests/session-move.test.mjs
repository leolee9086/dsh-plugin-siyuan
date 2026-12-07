import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { SessionMove } from "../lib/session-move.js";

const notebook = "20261010120000-aaaaaaa";
const settings = "20261010120000-bbbbbbb";
const asset = "assets/dsh-session-log-test-20261207120000-abcdefg.zip";
const receipt = "custom-dsh-session-transfer";
const docs = ["20261207120000-aaaaaaa", "20261207120000-bbbbbbb"];
const name = "同名会话";

function importedDoc(bytes) {
  const length = bytes.readUInt32LE(18);
  const start = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
  return JSON.parse(inflateRawSync(bytes.subarray(start, start + length)));
}

function fixture(partCount = 1) {
  const sameName = "20261010120000-oldabcd";
  const live = new Map([[sameName, { Properties: { title: name }, paragraphs: ["旧正文"] }]]);
  const steps = [];
  let assetAvailable = true;
  let outcome = "deleted";
  const ports = {
    capture: async () => ({
      parts: Array.from({ length: partCount }, (_, index) => ({ header: { createdAt: 20 }, events: [{ seq: index }] })),
      archive: async () => ({ filename: "dsh-session-log-test.zip", file: new Blob(["log"]), digest: "digest", sourceDigest: "b".repeat(64) }),
      deleteOriginal: async () => { steps.push("delete"); return outcome; },
    }),
    render: async ({ header }, spin, dir) => {
      assert.equal(spin, false);
      assert.equal(dir, undefined);
      return JSON.stringify({ Properties: { title: "rendered" }, paragraphs: [`正文 ${header.createdAt}`] });
    },
    call: async (path, params) => {
      switch (path) {
        case "/api/sqlite/flushTransaction": return null;
        case "/api/query/sql": {
          if (params.stmt.includes("custom-dsh-sessions")) return [{ id: settings, box: notebook, hpath: "/设置" }];
          // 故意返回同名文档，匹配依赖实时属性，不依赖 SQL 行的顺序。
          return Array.from(live, ([id, doc]) => ({ id, hpath: `/${doc.Properties.title}` }));
        }
        case "/api/attr/getBlockAttrs": return params.id === settings ? {} : live.get(params.id)?.Properties;
        case "/api/block/getChildBlocks": return live.get(params.id)?.paragraphs.map(markdown => ({ markdown }));
        case "/api/block/appendBlock": live.get(params.parentID).paragraphs.push(params.data); return null;
        default: throw new Error(`unexpected call: ${path}`);
      }
    },
    importZip: async input => {
      assert.equal(input.notebook, notebook);
      assert.equal(input.toPath, "/");
      const doc = importedDoc(input.bytes);
      assert.ok(doc.Properties[receipt]);
      live.set(docs[live.size - 1], doc);
      steps.push("import");
    },
    upload: async (archive, docId) => {
      assert.equal(docId, docs[0]);
      steps.push("upload");
      return asset;
    },
    verifyAsset: async (path, archive) => {
      assert.equal(path, asset);
      assert.equal(await archive.file.text(), "log");
      if (!assetAvailable) throw new Error("附件不可读");
      steps.push("verified");
    },
  };
  return { ports, live, steps, setAssetAvailable(value) { assetAvailable = value; }, setOutcome(value) { outcome = value; } };
}
const request = { sessionId: "session-test", title: name };

test("同名旧文档不承担回执；全部分篇和日志验证后才删除", async () => {
  const { ports, live, steps } = fixture(2);
  const result = await SessionMove.run(ports, request);
  assert.deepEqual(result.documents.map(doc => doc.docId), docs);
  assert.deepEqual(steps, ["import", "import", "upload", "verified", "delete"]);
  assert.ok(live.get(docs[0]).paragraphs.includes(`[会话日志（ZIP）](${asset})`));
  assert.ok(live.get(docs[1]).paragraphs.includes(`[会话日志见首篇](siyuan://blocks/${docs[0]})`));
});

test("附件读回失败保留源会话，重试复用已导入文档和链接", async () => {
  const f = fixture();
  f.setAssetAvailable(false);
  await assert.rejects(SessionMove.run(f.ports, request), /附件不可读/);
  assert.deepEqual(f.steps, ["import", "upload"]);
  f.setAssetAvailable(true);
  await SessionMove.run(f.ports, { ...request, title: "重试时新标题" });
  assert.deepEqual(f.steps, ["import", "upload", "verified", "delete"]);
});

test("宿主拒绝发生变化的源会话，不回报删除成功", async () => {
  const f = fixture();
  f.setOutcome("changed");
  await assert.rejects(SessionMove.run(f.ports, request), /未删除原会话.*发生变化/);
  assert.deepEqual(f.steps, ["import", "upload", "verified", "delete"]);
});
