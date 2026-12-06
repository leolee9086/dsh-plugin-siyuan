/**
 * dsh-session-sy：DSH 会话与思源 .sy 的转换入口。
 *
 * 原生扩展和命令行都由 rebec 提供；这里负责 DSH 会话格式。
 */
import rebec from "../rebec/index.cjs";

/** 返回两个消费方共用的引擎入口。 */
export function addon() { return rebec; }

/** 多帧 zstd 会话日志（Buffer）→ 会话 JSON 文本。 */
export function sessionFromLog(bytes) { return addon().sessionFromLog(bytes); }

/** 规范 JSONL 文本 → 会话 JSON 文本。 */
export function sessionFromJsonl(text) { return addon().sessionFromJsonl(text); }

/**
 * 会话头与事件（结构化的 JSON 值）→ 会话 JSON 文本。
 *
 * 宿主给出的头是内存形状；物理日志第一行还带 `type: "session"` 与 `delegationDepth`。
 * 这一步属于日志格式，留在转换封装里，调用方只负责搬结构化的数据。
 */
export function sessionFromParts(header, events) {
  if (header === null || typeof header !== "object" || !Array.isArray(events)) {
    throw new TypeError("sessionFromParts 需要会话头对象和事件数组");
  }
  const lines = [JSON.stringify({ type: "session", ...header, delegationDepth: header.delegationDepth ?? 0 })];
  for (const event of events) lines.push(JSON.stringify(event));
  return sessionFromJsonl(`${lines.join("\n")}\n`);
}

/** 会话 JSON 文本 → .sy 文档 JSON 文本；spin 决定是否挂原始事件。 */
export function sessionToSy(sessionJson, spin, assets) { return addon().sessionToSy(sessionJson, spin, assets); }

/** .sy 文档 JSON 文本 → 会话 JSON 文本。 */
export function syToSession(sy) { return addon().syToSession(sy); }

/** rebec 版本。 */
export function version() { return addon().version(); }
