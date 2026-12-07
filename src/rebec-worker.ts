/** 块检查和会话渲染共用一个进程内的 npm 原生引擎。 */
import { inspectBlockFragment } from "@leolee9086/rebec";
import { sessionFromParts, sessionToSy } from "dsh-session-sy";
import type { RebecMessage, RebecReply, RebecRequest } from "./rebec.js";

function handle(request: RebecRequest) {
  switch (request.kind) {
    case "inspect": return inspectBlockFragment(request.data, request.dataType);
    case "render": return sessionToSy(sessionFromParts(request.header, request.events), request.spin, request.assets);
  }
  throw new Error("未知的 Rebec 工作类型");
}

// 父进程意外退出时，IPC 会断开，工作进程随之释放文件。
if (process.send === undefined) throw new Error("Rebec 工作进程需要 IPC");
process.once("disconnect", () => process.exit());
process.on("message", (request: RebecMessage) => {
  if (request === "shutdown") process.exit(0);
  let reply: RebecReply;
  try { reply = { result: handle(request) }; }
  catch (error) { reply = { error: error instanceof Error ? error.message : "工作进程执行失败" }; }
  process.send?.(reply, error => { if (error) process.exit(1); });
});
