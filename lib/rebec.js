/**
 * 对接包 `dsh-session-sy` 负责会话格式，原生引擎与块校验共用一个 rebec 包。
 */
import { sessionFromParts, sessionToSy } from "../vendor/dsh-session-sy/index.mjs";
/** 会话头来自持久化读句柄，按契约就是对象；不是对象说明前提被破坏了。 */
function asHeader(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new Error("会话头不是对象");
    return value;
}
const addon = {
    render: (parts, spin, assets) => sessionToSy(sessionFromParts(asHeader(parts.header), parts.events), spin, assets),
};
export function rebec() {
    return addon;
}
