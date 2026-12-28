import { setTimeout as delay } from 'node:timers/promises';

/** 一条事务操作的可观察摘要；消费者只看自己关心的动作与负载。 */
export interface PushOperation { readonly action: string; readonly data: unknown }
export type KernelPush = { kernelId: string } & (
  { kind: 'ready' } | { kind: 'offline'; message?: string } |
  { kind: 'change'; roots?: string[]; operations: readonly PushOperation[] });
export type KernelWatch = (listener: (event: KernelPush) => void) => () => Promise<void>;
/** IDs 为空表示有变动但无法定位，和规则/技能的缓存失效信号分开。 */
export type DocumentWatch = (listener: (kernelId: string, ids: readonly string[]) => void) => () => Promise<void>;
interface Subscriber { push?: Parameters<KernelWatch>[0]; documents?: Parameters<DocumentWatch>[0] }
/** 把操作负载折成可搜索的文本；字符串原样，对象按 JSON。消费者拿它判断自己关心的标记。 */
export function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return '';
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}
interface Stream { ended: Promise<void>; dispose(): Promise<void> }
interface Pause { reason: "authentication" | "permission" | "rate-limit" | "protocol"; message: string; retryAfterSeconds?: number }
interface Port {
  kernels(): string[];
  open(kernelId: string, signal: AbortSignal, receive: (value: unknown) => void): Promise<Stream>;
  error(error: unknown): string;
  pause(error: unknown): Pause | undefined;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function isDocumentId(id: unknown): id is string {
  return typeof id === 'string' && /^\d{14}-[a-z0-9]{7}$/.test(id);
}
function pathId(path: unknown) {
  // 只取 .sy 叶子，不把父目录、笔记本、块 ID 或可控标题带进提示。
  return typeof path === 'string' ? /(?:^|\/)(\d{14}-[a-z0-9]{7})\.sy$/.exec(path)?.[1] : undefined;
}
function idsOf(value: unknown) { return Array.isArray(value) ? value.filter(isDocumentId) : []; }

/** 只投影内核明确广播的变动。undefined 表示不是变动，尤其不能把重连校准当作编辑。 */
function documentChange(message: Record<string, unknown>): string[] | undefined {
  const data = record(message.data);
  switch (message.cmd) {
    case 'savedoc': return [data.rootID].filter(isDocumentId);
    case 'transactions': {
      const roots = idsOf(record(message.context).rootIDs);
      if (roots.length) return roots;
      // 部分辅助事务没给 rootIDs。只认实际操作，不猜测操作中的块 ID 属于哪篇文档。
      if (Array.isArray(message.data) && message.data.some(tx => {
        const ops = record(tx).doOperations;
        return Array.isArray(ops) && ops.length > 0;
      })) return [];
      return undefined;
    }
    case 'create': case 'createdailynote': return [pathId(data.path)].filter(isDocumentId);
    case 'heading2doc': case 'li2doc': return [data.srcRootBlockID, pathId(data.path)].filter(isDocumentId);
    case 'rename': return [data.id, pathId(data.path)].filter(isDocumentId);
    case 'removeDoc': return idsOf(data.ids);
    case 'moveDoc': return [pathId(data.newPath) ?? pathId(data.fromPath)].filter(isDocumentId);
    case 'moveDocs': return Array.isArray(data.moves) ? data.moves.map(item => {
      const move = record(item);
      return pathId(move.newPath) ?? pathId(move.fromPath);
    }).filter(isDocumentId) : [];
    case 'docsImported': return idsOf(data.rootIDs);
    case 'syncMergeResult': {
      const roots = [...idsOf(data.upsertRootIDs), ...idsOf(data.removeRootIDs)];
      return roots.length ? roots : undefined;
    }
  }
}
const fullCommands = new Set(['syncMergeResult', 'reloaddoc', 'mount', 'openBox', 'closeBox', 'removeBox',
  'removeDoc', 'moveDoc', 'moveDocs', 'rename', 'docsImported', 'reloadUI',
  'create', 'createdailynote', 'createnotebook', 'heading2doc', 'li2doc']);
/** 收集事务里的块操作；遇到未知动作返回 undefined，由调用方退回全量校准。 */
function operations(value: unknown): PushOperation[] | undefined {
  const transactions = Array.isArray(value) ? value : [];
  const result: PushOperation[] = [];
  for (const transaction of transactions) {
    const items = record(transaction).doOperations;
    if (!Array.isArray(items)) return undefined;
    for (const operation of items) {
      const item = record(operation);
      const action = String(item.action);
      // 移动可能同时影响两个文档，未知动作也不能按普通文本编辑忽略。
      if (!['insert', 'update', 'delete', 'setAttrs', 'updateAttrs'].includes(action)) return undefined;
      result.push({ action, data: item.data });
    }
  }
  return result.length ? result : undefined;
}
function change(message: Record<string, unknown>): Omit<Extract<KernelPush, { kind: 'change' }>, 'kernelId'> | undefined {
  if (fullCommands.has(String(message.cmd))) return { kind: 'change', operations: [] };
  if (message.cmd !== 'transactions') return undefined;
  const roots = record(message.context).rootIDs;
  // 缺少可靠范围的事务做一次全量校准；普通通知不触发读取。
  if (!Array.isArray(roots) || !roots.length || !roots.every(isDocumentId)) {
    return { kind: 'change', operations: [] };
  }
  const collected = operations(message.data);
  // 读不出操作细节时同样退回全量：宁可多校准一次，也不漏掉一次真实变化。
  if (!collected) return { kind: 'change', operations: [] };
  return { kind: 'change', roots, operations: collected };
}

/** 每核心一条只读推送连接；消费者只收到失效通知，不接触 socket 或凭据。 */
export class KernelPushHub {
  private listeners = new Set<Subscriber>();
  private runs = new Map<string, { controller: AbortController; done: Promise<void>; ready: boolean }>();
  private retiring = new Set<Promise<void>>();
  // 暂停随核心保留；撤销订阅、端点授权和普通配置保存都不解除。
  private paused = new Map<string, Pause>();
  private closed = false;
  constructor(private port: Port) {}
  private emit(event: KernelPush) {
    for (const listener of this.listeners) listener.push?.(event);
  }
  watch: KernelWatch = push => this.subscribe({ push });
  watchDocuments: DocumentWatch = documents => this.subscribe({ documents });
  private subscribe(listener: Subscriber) {
    if (this.closed) throw new Error('思源推送已卸载');
    this.listeners.add(listener);
    for (const [kernelId, run] of this.runs) if (run.ready) listener.push?.({ kernelId, kind: 'ready' });
    for (const kernelId of this.port.kernels()) {
      const pause = this.paused.get(kernelId);
      if (pause) listener.push?.({ kernelId, kind: 'offline', message: pause.message });
    }
    this.sync();
    return async () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { this.stop(); await Promise.allSettled([...this.retiring]); }
    };
  }
  private stop() {
    for (const [kernelId, run] of this.runs) {
      run.ready = false; run.controller.abort();
      this.emit({ kernelId, kind: 'offline' });
      this.retiring.add(run.done);
      void run.done.finally(() => this.retiring.delete(run.done));
    }
    this.runs.clear();
  }
  /** 配置提交或人工重新提交凭据后，解除指定核心的暂停。 */
  reset(resumeFor: string[] = []) {
    this.stop();
    for (const kernelId of resumeFor) this.paused.delete(kernelId);
    this.sync();
  }
  /** 人工访问检查通过后只恢复该核心，不中断其他核心的推送。 */
  resume(kernelId: string) {
    if (this.closed || !this.port.kernels().includes(kernelId) || !this.paused.has(kernelId)) return;
    const run = this.runs.get(kernelId);
    if (run) {
      run.ready = false; run.controller.abort();
      this.runs.delete(kernelId);
      this.retiring.add(run.done);
      void run.done.then(() => this.retiring.delete(run.done), () => this.retiring.delete(run.done));
    }
    this.paused.delete(kernelId);
    this.sync();
  }
  pausedState(kernelId: string) {
    const pause = this.paused.get(kernelId);
    return pause ? { ...pause } : undefined;
  }
  /** HTTP 快照与 WS 共用核心暂停；停止现有流，离线事件撤下已注册的规则。 */
  pause(kernelId: string, error: unknown) {
    if (this.closed || !this.port.kernels().includes(kernelId)) return;
    const pause = this.port.pause(error);
    if (!pause) return;
    this.paused.set(kernelId, pause);
    const run = this.runs.get(kernelId);
    if (run) { run.ready = false; run.controller.abort(); }
    this.emit({ kernelId, kind: 'offline', message: pause.message });
    return pause;
  }
  private sync() {
    if (this.closed || !this.listeners.size) return;
    for (const kernelId of this.port.kernels()) {
      if (this.runs.has(kernelId) || this.paused.has(kernelId)) continue;
      const controller = new AbortController();
      const run = { controller, done: Promise.resolve(), ready: false };
      this.runs.set(kernelId, run);
      const previous = [...this.retiring];
      run.done = (async () => {
        // 配置切换先等旧连接释放，再为同一核心打开新连接。
        await Promise.allSettled(previous);
        let backoff = 1000;
        while (!controller.signal.aborted) {
          let stream: Stream | undefined;
          try {
            stream = await this.port.open(kernelId, controller.signal, value => {
              if (controller.signal.aborted) return;
              const message = record(value);
              const event = change(message);
              if (event) this.emit({ kernelId, ...event });
              // savedoc 不应触发规则、人格或技能回读；它们仍只接收原有失效信号。
              const ids = documentChange(message);
              if (ids) for (const listener of this.listeners) listener.documents?.(kernelId, ids);
            });
            controller.signal.throwIfAborted();
            run.ready = true; this.emit({ kernelId, kind: 'ready' });
            const opened = Date.now();
            await stream.ended;
            if (Date.now() - opened >= 30000) backoff = 1000;
            if (!controller.signal.aborted) throw new Error('思源推送连接已断开');
          } catch (error) {
            run.ready = false;
            if (!controller.signal.aborted && !this.pause(kernelId, error)) {
              this.emit({ kernelId, kind: 'offline', message: this.port.error(error) });
            }
          } finally {
            run.ready = false;
            await stream?.dispose().catch(() => {});
          }
          if (controller.signal.aborted || this.paused.has(kernelId)) break;
          await delay(backoff, undefined, { signal: controller.signal, ref: false }).catch(() => {});
          backoff = Math.min(30000, backoff * 2);
        }
      })();
    }
  }
  async close() {
    this.closed = true; this.stop(); this.listeners.clear();
    await Promise.allSettled([...this.retiring]);
  }
}
