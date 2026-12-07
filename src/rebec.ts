/** 每次插件挂载拥有一个按需启动的 Rebec 进程。 */
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BlockFragmentShape } from "@leolee9086/rebec";
import type { SessionParts } from "./session-import.js";

export type FragmentType = "markdown" | "dom";
export type BlockInspector = (data: string, dataType: FragmentType, signal?: AbortSignal) => Promise<BlockFragmentShape>;

export type RebecRequest =
  | { kind: "inspect"; data: string; dataType: FragmentType }
  | { kind: "render"; header: Record<string, unknown>; events: readonly unknown[]; spin: boolean; assets: string | undefined };

export type RebecMessage = RebecRequest | "shutdown";
export type RebecReply = { result: BlockFragmentShape | string } | { error: string };

type Job = {
  request: RebecRequest;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  detach(): void;
};

type Worker = {
  child: ChildProcess;
  closed: Promise<void>;
  active?: Job;
  stopping?: { reason: unknown };
};

const workerPath = fileURLToPath(new URL("./rebec-worker.js", import.meta.url));

function open() {
  const queued = new Set<Job>();
  let worker: Worker | undefined;
  let disposed: Error | undefined;

  function stop(current: Worker, reason: unknown, mode: "failure" | "cancel" = "failure") {
    if (current.stopping) return;
    current.stopping = { reason };
    if (mode === "failure" || current.active?.request.kind === "inspect") {
      current.child.kill();
      return;
    }
    // 渲染会写图片，子进程处理完当前消息才执行退出。IPC 由子进程退出时关闭。
    // 原生调用卡死时仍要回收进程，避免插件升级一直等待。
    const deadline = setTimeout(() => current.child.kill(), 60_000).unref();
    current.child.once("close", () => clearTimeout(deadline));
    if (current.child.connected) current.child.send("shutdown", error => {
      if (error) current.child.kill();
    });
  }

  function reject(job: Job, reason: unknown) {
    job.detach();
    job.reject(reason);
  }

  function rejectQueued(reason: unknown) {
    for (const job of queued) reject(job, reason);
    queued.clear();
  }

  function start() {
    const child = fork(workerPath, [], {
      execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
      // Rebec 从 USERPROFILE 找会话图片。子进程只接收运行与渲染所需的环境变量。
      env: { ELECTRON_RUN_AS_NODE: "1", SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE },
    });
    const closed = new Promise<void>(resolve => {
      child.once("close", (code, signal) => {
        worker = undefined;
        if (current.active) {
          reject(current.active, current.stopping ? current.stopping.reason
            : new Error(`Rebec 工作进程退出（${signal ?? code}）`));
          delete current.active;
        }
        // 等 close 再启动后继进程或完成卸载，此时 Windows 已释放映射的 DLL。
        resolve();
        dispatch();
      });
    });
    const current: Worker = { child, closed };
    child.on("error", error => stop(current, new Error("Rebec 工作进程通信失败", { cause: error })));
    child.on("message", (reply: unknown) => {
      const job = current.active;
      if (!job || current.stopping) return;
      delete current.active;
      job.detach();
      if (reply && typeof reply === "object" && "error" in reply && typeof reply.error === "string") {
        job.reject(new Error(`Rebec：${reply.error}`));
      } else if (reply && typeof reply === "object" && "result" in reply) {
        job.resolve(reply.result);
      } else {
        const error = new Error("Rebec 工作进程返回了无效响应");
        job.reject(error);
        stop(current, error);
      }
      dispatch();
    });
    return current;
  }

  function dispatch() {
    if (disposed || worker?.active || worker?.stopping) return;
    const job = queued.values().next().value;
    if (!job) return;
    try { worker ??= start(); }
    catch (error) { rejectQueued(error); return; }
    const current = worker;
    queued.delete(job);
    current.active = job;
    try {
      current.child.send(job.request, error => {
        if (error && current.active === job) stop(current, new Error("无法向 Rebec 发送请求", { cause: error }));
      });
    } catch (error) { stop(current, new Error("无法向 Rebec 发送请求", { cause: error })); }
  }

  function run(request: RebecRequest, signal?: AbortSignal) {
    return new Promise<unknown>((resolve, rejectCall) => {
      if (disposed) throw disposed;
      signal?.throwIfAborted();
      const abort = () => {
        if (queued.delete(job)) reject(job, signal?.reason);
        else if (worker?.active === job) stop(worker, signal?.reason, "cancel");
      };
      const job: Job = { request, resolve, reject: rejectCall, detach: () => signal?.removeEventListener("abort", abort) };
      signal?.addEventListener("abort", abort, { once: true });
      queued.add(job);
      dispatch();
    });
  }

  const inspect: BlockInspector = async (data, dataType, signal) => {
    const timeout = AbortSignal.timeout(30_000);
    const result = await run({ kind: "inspect", data, dataType }, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (result && typeof result === "object" && "rootBlocks" in result && "wrappedBlocks" in result &&
        typeof result.rootBlocks === "number" && Number.isSafeInteger(result.rootBlocks) && result.rootBlocks >= 0 &&
        typeof result.wrappedBlocks === "number" && Number.isSafeInteger(result.wrappedBlocks) && result.wrappedBlocks >= 0 &&
        (!("outerType" in result) || result.outerType === undefined || typeof result.outerType === "string")) {
      return { rootBlocks: result.rootBlocks, wrappedBlocks: result.wrappedBlocks,
        ...("outerType" in result && typeof result.outerType === "string" ? { outerType: result.outerType } : {}) };
    }
    throw new Error("Rebec 工作进程返回的块结构无效");
  };

  return {
    inspect,
    async render({ header, events }: SessionParts, spin: boolean, assets: string | undefined, signal?: AbortSignal) {
      if (header === null || typeof header !== "object" || Array.isArray(header)) throw new Error("会话头不是对象");
      const result = await run({ kind: "render", header: header as Record<string, unknown>, events, spin, assets }, signal);
      if (typeof result !== "string") throw new Error("Rebec 工作进程未返回 .sy 文档");
      return result;
    },
    async close() {
      disposed ??= new Error("思源插件已卸载");
      rejectQueued(disposed);
      if (worker) {
        const current = worker;
        stop(current, disposed, "cancel");
        await current.closed;
      }
    },
  };
}

export const Rebec = Object.freeze({ open });
