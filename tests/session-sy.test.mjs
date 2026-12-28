import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import rebec from "@leolee9086/rebec";
import { addon } from "dsh-session-sy";
import { Rebec } from "../lib/rebec.js";

const require = createRequire(import.meta.url);
const parts = {
  header: { id: "session-1", createdAt: 1, isSeeded: false },
  events: [{ type: "user/message", seq: 0, data: { content: [{ type: "text", text: "你好" }] } }],
};

// 无论插件从 Git、Release 还是 npm 安装，运行时依赖都应由 npm 解析。
// 随包内置曾使 Desktop 的热更新把同名依赖解析到另一个目录。
test("发行契约：共享 npm 依赖，不内置 Rebec 和会话适配器", () => {
  const manifest = require("../package.json");
  const engine = "@leolee9086/rebec";
  const adapter = "dsh-session-sy";
  for (const name of [engine, adapter]) {
    assert.match(manifest.dependencies[name], /^\d+\.\d+\.\d+$/, `${name} 必须固定到 npm 正式版本`);
    for (const field of ["bundledDependencies", "bundleDependencies"]) {
      const bundles = manifest[field];
      assert.ok(bundles !== true && !(Array.isArray(bundles) && bundles.includes(name)), `${field} 不得内置 ${name}`);
    }
  }
  assert.ok(!manifest.files.some(file => /^(?:\.\/)?vendor(?:\/|$)/.test(file)), "发行包不得携带 vendor 副本");
  // 适配器的入口位于包根目录；通过入口解析，避免假定 pnpm 的 node_modules 布局。
  const fromAdapter = createRequire(import.meta.resolve(adapter));
  const peer = fromAdapter("./package.json");
  assert.equal(peer.version, manifest.dependencies[adapter]);
  assert.equal(peer.peerDependencies[engine], manifest.dependencies[engine]);
  assert.equal(peer.dependencies?.[engine], undefined);
  // 只读清单，不在宿主加载原生库，否则 Windows 无法在卸载时替换它。
  const fromEngine = createRequire(import.meta.resolve(engine));
  assert.equal(fromEngine("./package.json").version, manifest.dependencies[engine]);
  assert.strictEqual(addon(), rebec);
});

// 记录真实 fork 与 close，原生模块、消息和进程退出都走正式实现。
function observeChildren(t) {
  const children = [];
  const fork = childProcess.fork;
  t.mock.method(childProcess, "fork", (...args) => {
    const child = fork(...args);
    const state = { closed: false, signal: undefined };
    child.once("close", (_code, signal) => { state.closed = true; state.signal = signal; });
    children.push(state);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return children;
}

test("块检查和多段会话复用一个子进程，停用等待它退出", async t => {
  const children = observeChildren(t);
  const engine = Rebec.open();
  try {
    assert.equal(children.length, 0);
    assert.equal((await engine.inspect("一\n\n二", "markdown")).rootBlocks, 2);
    for (const spin of [false, true]) {
      const document = JSON.parse(await engine.render(parts, spin, undefined));
      assert.equal(document.Type, "NodeDocument");
      assert.match(JSON.stringify(document), /你好/);
    }
    assert.equal((await engine.inspect("单块", "markdown")).rootBlocks, 1);
    assert.equal(children.length, 1);
    assert.equal(children[0].closed, false);
    assert.ok(!Object.keys(require.cache).some(path => /[/\\]rebec\.node$/i.test(path)));
  } finally { await engine.close(); }
  assert.equal(children[0].closed, true);
});

test("实际导入子进程能显示截断的工具结果，Spin 还原时不丢字符", async () => {
  const text = "工具结果😀\ud83d\n[截断]";
  const events = [{ type: "tool/result", seq: 0, data: { message: { content: [{ type: "text", text }] } } }];
  const input = { header: parts.header, events };
  const engine = Rebec.open();
  try {
    const clean = JSON.parse(await engine.render(input, false, undefined));
    assert.equal(clean.Children[0].Type, "NodeCallout");
    assert.ok(JSON.stringify(clean.Children[0]).includes("工具结果😀\\\\ud83d"));
    const spin = await engine.render(input, true, undefined);
    assert.deepEqual(JSON.parse(rebec.syToSession(spin)).events, events);
  } finally { await engine.close(); }
});

test("排队取消保留进程，执行中取消回收进程并继续队列", async t => {
  const children = observeChildren(t);
  const engine = Rebec.open();
  try {
    const active = engine.inspect("单块", "markdown");
    const queuedAbort = new AbortController();
    const queued = assert.rejects(engine.inspect("丢弃", "markdown", queuedAbort.signal), /取消排队/);
    queuedAbort.abort(new Error("取消排队"));
    await queued;
    await active;
    assert.equal(children.length, 1);
    assert.equal(children[0].closed, false);

    const activeAbort = new AbortController();
    const interrupted = assert.rejects(engine.inspect("丢弃", "markdown", activeAbort.signal), /取消执行/);
    const next = engine.inspect("一\n\n二", "markdown");
    activeAbort.abort(new Error("取消执行"));
    await interrupted;
    assert.equal(children[0].closed, true);
    assert.equal((await next).rootBlocks, 2);
    assert.equal(children.length, 2);
  } finally { await engine.close(); }
});

test("卸载结束在途和排队的请求，并关闭提交入口", async t => {
  const children = observeChildren(t);
  const engine = Rebec.open();
  const active = assert.rejects(engine.inspect("原生调用", "markdown"), /思源插件已卸载/);
  const queued = assert.rejects(engine.inspect("排队调用", "markdown"), /思源插件已卸载/);
  await engine.close();
  await Promise.all([active, queued]);
  assert.equal(children.length, 1);
  assert.equal(children[0].closed, true);
  await assert.rejects(engine.inspect("新调用", "markdown"), /思源插件已卸载/);
});

test("卸载让已派发的渲染进程正常退出", async t => {
  const children = observeChildren(t);
  const engine = Rebec.open();
  try {
    await engine.inspect("预热", "markdown");
    const rendering = assert.rejects(engine.render(parts, false, undefined), /思源插件已卸载/);
    await engine.close();
    await rendering;
    assert.deepEqual(children, [{ closed: true, signal: null }]);
  } finally { await engine.close(); }
});
