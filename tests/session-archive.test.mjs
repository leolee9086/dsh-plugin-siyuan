import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    assert.equal(archive.digest, createHash("sha256").update(Buffer.from(await archive.file.arrayBuffer())).digest("hex"));
    const retry = await writeSessionArchive(join(dir, "retry.zip"), deps, parts);
    assert.equal(retry.sourceDigest, archive.sourceDigest);
    assert.equal(retry.digest, archive.digest);
  } finally { await reader.close(); }
}));

test("原生导出缺少引用附件时不能继续迁移", () => withTemp(async dir => {
  const deps = { attachments: { async *readFileStream() {
    throw Object.assign(new Error("not found"), { code: "ATTACHMENT_NOT_FOUND" });
  } } };
  await assert.rejects(writeSessionArchive(join(dir, "missing.zip"), deps,
    [{ header, events: [event(0, [ref])] }]), /引用的资源缺失/);
}));
