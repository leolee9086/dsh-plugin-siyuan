import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { textOf } from "./push.js";
const SELF = "DSH-SELF-v1";
const formats = ["markdown", "text", SELF];
const tags = { "agent-persona": "markdown", "agent-persona-text": "text", "agent-persona-self": SELF };
const idPattern = /^\d{14}-[a-z0-9]{7}$/;
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const marker = Object.entries(tags);
const whereTag = marker.map(([tag]) => `tag LIKE '%#${tag}#%'`).join(" OR ");
// 只认文档属性标签：普通笔记里提到标签名不会成为人格。复用技能的只读事务。
export async function readTaggedPersonas(call, kernelId, redact, only) {
    if (only !== undefined && !idPattern.test(only))
        throw new Error("人格文档 ID 无效");
    const filter = only === undefined ? "" : ` AND id = '${only}'`;
    const rows = await call("/api/query/sql", {
        stmt: `SELECT id, content AS title, tag FROM blocks WHERE type = 'd' AND (${whereTag})${filter} ORDER BY id LIMIT -1`,
    });
    if (!Array.isArray(rows))
        throw new Error("思源人格查询未返回文档列表");
    const entries = [];
    for (const row of rows) {
        if (!isObject(row) || typeof row.id !== "string" || !idPattern.test(row.id) || typeof row.tag !== "string")
            continue;
        const { id: docId, tag } = row;
        const kinds = marker.filter(([key]) => tag.includes(`#${key}#`));
        const format = kinds[0]?.[1];
        if (!format)
            continue;
        const entry = { id: `${kernelId}/${docId}`, docId, name: redact(String(row.title || docId)),
            format, writable: tag.includes("#persona-editable#") };
        entries.push(entry);
        try {
            if (kinds.length !== 1)
                throw new Error("同一篇文档只选一个人格制式标签");
            let raw;
            let content;
            if (format === "markdown" && !entry.writable) {
                // 标题、文档属性和引用目标全文不进入人格。多段文档在思源编辑。
                const value = await call("/api/export/exportMdContent", { id: docId, addTitle: false, yfm: false, refMode: 3 });
                if (!isObject(value) || typeof value.content !== "string")
                    throw new Error("缺少 Markdown 正文");
                content = raw = value.content;
            }
            else {
                const blocks = await call("/api/block/getChildBlocks", { id: docId });
                const child = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : undefined;
                if (!isObject(child) || child.type !== (format === SELF ? "c" : "p") || typeof child.id !== "string" || !idPattern.test(child.id)) {
                    throw new Error(format === SELF ? "档案文档只放一个 YAML 代码块" : "单块编辑需要唯一段落，多段文档请仅保留 agent-persona 标签");
                }
                const blockId = entry.blockId = child.id;
                const block = await call("/api/block/getBlockKramdown", { id: blockId });
                if (!isObject(block) || block.id !== blockId || typeof block.kramdown !== "string")
                    throw new Error("读取人格块失败");
                raw = block.kramdown.replace(/\r\n/g, "\n").trimEnd();
                const match = /^([\s\S]*?)\n\{:[^\n]*?\sid="([^"\n]+)"[^\n]*\}$/.exec(raw);
                if (block.id !== blockId || match?.[2] !== blockId || /^\{:[^\n]*\sid="/m.test(match[1]))
                    throw new Error("请指定单个内容块");
                const text = match[1];
                if (format === SELF) {
                    const fenced = /^(`{3,})[ \t]*ya?ml[ \t]*\n([\s\S]*?)\n\1$/i.exec(text);
                    if (!fenced)
                        throw new Error("结构化档案需要 YAML 代码块");
                    const value = parse(fenced[2], { prettyErrors: false, maxAliasCount: 50 });
                    if (!isObject(value) || !isObject(value.subject) || typeof value.subject.id !== "string")
                        throw new Error("档案缺少 subject.id");
                    entry.selfId = value.subject.id;
                    content = value;
                }
                else
                    content = text;
            }
            // 不允许把打过掩码的正文再覆盖回原文。
            if (redact(raw) !== raw)
                throw new Error("人格正文包含连接凭据，已跳过");
            entry.body = { content, revision: createHash("sha256").update(raw).digest("hex") };
        }
        catch (error) {
            entry.error = `${entry.name}：${redact(error instanceof Error ? error.message : String(error))}`;
        }
    }
    return entries;
}
function bodyOf(item) {
    if (!item?.body)
        throw new Error(item?.error ?? "人格文档已取消标记或不在当前核心");
    return item.body;
}
// list 和 read 共享一次只读结果；不在插件配置或领域数据库中另建来源表。
export function personaProvider(manager) {
    let kernel = manager.skillKernel();
    let catalog = new Map();
    // 区分连接中断与成功返回空目录。断线期间让发布器保留上次发布的正文，等 ready 再读取。
    let offline;
    function checkConnection() {
        if (kernel && kernel === offline)
            throw new Error("思源核心已离线，等待重连");
    }
    return {
        id: "siyuan", formats: { read: formats, write: formats },
        async list(signal) {
            kernel = manager.skillKernel();
            checkConnection();
            const rows = kernel ? await manager.personaDocuments(kernel, signal) : [];
            signal.throwIfAborted();
            checkConnection();
            if (kernel !== manager.skillKernel())
                throw new Error("默认核心已切换");
            catalog = new Map(rows.map(item => [item.id, item]));
            // 标签只授权发现，不允许笔记自行绑定预设。
            return rows.map(({ id, name, format, selfId, writable }) => ({ id, name, format, selfId, writable }));
        },
        async read(id, signal) {
            signal.throwIfAborted();
            return bodyOf(catalog.get(id));
        },
        async write(id, input, signal) {
            const selected = catalog.get(id);
            if (!kernel || !selected?.writable || !selected.blockId || selected.format !== input.format)
                throw new Error("该人格只读");
            const kernelId = kernel;
            // 写前重新验证标签和唯一子块。取消标记、换核心、块移走都不能沿用旧写权限。
            const live = async () => {
                const [item] = await manager.personaDocuments(kernelId, signal, selected.docId);
                if (!item?.writable || item.id !== id || item.blockId !== selected.blockId || item.format !== input.format
                    || kernelId !== manager.skillKernel())
                    throw new Error("来源、编辑权限或目标块已改变，请刷新");
                return bodyOf(item);
            };
            const before = await live();
            if (before.revision !== input.revision)
                throw new Error("思源内容已改变，请刷新后合并");
            if (isDeepStrictEqual(before.content, input.content))
                return before;
            let data;
            if (input.format === SELF) {
                if (!isObject(input.content))
                    throw new Error("请提交结构化档案");
                data = "```yaml\n" + stringify(input.content, { lineWidth: 0 }) + "```";
            }
            else {
                if (typeof input.content !== "string" || !input.content.trim() || /[\n\r]/.test(input.content))
                    throw new Error("只写回单行正文");
                data = input.content;
            }
            await manager.invoke("siyuan_update", { kernelId, action: "block", id: selected.blockId, dataType: "markdown", data }, { signal });
            const after = await live();
            if (!isDeepStrictEqual(after.content, input.content))
                throw new Error("写后读回不一致，请检查原块");
            selected.body = after;
            return after;
        },
        subscribe(notify) {
            return manager.watchKernels(event => {
                const current = manager.skillKernel();
                if (event.kernelId !== current) {
                    if (kernel !== current)
                        notify();
                    return;
                }
                if (event.kind === "offline") {
                    offline = current;
                    notify();
                    return;
                }
                if (event.kind === "ready")
                    offline = undefined;
                if (kernel !== current) {
                    notify();
                    return;
                }
                if (event.kind === "ready" || !event.roots || event.roots.some(id => catalog.has(`${current}/${id}`))
                    || event.operations.some(op => textOf(op.data).includes("agent-persona")))
                    notify();
            });
        },
    };
}
