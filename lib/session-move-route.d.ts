import type { KernelManager, SessionImportOptions, SessionMoveSource } from "./manager.js";
export declare const SESSION_MOVE_ROUTE = "/api/siyuan-session-move";
export declare function sessionMoveRoute(manager: KernelManager, source: SessionMoveSource, render: SessionImportOptions["render"]): (request: Request) => Promise<Response>;
