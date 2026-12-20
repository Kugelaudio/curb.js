import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as nodeModule from "node:module";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MANIFEST_FILENAME, collectBundleFiles, treeDigest } from "./bundle-digest.js";
import { runCurbBuild } from "./index.js";
import { generateAgentModulesCode } from "./agent-modules.js";
import { writeBundleAssets } from "./assets.js";
import { generateContextRegistryCode, projectContextFiles } from "./context-registry.js";
import { dispatcherSnapshotImport } from "./generated-entries.js";
import {
  AGENT,
  DECLARED,
  MCP_SERVERS,
  buildInputs,
  byBytes,
  createLayeredProject,
  declaredIn,
  emitLayers,
  emitManifestPath,
  emitted,
  frameworkRoot,
  isApp,
  layout,
  listFiles,
  manifest,
  outRoot,
  projectRoot,
  runCliAsync,
  sha256,
  toPosix,
  writeTree,
  type Manifest,
} from "./layered-build.fixture.js";

/**
 * Layered `curb build`, end to end over a real project: both the `--emit-layers` side and the
 * `--dependency-layer` hit/escape side share ONE `--emit-layers` build so the full trace + copy +
 * esbuild runs once instead of twice across two files.
 */

const spy = vi.hoisted(() => ({ recording: false, reads: [] as string[] }));

// Records every async readFile during emitLayers(), to prove the copy stage stopped re-reading traced files.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const original = actual.readFile as (...args: unknown[]) => Promise<unknown>;
  const readFile = ((...args: unknown[]) => {
    if (spy.recording) spy.reads.push(String(args[0]));
    return original(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

/**
 * A module-resolution hook that appends every `@vercel/nft` resolution to $CURB_NFT_PROBE.
 * A real process and a real loader, so "never loads the tracer" does not depend on how a
 * test runner caches mocked modules.
 */
const NFT_PROBE_HOOKS = `import { appendFileSync } from "node:fs";
export async function resolve(specifier, context, next) {
  if (specifier === "@vercel/nft" || specifier.startsWith("@vercel/nft/")) {
    appendFileSync(process.env.CURB_NFT_PROBE, specifier + "\\n");
  }
  return next(specifier, context);
}
`;
const NFT_PROBE_REGISTER = `import { register } from "node:module";
register(new URL("./hooks.mjs", import.meta.url));
`;

/** Whether this Node can stand in for a package a dependency layer lacks (22.15 and later). */
const hasStandIns = "registerHooks" in nodeModule;

/** The one JSON line an escape prints on stderr. */
const escapeLines = (stderr: string): unknown[] =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);

function runNodeAsync(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", rejectPromise);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

/** Hardlink when on the same filesystem, falling back to realpath + hardlink or cpSync otherwise. */
function linkOrCopy(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch {
    try {
      linkSync(realpathSync(source), target);
    } catch {
      cpSync(source, target, { dereference: true });
    }
  }
}

/** Fast directory copy that hardlinks files under node_modules and copies source files normally. */
function clonePrunedProject(sourceRoot: string, targetRoot: string, keepNodeModules?: Set<string>): void {
  const dirs = new Set<string>();
  const ensureDir = (dir: string) => {
    if (dirs.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    dirs.add(dir);
  };
  for (const file of listFiles(sourceRoot)) {
    const rel = relative(sourceRoot, file);
    const first = rel.split(sep)[0];
    if (first === ".curb") continue;
    if (first === "node_modules" && keepNodeModules && !keepNodeModules.has(toPosix(rel))) continue;
    const dst = join(targetRoot, rel);
    ensureDir(dirname(dst));
    if (first === "node_modules") linkOrCopy(file, dst);
    else cpSync(file, dst, { dereference: true });
  }
}

/** Apply an edit to `root`, returning the function that undoes it. */
const edit = (root: string, path: string, next: (current: string) => string): (() => void) => {
  const absolute = join(root, path);
  const before = existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, next(before ?? ""));
  return () => (before === undefined ? rmSync(absolute) : writeFileSync(absolute, before));
};

let emitReads: string[];
let managedRunnerOutput: Promise<string>;
let descriptorPath: string;
let materializedPromise: Promise<void>;
let cliEscapePromise: Promise<void>;
let reproHitPromise: Promise<void>;
const execFileAsync = promisify(execFile);

/** Native recursive delete avoids walking tens of thousands of hardlinked node_modules entries
 * through Node's 4-thread libuv pool (~0.2 s vs ~9 s); falls back to `fs/promises.rm` elsewhere. */
async function fastRm(target: string): Promise<void> {
  if (!existsSync(target)) return;
  try {
    if (process.platform === "win32") {
      await execFileAsync("cmd.exe", ["/d", "/s", "/c", "rmdir", "/s", "/q", target]);
    } else {
      await execFileAsync("rm", ["-rf", target]);
    }
    return;
  } catch {
    // Fall back to Node's recursive rm below.
  }
  await rm(target, { recursive: true, force: true });
}

const deferredRemovals: Promise<void>[] = [];
const removeInBackground = (dir: string): void => {
  deferredRemovals.push(fastRm(dir).catch(() => {}));
};

async function runManagedVoiceRunner(): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    SystemRoot: process.env.SystemRoot,
    APPDATA: process.env.APPDATA,
    CURB_MANAGEMENT_ADDR: "127.0.0.1:0",
    CURB_MANAGEMENT_TOKEN: "layered-build-test-token",
    // A runner refuses to start without the key its agent's LLM needs. Warming never
    // calls the model, so a placeholder is enough here.
    KUGELAUDIO_API_KEY: "placeholder-for-warmup",
    // The placeholder is no key a provider accepts, and the test stays offline.
    CURB_STARTUP_CHECK: "off",
  };
  const child = spawn(process.execPath, [join(emitted.outDir, manifest().entrypoint)], {
    cwd: emitted.outDir,
    env,
  });
  let output = "";
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timeout = setTimeout(
        () => rejectReady(new Error(`managed runner did not become ready:\n${output}`)),
        30_000,
      );
      const collect = (chunk: Buffer): void => {
        output += chunk.toString();
        if (!output.includes('curb-hosted {"event":"ready"')) return;
        clearTimeout(timeout);
        resolveReady();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", (error) => {
        clearTimeout(timeout);
        rejectReady(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        rejectReady(new Error(`managed runner exited ${code ?? signal} before ready:\n${output}`));
      });
    });
    return output;
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      await exited;
      clearTimeout(forceKill);
    }
  }
}

