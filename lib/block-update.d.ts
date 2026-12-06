import { type ToolArgs } from "./tool.js";
/** 已在发送更新前结束，不把拒绝误记成一次结果不明的写入。 */
declare class BlockUpdateRejected extends Error {
}
declare function plan(args: ToolArgs): {
    id: string;
    shape: import("../vendor/rebec/index.cjs").BlockFragmentShape;
    needsTarget: boolean;
    payload: {
        lockType?: {} | null | undefined;
        id: string;
        dataType: string;
        data: string;
    };
};
/** Markdown/DOM 原文照转，内核负责 ID、属性和容器子块；这里只检查它会不会取走首块丢掉其余。 */
declare function execute(args: ToolArgs, request: (path: string, payload: ToolArgs) => Promise<unknown>): Promise<unknown>;
export declare const BlockUpdate: Readonly<{
    plan: typeof plan;
    execute: typeof execute;
    targetInfoPath: "/api/block/getBlockTreeInfos";
    updatePath: "/api/block/updateBlock";
    Rejected: typeof BlockUpdateRejected;
}>;
export {};
