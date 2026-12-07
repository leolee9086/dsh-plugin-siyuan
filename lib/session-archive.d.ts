import { type SessionLogExportReady } from "@deepseek-ai/dsh-session-log-export";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type { LogArchive } from "./session-move.js";
export interface SnapshotPart {
    readonly header: SessionHeader;
    readonly events: readonly SessionEvent[];
}
/** 同一快照重试得到可核对的附件。原生导出的资源发现按页执行，归档内每个路径只写一次。 */
export declare function writeSessionArchive(path: string, deps: SessionLogExportReady, parts: readonly SnapshotPart[], signal?: AbortSignal): Promise<LogArchive>;
