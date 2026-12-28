import type { DocumentWatch } from './push.js';
interface LiveSession {
    readonly id: string;
    readonly seq: number;
    readonly header: {
        readonly origin?: string;
    };
}
interface NoticeRequest {
    agentId: unknown;
    sinceSeq?: number;
    controlEpoch?: unknown;
    signal?: AbortSignal;
}
interface Notice {
    id: string;
    text: string;
    summary: string;
    sourceSeqs: number[];
    oncePerSurface: false;
}
/** 可选服务的最小消费契约，不把 context-care 作为运行时依赖。 */
export interface ContextNotices {
    register(name: string, source: (request: NoticeRequest) => Notice[] | undefined, registrant: {
        plugin: string;
        registration: string;
    }): () => void;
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
/** 收到推送只合并，不启动计时任务。由 context-care 在自然请求前取走已到期的一批。 */
export declare function attachDocumentNotices(service: ContextNotices, ports: Ports, now?: () => number): () => Promise<void>;
export {};
