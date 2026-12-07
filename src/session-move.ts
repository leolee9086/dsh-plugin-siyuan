/** 导入与删除分开提交：思源文档和附件是可恢复的回执，源端只接受同一快照的删除请求。 */
import { z } from "zod";
import { documentPath, parentFile, record, resolveTarget, safeTitle, segmentHeader, withTitle, zipSingle,
  type ImportDocument, type ImportPorts, type ImportRequest, type ImportResult, type SessionParts } from "./session-import.js";

const RECEIPT = "custom-dsh-session-transfer";
const id = z.string().regex(/^\d{14}-[0-9a-z]{7}$/);
const rows = z.array(z.object({ id, hpath: z.string() }));
const blocks = z.array(z.object({ markdown: z.string().optional() }));
const linkLabel = "会话日志（ZIP）";
const assetURL = /^assets\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.zip(?:\?box=\d{14}-[0-9a-z]{7})?$/;

export type DeleteResult = "deleted" | "missing" | "changed" | "in-use" | "unsupported";
export interface LogArchive {
  readonly filename: string;
  readonly file: Blob;
  readonly digest: string;
  readonly sourceDigest: string;
}
export interface MoveSnapshot {
  readonly parts: readonly SessionParts[];
  archive(signal?: AbortSignal): Promise<LogArchive>;
  deleteOriginal(signal?: AbortSignal): Promise<DeleteResult>;
}
export interface MovePorts extends Omit<ImportPorts, "readSession" | "assetsDir"> {
  capture(sessionId: string, signal?: AbortSignal): Promise<MoveSnapshot>;
  upload(archive: LogArchive, docId: string, signal?: AbortSignal): Promise<string>;
  verifyAsset(path: string, archive: LogArchive, signal?: AbortSignal): Promise<void>;
}

function validAsset(path: string) {
  return assetURL.test(path) && !path.split("/").some(segment => segment === "." || segment === "..");
}

/** 通过持久化标记找回已导入的分篇，不能从同名文档或旧快照推断导入成功。 */
async function findDocument(ports: MovePorts, notebook: string, marker: string, signal?: AbortSignal) {
  await ports.call("/api/sqlite/flushTransaction", {}, signal);
  const candidates = rows.parse(await ports.call("/api/query/sql", {
    stmt: `SELECT id, hpath FROM blocks WHERE type = 'd' AND box = '${notebook}' AND instr(ial, '${RECEIPT}="${marker}"') > 0 LIMIT 2`,
  }, signal));
  const matches: ImportDocument[] = [];
  for (const candidate of candidates) {
    const attrs = record(await ports.call("/api/attr/getBlockAttrs", { id: candidate.id }, signal), "导入文档属性");
    if (attrs[RECEIPT] === marker) matches.push({ docId: candidate.id, path: candidate.hpath });
  }
  if (matches.length > 1) throw new Error("同一个导入回执命中了多篇文档，请先处理重复文档");
  return matches[0];
}

async function readDocument(ports: MovePorts, docId: string, marker: string, signal?: AbortSignal) {
  const attrs = record(await ports.call("/api/attr/getBlockAttrs", { id: docId }, signal), "导入文档属性");
  if (attrs[RECEIPT] !== marker) throw new Error("导入文档的会话回执已变化");
  const children = blocks.parse(await ports.call("/api/block/getChildBlocks", { id: docId }, signal));
  const markdown = children.map(block => block.markdown?.trim());
  if (!markdown.some(line => line && !line.startsWith(`[${linkLabel}](`) && !line.startsWith("[会话日志见首篇]("))) {
    throw new Error("导入文档没有可读取的正文");
  }
  return markdown;
}

function archiveLinks(markdown: readonly (string | undefined)[]) {
  const prefix = `[${linkLabel}](`;
  return markdown.flatMap(line => {
    if (!line?.startsWith(prefix) || !line.endsWith(")")) return [];
    const url = line.slice(prefix.length, -1);
    return validAsset(url) ? [url] : [];
  });
}

