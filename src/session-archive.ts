/** 生成当前格式的原生日志 ZIP；根 JSONL 和大文件不合并成一份内存缓冲。 */
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { open } from "node:fs/promises";
import { ZipWriter } from "@zip.js/zip.js";
import { SESSION_LOG_FILENAME, serializeSessionLog, sessionLogZipEntries, sessionLogZipFilename,
  type SessionLogExportReady } from "@deepseek-ai/dsh-session-log-export";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type { LogArchive } from "./session-move.js";

export interface SnapshotPart {
  readonly header: SessionHeader;
  readonly events: readonly SessionEvent[];
}

const fixedTimestamp = () => new Date(2000, 0, 1);

/** ZIP writer 只用默认读取器；取消时也关闭来源的异步迭代器。 */
function stream(chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>) {
  const iterator = (async function* () { yield* chunks; })();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const item = await iterator.next();
      if (item.done) controller.close();
      else controller.enqueue(item.value);
    },
    async cancel() { await iterator.return(undefined); },
  });
}

/** 同一快照重试得到可核对的附件。原生导出的资源发现按页执行，归档内每个路径只写一次。 */
export async function writeSessionArchive(
  path: string, deps: SessionLogExportReady, parts: readonly SnapshotPart[], signal?: AbortSignal,
): Promise<LogArchive> {
  const first = parts[0];
  if (!first) throw new Error("会话没有可导出的日志");
  const header = first.header;
  const digest = createHash("sha256");
  const sourceDigest = createHash("sha256");
  const output = await open(path, "wx", 0o600);
  try {
    const zip = new ZipWriter(new WritableStream<Uint8Array>({ async write(bytes) {
      signal?.throwIfAborted();
      await output.writeFile(bytes);
      digest.update(bytes);
    } }), { useWebWorkers: false, useCompressionStream: false });
    const options = { lastModDate: fixedTimestamp(), extendedTimestamp: false, signal };
    const logChunks = async function* () {
      const headerLine = Buffer.from(serializeSessionLog(header, []));
      sourceDigest.update(headerLine);
      yield headerLine;
      for (const { events } of parts) {
        for (const event of events) {
          const line = Buffer.from(JSON.stringify(event) + "\n");
          sourceDigest.update(line);
          yield line;
        }
      }
    };
    await zip.add(SESSION_LOG_FILENAME, stream(logChunks()), options);
    const seen = new Set<string>();
    for (const { events } of parts) {
      signal?.throwIfAborted();
      const page = serializeSessionLog(header, events);
      for await (const entry of sessionLogZipEntries(deps, page, header.id, false, signal)) {
        if (entry.path === SESSION_LOG_FILENAME || seen.has(entry.path)) continue;
        if (entry.path === "attachments-missing.txt") throw new Error("原生会话日志引用的资源缺失，无法完整迁移");
        const input = stream("chunks" in entry ? entry.chunks : ["data" in entry ? entry.data : Buffer.from(entry.content)]);
        await zip.add(entry.path, input, options);
        seen.add(entry.path);
      }
    }
    await zip.close();
  } finally { await output.close(); }
  return { file: await openAsBlob(path, { type: "application/zip" }),
    filename: sessionLogZipFilename(header.id), digest: digest.digest("hex"), sourceDigest: sourceDigest.digest("hex") };
}
