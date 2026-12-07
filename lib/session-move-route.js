/** 专用连接路由只对 Host 认证过的所有者开放。模型工具没有这项操作。 */
import { Readable } from "node:stream";
import { ManagementInput } from "./management-input.js";
export const SESSION_MOVE_ROUTE = "/api/siyuan-session-move";
const reply = (value, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
export function sessionMoveRoute(manager, source, render) {
    return async (request) => {
        if (request.method === "GET")
            return reply({ available: source.available() });
        try {
            ManagementInput.requireJson(request.headers.get("content-type") ?? undefined);
            if (!request.body)
                throw new Error("缺少请求体");
            const input = await ManagementInput.body(Readable.fromWeb(request.body));
            if (input.confirm !== true)
                throw new Error("需要确认删除原会话");
            return reply(manager.safe(await manager.moveSession(ManagementInput.required(input.sessionId), ManagementInput.required(input.title), source, render, request.signal)));
        }
        catch (error) {
            return reply({ error: manager.error(error).message }, 400);
        }
    };
}
