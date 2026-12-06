import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "releases");
const cli = process.env.npm_execpath;
if (!cli) throw new Error("请通过 pnpm run release:pack 运行");

const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const bundled = ["@leolee9086/rebec", "dsh-session-sy"];
await mkdir(output, { recursive: true });
const stage = await mkdtemp(join(output, ".pack-"));
try {
  for (const entry of manifest.files) {
    const target = join(stage, entry);
    await mkdir(join(target, ".."), { recursive: true });
    await cp(join(root, entry), target, { recursive: true });
  }
  // 发布包自带共享引擎，不要求宿主放行远端 tarball 子依赖。拷贝已安装的实体，不打包 pnpm 软链。
  for (const name of bundled) {
    const entry = join("node_modules", name);
    const target = join(stage, entry);
    await mkdir(join(target, ".."), { recursive: true });
    await cp(await realpath(join(root, entry)), target, { recursive: true });
  }
  const executableFiles = ["linux-x64", "darwin-arm64"].map(platform =>
    "./node_modules/@leolee9086/rebec/native/" + platform + "/rebec");
  await writeFile(join(stage, "package.json"), JSON.stringify({
    ...manifest, bundleDependencies: bundled,
    publishConfig: { ...manifest.publishConfig, executableFiles },
  }, null, 2) + "\n");
  const args = ["pack", "--config.node-linker=hoisted", "--pack-destination", output];
  const script = /\.[cm]?js$/i.test(cli);
  const result = spawnSync(script ? process.execPath : cli, script ? [cli, ...args] : args, {
    cwd: stage, stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  // 只清理本次构建独占的 mkdtemp 目录。
  await rm(stage, { recursive: true });
}
