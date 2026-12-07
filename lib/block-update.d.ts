import type { BlockInspector } from "./rebec.js";
import { type ToolArgs } from "./tool.js";
/** 已在发送更新前结束，不把拒绝误记成一次结果不明的写入。 */
declare class BlockUpdateRejected extends Error {
}
declare function plan(args: ToolArgs, inspect: BlockInspector, signal?: AbortSignal): Promise<{
    needsTarget: boolean;
    execute: (request: SendBlockRequest) => Promise<unknown>;
}>;
type SendBlockRequest = (path: string, payload: ToolArgs) => Promise<unknown>;
export type BlockUpdatePlan = Awaited<ReturnType<typeof plan>>;
export declare const BlockUpdate: Readonly<{
    plan: typeof plan;
    targetInfoPath: "/api/block/getBlockTreeInfos";
    updatePath: "/api/block/updateBlock";
    Rejected: typeof BlockUpdateRejected;
}>;
export {};
