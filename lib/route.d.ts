/** 人工管理界面的同源路由。来源与身份由宿主在派发前校验；请求体、凭据和异常对象不进入日志。 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { KernelManager, SessionImportOptions } from "./manager.js";
export declare const ROUTE = "/api/siyuan-control";
export declare function createRoute(manager: KernelManager, sessionImport: Pick<SessionImportOptions, "readSession" | "render">): (request: IncomingMessage, response: ServerResponse) => Promise<void>;