async function ensureLink(ports: MovePorts, docId: string, markdown: string, signal?: AbortSignal) {
  await ports.call("/api/block/appendBlock", { parentID: docId, dataType: "markdown", data: markdown }, signal);
  await ports.call("/api/sqlite/flushTransaction", {}, signal);
}

/** 从一个快照生成正文和附件。只有全部读回成功才进入宿主的条件删除。 */
async function run(ports: MovePorts, { sessionId, title, signal }: ImportRequest): Promise<ImportResult> {
  const snapshot = await ports.capture(sessionId, signal);
  const target = await resolveTarget(ports, signal);
  const notebook = id.parse(target.notebook);
  const toPath = await parentFile(ports, notebook, target.hpath, signal, true);
  const archive = await snapshot.archive(signal);
  const key = z.string().regex(/^[0-9a-f]{64}$/).parse(archive.sourceDigest);
  const name = safeTitle(title, sessionId);
  const documents: ImportDocument[] = [];
  const markerFor = (index: number) => `${key}-${index + 1}`;
  for (const [index, part] of snapshot.parts.entries()) {
    signal?.throwIfAborted();
    const marker = markerFor(index);
    let document = await findDocument(ports, notebook, marker, signal);
    if (!document) {
      const partName = snapshot.parts.length === 1 ? name : `${name}（${index + 1}）`;
      // 只在日志 ZIP 保留原始事件；渲染不向内核所在机器的路径写文件。
      const sy = await ports.render({ header: segmentHeader(part.header, index), events: part.events }, false, undefined, signal);
      await ports.importZip({ notebook, toPath, filename: `${partName}.sy.zip`,
        bytes: zipSingle(`parts/${partName}.sy`, Buffer.from(withTitle(sy, partName, { [RECEIPT]: marker }))) }, signal);
      document = await findDocument(ports, notebook, marker, signal);
      if (!document) throw new Error(`找不到刚导入的文档 ${documentPath(target.hpath, partName)}`);
    }
    documents.push(document);
  }
  const first = documents[0];
  if (!first) throw new Error("会话没有可导入的正文");
  const firstBlocks = await readDocument(ports, first.docId, markerFor(0), signal);
  const existing = archiveLinks(firstBlocks);
  if (existing.length > 1) throw new Error("首篇存在多条会话日志，请先处理重复附件链接");
  const path = existing[0] ?? await ports.upload(archive, first.docId, signal);
  if (!validAsset(path)) throw new Error("思源没有返回可读取的日志附件路径");
  if (existing.length === 0) await ensureLink(ports, first.docId, `[${linkLabel}](${path})`, signal);
  for (const [index, document] of documents.entries()) {
    if (index === 0) continue;
    const link = `[会话日志见首篇](siyuan://blocks/${first.docId})`;
    const content = await readDocument(ports, document.docId, markerFor(index), signal);
    if (!content.includes(link)) {
      await ensureLink(ports, document.docId, link, signal);
      if (!(await readDocument(ports, document.docId, markerFor(index), signal)).includes(link)) {
        throw new Error("未能读回分篇的首篇链接");
      }
    }
  }
  const links = archiveLinks(await readDocument(ports, first.docId, markerFor(0), signal));
  if (links.length !== 1 || links[0] !== path) throw new Error("未能读回首篇的日志附件链接");
  await ports.verifyAsset(path, archive, signal);
  signal?.throwIfAborted();
  const deleted = await snapshot.deleteOriginal(signal);
  if (deleted !== "deleted") {
    const reason = { missing: "源会话已不可见", changed: "源会话在导入期间发生变化",
      "in-use": "源会话正在使用，请在释放会话后重试", unsupported: "宿主或日志格式不支持删除" }[deleted];
    throw new Error(`思源副本已验证，未删除原会话：${reason}`);
  }
  return { documents };
}

export const SessionMove = Object.freeze({ run });
