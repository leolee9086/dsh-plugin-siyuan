import type { DocumentWatch } from './push.js';

interface LiveSession {
  readonly id: string;
  readonly seq: number;
  readonly header: { readonly origin?: string };
}
interface NoticeRequest { agentId: unknown; sinceSeq?: number; controlEpoch?: unknown; signal?: AbortSignal }
interface Notice { id: string; text: string; summary: string; sourceSeqs: number[]; oncePerSurface: false }
/** 可选服务的最小消费契约，不把 context-care 作为运行时依赖。 */
export interface ContextNotices {
  register(name: string, source: (request: NoticeRequest) => Notice[] | undefined,
    registrant: { plugin: string; registration: string }): () => void;
}
export interface NoticeControls {
  epoch(sessionId: string, sourceId: string, ruleId: string): unknown;
}
interface Ports {
  list(): readonly LiveSession[];
  get(id: string): LiveSession | undefined;
  kernel(sessionId: string): string | undefined;
  /** context-care 的请求 Host 与通知通道可能先后挂载，事件到达时再取控制服务。 */
  controls?: () => NoticeControls | undefined;
  watch: DocumentWatch;
}

const SOURCE = '思源文档变动';
const QUIET_MS = 5_000;
const MAX_WAIT_MS = 30_000;
const COOLDOWN_MS = 120_000;
const MAX_IDS = 3;

interface Batch {
  epoch: unknown;
  first: number;
  last: number;
  // 每篇文档只存最后一次 WS 到达时的会话位置，不保留事务、正文或标题。
  documents: Map<string, number>;
  other?: number;
}
interface Inbox { kernelId: string; next: number; batch?: Batch }

function merge(batch: Batch, ids: readonly string[], seq: number) {
  if (!ids.length) batch.other = seq;
  for (const id of ids) {
    // 保留最近编辑的几篇。即使一次同步几万篇，也只占固定空间。
    batch.documents.delete(id);
    batch.documents.set(id, seq);
    if (batch.documents.size <= MAX_IDS) continue;
    for (const [oldest, position] of batch.documents) {
      batch.documents.delete(oldest);
      batch.other = Math.max(batch.other ?? -1, position);
      break;
    }
  }
}

/** 收到推送只合并，不启动计时任务。由 context-care 在自然请求前取走已到期的一批。 */
export function attachDocumentNotices(service: ContextNotices, ports: Ports, now = Date.now) {
  // 以活会话对象为键；关闭或重新加载同一 ID 不继承上一生命周期的消息。
  const inboxes = new WeakMap<LiveSession, Inbox>();
  function receive(kernelId: string, ids: readonly string[]) {
    const time = now();
    for (const session of ports.list()) {
      if (session.header.origin === 'subagent') continue;
      const target = ports.kernel(session.id);
      let inbox = inboxes.get(session);
      if (inbox && inbox.kernelId !== target) {
        inboxes.delete(session);
        inbox = undefined;
      }
      if (target !== kernelId) continue;
      if (!inbox) {
        inbox = { kernelId, next: 0 };
        inboxes.set(session, inbox);
      }
      // 空闲会话切开关时日志位置可能不变；用通知通道同一世代隔开两侧事件。
      const epoch = ports.controls?.()?.epoch(session.id, `contextNotices:${SOURCE}`, 'notify');
      if (!inbox.batch || inbox.batch.epoch !== epoch) {
        inbox.batch = { epoch, first: time, last: time, documents: new Map() };
      }
      inbox.batch.last = time;
      merge(inbox.batch, ids, session.seq);
    }
  }

  function collect({ agentId, signal, sinceSeq = -1, controlEpoch }: NoticeRequest): Notice[] | undefined {
    if (signal?.aborted) return;
    const session = ports.get(String(agentId));
    if (!session) return;
    const inbox = inboxes.get(session);
    if (!inbox) return;
    if (inbox.kernelId !== ports.kernel(session.id)) {
      inboxes.delete(session);
      return;
    }
    const batch = inbox.batch;
    if (!batch) return;
    if (batch.epoch !== undefined && batch.epoch !== controlEpoch) {
      delete inbox.batch;
      return;
    }
    const time = now();
    if (time < inbox.next || (time - batch.last < QUIET_MS && time - batch.first < MAX_WAIT_MS)) return;

    // 同步取走，避免并发收集重复投递。关闭再打开通知时，旧证据不能搭新变动的便车。
    delete inbox.batch;
    const documents = [...batch.documents].filter(([, seq]) => seq > sinceSeq);
    const seqs = new Set(documents.map(([, seq]) => seq));
    const other = batch.other !== undefined && batch.other > sinceSeq ? batch.other : undefined;
    if (other !== undefined) seqs.add(other);
    if (!seqs.size) return;
    inbox.next = time + COOLDOWN_MS;
    const ids = documents.map(([id]) => id).join('、');
    const text = ids
      ? `思源笔记：文档 ${ids}${other !== undefined ? ' 等' : ' '}发生了变化。`
      : '思源笔记中有文档发生了变化。';
    return [{ id: 'documents-changed', text, summary: '思源文档有变动', sourceSeqs: [...seqs], oncePerSurface: false }];
  }

  const unregister = service.register(SOURCE, collect, { plugin: 'dsh-plugin-siyuan', registration: 'document-changes' });
  try {
    const stop = ports.watch(receive);
    return () => { unregister(); return stop(); };
  } catch (error) {
    unregister();
    throw error;
  }
}
