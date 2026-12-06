export type MarkdownConfig = "commonmark" | "default" | "extended" | "siyuan";
export function version(): string;
export function parseMarkdownToJson(markdown: string, config?: MarkdownConfig): string;
export function parseMarkdown(markdown: string, config?: MarkdownConfig): string;
export interface BlockFragmentShape {
    rootBlocks: number;
    /** 唯一顶层节点的类型；零块或多块时省略。 */
    outerType?: string;
    /** 普通列表或思维导图的直接内容块数，其余类型为 0。 */
    wrappedBlocks: number;
}
export function inspectBlockFragment(data: string, dataType: "markdown" | "dom"): BlockFragmentShape;
export function sessionFromLog(bytes: Uint8Array): string;
export function sessionFromJsonl(text: string): string;
export function sessionScanLog(path: string, fromOffset?: number, limit?: number): string;
export function sessionToSy(sessionJson: string, spin?: boolean, assets?: string | null): string;
export function syToSession(sy: string): string;
