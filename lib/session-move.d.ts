import { type ImportPorts, type ImportRequest, type ImportResult, type SessionParts } from "./session-import.js";
export type DeleteResult = "deleted" | "missing" | "changed" | "in-use" | "unsupported";
export interface LogArchive {
    readonly filename: string;
    readonly file: Blob;
    readonly digest: string;
    readonly sourceDigest: string;
}
export interface MoveSnapshot {
    readonly parts: readonly SessionParts[];
    archive(signal?: AbortSignal): Promise<LogArchive>;
    deleteOriginal(signal?: AbortSignal): Promise<DeleteResult>;
}
export interface MovePorts extends Omit<ImportPorts, "readSession" | "assetsDir"> {
    capture(sessionId: string, signal?: AbortSignal): Promise<MoveSnapshot>;
    upload(archive: LogArchive, docId: string, signal?: AbortSignal): Promise<string>;
    verifyAsset(path: string, archive: LogArchive, signal?: AbortSignal): Promise<void>;
}
/** 从一个快照生成正文和附件。只有全部读回成功才进入宿主的条件删除。 */
declare function run(ports: MovePorts, { sessionId, title, signal }: ImportRequest): Promise<ImportResult>;
export declare const SessionMove: Readonly<{
    run: typeof run;
}>;
export {};