async function runMaterializedBuild(): Promise<void> {
  const { traceBase } = layout();
  const inputs = buildInputs().inputs;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "curb-inputs-")));
  const mirror = (absolute: string) => join(root, relative(traceBase, absolute));
  const materializedProject = mirror(projectRoot);
  const createdDirs = new Set<string>();
  const ensureDir = (dir: string) => {
    if (createdDirs.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    createdDirs.add(dir);
  };
  try {
    for (const input of inputs) {
      const target = resolve(materializedProject, input);
      expect(target.startsWith(root + sep), input).toBe(true);
      ensureDir(dirname(target));
      linkOrCopy(resolve(projectRoot, input), target);
    }
    // The project's own source, which a builder has from the revision, not from the inputs.
    cpSync(projectRoot, materializedProject, {
      recursive: true,
      filter: (source) => {
        const first = relative(projectRoot, source).split(sep)[0];
        return first !== "node_modules" && first !== ".curb";
      },
    });
    // The trace base is the outermost directory that HAS a node_modules. In this workspace
    // that one holds nothing any build reads, so no input creates it; the empty directory
    // is layout, not content, and a hosted build (trace base = project) never needs it.
    if (existsSync(join(traceBase, "node_modules"))) mkdirSync(join(root, "node_modules"), { recursive: true });

    const recorded = new Set(inputs.map((input) => resolve(materializedProject, input)));
    const materializedFiles = listFiles(root);
    const unrecorded = materializedFiles.filter(
      (file) => file.split(sep).includes("node_modules") && !recorded.has(file),
    );
    expect(unrecorded).toEqual([]);
    // The natives the agent imports are externals, so no recorded input holds them: reading
    // the agent's declarations has to do without them, as a hosted cache hit does.
    const natives = materializedFiles.filter((file) =>
      /[\\/]node_modules[\\/](sharp|@livekit[\\/]rtc-ffi-bindings[^\\/]*)[\\/]/.test(file),
    );
    expect(natives).toEqual([]);

    const probe = join(outRoot, "probe");
    writeTree(probe, { "hooks.mjs": NFT_PROBE_HOOKS, "register.mjs": NFT_PROBE_REGISTER });
    const register = pathToFileURL(join(probe, "register.mjs")).href;
    const control = join(probe, "control.txt");
    const loads = join(probe, "hit.txt");
    const outDir = join(outRoot, "materialized-hit");
    if (!hasStandIns) {
      // On Node < 22.15 (no stand-ins), this CLI build escapes on `sharp`; pre-seed a sentinel file
      // so this one CLI run also verifies `--out` is left untouched on exit 75.
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "sentinel"), "left alone\n");
    }
    // Also mutate mcp.servers.json in the materialized project so one --dependency-layer CLI build
    // proves strict materialization, changed mcp.servers.json as app content (not a layer escape),
    // exact updated manifest/treeDigest with unchanged entryDigest, no @vercel/nft load, and clean timer exit.
    const changedMcp = '{"servers":[{"id":"changed","url":"https://example.invalid/mcp"}]}\n';
    writeFileSync(join(materializedProject, "mcp.servers.json"), changedMcp);
    const started = Date.now();

    // Run the @vercel/nft probe control alongside the materialized CLI build (with an active
    // timer on agent import).
    const [loaded, child] = await Promise.all([
      runNodeAsync(["--import", register, "-e", 'await import("@vercel/nft")'], {
        cwd: frameworkRoot,
        env: { ...process.env, CURB_NFT_PROBE: control },
      }),
      runCliAsync(["build", "--dependency-layer", descriptorPath, "--out", outDir], {
        cwd: materializedProject,
        bin: mirror(join(frameworkRoot, "bin", "curb.js")),
        nodeArgs: ["--import", register],
        env: { CURB_NFT_PROBE: loads, CURB_TEST_LEAVE_TIMER: "1" },
      }),
    ]);
    expect(loaded.status, loaded.stderr).toBe(0);
    expect(readFileSync(control, "utf8")).toContain("@vercel/nft");
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(existsSync(loads) ? readFileSync(loads, "utf8") : "").toBe("");

    if (!hasStandIns) {
      // Nothing stands in for the natives, so this is the escape, and the build the builder
      // falls back to is the full one beforeAll ran, which holds the declarations.
      expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(75);
      const lines = child.stderr.split("\n").filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      expect(escapeLines(child.stderr)).toEqual([{ code: "layer_escape", reason: "unresolved_import", path: "sharp" }]);
      expect(readdirSync(outDir)).toEqual(["sentinel"]);
      expect(declaredIn(emitManifestPath())).toEqual(DECLARED);
      return;
    }
    // 0, not 75: the declarations were read without a fallback to a full install.
    // (Stand-in link-error escapes are covered by declarations.test.ts + the CLI exit-75 test below.)
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    const written = listFiles(outDir).map((file) => toPosix(relative(outDir, file)));
    expect(written).toContain(MANIFEST_FILENAME);
    expect(written).toContain(layout().mcpServers);
    expect(written.filter((path) => !isApp(path))).toEqual([]);

    const expected = JSON.parse(readFileSync(emitManifestPath(), "utf8")) as Manifest;
    const mcpEntry = expected.files.find((file) => file.path === layout().mcpServers);
    expect(mcpEntry).toBeDefined();
    mcpEntry!.digest = sha256(Buffer.from(changedMcp));
    mcpEntry!.size = Buffer.byteLength(changedMcp);
    expected.treeDigest = treeDigest(expected.files);

    const built = readFileSync(join(outDir, MANIFEST_FILENAME), "utf8");
    expect(built).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(declaredIn(emitManifestPath())).toEqual(DECLARED);
    expect(declaredIn(join(outDir, MANIFEST_FILENAME))).toEqual(DECLARED);
    expect((JSON.parse(built) as Manifest).entryDigest).toBe(manifest().entryDigest);
  } finally {
    removeInBackground(root);
  }
}

