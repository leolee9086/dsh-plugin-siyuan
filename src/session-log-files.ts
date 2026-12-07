/** 删除式迁移只清理宿主选中日志所在目录里、能够确认归属的规范世代。 */
import { createReadStream, lstatSync, readdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createZstdDecompress } from "node:zlib";
import type { SessionHeader } from "@deepseek-ai/dsh-session";
import { parseSessionFormatLogFilename } from "@deepseek-ai/dsh-session-format";

const zstd = ".zstd";
function generations(names: string[], suffix: string) {
  return names.flatMap(name => {
    if (!name.endsWith(suffix)) return [];
    const version = parseSessionFormatLogFilename(name.slice(0, name.length - suffix.length));
    return version === undefined ? [] : [{ name, version }];
  }).sort((a, b) => a.version - b.version);
}

/** 早期世代不由宿主打开；只读它的首记录确认归属，不尝试恢复正文。 */
async function readHeader(path: string, compressed: boolean, signal?: AbortSignal): Promise<unknown> {
  const file = createReadStream(path, { signal });
  const input = compressed ? file.compose(createZstdDecompress()) : file;
  const chunks: Buffer[] = [];
  for await (const chunk of input as AsyncIterable<Buffer>) {
    const end = chunk.indexOf(0x0a);
    chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
    if (end >= 0) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  throw new Error("日志缺少完整会话头");
}

function belongs(value: unknown, version: number, header: SessionHeader) {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return row.type === "session" && row.version === version && row.id === header.id
    && row.createdAt === header.createdAt && row.cwd === header.cwd;
}

function sameFile(before: BigIntStats, after: BigIntStats) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** 记录将删除的文件。所选世代的头和正文由宿主校验，较早世代另核对物理头。 */
async function capture(selected: string, header: SessionHeader, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const dir = dirname(selected);
  const suffix = selected.endsWith(zstd) ? zstd : "";
  const entries = generations(await readdir(dir), suffix);
  if (entries.at(-1)?.name !== basename(selected)) throw new Error("会话日志世代已变化，请重新导入");
  const files: { name: string; path: string; identity: BigIntStats }[] = [];
  for (const { name, version } of entries) {
    signal?.throwIfAborted();
    const path = join(dir, name);
    const identity = await lstat(path, { bigint: true });
    if (!identity.isFile()) throw new Error(`会话日志 ${name} 不是普通文件`);
    if (path !== selected) {
      const value = await readHeader(path, suffix === zstd, signal);
      if (!belongs(value, version, header)) throw new Error(`会话日志 ${name} 的文件头与当前会话不符`);
    }
    files.push({ name, path, identity });
  }

  return {
    remove(signal?: AbortSignal) {
      signal?.throwIfAborted();
      // 这里不让出宿主事件循环：先预检全部文件，再删旧代，最后删宿主选中的一代。
      const current = generations(readdirSync(dir), suffix);
      if (current.length !== files.length || files.some(({ name, path, identity }, index) =>
        current[index]?.name !== name || !sameFile(identity, lstatSync(path, { bigint: true })))) {
        throw new Error("会话日志在导入期间发生变化");
      }
      for (const { path } of files) unlinkSync(path);
    },
  };
}

export const SessionLogFiles = Object.freeze({ capture });
