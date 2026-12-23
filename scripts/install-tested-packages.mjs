// The install of the Windows and macOS jobs, which test packages/framework and packages/create-curb.js
// and nothing else: npm ci without the examples, then without the files those tests never open.
// About 35,000 files instead of 65,000. The cache holds what this leaves, and unpacking it file by
// file is most of a job's setup on Windows.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const npm = (args) => spawnSync("npm", args, { stdio: "inherit", shell: process.platform === "win32" }).status === 0;
const ci = ["ci", "--workspace", "packages/framework", "--workspace", "packages/create-curb.js", "--include-workspace-root", "--prefer-offline", "--no-audit", "--no-fund"];
// A damaged npm cache fails npm ci instead of being refetched, so it goes and the install runs again.
if (!npm(ci) && !(npm(["cache", "clean", "--force"]) && npm(ci))) process.exit(1);

const remove = (path) => rmSync(path, { recursive: true, force: true });
// Only the static browser build bundles it, which CI checks on Linux.
remove("node_modules/onnxruntime-web");
// onnxruntime ships every platform's binaries.
const binaries = "node_modules/onnxruntime-node/bin";
for (const api of readdirSync(binaries)) {
  for (const platform of readdirSync(join(binaries, api))) {
    if (platform !== process.platform) remove(join(binaries, api, platform));
    else for (const arch of readdirSync(join(binaries, api, platform))) if (arch !== process.arch) remove(join(binaries, api, platform, arch));
  }
}
let maps = 0;
for (const entry of readdirSync("node_modules", { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".map")) {
    remove(join(entry.parentPath, entry.name));
    maps++;
  }
}
console.log(`removed ${maps} source maps, onnxruntime-web and the other platforms' onnxruntime`);
