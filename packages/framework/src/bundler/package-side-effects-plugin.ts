import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, sep } from "node:path";
import type { OnResolveResult, Plugin } from "esbuild";

const RESOLVING = "curb:package-side-effects";
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const NODE_MODULES_SEG = `${sep}node_modules${sep}`;
const NODE_MODULES_END = `${sep}node_modules`;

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
 * Resolving bare imports with `sideEffects: true` keeps those files and their initializer calls.
 * Unused exports are still removed, and `/* @__PURE__ *\/` calls still are, so the bundle grows
 * by a few kilobytes rather than by everything the annotations let go. An import esbuild cannot
 * resolve, or one left external, is handed back untouched, so its error or warning is esbuild's
 * own.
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
      const dirHasNodeModules = new Map<string, boolean>();
      const pkgHasSideEffects = new Map<string, boolean>();
      const pkgDirCache = new Map<string, string | null>();
      const resolvedPending = new Map<string, Promise<OnResolveResult | undefined>>();
      const resolvedSync = new Map<string, OnResolveResult | null>();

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

      // Memoize every ancestor (dir, name) visited along the walk so deeply nested files
      // under node_modules hit the cache in O(1) instead of re-walking to the filesystem root.
      const resolveNodeModulesPkgDir = (name: string, fromDir: string): string | null => {
        const key = `${fromDir}\0${name}`;
        const cached = pkgDirCache.get(key);
        if (cached !== undefined) return cached;
        if (hasNodeModules(fromDir)) {
          const candidate = join(fromDir, "node_modules", name);
          if (existsSync(join(candidate, "package.json"))) {
            pkgDirCache.set(key, candidate);
            return candidate;
          }
        }
        const parent = dirname(fromDir);
        const found = parent === fromDir ? null : resolveNodeModulesPkgDir(name, parent);
        pkgDirCache.set(key, found);
        return found;
      };

      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.pluginData === RESOLVING) return undefined;
        if (isExternal(args.path)) return undefined;

        let pkgDir: string | null = null;
        if (args.resolveDir && !args.path.startsWith("#") && !args.path.startsWith("@/")) {
          pkgDir = resolveNodeModulesPkgDir(packageNameOf(args.path), args.resolveDir);
          if (pkgDir && !declaresSideEffects(join(pkgDir, "package.json"))) return undefined;
        }

        const hasWith = args.with && Object.keys(args.with).length > 0;
        // Importers inside node_modules never use project tsconfig `paths` aliases, so two files
        // that resolve the bare package to the same `pkgDir` resolve any subpath identically.
        const inNodeModules =
          args.resolveDir.includes(NODE_MODULES_SEG) || args.resolveDir.endsWith(NODE_MODULES_END);
        const scopeKey = pkgDir && inNodeModules ? `pkg:${pkgDir}` : args.resolveDir;
        const cacheKey =
          args.resolveDir && !hasWith
            ? `${args.kind}\0${args.namespace}\0${scopeKey}\0${args.path}`
            : null;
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
            const out: OnResolveResult | undefined =
              resolved.errors.length > 0 || resolved.external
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
      });
    },
  };
}
