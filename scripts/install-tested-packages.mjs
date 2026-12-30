// The install of the Windows and macOS jobs, which test packages/framework and packages/create-curb.js
// and nothing else: npm ci without the examples, then without the files those tests never open.
// About 32,000 files instead of 65,000. The cache holds what this leaves, and unpacking it file by
// file is most of a job's setup on Windows.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

const npm = (args) => spawnSync("npm", args, { stdio: "inherit", shell: process.platform === "win32" }).status === 0;
const ci = ["ci", "--workspace", "packages/framework", "--workspace", "packages/create-curb.js", "--include-workspace-root", "--prefer-offline", "--no-audit", "--no-fund"];
// A damaged npm cache fails npm ci instead of being refetched, so it goes and the install runs again.
if (!npm(ci) && !(npm(["cache", "clean", "--force"]) && npm(ci))) process.exit(1);

const remove = (path) => rmSync(path, { recursive: true, force: true });
// Browser-only and preview-UI packages that no Windows/macOS test imports (checked on Linux by
// check:browser, build:dist, and the preview/API tests). Removing them cuts thousands of files
// from the Windows/macOS node_modules cache, where unpacking dominates setup time.
for (const pkg of [
  "onnxruntime-web",
  "lucide-react",
  "@base-ui",
  "shiki",
  "@shikijs",
  "streamdown",
  "@xyflow",
  "shadcn",
  "tw-animate-css",
  "@dagrejs",
  "caniuse-lite",
  "esbuild-wasm",
  "@typescript",
]) {
  remove(join("node_modules", pkg));
}
// onnxruntime ships every platform's binaries.
const binaries = "node_modules/onnxruntime-node/bin";
for (const api of readdirSync(binaries)) {
  for (const platform of readdirSync(join(binaries, api))) {
    if (platform !== process.platform) remove(join(binaries, api, platform));
    else for (const arch of readdirSync(join(binaries, api, platform))) if (arch !== process.arch) remove(join(binaries, api, platform, arch));
  }
}
// TypeScript localized diagnostic message folders are never needed in CI.
const tsLib = "node_modules/typescript/lib";
for (const entry of readdirSync(tsLib, { withFileTypes: true })) {
  if (entry.isDirectory()) remove(join(tsLib, entry.name));
}
// On Windows/macOS, only @types/node and typescript's own lib.*.d.ts are read by typecheck tests
// (full project and doc typechecks run on Linux). Drop all other declaration, map, and markdown files.
const KEEP_DTS = /^node_modules[/\\](?:@types[/\\]node|typescript)[/\\]/;
// Neither is a package's own TypeScript under its src/: Node runs the JavaScript it ships.
const SOURCE = /[/\\]src[/\\].*(?<!\.d)\.[cm]?tsx?$/;
// Walked by hand: a recursive readdir follows the workspace links (node_modules/curb is
// packages/framework) and would delete the checkout's own files.
function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}
let pruned = 0;
for (const full of files("node_modules")) {
  const name = basename(full);
  if (
    SOURCE.test(full) ||
    name.endsWith(".map") ||
    name.endsWith(".md") ||
    name.endsWith(".mdx") ||
    name.endsWith(".markdown") ||
    ((name.endsWith(".d.ts") || name.endsWith(".d.mts") || name.endsWith(".d.cts")) && !KEEP_DTS.test(full))
  ) {
    remove(full);
    pruned++;
  }
}
console.log(`removed ${pruned} maps/docs/declarations/TypeScript sources, preview-only packages, and other platforms' onnxruntime`);
