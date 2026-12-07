import type { BlockFragmentShape } from "@leolee9086/rebec";
import type { SessionParts } from "./session-import.js";
export type FragmentType = "markdown" | "dom";
export type BlockInspector = (data: string, dataType: FragmentType, signal?: AbortSignal) => Promise<BlockFragmentShape>;
export type RebecRequest = {
    kind: "inspect";
    data: string;
    dataType: FragmentType;
} | {
    kind: "render";
    header: Record<string, unknown>;
    events: readonly unknown[];
    spin: boolean;
    assets: string | undefined;
};
export type RebecMessage = RebecRequest | "shutdown";
export type RebecReply = {
    result: BlockFragmentShape | string;
} | {
    error: string;
};
declare function open(): {
    inspect: BlockInspector;
    render({ header, events }: SessionParts, spin: boolean, assets: string | undefined, signal?: AbortSignal): Promise<string>;
    close(): Promise<void>;
};
export declare const Rebec: Readonly<{
    open: typeof open;
}>;
export {};
