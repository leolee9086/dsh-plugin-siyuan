import { type ImportPorts, type ImportRequest, type ImportResult, type SessionParts } from "./session-import.js";
export interface LogArchive {
    readonly filename: string;
    readonly file: Blob;
    /** ZIP 中缺失清单记录的引用资源数。 */
    readonly missingAttachments: number;
}
export interface MoveResult extends ImportResult {
    readonly missingAttachments: number;
}
export interface MoveSnapshot {
    readonly parts: readonly SessionParts[];
    archive(signal?: AbortSignal): Promise<LogArchive>;
    deleteOriginal(signal?: AbortSignal): Promise<void>;
}
export interface MovePorts extends Omit<ImportPorts, "readSession" | "assetsDir"> {
    /** 通过宿主公开的归档入口，再取得这轮迁移的源文件与会话内容。 */
    capture(sessionId: string, signal?: AbortSignal): Promise<MoveSnapshot>;
    upload(archive: LogArchive, docId: string, signal?: AbortSignal): Promise<string>;
}
/** 嵌入的是本次上传返回的附件地址。内核确认写入后即可删除原日志。 */
declare function run(ports: MovePorts, request: ImportRequest): Promise<MoveResult>;
export declare const SessionMove: Readonly<{
    run: typeof run;
}>;
export {};