beforeAll(async () => {
  createLayeredProject();
  spy.reads.length = 0;
  spy.recording = true;
  await emitLayers();
  spy.recording = false;
  emitReads = [...spy.reads];

  const descriptor = {
    format: 1,
    files: manifest().files.filter((file) => !isApp(file.path)),
    externals: manifest().externals,
    buildInputs: buildInputs(),
  };
  descriptorPath = join(outRoot, "descriptor.json");
  writeFileSync(descriptorPath, JSON.stringify(descriptor));

  // The materialized build and CLI escape check copy their fixtures synchronously
  // before pruning projectRoot's node_modules.
  const keep = new Set(descriptor.buildInputs.inputs);
  materializedPromise = runMaterializedBuild();
  materializedPromise.catch(() => {});
  // On Node < 22.15 (`!hasStandIns`), `runMaterializedBuild()` already exercises the full CLI
  // exit-75 escape path (including single-line JSON stderr and leaving `sentinel` in `--out`
  // untouched), so only Node >= 22.15 (where the materialized build succeeds) needs a second CLI
  // escape build.
  cliEscapePromise = hasStandIns
    ? (async () => {
        const escapeProject = mkdtempSync(join(frameworkRoot, "src", "test-fixtures", "layer-escape-"));
        clonePrunedProject(projectRoot, escapeProject, keep);
        edit(escapeProject, AGENT, (text) => `import "layer-unused";\n${text}`);
        const outDir = join(outRoot, "cli-out");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "sentinel"), "left alone\n");
        try {
          const child = await runCliAsync(["build", "--dependency-layer", descriptorPath, "--out", outDir], {
            cwd: escapeProject,
          });
          expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(75);
          const lines = child.stderr.split("\n").filter((line) => line.length > 0);
          expect(lines).toHaveLength(1);
          expect(JSON.parse(lines[0])).toEqual({
            code: "layer_escape",
            reason: "unresolved_import",
            path: "layer-unused",
          });
          expect(readdirSync(outDir)).toEqual(["sentinel"]);
        } finally {
          removeInBackground(escapeProject);
        }
      })()
    : materializedPromise;
  cliEscapePromise.catch(() => {});

  // Prune projectRoot's node_modules to the recorded build inputs so the pruned-tree check runs cleanly.
  for (const file of listFiles(join(projectRoot, "node_modules"))) {
    if (!keep.has(toPosix(relative(projectRoot, file)))) rmSync(file);
  }
  // Run both reproducibility builds concurrently right after pruning so they overlap with the
  // managed voice runner warmup and the CLI tests instead of waiting for describe #1 to finish.
  reproHitPromise = (async () => {
    const outA = join(outRoot, "repro-hit-a");
    const outB = join(outRoot, "repro-hit-b");
    const [buildA, buildB] = await Promise.all([
      runCurbBuild({ projectRoot, outDir: outA, dependencyLayer: descriptorPath }),
      runCurbBuild({ projectRoot, outDir: outB, dependencyLayer: descriptorPath }),
    ]);
    expect(buildA.treeDigest).toBe(buildB.treeDigest);
    expect(buildA.treeDigest).toBe(emitted.treeDigest);
    expect(readFileSync(join(outA, MANIFEST_FILENAME), "utf8")).toBe(
      readFileSync(join(outB, MANIFEST_FILENAME), "utf8"),
    );
    expect(readFileSync(buildA.entry).equals(readFileSync(buildB.entry))).toBe(true);
  })();
  reproHitPromise.catch(() => {});
  // Start the deadline after the synchronous fixture copies and pruning so the
  // parent's event loop is free to receive the child process's readiness output.
  managedRunnerOutput = runManagedVoiceRunner().then((out) => {
    // Nothing else reads emitted.outDir/node_modules after warmup; start cleanup early.
    removeInBackground(join(emitted.outDir, "node_modules"));
    return out;
  });
  managedRunnerOutput.catch(() => {});
}, 600_000);

