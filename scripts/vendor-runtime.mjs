import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "vendor");
const rebec = dirname(require.resolve("@leolee9086/rebec"));
const adapter = dirname(require.resolve("dsh-session-sy"));
const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const [enginePkg, adapterPkg] = await Promise.all([manifest(rebec), manifest(adapter)]);
if (adapterPkg.peerDependencies[enginePkg.name] !== enginePkg.version) {
  throw new Error("会话适配器要求的 rebec 与已安装版本不一致");
}

const stage = await mkdtemp(join(root, ".tmp-vendor-"));
const copy = async (source, file) => {
  const target = join(stage, file);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
};
const removeDirectory = async path => {
  try { await rm(path, { recursive: true }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
};
try {
  // Git 安装不会执行发布打包脚本。只把插件用到的 Node 运行文件放进发行树。
  for (const file of ["index.cjs", "index.d.cts", "platform.cjs", "LICENSE",
    ...["win32-x64", "linux-x64", "darwin-arm64"].map(platform => join("native", platform, "rebec.node"))]) {
    await copy(join(rebec, file), join("rebec", file));
  }
  await mkdir(join(stage, "dsh-session-sy"));
  // 适配器的 peer 指向同一份引擎。相对导入在 Git 包与 tarball 中行为一致。
  for (const [input, output] of [["index.mjs", "index.mjs"], ["index.d.ts", "index.d.mts"]]) {
    const source = await readFile(join(adapter, input), "utf8");
    const bundled = source.replace('"@leolee9086/rebec"', '"../rebec/index.cjs"');
    if (bundled === source) throw new Error("会话适配器的 rebec 入口已变更：" + input);
    await writeFile(join(stage, "dsh-session-sy", output), bundled);
  }
  await removeDirectory(output);
  await rename(stage, output);
} finally {
  await removeDirectory(stage);
}
