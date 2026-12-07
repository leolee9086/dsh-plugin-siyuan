import type { SessionHeader } from "@deepseek-ai/dsh-session";
/** 记录将删除的文件。所选世代的头和正文由宿主校验，较早世代另核对物理头。 */
declare function capture(selected: string, header: SessionHeader, signal?: AbortSignal): Promise<{
    remove(signal?: AbortSignal): void;
}>;
export declare const SessionLogFiles: Readonly<{
    capture: typeof capture;
}>;
export {};
