/** 生成当前格式的原生日志 ZIP；根 JSONL 和大文件不合并成一份内存缓冲。 */
import { openAsBlob } from "node:fs";
import { open } from "node:fs/promises";
import { ZipWriter } from "@zip.js/zip.js";
import { SESSION_LOG_FILENAME, serializeSessionLog, sessionLogZipEntries, sessionLogZipFilename,
  type SessionLogExportReady } from "@deepseek-ai/dsh-session-log-export";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type { LogArchive } from "./session-move.js";

const missingFilename = "attachments-missing.txt";

export interface SnapshotPart {
  readonly header: SessionHeader;
  readonly events: readonly SessionEvent[];
}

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

/** 用官方导出发现引用资源，跨页重复的资源在 ZIP 中只写一次。 */
export async function writeSessionArchive(
  path: string, deps: SessionLogExportReady, parts: readonly SnapshotPart[], signal?: AbortSignal,
): Promise<LogArchive> {
  const first = parts[0];
  if (!first) throw new Error("会话没有可导出的日志");
  const header = first.header;
  const missing = new Map<string, string>();
  const output = await open(path, "wx", 0o600);
  try {
    const zip = new ZipWriter(new WritableStream<Uint8Array>({ async write(bytes) {
      signal?.throwIfAborted();
      await output.writeFile(bytes);
    } }), { useWebWorkers: false, useCompressionStream: false });
    const options = { signal };
    function* logChunks() {
      yield Buffer.from(serializeSessionLog(header, []));
      for (const { events } of parts) {
        for (const event of events) yield Buffer.from(JSON.stringify(event) + "\n");
      }
    }
    await zip.add(SESSION_LOG_FILENAME, stream(logChunks()), options);
    const seen = new Set<string>();
    for (const { events } of parts) {
      signal?.throwIfAborted();
      const page = serializeSessionLog(header, events);
      for await (const entry of sessionLogZipEntries(deps, page, header.id, false, signal)) {
        if (entry.path === SESSION_LOG_FILENAME || seen.has(entry.path)) continue;
        if (entry.path === missingFilename && "content" in entry) {
          // 官方清单每行是 ZIP 路径、制表符、原因。跨页同一路径只报告一次。
          for (const line of entry.content.split("\n")) {
            if (!line) continue;
            const name = line.split("\t", 1)[0]!;
            if (!seen.has(name)) missing.set(name, line);
          }
          continue;
        }
        const input = stream("chunks" in entry ? entry.chunks : ["data" in entry ? entry.data : Buffer.from(entry.content)]);
        await zip.add(entry.path, input, options);
        seen.add(entry.path);
        missing.delete(entry.path);
      }
    }
    if (missing.size > 0) {
      await zip.add(missingFilename, stream([Buffer.from([...missing.values()].join("\n") + "\n")]), options);
    }
    await zip.close();
  } finally { await output.close(); }
  return { file: await openAsBlob(path, { type: "application/zip" }),
    filename: sessionLogZipFilename(header.id), missingAttachments: missing.size };
}
