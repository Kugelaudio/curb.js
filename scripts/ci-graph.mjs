#!/usr/bin/env node
// What each framework test file reads, from the static import graph, so a change runs only the test
// files it can reach. A test file is "broad" (reads all of packages/) when the graph cannot see what
// it reads: it starts processes, reads files from disk, or reaches a module that finds files of its
// own package at run time. Dynamic imports in the framework load the project under test (the
// fixture project, in every key), installed packages (the lockfile, in every key) or files a test
// writes itself, so they need no edge here.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
// join is for files on disk. A path in the repository has forward slashes on Windows too, as git lists it.
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const PACKAGE = "packages/framework/";

/** Files every framework test reads whatever it imports: the fixture project (AGENT_PROJECT_DIR),
 * the vitest and TypeScript config, the manifests and the lockfile, and the workflow and scripts
 * that decide how and which tests run. */
export const COMMON = [
  /^packages\/framework\/src\/test-fixtures\//,
  /^packages\/framework\/(vitest\.config\.ts|tsconfig\.json|package\.json)$/,
  /^(package\.json|package-lock\.json)$/,
  // How the tests run and which run: a change here can change any test's outcome.
  /^\.github\/workflows\/test\.yml$/,
  /^scripts\/(ci-key|ci-graph|affected)\.mjs$/,
  // What the Windows and macOS jobs have installed.
  /^scripts\/install-tested-packages\.mjs$/,
];

/** A test that starts processes: it reaches whatever the framework loads by path in another
 * process (the CLI shim and every module in layout.ts's DIST_ENTRIES), so those are its roots too. */
