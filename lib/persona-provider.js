import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { z } from "zod";
const SELF = "DSH-SELF-v1";
const formats = ["markdown", "text", SELF];
const name = z.string().trim().min(1);
const blockId = z.string().regex(/^\d{14}-[a-z0-9]{7}$/);
const schema = z.object({
    pollMs: z.number().int().min(5000).max(2147483647).default(60000),
    sources: z.array(z.object({
        kernelId: name, blockId, name: name.optional(), selfId: name.optional(),
        kind: z.enum(["document", "block"]).default("document"),
        format: z.enum(formats).default("markdown"), presets: z.array(name).default([]),
        writable: z.boolean().default(false),
    }).strict()),
}).strict();
// 只有登记过的文档/块能成为人格来源。普通文档只导出正文，绝不把整篇笔记当作可替换块。
export function personaProvider(manager, config) {
    const { sources, pollMs } = schema.parse(config);
    const catalog = new Map();
    for (const s of sources) {
        const id = `${s.kernelId}/${s.blockId}`;
        if (catalog.has(id))
            throw new Error(`重复的人格来源：${id}`);
        if (s.kind === "document" && (s.writable || s.format === SELF))
            throw new Error("文档供正文读取，写回和结构化档案请指定块");
        if (s.format === SELF && !s.selfId)
            throw new Error("结构化档案需要 selfId");
        catalog.set(id, s);
    }
    function source(id) {
        const item = catalog.get(id);
        if (!item)
            throw new Error("人格来源未登记");
        return item;
    }
    async function read(id, signal) {
        const { kernelId, blockId, kind, format } = source(id);
        let raw, content;
        if (kind === "document") {
            const result = await manager.invoke("siyuan_rpc", { kernelId, channel: "http",
                path: "/api/export/exportMdContent", bodyType: "json", responseEncoding: "json",
                body: { id: blockId, addTitle: false, yfm: false, refMode: 3 } }, { signal });
            const { status, body } = JSON.parse(result.summary);
            if (status !== 200 || body?.code !== 0 || typeof body.data?.content !== "string") {
                throw new Error(`思源导出正文失败：${status} / ${body?.code ?? "响应格式异常"}`);
            }
            content = raw = body.data.content;
        }
        else {
            const result = await manager.invoke("siyuan_query", { kernelId, action: "read", id: blockId }, { signal });
            const block = JSON.parse(result.summary);
            raw = block.kramdown?.replace(/\r\n/g, "\n").trimEnd();
            const match = /^([\s\S]*?)\n\{:[^\n]*?\sid="([^"\n]+)"[^\n]*\}$/.exec(raw);
            if (block.id !== blockId || match?.[2] !== blockId || /^\{:[^\n]*\sid="/m.test(match[1]))
                throw new Error("请指定单个内容块");
            const text = match[1];
            if (format === SELF) {
                const fenced = /^(`{3,})[ \t]*ya?ml[ \t]*\n([\s\S]*?)\n\1$/i.exec(text);
                if (!fenced)
                    throw new Error("结构化档案需要 YAML 代码块");
                content = parse(fenced[2], { prettyErrors: false, maxAliasCount: 50 });
            }
            else
                content = text;
        }
        return { content, revision: createHash("sha256").update(raw).digest("hex") };
    }
    return {
        id: "siyuan", formats: { read: [...formats], write: [...formats] },
        list: () => [...catalog].map(([id, { name, selfId, format, presets, writable }]) => ({ id, name: name ?? id, selfId, format, presets, writable })),
        read,
        async write(id, input, signal) {
            const s = source(id);
            if (!s.writable || s.kind !== "block" || s.format !== input.format)
                throw new Error("来源只读或编码已变化");
            const before = await read(id, signal);
            if (before.revision !== input.revision)
                throw new Error("思源内容已改变，请刷新后合并");
            if (isDeepStrictEqual(before.content, input.content))
                return before;
            const data = s.format === SELF ? "```yaml\n" + stringify(input.content, { lineWidth: 0 }) + "```" : input.content;
            if (typeof data !== "string" || !data.trim() || (s.format !== SELF && /[\r\n]/.test(data))) {
                throw new Error("普通块只写回单行正文；多段内容请在思源编辑");
            }
            await manager.invoke("siyuan_update", { kernelId: s.kernelId, action: "block", id: s.blockId,
                dataType: "markdown", data }, { signal });
            const after = await read(id, signal);
            if (!isDeepStrictEqual(after.content, input.content))
                throw new Error("写后读回与提交内容有差异，请检查原块");
            return after;
        },
        subscribe(notify) {
            const timer = setInterval(notify, pollMs);
            timer.unref();
            return () => clearInterval(timer);
        },
    };
}
