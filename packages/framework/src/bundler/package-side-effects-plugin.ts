import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { OnResolveArgs, OnResolveResult, Plugin } from "esbuild";

const RESOLVING = "curb:package-side-effects";
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const NODE_MODULES_SEG = `${sep}node_modules${sep}`;
const NODE_MODULES_END = `${sep}node_modules`;
const DIRECT_FILE_EXT = /\.(?:[cm]?js|json)$/;
const DEFAULT_RESOLVE_EXTS = [".tsx", ".ts", ".jsx", ".js", ".css", ".json"];
const RELATIVE_OR_ABSOLUTE = /^(?:\.|\/|[A-Za-z]:[\\/])/;

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

/**
 * Bundles every package file as if it had side effects, whatever its `sideEffects` field says.
 *
 * esbuild (0.28.2 at least) can emit a bundle that crashes on load when a package declares
 * `sideEffects: false`. A module reached through `import()` or `require()` is wrapped in a lazy
 * initializer, and so is everything it imports. When a package's re-export-only file (an
 * `index.js` holding nothing but `export * from "./external.js"`) sits between a plain ESM
 * import and such a wrapped module, esbuild drops that file as side-effect free, and with it the
 * call that runs the initializer. The importer then reads the wrapped module's exports before
 * they exist: `TypeError: ZodMiniLiteral is not a constructor` at the first line of `ai` that
 * builds a zod mini schema, once `ai` imported `zod/v4/mini` and the MCP SDK reached
 * `zod/v4-mini` through a lazy module.
 *
 * Resolving imports into `sideEffects !== true` packages with `sideEffects: true` keeps those
 * files and their initializer calls. Unused exports are still removed, and `/* @__PURE__ *\/`
 * calls still are, so the bundle grows modestly rather than by everything the annotations let go.
 * An import esbuild cannot resolve, or one left external, is handed back untouched, so its error
 * or warning is esbuild's own.
 *
 * Bare, relative, and absolute imports MUST agree on `sideEffects` for every resolved file:
 * esbuild resolves and parses modules concurrently and caches the `sideEffects` flag of whichever
 * resolution arrives first. Intercepting only bare imports caused a race whenever a file inside a
 * `sideEffects: false` package (such as `zod/v4/core/index.js`) was reached via both a bare
 * subpath import (`sideEffects: true`) and an internal relative import (`sideEffects: false`),
 * producing two different bundles and `treeDigest`s from identical inputs.
 */