const SPAWNS = /child_process|process\.execPath|\bspawn\(|\bfork\(|worker_threads|new Worker\(/;
/** A test whose reads the graph cannot see: it finds files relative to the working directory or
 * reads globs. Reading back files it wrote itself (a temporary directory) is not such a read, and a
 * path built from import.meta.url is judged by what it reads (below). */
const BROAD_TEST = /process\.cwd\(\)|import\.meta\.glob/;
/** A test that reads files or runs code by a path it builds: from the disk, as a file snapshot, as a
 * TypeScript program, as a bundle, or through a computed import. */
const TEST_LOADS_BY_PATH = /readFileSync|readdirSync|readFile\(|existsSync|cpSync|statSync|globSync|createReadStream|toMatchFileSnapshot|createProgram|esbuild|\bbuild\(|import\(\s*[^"'`\s]/;
/** ...from where it lives or from a path into the repository: then the graph cannot tell what. */
const PATH_INTO_REPO = /import\.meta\.url|import\.meta\.dirname|import\.meta\.filename|__dirname|packageRoot|frameworkRoot|["'`](?:src|docs|bin|scripts|examples|compat|website)\//;

/** A module that finds files of its own package at run time. */
const LOCATES_ITSELF = /import\.meta\.url|__dirname|import\.meta\.dirname|import\.meta\.filename/;
/** Modules that locate themselves only to compute a path, and what that path reaches, which every
 * key holds already. Any other module that locates itself makes its tests broad. */
export const LOCATES_ONLY = {
  "packages/framework/src/authoring-diagnostics.ts": "its own directory, to tell framework stack frames from project ones",
  "packages/framework/src/layout.ts": "whether src/ or dist/ runs; a module that reads by its paths is caught below",
  "packages/framework/src/test-fixtures/insurance-runtime.tsx": "the fixture project",
  "packages/framework/src/server/voice/local-host/synchronizer.ts": "an installed package (the lockfile)",
  "packages/framework/src/server/voice/livekit-host/host.ts": "an installed package (the lockfile)",
  "packages/framework/src/cli/test-project.ts": "the repository's node_modules (the lockfile)",
  "packages/framework/src/bundler/generated-entries.ts": "nothing: the text is generated code",
  "packages/framework/src/cli/typecheck.ts": "an installed package (the lockfile)",
  "packages/framework/src/llm/ai-sdk.ts": "local .env files for a key, which are not in the repository",
};
/** The project every test runs with (vitest.config.ts sets AGENT_PROJECT_DIR to it). */
const FIXTURE_PROJECT = `${PACKAGE}src/test-fixtures/project/`;
/** The bundler, which bundles the framework itself into a build. */
const BUNDLER = `${PACKAGE}src/bundler/index.ts`;
/** The preview's Vite config, which serves and builds the page from the preview's sources. */
const PREVIEW_CONFIG = `${PACKAGE}src/vite/preview-config.ts`;
const PREVIEW_SOURCES = [`${PACKAGE}src/preview/`, `${PACKAGE}src/vite/`, `${PACKAGE}index.html`, `${PACKAGE}components.json`];
/** Reads from disk; with layout.ts's paths that can be any file of the package. */
const READS_DISK = /readFileSync|readdirSync|readFile\(|existsSync|cpSync|statSync|globSync/;

const IMPORT = /(?:^|[^.\w])(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)|vi\.(?:mock|importActual|importMock)\(\s*["']([^"']+)["']/g;

/** "curb" and its subpaths, as the framework's package.json exports them (to src/). */
const SELF_EXPORTS = (() => {
  const manifest = JSON.parse(readFileSync(join(ROOT, PACKAGE, "package.json"), "utf8"));
  const out = {};
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    if (typeof target === "string") out[subpath === "." ? "curb" : `curb/${subpath.slice(2)}`] = `${PACKAGE}${target.slice(2)}`;
  }
  return out;
})();

/** The repository files a specifier from `from` resolves to, or null when it is a package. */
export function resolve(from, specifier, exists = (path) => existsSync(join(ROOT, path))) {
  const bare = specifier.split("?")[0];
  // The framework imported by its own name ("curb", "curb/testing", ...): its exports, in src/.
  const self = SELF_EXPORTS[bare];
  if (self) return self;
  let base;
  if (bare.startsWith("@/")) base = `${PACKAGE}src/${bare.slice(2)}`;
  else if (bare.startsWith(".")) base = posix.join(posix.dirname(from), bare);
  else return null;
  const stem = base.replace(/\.(js|jsx|mjs)$/, "");
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.mjs`, `${stem}.json`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`]) {
    if (exists(candidate)) return candidate;
  }
  return undefined; // a relative import the graph cannot place
}

/** The specifiers a source text imports. */
export function importsOf(text) {
  const out = [];
  for (const match of text.matchAll(IMPORT)) out.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return out;
}

/** What another process of the framework loads by path: the CLI shim and layout.ts's DIST_ENTRIES. */
export function spawnRoots(read = (path) => readFileSync(join(ROOT, path), "utf8")) {
  const layout = read(`${PACKAGE}src/layout.ts`);
  const block = /DIST_ENTRIES = \{([\s\S]*?)\}/.exec(layout)?.[1] ?? "";
  const entries = [...block.matchAll(/:\s*"([^"]+)"/g)].map((match) => `${PACKAGE}src/${match[1]}`);
  if (!entries.length) throw new Error("layout.ts names no DIST_ENTRIES: the spawn roots are unknown");
  return [`${PACKAGE}bin/curb.js`, ...entries];
}

/** Every tracked file, for directories a test names. */
const trackedByDir = new Map();
/** Every tracked file, once per process and directory, so one decision shares one list (and the
 * closures cached per list). */
export const trackedFiles = (cwd = ROOT) => {
  if (!trackedByDir.has(cwd)) {
    trackedByDir.set(cwd, execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean));
  }
  return trackedByDir.get(cwd);
};

/** Non-source files of the framework package (docs, bin, manifests, ...), which a module can read by
 * layout.ts's paths. */
const packageAssets = (tracked) => tracked.filter((path) => path.startsWith(PACKAGE) && !path.startsWith(`${PACKAGE}src/`));

/** `{ files: Set<path>, broad: boolean, why?: string }` for one test file: every repository file it
 * can read. `broad` means the graph cannot tell, and the test reads everything. */
/** Each file read once per process: the graph reads the same modules for every test. */
const texts = new Map();
const readCached = (path) => {
  if (!texts.has(path)) texts.set(path, readFileSync(join(ROOT, path), "utf8"));
  return texts.get(path);
};
/** Per-file resolved imports and static flags, cached once per process for default disk reads. */
const moduleMetaCache = new Map();
function moduleMeta(file) {
  let meta = moduleMetaCache.get(file);
  if (meta) return meta;
  const text = readCached(file);
  const specifiers = importsOf(text);
  const targets = [];
  for (const specifier of specifiers) {
    const target = resolve(file, specifier);
    if (target) targets.push(target);
  }
  meta = {
    targets,
    spawns: SPAWNS.test(text),
    locatesItself: LOCATES_ITSELF.test(text),
    readsLayoutAssets:
      !(file in LOCATES_ONLY) &&
      READS_DISK.test(text) &&
      specifiers.some((specifier) => /(^|\/)layout(\.js)?$/.test(specifier)),
  };
  moduleMetaCache.set(file, meta);
  return meta;
}
/** Each test's closure once per list of tracked files (the same list for one decision). */
const closures = new WeakMap();

export function closure(testFile, options = {}) {
  const cacheable = !options.read && !options.exists && options.tracked;
  if (cacheable) {
    const known = closures.get(options.tracked) ?? new Map();
    closures.set(options.tracked, known);
    const id = `${options.roots?.length === 0 ? "own" : "all"}:${options.judge === false ? "walk" : "judge"}:${testFile}`;
    if (!known.has(id)) known.set(id, closureOf(testFile, options));
    return known.get(id);
  }
  return closureOf(testFile, options);
}

function closureOf(testFile, { read = readCached, exists, tracked = trackedFiles(), roots = spawnRoots(read), judge = true } = {}) {
  const seen = new Set([testFile]);
  const queue = [testFile];
  // follow: the file runs (an import or a root), so what it imports is read too; a file the test only
  // names is read as data.
  const add = (path, follow = true) => {
    if (!seen.has(path)) {
      seen.add(path);
      if (follow && /\.(ts|tsx|js|mjs)$/.test(path)) queue.push(path);
    }
  };
  const testText = read(testFile);
  if (judge && BROAD_TEST.test(testText)) return { files: seen, broad: true, why: `${testFile} reads by the working directory or a glob` };
  if (judge && TEST_LOADS_BY_PATH.test(testText) && PATH_INTO_REPO.test(testText.replace(IMPORT, ""))) {
    return { files: seen, broad: true, why: `${testFile} reads or runs files by a path it builds` };
  }
  // A path the test names that exists next to it is an input: a file, or every file under a directory.
  // A path the test names that exists next to it is an input: a file, or every file under a
  // directory; a template with a placeholder names the directory before it. Code it names may run
  // (bundled, imported by path), so what that code imports counts too.
  for (const [, literal] of testText.matchAll(/["'`](\.\.?\/[^"'`\n]*?)(?:\$\{|["'`])/g)) {
    const named = literal.includes("/") && /\$\{/.test(literal) ? literal.slice(0, literal.lastIndexOf("/")) : literal;
    const target = posix.join(posix.dirname(testFile), named).replace(/\/$/, "");
    for (const path of tracked) if (path === target || path.startsWith(`${target}/`)) add(path);
  }
  if (SPAWNS.test(testText)) for (const root of roots) add(root);
  // Every test runs with the fixture project as its agent project (AGENT_PROJECT_DIR), loaded by a
  // computed import the graph cannot follow: its code, and the framework it imports, count for all.
  for (const path of tracked) if (path.startsWith(FIXTURE_PROJECT) && /\.(ts|tsx|js|mjs)$/.test(path)) add(path);
  const useMetaCache = read === readCached && !exists;
  const pkgAssets = packageAssets(tracked);
  const previewTracked = tracked.filter((path) => PREVIEW_SOURCES.some((prefix) => path.startsWith(prefix)));
  while (queue.length) {
    const file = queue.pop();
    const meta = useMetaCache ? moduleMeta(file) : null;
    const text = meta ? null : file === testFile ? testText : read(file);
    if (file !== testFile) {
      if (file === BUNDLER) {
        // A build bundles the framework: its entry modules and all they import, and package files.
        for (const root of roots) add(root);
        for (const path of pkgAssets) add(path, false);
      } else if (file === PREVIEW_CONFIG) {
        // Vite serves and builds the preview page from these.
        // Code among them runs in the page, so what it imports counts too.
        for (const path of previewTracked) add(path, !/\.test\.tsx?$/.test(path));
      } else if (file.startsWith(`${PACKAGE}bin/`)) {
        // The CLI shim finds the package to read its manifest and run src/cli/main.ts (a root).
        for (const path of pkgAssets) add(path, false);
      } else if (file.startsWith(`${PACKAGE}src/test-fixtures/`)) {
        // A fixture that finds files of its own reads fixtures, which every key holds.
      } else if (judge && (meta ? meta.locatesItself : LOCATES_ITSELF.test(text)) && !(file in LOCATES_ONLY)) {
        return { files: seen, broad: true, why: `${file} finds files of its package at run time` };
      }
      const readsLayout = meta
        ? meta.readsLayoutAssets
        : !(file in LOCATES_ONLY) && READS_DISK.test(text) && importsOf(text).some((specifier) => /(^|\/)layout(\.js)?$/.test(specifier));
      if (readsLayout) {
        for (const path of pkgAssets) add(path, false);
      }
    }
    // A module that starts a process (often the CLI shim) reaches what that process loads.
    if (file !== testFile && (meta ? meta.spawns : SPAWNS.test(text))) for (const root of roots) add(root);
    if (meta) {
      for (const target of meta.targets) add(target);
    } else {
      for (const specifier of importsOf(text)) {
        const target = resolve(file, specifier, exists);
        // null: a package (the lockfile is in every key). undefined: text inside a string (a project
        // a test writes); a real import that resolves to nothing would fail its test.
        if (target) add(target);
      }
    }
  }
  return { files: seen, broad: false };
}

/** The framework's test files, the ones vitest.config.ts includes, from the repository root. */
export function testFiles(tracked = trackedFiles()) {
  return tracked.filter((path) => path.startsWith(`${PACKAGE}src/`) && /\.test\.tsx?$/.test(path)).sort();
}

/** A test that starts Node itself: the CLI, a fork, a worker, or `node`. A test that runs git or
 * tar to set up its fixture is still a unit test. */
const STARTS_NODE = /process\.execPath|\bfork\(|worker_threads|new Worker\(|bin\/curb/;
/** ...with a call that starts it, not only a mention. */
const STARTS_PROCESS = /\b(spawn|spawnSync|execFile|execFileSync|fork)\(|promisify\(execFile\)|new Worker\(/;

/** Tests that run in the release only, by decision, for what they run. */
export const RELEASE_ONLY_TESTS = {
  [`${PACKAGE}src/server/voice/s2s/s2s-call.test.tsx`]: "the real voice host over sockets and timers (about 45 s); back-office, call-record, instructions and unavailable-line test its logic on pull requests",
  [`${PACKAGE}src/cli/test-host.test.ts`]: "curb test on the project's real host",
  [`${PACKAGE}src/bundler/declarations.test.ts`]: "its helper starts the CLI",
  [`${PACKAGE}src/server/voice/livekit-host/echo-session.test.tsx`]: "calls played in real time (about 20 s); echo-guard, echo-matcher and echo-canceller test the echo logic on every pull request",
  [`${PACKAGE}src/server/voice/livekit-host/noisy-microphone-browser.test.tsx`]: "calls played in real time (about 19 s); noise-guard, echo-guard and reply-cut test the logic on every pull request",
  [`${PACKAGE}src/server/voice/livekit-host/noisy-microphone-phone.test.tsx`]: "calls played in real time (about 14 s); noise-guard, echo-guard and reply-cut test the logic on every pull request",
};

const VOICE = `${PACKAGE}src/server/voice/livekit-host/`;
// Every call hears both guards: the guards, what they import, and where they are wired into the call.
const GUARDS = `${VOICE}(echo-(guard|matcher|canceller)|turn-boundary|noise-guard|reply-audio|reply-cut|host)\\.ts$`;
const RELAY_ROOM = `${PACKAGE}src/server/voice/relay-host/relay-call-room\\.ts$`;
const AUDIO_FIXTURES = `${PACKAGE}src/test-fixtures/(relay-voice|synthetic-voice)`;
const ECHO_CALLS = [GUARDS, RELAY_ROOM, AUDIO_FIXTURES, `${VOICE}echo-session\\.test`];
const NOISY_CALLS = [GUARDS, RELAY_ROOM, AUDIO_FIXTURES, `${PACKAGE}src/test-fixtures/noisy-`, `${VOICE}noisy-microphone`];
/** Release-only tests a pull request runs all the same when it changes what they are about: the code
 * under test, the sounds they are made of, or the test itself. Any other change waits for the release. */
export const RUNS_ON_CHANGE = {
  [`${VOICE}echo-session.test.tsx`]: new RegExp(`^(${ECHO_CALLS.join("|")})`),
  [`${VOICE}noisy-microphone-browser.test.tsx`]: new RegExp(`^(${NOISY_CALLS.join("|")})`),
  [`${VOICE}noisy-microphone-phone.test.tsx`]: new RegExp(`^(${NOISY_CALLS.join("|")})`),
};

/** Tests whose answer is the same on every system and Node version, and that take seconds each: CI
 * runs them once, on Linux with the Node floor (test.yml's Linux job and publish.yml's verify job).
 * macOS and Windows also leave out the unit tests that use no system API (usesSystem below). So list a
 * file here only when that rule misses it, and nothing it tests touches paths, processes, signals or
 * native code, or the test named beside it covers that part. */
export const LINUX_TESTS = [
  // The exit code a hosted builder reads, and it runs Linux. On the floor a build cannot stand in for a
  // native package its layer lacks, so this is the one CI run of that fallback.
  `${PACKAGE}src/bundler/layer-escape-exit.test.ts`,
  // Sound made from numbers, played in real time, and numeric work on samples. The real detector
  // still loads on every platform, in native-packages.test.ts.
  `${PACKAGE}src/server/voice/livekit-host/noisy-microphone-browser.test.tsx`,
  `${PACKAGE}src/server/voice/livekit-host/noisy-microphone-phone.test.tsx`,
  `${PACKAGE}src/server/voice/livekit-host/echo-guard.test.ts`,
  `${PACKAGE}src/server/voice/livekit-host/echo-canceller.test.ts`,
  `${PACKAGE}src/server/voice/livekit-host/echo-matcher.test.ts`,
  `${PACKAGE}src/server/voice/livekit-host/echo-session.test.tsx`,
  // Wire protocols and retry timers against fake services in the test's own process.
  `${PACKAGE}src/server/voice/livekit-host/failed-call-session.test.tsx`,
  `${PACKAGE}src/server/voice/s2s/s2s-call.test.tsx`,
  `${PACKAGE}src/server/voice/livekit-host/kugel-stt-plugin.test.ts`,
  `${PACKAGE}src/server/voice/kugel-tts.test.ts`,
  `${PACKAGE}src/tts-stream-lifecycle.test.tsx`,
  `${PACKAGE}src/voice-host-rate-limit.test.ts`,
  // `curb test` against a fake provider's rate limits; test.test.ts runs the command everywhere.
  `${PACKAGE}src/cli/test-host.test.ts`,
  // The examples of one docs page; run.test.ts runs `curb run` everywhere.
  `${PACKAGE}src/cli/build-your-own.test.ts`,
  // The exported names, read from the sources by TypeScript.
  `${PACKAGE}src/public-api.test.ts`,
  // Repository layout and React SSR preview checks that import preview UI packages (lucide-react);
  // OS-independent, so CI runs them once on Linux while Windows/macOS trim preview-only packages.
  `${PACKAGE}src/blocks/blocks.test.ts`,
  `${PACKAGE}src/preview/problems.test.tsx`,
  // In-memory voice/session state machines, MCP snapshot/fake-server tests, and esbuild plugin
  // source transforms that exercise no OS-specific behavior.
  `${PACKAGE}src/bundler/merge-frames-plugin.test.ts`,
  `${PACKAGE}src/server/voice/livekit-host/leave-call-session.test.tsx`,
  `${PACKAGE}src/server/voice/livekit-host/transfer-audio.test.ts`,
  `${PACKAGE}src/server/voice/livekit-host/warm-consult-session.test.ts`,
  `${PACKAGE}src/agent-session-resilience.test.tsx`,
  `${PACKAGE}src/testing/mcp-snapshot-hermetic.test.tsx`,
  `${PACKAGE}src/testing/project-host-mcp.test.ts`,
  `${PACKAGE}src/cli/test-mixed-mcp.test.ts`,
];

/** What a test calls when its answer can depend on the system: Node's modules, a socket server, the
 * process beyond its environment, paths, a project written to disk. */
export const SYSTEM_API = /["']node:|["']ws["']|process\.(?!env\b)|__dirname|import\.meta\.|win32|\bsep\b|createTestProject|mkdtemp|WebSocketServer/;
/** Modules that exist for tests: what one of these does, the test that imports it does. */
const TEST_HELPER = /test-fixtures\/|\.fixture\.|test-project|test-support|\.helpers?\./;
/** The helper that only finds the fixture project, for tests of what an agent renders. */
const FINDS_FIXTURE = `${PACKAGE}src/test-fixtures/insurance-runtime.tsx`;

/** Whether a test's own text, or a test helper it imports, uses a system API. Product modules do not
 * count: a test of what one does with the system calls the system itself, to set up or to look. */
export function usesSystem(testFile, read = readCached) {
  const seen = new Set([testFile]);
  for (const file of seen) {
    if (file === FINDS_FIXTURE) continue;
    const code = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/^\s*(import|export)\s+type\s[^;]*;/gm, "");
    if (SYSTEM_API.test(code)) return true;
    for (const specifier of importsOf(code)) {
      const target = resolve(file, specifier);
      if (target && TEST_HELPER.test(target)) seen.add(target);
    }
  }
  return false;
}

/** A whole project built and started, the longest test of macOS's three cores. Windows and Linux on Node 24
 * run it; native-packages.test.ts loads the compiled packages on macOS too. */
const NOT_ON_MACOS = `${PACKAGE}src/bundler/layered-build.test.ts`;

/** The tests a CI run leaves to another one, so each runs where it can fail and not on every machine.
 * Linux with the Node floor runs every unit test, and leaves the integration tests to Linux on Node 24
 * and to macOS and Windows on the floor (compat-nightly.yml runs all three). The others leave it
 * LINUX_TESTS, macOS and Windows also every unit test that uses no system API, and macOS NOT_ON_MACOS. Outside CI a run
 * is somebody's own and leaves out nothing. */
export function leftToOthers({ ci = Boolean(process.env.GITHUB_ACTIONS), platform = process.platform, node = process.versions.node } = {}) {
  if (!ci) return [];
  if (platform === "linux" && node.startsWith("22.")) {
    return testFiles().filter((test) => isIntegration(test) && !LINUX_TESTS.includes(test) && test !== SMOKE_TEST);
  }
  if (platform === "linux") return LINUX_TESTS;
  return testFiles().filter((test) => LINUX_TESTS.includes(test) || (platform === "darwin" && test === NOT_ON_MACOS) || (!usesSystem(test) && !isIntegration(test)));
}

const integrationCache = new Map();
const codeTargetsCache = new Map();

/** An integration test: one that starts Node (the CLI, a fork, a worker) or builds (its own imports reach the bundler).
 * These run in the release; a pull request and a push to main run the others. */
export function isIntegration(testFile, options = {}) {
  const read = options.read ?? readCached;
  if (read === readCached && integrationCache.has(testFile)) return integrationCache.get(testFile);
  // By what the test does, never because the graph cannot judge it (that only makes it run on
  // every pull request): it starts Node itself, or its own imports reach the bundler.
  let result;
  if (testFile in RELEASE_ONLY_TESTS) result = true;
  else {
    const text = read(testFile);
    result = (STARTS_NODE.test(text) && STARTS_PROCESS.test(text)) || importsOnly(testFile, read).has(BUNDLER);
  }
  if (read === readCached) integrationCache.set(testFile, result);
  return result;
}

/** The modules a file imports, and theirs: only import statements, no paths it names as data. */
function importsOnly(testFile, read) {
  const seen = new Set([testFile]);
  const queue = [testFile];
  while (queue.length) {
    const file = queue.pop();
    if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    let targets;
    if (read === readCached) {
      targets = codeTargetsCache.get(file);
      if (!targets) {
        const code = read(file).replace(/^\s*(import|export)\s+type\s[^;]*;/gm, "").replace(/vi\.(mock|importMock)\([^)]*\)/g, "");
        targets = [];
        for (const specifier of importsOf(code)) {
          const target = resolve(file, specifier);
          if (target) targets.push(target);
        }
        codeTargetsCache.set(file, targets);
      }
    } else {
      // Code only: a type-only import or a vi.mock target runs nothing of the module.
      const code = read(file).replace(/^\s*(import|export)\s+type\s[^;]*;/gm, "").replace(/vi\.(mock|importMock)\([^)]*\)/g, "");
      targets = [];
      for (const specifier of importsOf(code)) {
        const target = resolve(file, specifier);
        if (target) targets.push(target);
      }
    }
    for (const target of targets) {
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

/** The one fast CLI test a pull request runs when it changes the CLI, the bundler or the shim: it
 * starts the real CLI, so a CLI that no longer starts is caught before the merge. */
export const SMOKE_TEST = `${PACKAGE}src/cli/args.test.ts`;
export const SMOKE_TRIGGER = /^packages\/framework\/(src\/(cli|bundler)\/|bin\/)/;

/** A test that changes what other test files would see if they shared its modules: it mocks a
 * module, writes the environment or a global directly, or calls a process-wide setter. It runs
 * isolated. */
const CHANGES_SHARED_STATE = new RegExp(
  [
    // Spies, stubbed variables and globals, and fake timers are put back after every test
    // (packages/framework/vitest.config.ts and its setup file), so they need no isolation.
    String.raw`vi\.(mock|doMock|unmock|doUnmock|resetModules)\(`,
    String.raw`process\.env(\.\w+|\[[^\]]+\])\s*(=[^=]|\?\?=|\+=|\|\|=)`,
    String.raw`delete process\.env|delete globalThis`,
    // A global written directly, through a cast or through an alias of globalThis.
    String.raw`globalThis(\.\w+|\[[^\]]+\])\s*=[^=]|\(globalThis as [^)]*\)|=\s*globalThis as\b|Object\.defineProperty\(\s*(globalThis|process)`,
    // Process-wide setters: the fetch dispatcher, registries installed once, the clock.
    String.raw`setGlobal\w*\(|\bset[A-Z]\w*Registry\(|Date\.now\s*=[^=]`,
    // The environment replaced or merged into, and nested global writes.
    String.raw`Object\.assign\(\s*(process\.env|globalThis)|process\.env\s*=[^=]|globalThis(\.\w+){2,}\s*=[^=]`,
  ].join("|"),
);
/** Tests that run isolated by name: providers.test builds a real Azure STT, whose constructor
 * deletes globalThis.WebSocket; the others failed when sharing modules. */
export const ISOLATED_BY_NAME = new Set([
  `${PACKAGE}src/server/voice/providers.test.ts`,
  // Failed when sharing modules (probe #225): they count timers or tools that other files' code
  // leaves in module state.
  `${PACKAGE}src/voice-lifecycle.test.tsx`,
  `${PACKAGE}src/voice-host-rate-limit.test.ts`,
  `${PACKAGE}src/cli/test-mixed-mcp.test.ts`,
  // They change process-wide state through production code, which no text check sees: the real
  // project host (its throttle singleton, the prepared project, process.env writes, info logs
  // routed to stderr) and the bundled public markdown cache.
  `${PACKAGE}src/cli/test-host.test.ts`,
  `${PACKAGE}src/cli/review.test.ts`,
  `${PACKAGE}src/literal-date-diagnostics.test.tsx`,
  // A hermetic call offers every MCP server the process knows, so one another file registered
  // fails it.
  `${PACKAGE}src/testing/nova-template.test.ts`,
]);

export function needsIsolation(testFile, read) {
  read ??= readCached;
  return ISOLATED_BY_NAME.has(testFile) || CHANGES_SHARED_STATE.test(read(testFile));
}

/** The test files a change reaches: those whose closure holds a changed file. */
export function reached(changed, { tracked = trackedFiles(), roots = spawnRoots() } = {}) {
  // A deleted or renamed file breaks whoever imported it, which the graph of what is left cannot see.
  const present = new Set(tracked);
  if (changed.some((file) => !present.has(file))) return testFiles(tracked);
  const touched = new Set(changed);
  return testFiles(tracked).filter((test) => {
    const { files, broad } = closure(test, { tracked, roots });
    return broad || [...files].some((file) => touched.has(file)) || COMMON.some((pattern) => changed.some((file) => pattern.test(file)));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // node scripts/ci-graph.mjs <times.txt> <changed file>...   which tests a change runs, and their time
  const times = Object.fromEntries(readFileSync(process.argv[2], "utf8").trim().split("\n").map((line) => line.split(" ")).map(([f, ms]) => [`${PACKAGE}${f}`, Number(ms)]));
  const tracked = trackedFiles();
  const roots = spawnRoots();
  const all = testFiles(tracked);
  const broad = all.filter((test) => closure(test, { tracked, roots }).broad);
  const total = all.reduce((sum, f) => sum + (times[f] ?? 0), 0);
  console.log(`broad ${broad.length} files, ${Math.round(broad.reduce((s, f) => s + (times[f] ?? 0), 0) / 1000)} s of ${Math.round(total / 1000)} s`);
  const picked = reached(process.argv.slice(3), { tracked, roots });
  console.log(`change reaches ${picked.length} of ${all.length} test files, ${Math.round(picked.reduce((s, f) => s + (times[f] ?? 0), 0) / 1000)} s of test time`);
}