afterAll(async () => {
  await Promise.allSettled([managedRunnerOutput, materializedPromise, cliEscapePromise, reproHitPromise]);
  // Finish child-directory removals inside outRoot before removing outRoot itself so two `rm -rf`
  // processes do not race over the same directory tree.
  await Promise.allSettled(deferredRemovals);
  await Promise.allSettled([fastRm(projectRoot), fastRm(outRoot)]);
}, 60_000);

describe("curb build --emit-layers", () => {
  it("reproduces identical registries, assets, and treeDigest across two separate output directories", async () => {
    expect(emitted.treeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(emitted.tracedFiles).toBeGreaterThan(0);
    expect(emitted.tracedBytes).toBeGreaterThan(0);

    // Determinism across two separate output directories: registries, assets, and treeDigest
    // must not depend on the output path or wall-clock time.
    const regA = generateAgentModulesCode(projectRoot);
    const regB = generateAgentModulesCode(projectRoot);
    expect(regA).toBe(regB);
    const ctxA = generateContextRegistryCode(projectRoot, join(frameworkRoot, "src", "hosted-runtime.ts"));
    const ctxB = generateContextRegistryCode(projectRoot, join(frameworkRoot, "src", "hosted-runtime.ts"));
    expect(ctxA).toBe(ctxB);

    const dirA = join(outRoot, "det-a");
    const dirB = join(outRoot, "det-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const [assetsA, assetsB] = await Promise.all([
      writeBundleAssets({ projectRoot, outDir: dirA, registryCode: regA }),
      writeBundleAssets({ projectRoot, outDir: dirB, registryCode: regB }),
    ]);
    expect(assetsA).toEqual(assetsB);
    const [filesA, filesB] = await Promise.all([collectBundleFiles(dirA), collectBundleFiles(dirB)]);
    expect(filesA).toEqual(filesB);
    expect(treeDigest(filesA)).toBe(treeDigest(filesB));
  });

  it("enforces content-addressed manifest, asset, banner, and no-host-path invariants on the emitted artifact", () => {
    const m = JSON.parse(readFileSync(emitManifestPath(), "utf8")) as Manifest & {
      assets: Array<{ path: string; kind: string }>;
      hooks: string[];
    };
    expect(m.treeDigest).toBe(emitted.treeDigest);
    expect(m.files.length).toBe(emitted.manifestFiles);
    expect(m.files.some((f) => f.path === MANIFEST_FILENAME)).toBe(false);
    expect(m.files.some((f) => f.path === m.entrypoint)).toBe(true);
    for (const entry of m.files) {
      expect(entry.path).not.toMatch(/^[./]|\\|^\/|\/$/);
      expect(entry.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(entry.size).toBeGreaterThanOrEqual(0);
    }
    expect([...m.files].map((f) => f.path).sort()).toEqual(m.files.map((f) => f.path));

    // Context markdown and agent/skill sources are embedded byte-identically and listed in files[].
    const declaredContext = projectContextFiles(projectRoot);
    expect(declaredContext.length).toBeGreaterThan(0);
    for (const src of declaredContext) {
      expect(readFileSync(join(emitted.outDir, "assets", "context", src))).toEqual(
        readFileSync(join(projectRoot, "context", src)),
      );
    }
    const agentAssets = m.assets.filter((a) => a.kind === "agent-source");
    expect(agentAssets.some((a) => a.path === "assets/agent-source/agent.tsx")).toBe(true);
    expect(agentAssets.length).toBeGreaterThan(1);
    for (const asset of agentAssets) {
      const rel = asset.path.slice("assets/agent-source/".length);
      expect(readFileSync(join(emitted.outDir, asset.path))).toEqual(
        readFileSync(join(projectRoot, "src", "agent", rel)),
      );
    }
    const listed = new Set(m.files.map((f) => f.path));
    for (const asset of m.assets) expect(listed.has(asset.path)).toBe(true);

    // Emitted worker carries no build-machine path, embeds context text, and starts with the dispatcher snapshot banner.
    const worker = readFileSync(join(emitted.outDir, m.entrypoint), "utf8");
    expect(worker).not.toContain(projectRoot);
    expect(worker).not.toContain(resolve(projectRoot, "..", "..", ".."));
    for (const src of declaredContext) {
      const distinctive = readFileSync(join(projectRoot, "context", src), "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 20)[0]!;
      expect(worker.includes(distinctive), `worker is missing context from ${src}: ${distinctive}`).toBe(true);
    }
    const expectedBanner = dispatcherSnapshotImport(
      readFileSync(join(frameworkRoot, "bin", "dispatcher-snapshot.js"), "utf8"),
    );
    expect(worker.startsWith(expectedBanner)).toBe(true);
    expect(m.hooks).toEqual([]);
  });

  it("records every non-app file as the dependency layer, disjoint from the app set", () => {
    const record = JSON.parse(
      readFileSync(join(outRoot, "layers", "dependency-files.json"), "utf8"),
    ) as { format: number; files: string[] };
    expect(Object.keys(record).sort()).toEqual(["files", "format"]);
    expect(record.format).toBe(1);

    const paths = manifest().files.map((file) => file.path);
    const app = paths.filter(isApp);
    expect(record.files).toEqual(paths.filter((path) => !isApp(path)));
    expect(record.files.length).toBeGreaterThan(100);
    expect(record.files.filter((path) => app.includes(path))).toEqual([]);
    expect(app).toContain(manifest().entrypoint);
    expect(app.some((path) => path.startsWith("assets/"))).toBe(true);
  });

  it("ships mcp.servers.json as app content, at the project's position", () => {
    const entry = manifest().files.find((file) => file.path === layout().mcpServers);
    expect(entry).toMatchObject({ digest: sha256(Buffer.from(MCP_SERVERS)), size: MCP_SERVERS.length });
    const dependencyFiles = readFileSync(join(outRoot, "layers", "dependency-files.json"), "utf8");
    expect(dependencyFiles).not.toContain("mcp.servers.json");
  });

  it("ships Silero's model beside the bundled entry in the dependency layer", () => {
    const modelPath = `${layout().entryHome}/entry/silero_vad.onnx`;
    const source = readFileSync(
      join(frameworkRoot, "node_modules/@livekit/agents-plugin-silero/dist/silero_vad.onnx"),
    );
    expect(manifest().files.find((file) => file.path === modelPath)).toMatchObject({
      digest: sha256(source),
      size: source.byteLength,
    });

    const dependencyFiles = JSON.parse(
      readFileSync(join(outRoot, "layers", "dependency-files.json"), "utf8"),
    ) as { files: string[] };
    expect(dependencyFiles.files).toContain(modelPath);
  });

  it("ships undici, which the bundled AI SDK requires by name at runtime, in the dependency layer", () => {
    // The AI SDK loads undici through a runtime createRequire esbuild cannot bundle, and the
    // bundle is never traced: only its external seed puts it in the dependency layer.
    const dependencyFiles = JSON.parse(
      readFileSync(join(outRoot, "layers", "dependency-files.json"), "utf8"),
    ) as { files: string[] };
    // Restated rather than imported, so the test cannot agree with a list that lost an entry.
    const fromFramework = createRequire(join(frameworkRoot, "index.js"));
    const main = relative(realpathSync(layout().traceBase), realpathSync(fromFramework.resolve("undici")));
    expect(dependencyFiles.files).toContain(toPosix(main));
  });

  it("warms the real managed voice runner before announcing ready", async () => {
    const output = await managedRunnerOutput;
    expect(output).toContain('curb-hosted {"event":"ready"');
  }, 35_000);

  it("records esbuild's node_modules reads, their package.json files, the curb package and the bare edges", () => {
    const record = buildInputs();
    expect(Object.keys(record).sort()).toEqual(["edges", "format", "inputs", "recordedExternals"]);
    expect(record.format).toBe(1);
    expect(record.inputs).toEqual([...new Set(record.inputs)].sort(byBytes));

    for (const path of [
      "node_modules/layer-foo/index.js",
      "node_modules/layer-foo/package.json",
      "node_modules/layer-bar/index.js",
      "node_modules/layer-bar/package.json",
      "node_modules/layer-bar/node_modules/layer-foo/index.js",
      "node_modules/layer-bar/node_modules/layer-foo/package.json",
    ]) {
      expect(record.inputs, path).toContain(path);
    }
    expect(record.inputs).not.toContain("node_modules/layer-foo/README.md");
    expect(record.inputs).not.toContain("node_modules/layer-unused/index.js");

    const inFramework = (path: string) => toPosix(relative(projectRoot, join(frameworkRoot, path)));
    expect(record.inputs).toContain(inFramework("package.json"));
    expect(record.inputs).toContain(inFramework("src/bundler/index.ts"));
    // Portable LiveKit JavaScript is an input because esbuild owns it. Only the compiled
    // binding packages remain external and are copied into the dependency layer.
    // Nested under the framework or hoisted, depending on what the rest of the install wants.
    let agentsDir = frameworkRoot;
    while (!existsSync(join(agentsDir, "node_modules/@livekit/agents/package.json"))) agentsDir = dirname(agentsDir);
    const agentsManifest = join(agentsDir, "node_modules/@livekit/agents/package.json");
    expect(record.inputs.filter((path) => path.endsWith("/@livekit/agents/package.json"))).toEqual([
      toPosix(relative(projectRoot, agentsManifest)),
    ]);

    expect(record.edges).toContainEqual({
      importer: AGENT,
      specifier: "layer-foo",
      kind: "import-statement",
      resolved: "node_modules/layer-foo/index.js",
    });
    expect(record.edges.some((edge) => edge.importer.startsWith("node_modules/"))).toBe(false);
    expect(record.recordedExternals).not.toContain("@livekit/agents");
  });

  it("records the toolchain closure that runs curb build, at the framework's own resolution", () => {
    const record = buildInputs();
    const fromProject = (path: string) => toPosix(relative(projectRoot, path));
    for (const name of ["tsx", "esbuild"]) {
      let dir = frameworkRoot;
      while (!existsSync(join(dir, "node_modules", name, "package.json"))) dir = dirname(dir);
      const packageDir = join(dir, "node_modules", name);
      expect(record.inputs, name).toContain(`${fromProject(packageDir)}/package.json`);
    }
    expect(record.inputs.some((path) => /\/@esbuild\/[^/]+\/package\.json$/.test(path))).toBe(true);
  });

  it("counts traced bytes without re-reading every traced file", () => {
    const { traceBase } = layout();
    const reread = emitReads.filter(
      (path) =>
        path.startsWith(traceBase + sep) &&
        path.split(sep).includes("node_modules") &&
        !path.startsWith(projectRoot + sep) &&
        // Read once at compile time by the merge-frames plugin, which rewrites it.
        !/[\\/]@livekit[\\/]agents[\\/]dist[\\/]utils\.c?js$/.test(path),
    );
    expect(reread.length, reread.slice(0, 3).join("\n")).toBe(0);
    expect(emitted.tracedBytes).toBeGreaterThan(0);
  });
});

describe("curb build --dependency-layer", () => {
  it.concurrent("runs against a project node_modules pruned to the recorded build inputs", () => {
    expect(existsSync(join(projectRoot, "node_modules/layer-unused/index.js"))).toBe(false);
    expect(existsSync(join(projectRoot, "node_modules/layer-foo/README.md"))).toBe(false);
    expect(existsSync(join(projectRoot, "node_modules/layer-foo/index.js"))).toBe(true);
  });

  // Every findLayerEscape rule is unit-tested in layer-escape.test.ts; here we verify the
  // CLI's exit-75 escape contract end to end in a hardlinked sibling copy started in beforeAll.
  it.concurrent("exits 75 from the CLI with one stderr JSON line and leaves --out untouched", async () => {
    await cliEscapePromise;
  }, 180_000);

  it.concurrent("builds from a tree materialized from EXACTLY the recorded inputs and treats changed mcp.servers.json as app content", async () => {
    await materializedPromise;
  }, 300_000);

  it.concurrent("produces the same bundle bytes and treeDigest across two builds with the same dependency layer", async () => {
    await reproHitPromise;
  }, 120_000);
});