export function packageSideEffectsPlugin(externals: readonly string[] = []): Plugin {
  const externalSet = new Set(externals);
  const isExternal = (specifier: string): boolean => {
    if (NODE_BUILTINS.has(specifier) || externalSet.has(specifier)) return true;
    for (const ext of externals) {
      if (specifier.startsWith(`${ext}/`)) return true;
    }
    return false;
  };
  return {
    name: RESOLVING,
    setup(build) {
      const canFastResolve =
        (build.initialOptions.platform === undefined || build.initialOptions.platform === "node") &&
        !build.initialOptions.preserveSymlinks;
      const resolveExts = build.initialOptions.resolveExtensions ?? DEFAULT_RESOLVE_EXTS;

      const dirHasNodeModules = new Map<string, boolean>();
      const pkgHasSideEffects = new Map<string, boolean>();
      const pkgTreeHasSideEffects = new Map<string, boolean>();
      const dirNearestSideEffects = new Map<string, boolean>();
      const pkgDirCache = new Map<string, string | null>();
      // 0 = missing/other, 1 = file, 2 = directory
      const statKindCache = new Map<string, 0 | 1 | 2>();
      const realPathCache = new Map<string, string>();
      const resolvedPending = new Map<string, Promise<OnResolveResult | undefined>>();
      const resolvedSync = new Map<string, OnResolveResult | null>();

      const statKind = (target: string): 0 | 1 | 2 => {
        let hit = statKindCache.get(target);
        if (hit === undefined) {
          try {
            const info = statSync(target);
            hit = info.isFile() ? 1 : info.isDirectory() ? 2 : 0;
          } catch {
            hit = 0;
          }
          statKindCache.set(target, hit);
        }
        return hit;
      };

      const realOf = (target: string): string => {
        let hit = realPathCache.get(target);
        if (hit === undefined) {
          hit = realpathSync(target);
          realPathCache.set(target, hit);
        }
        return hit;
      };

      const hasNodeModules = (dir: string): boolean => {
        let hit = dirHasNodeModules.get(dir);
        if (hit === undefined) {
          hit = existsSync(join(dir, "node_modules"));
          dirHasNodeModules.set(dir, hit);
        }
        return hit;
      };

      const declaresSideEffects = (pkgJsonPath: string): boolean => {
        let hit = pkgHasSideEffects.get(pkgJsonPath);
        if (hit === undefined) {
          try {
            const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { sideEffects?: unknown };
            hit = parsed.sideEffects !== undefined && parsed.sideEffects !== true;
          } catch {
            hit = true;
          }
          pkgHasSideEffects.set(pkgJsonPath, hit);
        }
        return hit;
      };

      // Matches esbuild's lookup: walk up to the nearest package.json and check its sideEffects field.
      const nearestPkgDeclaresSideEffects = (dir: string): boolean => {
        let hit = dirNearestSideEffects.get(dir);
        if (hit !== undefined) return hit;
        const pj = join(dir, "package.json");
        if (statKind(pj) === 1) {
          hit = declaresSideEffects(pj);
        } else {
          const parent = dirname(dir);
          hit = parent === dir ? false : nearestPkgDeclaresSideEffects(parent);
        }
        dirNearestSideEffects.set(dir, hit);
        return hit;
      };

      // Whether `pkgDir` or any nested package.json under it (excluding node_modules) declares a
      // non-true `sideEffects` field (e.g. `diff/libesm/package.json` has `sideEffects: false`
      // while `diff/package.json` omits the field).
      const hasAnySideEffectsManifest = (pkgDir: string): boolean => {
        let hit = pkgTreeHasSideEffects.get(pkgDir);
        if (hit !== undefined) return hit;
        if (declaresSideEffects(join(pkgDir, "package.json"))) {
          pkgTreeHasSideEffects.set(pkgDir, true);
          return true;
        }
        const scan = (dir: string): boolean => {
          let entries;
          try {
            entries = readdirSync(dir, { withFileTypes: true });
          } catch {
            return true;
          }
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
            const child = join(dir, entry.name);
            const pj = join(child, "package.json");
            if (statKind(pj) === 1 && declaresSideEffects(pj)) return true;
            if (scan(child)) return true;
          }
          return false;
        };
        hit = scan(pkgDir);
        pkgTreeHasSideEffects.set(pkgDir, hit);
        return hit;
      };

      // Memoize every ancestor (dir, name) visited along the walk so deeply nested files
      // under node_modules hit the cache in O(1) instead of re-walking to the filesystem root.
      const resolveNodeModulesPkgDir = (name: string, fromDir: string): string | null => {
        const key = `${fromDir}\0${name}`;
        const cached = pkgDirCache.get(key);
        if (cached !== undefined) return cached;
        if (hasNodeModules(fromDir)) {
          const candidate = join(fromDir, "node_modules", name);
          if (statKind(join(candidate, "package.json")) === 1) {
            pkgDirCache.set(key, candidate);
            return candidate;
          }
        }
        const parent = dirname(fromDir);
        const found = parent === fromDir ? null : resolveNodeModulesPkgDir(name, parent);
        pkgDirCache.set(key, found);
        return found;
      };

      const resolveFastFile = (target: string, specifier: string): string | null => {
        if (DIRECT_FILE_EXT.test(specifier)) {
          return statKind(target) === 1 ? realOf(target) : null;
        }
        const kind = statKind(target);
        if (kind === 1) return realOf(target);
        for (const ext of resolveExts) {
          const withExt = target + ext;
          if (statKind(withExt) === 1) return realOf(withExt);
        }
        if (kind === 2 && statKind(join(target, "package.json")) === 0) {
          for (const ext of resolveExts) {
            const indexFile = join(target, `index${ext}`);
            if (statKind(indexFile) === 1) return realOf(indexFile);
          }
        }
        return null;
      };

      const resolveThroughEsbuild = (
        args: OnResolveArgs,
        cacheKey: string | null,
      ): OnResolveResult | undefined | Promise<OnResolveResult | undefined> => {
        if (cacheKey !== null) {
          const syncHit = resolvedSync.get(cacheKey);
          if (syncHit !== undefined) return syncHit ? { ...syncHit } : undefined;
          const pending = resolvedPending.get(cacheKey);
          if (pending) return pending.then((res) => (res ? { ...res } : undefined));
        }

        const promise = build
          .resolve(args.path, {
            kind: args.kind,
            importer: args.importer,
            resolveDir: args.resolveDir,
            namespace: args.namespace,
            with: args.with,
            pluginData: RESOLVING,
          })
          .then((resolved) => {
            // Return undefined when the resolved file's nearest package.json does not restrict
            // sideEffects, so esbuild resolves it natively and preserves its package.json
            // `type: "module"` / Node ESM interop semantics.
            const out: OnResolveResult | undefined =
              resolved.errors.length > 0 ||
              resolved.external ||
              (resolved.namespace === "file" && !nearestPkgDeclaresSideEffects(dirname(resolved.path)))
                ? undefined
                : {
                    path: resolved.path,
                    namespace: resolved.namespace,
                    suffix: resolved.suffix,
                    pluginData: resolved.pluginData,
                    sideEffects: true,
                  };
            if (cacheKey !== null) {
              resolvedSync.set(cacheKey, out ?? null);
              resolvedPending.delete(cacheKey);
            }
            return out;
          });
        if (cacheKey !== null) resolvedPending.set(cacheKey, promise);
        return promise.then((res) => (res ? { ...res } : undefined));
      };

      // 1. Bare and `#subpath` imports.
      build.onResolve({ filter: /^[^./\\]/ }, (args) => {
        if (args.pluginData === RESOLVING) return undefined;
        if (isAbsolute(args.path)) return undefined;
        if (isExternal(args.path)) return undefined;

        let pkgDir: string | null = null;
        if (args.resolveDir && !args.path.startsWith("#") && !args.path.startsWith("@/")) {
          pkgDir = resolveNodeModulesPkgDir(packageNameOf(args.path), args.resolveDir);
          if (pkgDir && !hasAnySideEffectsManifest(pkgDir)) return undefined;
        }

        const hasWith = args.with && Object.keys(args.with).length > 0;
        // Importers inside node_modules never use project tsconfig `paths` aliases, so two files
        // that resolve the bare package to the same `pkgDir` resolve any subpath identically.
        const inNodeModules =
          args.resolveDir.includes(NODE_MODULES_SEG) || args.resolveDir.endsWith(NODE_MODULES_END);
        const scopeKey = canFastResolve && pkgDir && inNodeModules ? `pkg:${pkgDir}` : args.resolveDir;
        const cacheKey =
          args.resolveDir && !hasWith
            ? `${args.kind}\0${args.namespace}\0${scopeKey}\0${args.path}`
            : null;
        return resolveThroughEsbuild(args, cacheKey);
      });

      // 2. Relative and absolute imports into packages that declare non-true `sideEffects`.
      build.onResolve({ filter: RELATIVE_OR_ABSOLUTE }, (args) => {
        if (args.pluginData === RESOLVING) return undefined;
        if (args.namespace !== "file" && args.namespace !== "") return undefined;

        const cleanPath = args.path.split(/[?#]/, 1)[0]!;
        const target = isAbsolute(cleanPath)
          ? cleanPath
          : args.resolveDir
            ? resolve(args.resolveDir, cleanPath)
            : "";
        if (!target) return undefined;

        const targetKind = statKind(target);
        const targetHasManifest = targetKind === 2 && statKind(join(target, "package.json")) === 1;
        const hasWith = args.with && Object.keys(args.with).length > 0;

        // If `target` is a directory with its own package.json, let esbuild resolve its
        // main/module/exports entry (which may point into a subdirectory with its own manifest).
        if (!targetHasManifest) {
          const checkDir = targetKind === 2 ? target : dirname(target);
          if (!nearestPkgDeclaresSideEffects(checkDir)) return undefined;

          if (canFastResolve && !hasWith && cleanPath === args.path) {
            const real = resolveFastFile(target, args.path);
            if (real !== null) {
              return nearestPkgDeclaresSideEffects(dirname(real))
                ? { path: real, namespace: "file", sideEffects: true }
                : undefined;
            }
          }
        } else if (!hasAnySideEffectsManifest(target)) {
          return undefined;
        }

        const cacheKey =
          args.resolveDir && !hasWith
            ? `${args.kind}\0${args.namespace}\0${args.resolveDir}\0${args.path}`
            : null;
        return resolveThroughEsbuild(args, cacheKey);
      });
    },
  };
}
