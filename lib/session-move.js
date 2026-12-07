/** 归档、导入、挂载附件全部成功后，只删除本次迁移对应的原日志。 */
import { randomUUID } from "node:crypto";
import { importSession } from "./session-import.js";
const assetURL = /^assets\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.zip(?:\?box=\d{14}-[0-9a-z]{7})?$/;
/** 嵌入的是本次上传返回的附件地址。内核确认写入后即可删除原日志。 */
async function run(ports, request) {
    const { sessionId, signal } = request;
    const source = await ports.capture(sessionId, signal);
    const archive = await source.archive(signal);
    const result = await importSession({ ...ports, readSession: async () => source.parts,
        assetsDir: async () => undefined }, request, randomUUID());
    const [first, ...others] = result.documents;
    if (!first)
        throw new Error("思源没有返回新建文档");
    try {
        const path = await ports.upload(archive, first.docId, signal);
        if (!assetURL.test(path) || path.split("/").some(segment => segment === "." || segment === "..")) {
            throw new Error("思源没有返回有效的日志附件路径");
        }
        const link = (docId, data) => ports.call("/api/block/appendBlock", { parentID: docId, dataType: "markdown", data }, signal);
        await link(first.docId, `[会话日志（ZIP）](${path})`);
        for (const part of others)
            await link(part.docId, `[会话日志见首篇](siyuan://blocks/${first.docId})`);
        await ports.call("/api/sqlite/flushTransaction", {}, signal);
    }
    catch (error) {
        throw new Error(`正文已导入，但日志附件未挂好；原会话保留：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        signal?.throwIfAborted();
        await source.deleteOriginal(signal);
    }
    catch (error) {
        throw new Error(`已导入思源并附日志，未删除原会话：${error instanceof Error ? error.message : String(error)}`);
    }
    return { ...result, missingAttachments: archive.missingAttachments };
}
export const SessionMove = Object.freeze({ run });
