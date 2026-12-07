/** 宿主共享的核心管理器。公共服务开放受控 invoke，提醒来源使用内部专用读取。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { SiYuanConnection } from "./connection.js";
import { KernelPushHub } from "./push.js";
import { TAG } from "./skills.js";
import { normalizeConfig, KernelError, KernelAccessError, callKernel } from "./api.js";
import { importSession as runImport } from "./session-import.js";
import { SessionMove } from "./session-move.js";
import { loadContract } from "./contract.js";
import { SecretFilter } from "./secrets.js";
import { EndpointPolicy } from "./policy.js";
const { endpoint, blockedHttp, cleanPath, identify, filterEndpoints } = EndpointPolicy;
import { toolDef } from "./tool.js";
import { GatewayPublication } from "./gateway-publication.js";
import { BlockUpdate } from "./block-update.js";
import { ControlState } from "./control-state.js";
const { DOMAIN_SPEC, revokeBinding, replaceDiscovered, recoverActivity, selectKernel, requireBoundKernel, requireRevision } = ControlState;
export { DOMAIN_SPEC };
/** 存储端口接收未知数据，领域 schema 同时约束读取和脱敏后的写入。 */
function checkedTable(table, schema) {
    return {
        get(key) { const value = table.get(key); return value === undefined ? undefined : schema.parse(value); },
        async put(key, value) { await table.put(key, schema.parse(value)); },
        *entries() { for (const [key, value] of table.entries())
            yield [key, schema.parse(value)]; },
    };
}
function refFor(id, kind = "token") {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
        throw new Error("思源核心 ID 无效");
    const suffix = kind === "authCode" ? "_AUTHCODE" : "";
    // 已校验的核心 ID 经此固定转换满足凭据引用的 POSIX 标识符格式。
    return `DSH_SIYUAN_${id.replace(/-/g, "_").toUpperCase()}${suffix}`;
}
const ajv = new Ajv({ strict: false });
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function resourceIds(value, result = new Set()) {
    if (typeof value === "string" && /^\d{14}-[0-9a-z]{7}$/.test(value))
        result.add(value);
    else if (Array.isArray(value))
        value.forEach(item => resourceIds(item, result));
    else if (value && typeof value === "object")
        Object.values(value).forEach(item => resourceIds(item, result));
    return [...result];
}
/** 查询回来的引用行 → 链接清单。ID 是块 ID，标题是块内容或文档标题。 */
function linkRows(rows) {
    if (!Array.isArray(rows))
        throw new Error("思源引用查询应返回块数组");
    return rows.map(row => {
        if (!isRecord(row) || typeof row.id !== "string")
            throw new Error("思源引用行缺少 ID");
        return {
            id: row.id,
            title: typeof row.title === "string" ? row.title : "",
            ...(typeof row.hpath === "string" ? { hpath: row.hpath } : {}),
        };
    });
}
export class KernelManager {
    domain;
    credentials;
    run;
    approve;
    prepareBlock;
    #state;
    #config;
    #activity;
    #secrets = new SecretFilter();
    #connections = new Set();
    #closed = false;
    #moves = new Map();
    #moveLifetime = new AbortController();
    #push = new KernelPushHub({
        kernels: () => this.reminderKernels(),
        error: error => this.#secrets.error(error).message,
        pause: error => {
            const pause = KernelAccessError.pauseFor(error) ?? SiYuanConnection.pushPause(error);
            return pause ? { ...pause, message: this.#secrets.text(pause.message) } : undefined;
        },
        open: async (kernelId, signal, receive) => {
            await this.#writeChain;
            signal.throwIfAborted();
            const kernel = await this.bindConnection(kernelId, signal);
            const revision = this.#state.revision;
            const connection = await this.connect(kernel, signal);
            try {
                requireRevision(revision, this.#state.revision, this.#closed, "推送连接期间配置已变化");
                signal.throwIfAborted();
                // 关闭结果先以已兑现的值保存，open 失败时也不会留下无人接管的 rejected Promise。
                let finish;
                const closed = new Promise(resolve => { finish = resolve; });
                await connection.ws.open(`/ws?app=dsh-reminders-${randomUUID()}&id=${randomUUID()}&type=main`, {
                    signal, onClose: finish, onMessage: (data, binary) => {
                        if (binary)
                            return;
                        let value;
                        try {
                            value = JSON.parse(data.toString("utf8"));
                        }
                        catch {
                            return;
                        }
                        receive(value);
                    },
                });
                const ended = closed.then(error => { if (error)
                    throw error; });
                // 调用方可能已经取消而不再 await ended；仍保留原 Promise 的拒绝供正常订阅读取。
                void ended.catch(() => { });
                return { ended, dispose: () => this.release(connection) };
            }
            catch (error) {
                await this.release(connection);
                throw error;
            }
        },
    });
    watchKernels = listener => this.#push.watch(listener);
    #publication;
    #publicationError = "";
    /** 可选网关出现/消失时仅挂载/释放扩展工具，五个基础工具始终独立可用。 */
    attachGateway(port) {
        if (this.#publication)
            throw new Error("思源工具箱已连接");
        const publication = new GatewayPublication(this.contract, this.invoke.bind(this), port);
        this.#publication = publication;
        this.syncGateway();
        return () => {
            publication.dispose();
            if (this.#publication === publication) {
                this.#publication = undefined;
                this.#publicationError = "";
            }
        };
    }
    syncGateway() {
        try {
            this.#publication?.sync(this.#state);
            this.#publicationError = "";
        }
        catch (error) {
            this.#publicationError = this.#secrets.error(error).message;
        }
    }
    gatewayState() {
        return { available: !!this.#publication, requested: this.#state.gatewayTools === true,
            registered: this.#publication?.count ?? 0, error: this.#publicationError,
            ...GatewayPublication.inventory(this.contract, this.#state) };
    }
    async registerGateway(enabled) {
        return this.serial(async () => {
            if (enabled && !this.#publication)
                throw new Error("请先安装并启用工具箱插件 dsh-tool-gateway");
            await this.commit({ ...this.#state, gatewayTools: enabled });
            if (this.#publicationError)
                throw new Error(this.#publicationError);
            return this.gatewayState();
        });
    }
    #validators = new Map();
    defineTool(name, validate) { this.#validators.set(name, validate); }
    #writeChain = Promise.resolve();
    contract = loadContract();
    constructor(domain, credentials, run, approve, prepareBlock) {
        this.domain = domain;
        this.credentials = credentials;
        this.run = run;
        this.approve = approve;
        this.prepareBlock = prepareBlock;
        this.#config = checkedTable(domain.table("config"), DOMAIN_SPEC.tables.config.valueSchema);
        this.#activity = checkedTable(domain.table("activity"), DOMAIN_SPEC.tables.activity.valueSchema);
    }
    async initialize(rawConfig) {
        const stored = this.#config.get("state");
        if (stored !== undefined)
            this.#state = stored;
        else {
            const config = normalizeConfig(rawConfig);
            this.#secrets.remember(config.token);
            if (config.authCode)
                this.#secrets.remember(config.authCode);
            if (config.token)
                await this.credentials.set(refFor("local", "token"), config.token);
            if (config.authCode)
                await this.credentials.set(refFor("local", "authCode"), config.authCode);
            const { token: _token, authCode: _authCode, ...publicConfig } = config;
            this.#state = { revision: 1, kernels: [{ id: "local", name: "本机思源", enabled: true, ...publicConfig }],
                defaultKernelId: "local", grants: [], endpoints: [], sessions: {}, ruleSessions: {} };
            await this.#config.put("state", this.#state);
        }
        // 所有核心的秘密同时遮罩，避免某个核心回显另一个核心的配置。
        await this.refreshSecrets();
        for (const [, item] of this.#activity.entries()) {
            const recovered = recoverActivity(item);
            if (recovered !== item)
                await this.#activity.put(item.id, recovered);
        }
    }
    async refreshSecrets() {
        try {
            for (const kernel of this.#state.kernels) {
                const resolvedToken = await this.credentials.resolve(refFor(kernel.id, "token"));
                if (resolvedToken)
                    this.#secrets.remember(resolvedToken.value);
                const resolvedAuthCode = await this.credentials.resolve(refFor(kernel.id, "authCode"));
                if (resolvedAuthCode)
                    this.#secrets.remember(resolvedAuthCode.value);
            }
        }
        catch {
            throw new Error("思源凭据服务不可用");
        }
    }
    kernel(id) {
        const kernel = this.#state.kernels.find(item => item.id === id);
        if (!kernel)
            throw new Error("所选思源核心不存在");
        return kernel;
    }
    serial(fn) {
        const next = this.#writeChain.then(fn);
        this.#writeChain = next.catch(() => { });
        return next;
    }
    async persist(state) {
        state.revision = this.#state.revision + 1;
        await this.#config.put("state", state);
        this.#state = state;
    }
    async commit(state, resumePushFor = []) {
        await this.persist(state);
        this.syncGateway();
        this.#push.reset(resumePushFor);
    }
    async connect(kernel, signal) {
        if (this.#closed)
            throw new Error("思源管理器已卸载");
        requireBoundKernel(kernel);
        const resolvedToken = await this.credentials.resolve(refFor(kernel.id, "token"));
        const token = resolvedToken?.value ?? "";
        this.#secrets.remember(token);
        const resolvedAuthCode = await this.credentials.resolve(refFor(kernel.id, "authCode"));
        const authCode = resolvedAuthCode?.value ?? "";
        if (authCode)
            this.#secrets.remember(authCode);
        let connection = new SiYuanConnection({ ...kernel, token, authCode });
        this.#connections.add(connection);
        try {
            if (kernel.apiUrl === "auto") {
                // 一次操作只发现一次，随后的所有协议请求固定此目标，不跨核心重试。
                const apiUrl = await connection.http.endpoint(signal);
                await connection.dispose();
                this.#connections.delete(connection);
                connection = new SiYuanConnection({ ...kernel, token, authCode, apiUrl });
                this.#connections.add(connection);
            }
            return connection;
        }
        catch (error) {
            await this.release(connection);
            throw this.#secrets.error(error);
        }
    }
    async release(connection) {
        try {
            await connection.dispose();
        }
        finally {
            this.#connections.delete(connection);
        }
    }
    catalog(kernelId) {
        const staticItems = this.contract.endpoints.map(spec => ({ ...endpoint("http", spec.method, spec.path, "", spec.handler),
            ...(blockedHttp(spec.path) ? { blocked: blockedHttp(spec.path) } : {}) }));
        const common = [endpoint("mcp", "tools/list"), endpoint("mcp", "tools/call"), endpoint("mcp", "resources/list"),
            endpoint("mcp", "resources/read"), endpoint("mcp", "prompts/list"), endpoint("mcp", "prompts/get"),
            endpoint("connection", "status"), endpoint("ws", "connect", "/ws", "", "连接内核推送通道"),
            endpoint("http", "POST", "/api/sqlite/flushTransaction", "", "等待事务和索引队列完成")];
        const extended = this.#state.endpoints.filter(item => !item.discoveredFor || item.discoveredFor === kernelId);
        return [...new Map([...staticItems, ...common, ...extended].map(item => [item.key, item])).values()];
    }
    /** Discover rules from existing enabled connections; no separate rule-root configuration. */
    reminderKernels() {
        return this.#closed ? [] : this.#state.kernels.filter(kernel => kernel.enabled).map(kernel => kernel.id);
    }
    /** 插件内部固定读取提醒块；与模型工具的端点审批分开，也不发布到公共服务。 */
    async readReminderBlocks(kernelId, roots, signal) {
        let connection;
        let revision;
        try {
            await this.#writeChain;
            signal.throwIfAborted();
            const paused = this.#push.pausedState(kernelId);
            if (paused)
                throw new Error(paused.message);
            await this.refreshSecrets();
            const kernel = await this.bindConnection(kernelId, signal);
            const expectedRevision = this.#state.revision;
            revision = expectedRevision;
            const current = async () => {
                await this.#writeChain;
                signal.throwIfAborted();
                requireRevision(expectedRevision, this.#state.revision, this.#closed, "提醒读取期间配置已变化");
            };
            // 这里只接受文档 ID，SQL 和端点由插件固定，调用方不能提交任意查询。
            if (roots?.some(id => !/^\d{14}-[a-z0-9]{7}$/.test(id)))
                throw new Error("提醒文档 ID 无效");
            const filter = roots === undefined ? "" : " AND root_id IN (" + roots.map(id => "'" + id + "'").join(",") + ")";
            connection = await this.connect(kernel, signal);
            await current();
            await callKernel(connection, "/api/sqlite/flushTransaction", {}, signal);
            await current();
            // LIMIT -1 避开思源 SQL 的隐式行数上限，每批先等事务和索引队列完成。
            const blocks = await callKernel(connection, "/api/query/sql", {
                stmt: "SELECT id,root_id,type,subtype FROM blocks WHERE type='callout' AND subtype='DSH-REMINDER'" + filter + " ORDER BY id LIMIT -1",
            }, signal);
            await current();
            if (!Array.isArray(blocks))
                throw new Error("思源规则查询应返回块数组");
            const result = [];
            for (const block of blocks) {
                if (!isRecord(block) || typeof block.id !== "string")
                    throw new Error("思源提醒块缺少 ID");
                // SQL 只定位块，标准 Markdown 由内核导出；IAL 与代码字面量由原生语法树区分。
                await current();
                // 同技能正文：提醒块里的引用也要按 refMode 3 导出，否则一条提醒就能拖进被引用文档的全文。
                const exported = await callKernel(connection, "/api/export/exportMdContent", { id: block.id, addTitle: false, yfm: false, refMode: 3 }, signal);
                await current();
                if (!isRecord(exported) || typeof exported.content !== "string")
                    throw new Error("思源标准 Markdown 响应缺少正文");
                result.push(this.#secrets.value({ ...block, markdown: exported.content }));
            }
            return result;
        }
        catch (error) {
            // 旧配置或已取消读取的迟到响应不能暂停新连接。
            if (!signal.aborted && revision === this.#state.revision)
                this.#push.pause(kernelId, error);
            throw this.#secrets.error(error);
        }
        finally {
            if (connection)
                await this.release(connection);
        }
    }
    /** 技能只有一个来源核心：当前默认核心。没有可用核心时提供方给空目录。 */
    skillKernel() {
        const kernel = this.#state.kernels.find(item => item.id === this.#state.defaultKernelId && item.enabled);
        return kernel?.id;
    }
    /**
     * 只读技能访问：SQL 与导出参数都在这里写死，不经过端点授权，也不发布到公共服务。
     * 读之前先等事务与索引队列落盘，保证刚打的标签、刚写的内容查得到。
     */
    async readKernel(kernelId, signal, work) {
        let connection;
        let revision;
        try {
            await this.#writeChain;
            signal?.throwIfAborted();
            const paused = this.#push.pausedState(kernelId);
            if (paused)
                throw new Error(paused.message);
            await this.refreshSecrets();
            const kernel = await this.bindConnection(kernelId, signal);
            revision = this.#state.revision;
            connection = await this.connect(kernel, signal);
            const target = connection;
            await callKernel(target, "/api/sqlite/flushTransaction", {}, signal);
            return await work((path, payload) => callKernel(target, path, payload, signal));
        }
        catch (error) {
            if (!signal?.aborted && revision === this.#state.revision)
                this.#push.pause(kernelId, error);
            throw this.#secrets.error(error);
        }
        finally {
            if (connection)
                await this.release(connection);
        }
    }
    /**
     * 发现：带技能标签的文档，声明是它的第一条子块。
     *
     * SQL 只负责找文档——块的 sort 不反映文档顺序，位置只能读实时接口。
     */
    async listSkills(kernelId, signal) {
        return this.readKernel(kernelId, signal, async (call) => {
            const rows = await call("/api/query/sql", {
                stmt: `SELECT id, content AS title FROM blocks WHERE type = 'd' AND tag LIKE '%#${TAG}#%' ORDER BY updated DESC LIMIT -1`,
            });
            if (!Array.isArray(rows))
                throw new Error("思源技能查询应返回块数组");
            const documents = [];
            for (const row of rows) {
                if (!isRecord(row) || typeof row.id !== "string")
                    throw new Error("思源技能行缺少 ID");
                const children = await call("/api/block/getChildBlocks", { id: row.id });
                if (!Array.isArray(children) || children.length === 0)
                    continue;
                const first = children[0];
                // 没有 frontmatter 代码块的文档不构成技能声明，跳过而不是猜。
                if (!isRecord(first) || first.type !== "c" || typeof first.content !== "string")
                    continue;
                documents.push({
                    id: row.id,
                    title: typeof row.title === "string" ? row.title : "",
                    frontmatter: this.#secrets.text(first.content),
                });
            }
            return documents;
        });
    }
    /**
     * 加载：整篇导出，再取它在思源里的链接关系。
     *
     * 两个方向都保持块级：正向是本文档（含所有子块）引用到的块，反向是引用了本文档任一块的块。
     * 反向用思源自己的 getBacklink2；正向没有出链接口，用 refs 索引里的真实引用记录。
     */
    async readSkill(kernelId, docId, signal) {
        if (!/^\d{14}-[a-z0-9]{7}$/.test(docId))
            throw new Error("技能文档 ID 无效");
        return this.readKernel(kernelId, signal, async (call) => {
            // refMode 必须显式传。不传就吃全局 Conf.Export.BlockRefMode（思源默认 4 = 脚注+锚点哈希），
            // 内核会把每个块引用转成脚注，并把被引用块的全文展开进正文：技能里引一篇 12 万字的文档，
            // 加载出来就是 11 万字。链接关系由下面的 linkSection 单独给出，正文只留作者写的锚文本。
            const exported = await call("/api/export/exportMdContent", { id: docId, addTitle: false, yfm: false, refMode: 3 });
            if (!isRecord(exported) || typeof exported.content !== "string" || typeof exported.hPath !== "string") {
                throw new Error("思源标准 Markdown 响应缺少正文或路径");
            }
            return {
                markdown: this.#secrets.text(exported.content),
                hpath: exported.hPath,
                forward: await this.#forwardLinks(call, docId),
                backward: await this.#backwardLinks(call, docId),
            };
        });
    }
    /**
     * 正向链接：本文档（含所有子块）发出的引用。
     *
     * refs 表里 `root_id` 是引用方文档、`def_block_id` 是被引用的块——这是索引记录的真实 ID，
     * 不从正文正则去猜引用语法。
     */
    async #forwardLinks(call, docId) {
        return linkRows(await call("/api/query/sql", {
            stmt: `SELECT DISTINCT r.def_block_id AS id, b.content AS title, b.hpath AS hpath FROM refs r JOIN blocks b ON b.id = r.def_block_id WHERE r.root_id = '${docId}' LIMIT 200`,
        }));
    }
    /**
     * 反向链接：用思源自己的 getBacklink2，不自己查 refs 表。
     *
     * 它返回的就是引用面板的数据，每一项是引用本文档某个块的块，保持原样往下传。
     */
    async #backwardLinks(call, docId) {
        const listed = await call("/api/ref/getBacklink2", {
            id: docId, k: "", mk: "", sort: "3", mSort: "3",
            includeMentions: false, containChildren: false, refDefCandidates: false,
        });
        if (!isRecord(listed) || !Array.isArray(listed.backlinks))
            throw new Error("思源反向链接响应缺少 backlinks");
        return listed.backlinks.map(item => {
            if (!isRecord(item) || typeof item.id !== "string")
                throw new Error("思源反向链接行缺少 ID");
            return {
                id: item.id,
                title: typeof item.name === "string" ? item.name : "",
                ...(typeof item.hPath === "string" ? { hpath: item.hPath } : {}),
            };
        });
    }
    /**
     * 把一段会话写成思源文档。
     *
     * 导入目标来自思源里的笔记本身（详见 session-import），这里只负责挑核心、连上去、把
     * 内核调用和上传交出去；会话日志与渲染属于领域外，由调用方注入。
     */
    async importSession(options, signal) {
        return this.withImportConnection(options.sessionId, signal, async (connection) => runImport({
            ...this.importPorts(connection), readSession: options.readSession, render: options.render,
            assetsDir: async (inner) => {
                const info = await callKernel(connection, "/api/system/getWorkspaceInfo", {}, inner);
                if (!isRecord(info) || typeof info.workspaceDir !== "string")
                    throw new Error("内核没有返回工作区目录，图片不会落地");
                return join(info.workspaceDir, "data", "assets");
            },
        }, { sessionId: options.sessionId, title: options.title, signal }));
    }
    /** 同一会话只允许一项迁移；卸载会先取消并收拢迁移，再关闭连接。 */
    async moveSession(sessionId, title, source, render, caller) {
        if (!source.available())
            throw new Error("当前 DSH 宿主不支持安全删除会话；仍可使用「归档并导入思源」");
        if (this.#moves.has(sessionId))
            throw new Error("这轮会话正在导入，请等待完成");
        const signal = AbortSignal.any([caller, this.#moveLifetime.signal]);
        signal.throwIfAborted();
        const operation = (async () => {
            const dir = await mkdtemp(join(tmpdir(), "dsh-siyuan-log-"));
            try {
                return await this.withImportConnection(sessionId, signal, async (connection) => SessionMove.run({
                    ...this.importPorts(connection), render,
                    capture: id => source.capture(id, join(dir, "session.zip"), signal),
                    upload: async (archive, docId, inner) => {
                        const form = new FormData();
                        // 把资源交给文档所属笔记本，不能把加密文档的日志上传到全局明文目录。
                        form.set("id", docId);
                        form.set("file[]", archive.file, archive.filename);
                        const value = await this.importMultipart(connection, "/api/asset/upload", form, inner);
                        const path = isRecord(value) && isRecord(value.succMap) ? value.succMap[archive.filename] : undefined;
                        if (typeof path !== "string")
                            throw new Error("思源没有确认日志附件上传成功");
                        return path;
                    },
                    verifyAsset: (path, archive, inner) => this.verifyImportedAsset(connection, path, archive, inner),
                }, { sessionId, title, signal }));
            }
            finally {
                // Windows 正在结束的 Blob 读取可能短暂持有文件句柄；不覆盖已经提交的迁移结果。
                await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
            }
        })();
        this.#moves.set(sessionId, operation);
        try {
            return await operation;
        }
        finally {
            this.#moves.delete(sessionId);
        }
    }
    async withImportConnection(sessionId, signal, use) {
        await this.#writeChain;
        signal?.throwIfAborted();
        await this.refreshSecrets();
        const kernel = await this.bindConnection(selectKernel(this.#state, undefined, sessionId).id, signal);
        const connection = await this.connect(kernel, signal);
        try {
            return await use(connection);
        }
        catch (error) {
            throw this.#secrets.error(error);
        }
        finally {
            await this.release(connection);
        }
    }
    importPorts(connection) {
        return {
            call: (path, payload, signal) => callKernel(connection, path, payload, signal),
            importZip: async (input, signal) => {
                const form = new FormData();
                form.set("notebook", input.notebook);
                form.set("toPath", input.toPath);
                form.set("file", new Blob([Uint8Array.from(input.bytes)], { type: "application/zip" }), input.filename);
                await this.importMultipart(connection, "/api/import/importSY", form, signal);
            },
        };
    }
    importMultipart(connection, path, form, signal) {
        // 大文件传输跟随任务取消，而不是默认的小请求超时。
        return callKernel({ json: () => connection.http.request(path, { method: "POST", body: form, signal, timeoutMs: 0 }) }, path);
    }
    async verifyImportedAsset(connection, path, archive, signal) {
        const response = await connection.http.request(`/${path}`, { signal, timeoutMs: 0 });
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new Error(`思源不能下载已链接的聊天日志（HTTP ${response.status}）`);
        }
        const reader = response.body.getReader();
        const hash = createHash("sha256");
        let bytes = 0;
        try {
            for (;;) {
                signal?.throwIfAborted();
                const read = await reader.read();
                if (read.done)
                    break;
                bytes += read.value.byteLength;
                if (bytes > archive.file.size)
                    throw new Error("思源返回的日志附件大于原始 ZIP");
                hash.update(read.value);
            }
        }
        finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
        if (bytes !== archive.file.size || hash.digest("hex") !== archive.digest) {
            throw new Error("思源上的日志 ZIP 与本次会话快照不一致");
        }
    }
    /** 会话从独立选择的规则核心接收内容，规则自身再筛选适用会话。 */
    acceptsReminder(kernelId, sessionId) {
        return !this.#closed && this.#state.kernels.some(kernel => kernel.id === kernelId && kernel.enabled)
            && ControlState.ruleTargetId(this.#state, sessionId) === kernelId;
    }
    async publicState() {
        return { revision: this.#state.revision, defaultKernelId: this.#state.defaultKernelId, gateway: this.gatewayState(),
            kernels: await Promise.all(this.#state.kernels.map(async (kernel) => ({ ...kernel,
                credential: await this.credentials.describe(refFor(kernel.id, "token")),
                authCodeCredential: await this.credentials.describe(refFor(kernel.id, "authCode")),
                reminderPause: this.#push.pausedState(kernel.id) }))) };
    }
    endpoints(kernelId, filter) {
        this.kernel(kernelId);
        return filterEndpoints(this.catalog(kernelId), this.#state.grants, kernelId, filter);
    }
    activities(sessionId, offset = 0, limit = 50) {
        const items = [...this.#activity.entries()].map(([, item]) => item).filter(item => item.sessionId === sessionId)
            .sort((a, b) => b.time.localeCompare(a.time));
        return this.#secrets.value({ total: items.length, items: items.slice(offset, offset + limit),
            sessionId, ...ControlState.sessionSelection(this.#state, sessionId) });
    }
    async saveKernel(input) {
        return this.serial(async () => {
            const state = structuredClone(this.#state);
            const kernelId = input.id === undefined ? `kernel-${randomUUID()}` : String(input.id);
            if (input.id !== undefined)
                this.kernel(kernelId);
            if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 100)
                throw new Error("请输入核心名称");
            const config = normalizeConfig({ apiUrl: input.apiUrl, timeoutMs: input.timeoutMs,
                portFile: input.portFile || undefined, kernelPid: input.kernelPid || undefined });
            const { token: _token, ...publicConfig } = config;
            const kernel = { id: kernelId, name: input.name.trim(), enabled: input.enabled !== false, ...publicConfig };
            const previous = state.kernels.find(item => item.id === kernelId);
            let connectionChanged = !previous || previous.apiUrl !== kernel.apiUrl
                || previous.portFile !== kernel.portFile || previous.kernelPid !== kernel.kernelPid;
            if (previous && (previous.apiUrl !== kernel.apiUrl || previous.portFile !== kernel.portFile || previous.kernelPid !== kernel.kernelPid)) {
                // 地址重新绑定需要重新声明端点权限，旧授权不挪给另一个库。
                revokeBinding(state, kernelId);
            }
            state.kernels = [...state.kernels.filter(item => item.id !== kernelId), kernel];
            // 先校验两项输入并读取旧值，再写入；任何一步失败都补偿此前成功的凭据写入。
            const changes = [];
            let credentialSubmitted = false;
            for (const kind of ["token", "authCode"]) {
                const raw = input[kind];
                const clear = input[kind === "token" ? "clearToken" : "clearAuthCode"] === true;
                if ((raw === undefined || raw === "") && !clear)
                    continue;
                let value;
                if (raw !== undefined && raw !== "") {
                    if (typeof raw !== "string" || /[\r\n]/.test(raw) || raw.length > 8192 || !raw.trim()) {
                        throw new Error(kind + " 必须为非空单行文本");
                    }
                    value = raw.trim();
                    this.#secrets.remember(value);
                    // 人工重新提交同一凭据也表示重试；普通留空保存不解除暂停。
                    credentialSubmitted = true;
                }
                const ref = refFor(kernelId, kind);
                const previous = (await this.credentials.resolve(ref))?.value;
                if (previous !== undefined)
                    this.#secrets.remember(previous);
                if (value !== previous)
                    changes.push({ ref, previous, value });
            }
            connectionChanged ||= credentialSubmitted || changes.length > 0;
            const written = [];
            try {
                for (const change of changes) {
                    if (change.value === undefined)
                        await this.credentials.unset(change.ref);
                    else
                        await this.credentials.set(change.ref, change.value);
                    written.push(change);
                }
                await this.persist(state);
            }
            catch (error) {
                let rollbackFailed = false;
                for (const change of written.reverse()) {
                    try {
                        if (change.previous === undefined)
                            await this.credentials.unset(change.ref);
                        else
                            await this.credentials.set(change.ref, change.previous);
                    }
                    catch {
                        rollbackFailed = true;
                    }
                }
                if (rollbackFailed) {
                    throw new Error("核心配置保存失败，且凭据未能恢复；请在编辑页重新核对并保存凭据");
                }
                throw this.#secrets.error(error);
            }
            this.syncGateway();
            this.#push.reset(kernel.enabled && connectionChanged ? [kernelId] : []);
            return { id: kernelId };
        });
    }
    async removeKernel(id) {
        return this.serial(async () => {
            this.kernel(id);
            const state = structuredClone(this.#state);
            state.kernels = state.kernels.filter(item => item.id !== id);
            revokeBinding(state, id);
            if (state.defaultKernelId === id)
                state.defaultKernelId = null;
            for (const selections of [state.sessions, state.ruleSessions]) {
                for (const [sessionId, value] of Object.entries(selections))
                    if (value === id)
                        delete selections[sessionId];
            }
            // 先撤去连接和授权，再清理秘密；清理失败不会让已删除核心继续使用。
            await this.commit(state);
            await this.credentials.unset(refFor(id, "token"));
            await this.credentials.unset(refFor(id, "authCode"));
        });
    }
    async select(kernelId, sessionId) {
        return this.serial(async () => {
            if (kernelId !== null)
                this.kernel(kernelId);
            const state = structuredClone(this.#state);
            if (sessionId)
                ControlState.setSessionKernel(state, sessionId, kernelId, 'operation');
            else
                state.defaultKernelId = kernelId;
            await this.commit(state);
        });
    }
    async selectRuleSource(kernelId, sessionId) {
        return this.serial(async () => {
            const state = structuredClone(this.#state);
            ControlState.setSessionKernel(state, sessionId, kernelId, 'rules');
            await this.commit(state);
        });
    }
    async declare(input) {
        return this.serial(async () => {
            const protocol = input.protocol;
            if (!["http", "mcp", "plugin", "ws"].includes(String(protocol)))
                throw new Error("未知协议");
            const method = String(input.method ?? "").trim();
            if (!method || method.length > 200)
                throw new Error("请输入具体方法");
            const path = String(input.path ?? "");
            const detail = String(input.detail ?? "");
            if (path.length > 2048 || detail.length > 200)
                throw new Error("目标名称过长");
            if (protocol === "http" || protocol === "ws")
                cleanPath(path);
            if (protocol === "http" && /[:*]/.test(path))
                throw new Error("扩展 HTTP 声明需要具体路径，不接受通配");
            const item = endpoint(protocol, protocol === "http" ? method.toUpperCase() : method, path, detail, String(input.description ?? "人工声明的扩展端点").slice(0, 1000));
            if (protocol === "http" && blockedHttp(path))
                throw new Error(blockedHttp(path));
            const state = structuredClone(this.#state);
            if (!this.catalog().some(entry => entry.key === item.key))
                state.endpoints.push(item);
            await this.commit(state);
            return item;
        });
    }
    async grant(kernelId, endpointKey, decision) {
        // 授权归属具体实例，首次绑定在写入端点决定前完成。
        const bound = decision !== "deny" ? await this.bindConnection(kernelId) : undefined;
        return this.serial(async () => {
            const kernel = this.kernel(kernelId);
            if (bound && bound !== kernel)
                throw new Error("授权前核心配置已变化，请重新选择端点权限");
            if (!EndpointPolicy.decisions.includes(decision))
                throw new Error("未知授权决定");
            const item = this.catalog(kernelId).find(entry => entry.key === endpointKey);
            if (!item || item.blocked)
                throw new Error(item?.blocked ?? "请先声明此端点");
            const state = structuredClone(this.#state);
            state.grants = [...state.grants.filter(g => !(g.kernelId === kernelId && g.endpointKey === endpointKey)),
                { kernelId, endpointKey, decision }];
            await this.commit(state);
        });
    }
    /** 候选探针不携带凭据，也不依赖旧 PID 是否仍可连接。 */
    async connectionInstances(kernelId) {
        await this.#writeChain;
        const probe = new SiYuanConnection({ ...this.kernel(kernelId), token: "" });
        try {
            return await probe.discovery.status();
        }
        finally {
            await probe.dispose();
        }
    }
    async selectInstance(kernelId, pid) {
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
            throw new Error("pid 必须为正整数");
        const kernel = await this.bindConnection(kernelId, undefined, pid);
        return { kernelId, selectedPid: kernel.kernelPid };
    }
    /** 每次派发前重新发现，串行保存恢复结果；进行中的业务请求固定原目标。 */
    async bindConnection(kernelId, signal, selectedPid) {
        return this.serial(async () => {
            signal?.throwIfAborted();
            const kernel = this.kernel(kernelId);
            if (this.#closed || !kernel.enabled)
                throw new Error("思源核心已停用或管理器已卸载");
            if (kernel.apiUrl !== "auto") {
                if (selectedPid !== undefined)
                    throw new Error("显式地址无需选择本机实例");
                return kernel;
            }
            const probe = new SiYuanConnection({ ...kernel, token: "" });
            try {
                const instances = await probe.discovery.discover(signal);
                const state = structuredClone(this.#state);
                if (!ControlState.reconcileBinding(state, kernelId, instances, selectedPid))
                    return kernel;
                signal?.throwIfAborted();
                if (this.#closed)
                    throw new Error("思源管理器已卸载");
                await this.commit(state, [kernelId]);
                return this.kernel(kernelId);
            }
            finally {
                await probe.dispose();
            }
        });
    }
    async inspectConnection(kernelId, discoverMcp = false, resumePush = true) {
        await this.#writeChain;
        await this.refreshSecrets();
        const kernel = await this.bindConnection(kernelId);
        const revision = this.#state.revision;
        const connection = await this.connect(kernel);
        try {
            const version = await callKernel(connection, "/api/system/version");
            if (typeof version !== "string")
                throw new Error("内核版本响应无效");
            // 受保护的只读接口确认访问能力，不能单凭成功响应证明代理透传了 token。
            const auth = await connection.json("/api/notebook/lsNotebooks", {});
            if (revision === this.#state.revision && (auth.status === 401 || auth.status === 403 || auth.status === 429)) {
                this.#push.pause(kernelId, new KernelAccessError(auth.status, auth.headers.get("retry-after")));
            }
            if (auth.status === 401) {
                const failure = await auth.json().catch(() => undefined);
                if (connection.config.token && failure && typeof failure === "object" && "msg" in failure
                    && failure.msg === "Auth failed [header: Authorization]") {
                    throw new Error("思源服务可达，但 API token 可能不匹配（HTTP 401）；请检查核心 token、代理请求头及访问策略，更新配置后再检查");
                }
                throw new Error("思源服务可达，但只读接口拒绝访问（HTTP 401）；请检查登录认证、代理及核心访问策略");
            }
            if (auth.status === 403) {
                await auth.body?.cancel();
                throw new Error("思源服务可达，但当前身份没有访问权限（HTTP 403）；请检查角色权限和核心访问策略");
            }
            if (auth.status === 429) {
                const header = auth.headers.get("retry-after");
                const wait = header && /^\d{1,6}$/.test(header) ? `Retry-After ${Number(header)} 秒` : header ? "请按 Retry-After 等待" : "请稍后再检查";
                await auth.body?.cancel();
                throw new Error(`思源服务可达，但访问受到限流（HTTP 429，${wait}）；本次检查未自动重试`);
            }
            if (!auth.ok) {
                await auth.body?.cancel();
                throw new Error(`访问检查 HTTP ${auth.status}`);
            }
            const checked = await auth.json();
            if (!checked || typeof checked !== "object" || !("code" in checked) || checked.code !== 0) {
                throw new Error("思源服务可达，但只读接口拒绝访问，请检查认证和核心状态");
            }
            let count = 0;
            if (discoverMcp) {
                const items = [];
                let cursor;
                const seen = new Set();
                do {
                    const list = ListToolsResultSchema.parse(await connection.mcp.request("tools/list", cursor ? { cursor } : undefined));
                    for (const tool of list.tools) {
                        // 保存协议提供的完整参数 schema，名称与 schema 都属于这一个核心。
                        items.push({ ...endpoint("mcp", "tools/call", "", tool.name, String(tool.description ?? "").slice(0, 1000)),
                            discoveredFor: kernelId, inputSchema: structuredClone(tool.inputSchema) });
                    }
                    cursor = typeof list.nextCursor === "string" ? list.nextCursor : undefined;
                    if (cursor) {
                        if (seen.has(cursor) || seen.size >= 100)
                            throw new Error("MCP 分页游标重复或超限");
                        seen.add(cursor);
                    }
                } while (cursor);
                count = items.length;
                await this.serial(async () => {
                    requireRevision(revision, this.#state.revision, this.#closed, "MCP 发现期间配置已变化，请重新发现");
                    const state = structuredClone(this.#state);
                    replaceDiscovered(state, kernelId, this.#secrets.value(items));
                    await this.commit(state, resumePush ? [kernelId] : []);
                });
            }
            else if (resumePush) {
                // 自动 HTTP 检查不解除 WS 暂停；人工检查成功后才重新发起该核心的推送连接。
                await this.serial(async () => {
                    requireRevision(revision, this.#state.revision, this.#closed, "检查期间配置已变化，请重新检查");
                    this.#push.resume(kernelId);
                });
            }
            return { apiUrl: this.#secrets.text(connection.config.apiUrl), version: this.#secrets.text(version), accessAvailable: true,
                credentialSent: !!(connection.config.token || connection.config.authCode), mcpTools: count };
        }
        catch (error) {
            if (revision === this.#state.revision)
                this.#push.pause(kernelId, error);
            throw this.#secrets.error(error);
        }
        finally {
            await this.release(connection);
        }
    }
    /** 宿主工具和公共服务消费者均走这个方法，外部拿不到带 token 的原始连接。 */
    async invoke(name, input, exec) {
        await this.#writeChain;
        // 目录只读本地配置：无默认核心、核心停用或断线时仍可供调用方选择。
        if (name === "siyuan_kernels") {
            if (!this.#validators.get(name)?.(input))
                throw new Error(`${name} 参数不合法`);
            exec?.signal?.throwIfAborted();
            if (this.#closed)
                throw new Error("思源管理器已卸载");
            const directory = ControlState.kernelDirectory(this.#state, exec?.agent?.session.id ?? exec?.sessionId);
            return { summary: JSON.stringify(this.#secrets.value(directory), null, 2) };
        }
        await this.refreshSecrets();
        const args = { ...input };
        const sessionId = exec?.agent?.session.id ?? exec?.sessionId;
        const kernelId = ControlState.targetId(this.#state, args.kernelId, sessionId);
        delete args.kernelId;
        const started = Date.now();
        const activity = { id: randomUUID(), sessionId: sessionId ?? "service", callId: exec?.callId ?? "",
            time: new Date().toISOString(), tool: exec?.name?.startsWith("siyuan_") ? exec.name : name, kernelId: String(kernelId ?? ""), kernelName: "", endpoints: [],
            resources: resourceIds(args), status: "checking" };
        let connection;
        let sent = false;
        try {
            if (!this.#validators.get(name)?.(input))
                throw new Error(`${name} 参数不合法`);
            if (name === "siyuan_rpc" && args.channel === "contract") {
                const offline = new SiYuanConnection({});
                try {
                    const output = await this.run(offline, name, args, exec);
                    const result = { ...JSON.parse(output.summary), kernels: this.#state.kernels.map(({ id, name, enabled }) => ({ id, name, enabled })) };
                    activity.status = "succeeded";
                    activity.elapsedMs = Date.now() - started;
                    await this.#activity.put(activity.id, this.#secrets.value(activity));
                    return { summary: JSON.stringify(this.#secrets.value(result)) };
                }
                finally {
                    await offline.dispose();
                }
            }
            const selected = selectKernel(this.#state, kernelId);
            // 在授权前完成首次绑定，授权快照对应已确定的实例。
            const kernel = args.channel === "connection" ? selected : await this.bindConnection(selected.id, exec?.signal);
            activity.kernelName = kernel.name;
            const revision = this.#state.revision;
            if (kernel !== this.kernel(kernel.id))
                throw new Error("连接绑定期间核心配置已变化，请重新调用");
            if (this.#closed || !kernel.enabled)
                throw new Error("思源核心已停用或管理器已卸载");
            // 离线声明与校验不连接内核，拒绝调用不会先发送业务请求。
            let blockPlan;
            if (name === "siyuan_update" && args.action === "block") {
                if (!this.prepareBlock)
                    throw new Error("块更新需要 Rebec 检查器");
                blockPlan = await this.prepareBlock(args, exec?.signal);
            }
            const shape = new SiYuanConnection({ ...kernel, token: "" });
            try {
                activity.endpoints = await identify(name, args, (method, path) => shape.http.describe(method, path), blockPlan);
                // 完整参数已由注册模板离线校验，原工具在执行时仍会再次校验。
            }
            finally {
                await shape.dispose();
            }
            requireRevision(revision, this.#state.revision, this.#closed, "端点识别期间配置已变化，请重新调用");
            activity.authorization = activity.endpoints.map(item => {
                const decision = EndpointPolicy.decisionFor(this.#state.grants, kernel.id, item.key);
                return { endpointKey: item.key, decision, outcome: decision === "allow" ? "endpoint-allowed" : decision === "deny" ? "endpoint-denied" : "pending" };
            });
            await EndpointPolicy.authorize(activity.endpoints, this.#state.grants, kernel.id, async (item, decision) => {
                activity.status = "awaiting-approval";
                await this.#activity.put(activity.id, this.#secrets.value(activity));
                const outcome = exec?.agent && this.approve ? await this.approve(exec, this.#secrets.text(`思源核心「${kernel.name}」：${item.protocol} ${item.method} ${item.path} ${item.detail}`), decision) : "unavailable";
                const record = activity.authorization?.find(entry => entry.endpointKey === item.key);
                if (record)
                    record.outcome = outcome;
                return outcome;
            });
            exec?.signal?.throwIfAborted();
            requireRevision(revision, this.#state.revision, this.#closed, "批准期间核心或授权配置已变化，请重新调用");
            if (args.channel === "connection") {
                connection = new SiYuanConnection({ ...kernel, token: "" });
                this.#connections.add(connection);
            }
            else
                connection = await this.connect(kernel, exec?.signal);
            requireRevision(revision, this.#state.revision, this.#closed, "连接期间核心或授权配置已变化，请重新调用");
            activity.target = connection.config.apiUrl;
            activity.status = "running";
            await this.#activity.put(activity.id, this.#secrets.value(activity));
            exec?.signal?.throwIfAborted();
            await this.#writeChain;
            requireRevision(revision, this.#state.revision, this.#closed, "执行前授权配置已变化，请重新调用");
            sent = true;
            const output = await this.run(connection, name, args, exec, blockPlan);
            let parsed;
            try {
                parsed = JSON.parse(output.summary);
            }
            catch {
                parsed = output.summary;
            }
            const projected = name === "siyuan_rpc" && args.channel === "mcp"
                ? this.#secrets.mcp(parsed, String(args.method)) : parsed;
            const safe = this.#secrets.value(projected);
            activity.resources = [...new Set([...activity.resources, ...resourceIds(safe)])];
            const notificationOnly = args.notification || (args.channel === "plugin" && Array.isArray(args.calls)
                && args.calls.length > 0 && args.calls.every(call => call.notification === true));
            activity.status = args.channel === "ws" || notificationOnly ? "sent" : "succeeded";
            if (isRecord(safe) && ((typeof safe.status === "number" && safe.status >= 400)
                || safe.isError === true || isRecord(safe.body) && typeof safe.body.code === "number" && safe.body.code !== 0))
                activity.status = "failed";
            if (Array.isArray(safe) && safe.some((item) => isRecord(item) && item.error)) {
                activity.status = safe.some((item) => isRecord(item) && !item.error) ? "partial" : "failed";
            }
            activity.elapsedMs = Date.now() - started;
            try {
                await this.#activity.put(activity.id, this.#secrets.value(activity));
            }
            catch {
                return { summary: JSON.stringify({ result: safe, operationId: activity.id, recordStatus: "结算记录失败，勿重复写入" }) };
            }
            return { summary: typeof safe === "string" ? safe : JSON.stringify(safe, null, 2) };
        }
        catch (error) {
            activity.status = error instanceof BlockUpdate.Rejected ? "denied"
                : error instanceof KernelError ? "failed" : sent ? "uncertain" : "denied";
            const safeError = this.#secrets.error(error);
            activity.error = this.#secrets.errorText(safeError);
            activity.elapsedMs = Date.now() - started;
            try {
                await this.#activity.put(activity.id, this.#secrets.value(activity));
            }
            catch { /* 不覆盖原始拒绝结果。 */ }
            throw safeError;
        }
        finally {
            if (connection)
                try {
                    await this.release(connection);
                }
                catch { /* 已结算操作不因清理失败变成失败，禁止重放。 */ }
        }
    }
    /** 为管理 HTTP 接口提供安全投影，任何异常都不携带原始请求或凭据。 */
    safe(value) { return this.#secrets.value(value); }
    error(error) { return this.#secrets.error(error); }
    errorText(error) { return this.#secrets.errorText(error); }
    async close() {
        this.#closed = true;
        this.#publication?.dispose();
        this.#publication = undefined;
        this.#moveLifetime.abort();
        await Promise.allSettled(this.#moves.values());
        await this.#writeChain;
        await this.#push.close();
        await Promise.allSettled([...this.#connections].map(connection => this.release(connection)));
        await this.domain.close();
    }
}
/** 五个业务工具增加目标选择参数，核心目录独立注册并沿用同一个管理器入口。 */
export function managedTools(manager, templates) {
    const tools = templates.map(tool => {
        const properties = tool.parameters.properties;
        if (!isRecord(properties))
            throw new Error(`${tool.name} 参数 schema 缺少 properties 对象`);
        const parameters = { ...tool.parameters, properties: { ...properties,
                ...(tool.name === "siyuan_rpc" ? { action: { type: "string", enum: ["status"] } } : {}),
                kernelId: { type: "string", description: "本次操作的思源核心 ID；省略时使用会话默认操作核心，再回退全局默认核心" } } };
        const validate = ajv.compile(parameters);
        manager.defineTool(tool.name, validate);
        const description = tool.name === "siyuan_rpc"
            ? "思源受控通用调用：HTTP、离线契约发现、插件 JSON-RPC、MCP、WS 和连接状态。MCP tools/call 与插件批量需逐项授权；WS 发送需 JSON cmd。契约发现返回可选核心 ID。切换实例请使用思源连接管理界面。"
            : tool.description;
        return { ...tool, parameters, description: `${description} 端点默认每次询问、完全权限下允许；可在思源连接管理界面逐项设置；凭据由宿主注入。`,
            async execute(args, exec) {
                if (!validate(args))
                    throw new Error(`${tool.name} 参数不合法`);
                return manager.invoke(tool.name, args, exec);
            } };
    });
    const directory = toolDef("siyuan_kernels", "列出所有已配置的思源核心：ID、名称、启用状态、API 地址、绑定 PID、全局默认核心、会话默认操作核心及会话规则来源核心。sessionKernelId/selectedKernelId 是操作选择，sessionRuleKernelId/selectedRuleKernelId 是规则来源选择；两者未设置均使用全局默认核心。enabled 表示配置启用状态；此工具不探测在线状态。无需参数，返回的 ID 可用于业务工具的 kernelId。", { type: "object", properties: {}, additionalProperties: false }, async (args, _signal, exec) => (await manager.invoke("siyuan_kernels", args, exec)).summary);
    manager.defineTool(directory.name, ajv.compile(directory.parameters));
    return [...tools, directory];
}
