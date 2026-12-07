import assert from "node:assert/strict";
import test from "node:test";
import { Uint8ArrayReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import { SessionMove } from "../lib/session-move.js";

const notebook = "20261010120000-aaaaaaa";
const settings = "20261010120000-bbbbbbb";
const asset = "assets/dsh-session-log-test-20261207120000-abcdefg.zip";
const receipt = "custom-dsh-session-transfer";
const docs = ["20261207120000-aaaaaaa", "20261207120000-bbbbbbb"];
const title = "同名会话";
const request = { sessionId: "session-test", title };

function fixture({ parts = 1, failAt, missingAttachments = 0 } = {}) {
  const oldDoc = "20261010120000-oldabcd";
  const live = new Map([[oldDoc, { Properties: { title: parts === 1 ? title : title + "（1）" }, paragraphs: ["旧正文"] }]]);
  const steps = [];
  const action = name => {
    steps.push(name);
    if (name === failAt) throw new Error(name + " failed");
  };
  const ports = {
    capture: async sessionId => {
      assert.equal(sessionId, request.sessionId);
      action("archive");
      return {
        parts: Array.from({ length: parts }, (_, seq) => ({ header: { createdAt: 20 }, events: [{ seq }] })),
        archive: async () => { action("zip"); return { filename: "dsh-session-log-test.zip", file: new Blob(["log"]), missingAttachments }; },
        deleteOriginal: async () => action("delete"),
      };
    },
    render: async ({ header }, spin, dir) => {
      assert.equal(spin, false);
      assert.equal(dir, undefined);
      return JSON.stringify({ Properties: { title: "rendered" }, paragraphs: ["正文 " + header.createdAt] });
    },
    call: async (path, params) => {
      switch (path) {
        case "/api/sqlite/flushTransaction":
          if (steps.includes("link")) action("flush links");
          return null;
        case "/api/query/sql":
          assert.ok(params.stmt.includes("custom-dsh-sessions"));
          return [{ id: settings, box: notebook, hpath: "/设置" }];
        case "/api/filetree/getIDsByHPath":
          assert.equal(params.notebook, notebook);
          return [...live].filter(([, doc]) => "/" + doc.Properties.title === params.path).map(([id]) => id);
        case "/api/attr/getBlockAttrs":
          return params.id === settings ? { "custom-dsh-import-spin": "invalid" } : live.get(params.id)?.Properties;
        case "/api/block/appendBlock":
          action("link");
          live.get(params.parentID).paragraphs.push(params.data);
          return null;
        default: throw new Error("unexpected kernel call: " + path);
      }
    },
    importZip: async input => {
      action("import");
      assert.equal(input.notebook, notebook);
      assert.equal(input.toPath, "/");
      const reader = new ZipReader(new Uint8ArrayReader(input.bytes));
      try {
        const entries = await reader.getEntries();
        assert.equal(entries.length, parts);
        for (const [index, entry] of entries.entries()) {
          const doc = JSON.parse(await entry.getData(new TextWriter()));
          assert.ok(doc.Properties[receipt]);
          live.set(docs[index], doc);
        }
      } finally { await reader.close(); }
    },
    upload: async (archive, docId) => {
      action("upload");
      assert.equal(docId, docs[0]);
      assert.equal(await archive.file.text(), "log");
      return asset;
    },
  };
  return { ports, live, steps, oldDoc };
}

test("一次导入全部分篇；附件挂到本次首篇，提交后才删除", async () => {
  const { ports, live, steps, oldDoc } = fixture({ parts: 2, missingAttachments: 2 });
  const result = await SessionMove.run(ports, request);
  assert.deepEqual(result.documents.map(doc => doc.docId), docs);
  assert.equal(result.missingAttachments, 2);
  assert.deepEqual(steps, ["archive", "zip", "import", "upload", "link", "link", "flush links", "delete"]);
  assert.deepEqual(live.get(oldDoc).paragraphs, ["旧正文"]);
  assert.ok(live.get(docs[0]).paragraphs.includes("[会话日志（ZIP）](" + asset + ")"));
  assert.ok(live.get(docs[1]).paragraphs.includes("[会话日志见首篇](siyuan://blocks/" + docs[0] + ")"));
});

for (const stage of ["archive", "zip", "import", "upload", "link", "flush links"]) {
  test("失败时保留原日志：" + stage, async () => {
    const { ports, steps } = fixture({ failAt: stage });
    await assert.rejects(SessionMove.run(ports, request), new RegExp(stage + " failed"));
    assert.equal(steps.at(-1), stage);
    assert.ok(!steps.includes("delete"));
  });
}

test("删除失败时明确告知思源已导入，原日志仍保留", async () => {
  const { ports, steps } = fixture({ failAt: "delete" });
  await assert.rejects(SessionMove.run(ports, request), /已导入思源并附日志，未删除原会话/);
  assert.deepEqual(steps, ["archive", "zip", "import", "upload", "link", "flush links", "delete"]);
});
