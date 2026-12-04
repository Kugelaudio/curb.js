/**
 * vitest global setup: the framework's declarations, built once, for the test projects to read.
 *
 * In a checkout, a project resolves "curb" to the framework's TypeScript source, so every type check
 * of a test project (each `curb check`, in-process or spawned) reads hundreds of source files. A
 * published project reads `dist/types/` instead. This builds those declarations once per change of
 * the source (`tsc -p tsconfig.dist.json`, as `scripts/build-dist.ts` does) into a temporary
 * directory, next to a `node_modules` that is the workspace's own except for `curb`: a package whose
 * "types" condition points at the declarations and whose code is still the source. Test projects
 * (`./test-project.ts`) link to it; `{ framework: "source" }` keeps the checkout's resolution.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const repoModules = fileURLToPath(new URL("../../../../node_modules", import.meta.url));

/** Where the test projects find their node_modules. */
export const NODE_MODULES_ENV = "CURB_TEST_NODE_MODULES";

/** The files the declarations come from: every non-test source file and the configs that build them. */
function sourceHash(): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "test-fixtures") walk(path);
      } else if (/\.(ts|tsx|json)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        hash.update(path.slice(packageDir.length)).update("\0").update(readFileSync(path)).update("\0");
      }
    }
  };
  walk(join(packageDir, "src"));
  for (const file of ["tsconfig.json", "tsconfig.dist.json", "package.json"]) hash.update(readFileSync(join(packageDir, file)));
  return hash.digest("hex").slice(0, 16);
}

/** The "curb" package of the fixture: the published "types" condition, the source as code. */
function curbPackage(): Record<string, unknown> {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    exports: Record<string, string>;
  };
  const exports: Record<string, unknown> = {};
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    exports[subpath] = target.startsWith("./src/")
      ? { types: target.replace(/^\.\/src\//, "./types/").replace(/\.tsx?$/, ".d.ts"), default: target }
      : target;
  }
  return { name: "curb", version: manifest.version, type: "module", exports };
}

function build(dir: string) {
  const modules = join(dir, "node_modules");
  const curb = join(modules, "curb");
  mkdirSync(curb, { recursive: true });
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", join(packageDir, "tsconfig.dist.json"), "--outDir", join(curb, "types")], {
    stdio: "inherit",
  });
  writeFileSync(join(curb, "package.json"), `${JSON.stringify(curbPackage(), null, 2)}\n`);
  symlinkSync(join(packageDir, "src"), join(curb, "src"), "dir");
  for (const entry of readdirSync(repoModules)) {
    if (entry === "curb" || entry === ".bin" || entry.startsWith(".")) continue;
    symlinkSync(join(repoModules, entry), join(modules, entry), "dir");
  }
}

export default function setup() {
  const dir = join(tmpdir(), `curb-declarations-${sourceHash()}`);
  if (!existsSync(join(dir, "ready"))) {
    const building = `${dir}.${process.pid}`;
    rmSync(building, { recursive: true, force: true });
    build(building);
    writeFileSync(join(building, "ready"), "");
    try {
      renameSync(building, dir);
    } catch {
      // Another run built the same declarations first.
      rmSync(building, { recursive: true, force: true });
    }
  }
  process.env[NODE_MODULES_ENV] = join(dir, "node_modules");
}
