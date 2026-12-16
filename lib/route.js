export const ROUTE = "/api/siyuan-control";
function json(response, status, value) {
    if (response.destroyed || response.writableEnded)
        return;
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify(value));
}
import { ManagementInput } from "./management-input.js";
const { required } = ManagementInput;
export function createRoute(manager, sessionImport) {
    return async (request, response) => {
        try {
            // 宿主按 WebRoute.auth 默认的 required 策略，在 webserver/authorize 里完成 Host/Origin 栅栏
            // 与凭据校验，通过后才调用本处理函数；来源或凭据失败在宿主层回答 401/403/503，不会到达这里。
            // 因此这里不重复准入，也不携带凭据判断。
            const url = new URL(request.url ?? ROUTE, "http://localhost");
            if (request.method === "GET") {
                const input = ManagementInput.query(url.searchParams);
                switch (input.view) {
                    case "state":
                        json(response, 200, manager.safe(await manager.publicState()));
                        return;
                    case "endpoints":
                        json(response, 200, manager.safe(manager.endpoints(input.kernelId, input.filter)));
                        return;
                    case "activity":
                        json(response, 200, manager.activities(input.sessionId, input.offset));
                        return;
                }
            }
            if (request.method !== "POST") {
                json(response, 405, { error: "仅支持 GET/POST" });
                return;
            }
            ManagementInput.requireJson(request.headers["content-type"]);
            const input = await ManagementInput.body(request);
            let result = { ok: true };
            switch (input.action) {
                case "saveKernel":
                    result = await manager.saveKernel(input);
                    break;
                case "removeKernel":
                    await manager.removeKernel(required(input.kernelId));
                    break;
                case "defaultKernel":
                    await manager.select(input.kernelId === null ? null : required(input.kernelId));
                    break;
                case "sessionKernel":
                    await manager.select(input.kernelId === null ? null : required(input.kernelId), required(input.sessionId));
                    break;
                case "sessionRuleKernel":
                    await manager.selectRuleSource(input.kernelId === null ? null : required(input.kernelId), required(input.sessionId));
                    break;
                case "grant":
                    await manager.grant(required(input.kernelId), required(input.endpointKey), input.decision);
                    break;
                case "declare":
                    result = await manager.declare(input);
                    break;
                case "instances":
                    result = await manager.connectionInstances(required(input.kernelId));
                    break;
                case "selectInstance":
                    result = await manager.selectInstance(required(input.kernelId), input.pid);
                    break;
                case "test":
                    result = await manager.inspectConnection(required(input.kernelId), false, input.automatic !== true);
                    break;
                case "discoverMcp":
                    result = await manager.inspectConnection(required(input.kernelId), true);
                    break;
                case "registerGateway":
                    if (typeof input.enabled !== "boolean")
                        throw new Error("工具箱注册选择必须为布尔值");
                    result = await manager.registerGateway(input.enabled);
                    break;
                case "importSession":
                    result = await manager.importSession({
                        sessionId: required(input.sessionId),
                        title: required(input.title),
                        ...sessionImport,
                    });
                    break;
                default: throw new Error("未知管理操作");
            }
            json(response, 200, manager.safe(result));
        }
        catch (error) {
            json(response, 400, { error: manager.error(error).message, diagnostic: manager.errorText(error) });
        }
    };
}
