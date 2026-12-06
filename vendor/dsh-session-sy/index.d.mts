/** 共用的 rebec 接口；原生扩展由引擎按平台延迟加载。 */
export function addon(): typeof import("../rebec/index.cjs");
/** 多帧 zstd 会话日志（Buffer / Uint8Array）→ 会话 JSON 文本。 */
export function sessionFromLog(bytes: Uint8Array): string;
/** 规范 JSONL 文本 → 会话 JSON 文本。 */
export function sessionFromJsonl(text: string): string;
/** 会话头与事件（结构化的 JSON 值）→ 会话 JSON 文本。 */
export function sessionFromParts(header: Record<string, unknown>, events: readonly unknown[]): string;
/** 会话 JSON 文本 → .sy 文档 JSON 文本；spin 决定是否挂原始事件。 */
export function sessionToSy(sessionJson: string, spin?: boolean, assets?: string): string;
/** .sy 文档 JSON 文本 → 会话 JSON 文本。 */
export function syToSession(sy: string): string;
/** rebec 版本。 */
export function version(): string;
