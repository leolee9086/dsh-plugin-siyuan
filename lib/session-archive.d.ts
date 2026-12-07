import { type SessionLogExportReady } from "@deepseek-ai/dsh-session-log-export";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type { LogArchive } from "./session-move.js";
export interface SnapshotPart {
    readonly header: SessionHeader;
    readonly events: readonly SessionEvent[];
}
/** 用官方导出发现引用资源，跨页重复的资源在 ZIP 中只写一次。 */
export declare function writeSessionArchive(path: string, deps: SessionLogExportReady, parts: readonly SnapshotPart[], signal?: AbortSignal): Promise<LogArchive>;
