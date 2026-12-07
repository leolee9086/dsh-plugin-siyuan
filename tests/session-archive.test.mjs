import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import { SESSION_LOG_FILENAME } from "@deepseek-ai/dsh-session-log-export";
import { writeSessionArchive } from "../lib/session-archive.js";

const header = { id: "session-zip", version: 4, createdAt: 0, isSeeded: false };
const ref = { type: "file", attachment: { attachmentId: "sha256:" + "a".repeat(64), name: "fixture.txt" } };
const event = (seq, content) => ({ seq, time: seq, type: "user/message", data: { content } });

async function withTemp(use) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-siyuan-archive-test-"));
  try { await use(dir); }
  finally { await rm(dir, { recursive: true, maxRetries: 3 }); }
}

test("日志 ZIP 封装一份完整 JSONL，跨页引用的文件只写入一次", () => withTemp(async dir => {
  const parts = [event(0, [ref]), event(1, [ref])].map(item => ({ header, events: [item] }));
  const deps = { attachments: { async *readFileStream() { yield Buffer.from("binary fixture"); } } };
  const archive = await writeSessionArchive(join(dir, "test.zip"), deps, parts);
  const reader = new ZipReader(new BlobReader(archive.file));
  try {
    const [log, attachment, ...extra] = await reader.getEntries();
    assert.equal(log.filename, SESSION_LOG_FILENAME);
    assert.equal(attachment.filename, "files/aa/" + "a".repeat(64) + "/fixture.txt");
    assert.deepEqual(extra, []);
    const serialized = await log.getData(new TextWriter());
    const [root, ...events] = serialized.trimEnd().split("\n").map(JSON.parse);
    assert.equal(root.id, header.id);
    assert.deepEqual(events, parts.flatMap(part => part.events));
    assert.equal(await attachment.getData(new TextWriter()), "binary fixture");
  } finally { await reader.close(); }
}));

test("跨页报告缺失引用，同时保留日志和可读附件", () => withTemp(async dir => {
  const missing = (hex, name) => ({ type: "file", attachment: { attachmentId: "sha256:" + hex.repeat(64), name } });
  const a = missing("b", "gone.txt");
  const b = missing("c", "invalid.txt");
  const events = [event(0, [ref, a]), event(1, [a, b])];
  const deps = { attachments: { async *readFileStream({ name }) {
    if (name === "fixture.txt") yield Buffer.from("retained");
    else throw Object.assign(new Error(name), { code: name === "gone.txt" ? "ATTACHMENT_NOT_FOUND" : "INVALID_ATTACHMENT_REF" });
  } } };
  const archive = await writeSessionArchive(join(dir, "missing.zip"), deps, events.map(item => ({ header, events: [item] })));
  assert.equal(archive.missingAttachments, 2);
  const reader = new ZipReader(new BlobReader(archive.file));
  try {
    const [log, attachment, report, ...extra] = await reader.getEntries();
    assert.deepEqual(extra, []);
    assert.equal(log.filename, SESSION_LOG_FILENAME);
    assert.deepEqual((await log.getData(new TextWriter())).trimEnd().split("\n").slice(1).map(JSON.parse), events);
    assert.equal(await attachment.getData(new TextWriter()), "retained");
    assert.equal(report.filename, "attachments-missing.txt");
    assert.deepEqual((await report.getData(new TextWriter())).trimEnd().split("\n"), [
      "files/bb/" + "b".repeat(64) + "/gone.txt\tgone.txt",
      "files/cc/" + "c".repeat(64) + "/invalid.txt\tinvalid.txt",
    ]);
  } finally { await reader.close(); }
}));

test("只含会话头的 ZIP 可读取", () => withTemp(async dir => {
  const archive = await writeSessionArchive(join(dir, "empty.zip"), { attachments: {} }, [{ header, events: [] }]);
  assert.equal(archive.missingAttachments, 0);
  const reader = new ZipReader(new BlobReader(archive.file));
  try {
    const [log, ...extra] = await reader.getEntries();
    assert.deepEqual(extra, []);
    assert.equal(log.filename, SESSION_LOG_FILENAME);
    const lines = (await log.getData(new TextWriter())).trimEnd().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).id, header.id);
  } finally { await reader.close(); }
}));

test("真正的附件 I/O 失败仍会中止 ZIP", () => withTemp(async dir => {
  const failure = Object.assign(new Error("cannot read attachment"), { code: "EIO" });
  const deps = { attachments: { async *readFileStream() { throw failure; } } };
  await assert.rejects(writeSessionArchive(join(dir, "io.zip"), deps, [{ header, events: [event(0, [ref])] }]), failure);
}));
