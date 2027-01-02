import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ISOLATED_BY_NAME, LINUX_TESTS, RELEASE_ONLY_TESTS, RUNS_ON_CHANGE, leftToOthers, usesSystem } from "./ci-graph.mjs";
import { RELEASE_ONLY, checkKey, checksFor, checksOf, decide, frameworkFileGroups, gitEntries, githubProofs, matrices, pullRequestFrameworkFiles, pullRequestSuites, pushedFrameworkFiles, runsHere, runSuites, splitByIsolation, suiteInputs, windowsNeeded } from "./ci-key.mjs";
import { SUITES } from "./affected.mjs";

/** A small checkout: each path with a blob id. */
const tree = {
  "package-lock.json": "lock1",
  "package.json": "root1",
  ".github/workflows/test.yml": "wf1",
  "scripts/ci-key.mjs": "key1",
  "scripts/affected.mjs": "aff1",
  "scripts/check-projects.mjs": "cp1",
  "packages/framework/src/index.ts": "src1",
  "packages/framework/src/test-fixtures/project/context/a.md": "fix1",
  "packages/framework/docs/build-verification.md": "doc1",
  "packages/create-curb.js/bin/create-curb.js": "cc1",
  "examples/insurance-agent/src/agent/agent.tsx": "ex1",
  "website/src/pages/index.astro": "web1",
  "CONTRIBUTING.md": "contrib1",
};
const entries = (changes = {}) =>
  Object.entries({ ...tree, ...changes })
    .map(([path, blob]) => ({ mode: "100644", blob, path }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));

const framework = { suite: "framework", runsOn: "ubuntu-24.04", node: "22.12" };
const image = { ImageOS: "ubuntu24", ImageVersion: "20261130.1" };
const key = (check, changes, env = image) => checkKey(check, entries(changes), env);

test("each kind of input changes the framework check's key", () => {
  const base = key(framework);
  for (const [what, changes] of [
    ["a source file", { "packages/framework/src/index.ts": "src2" }],
    ["a fixture the tests read", { "packages/framework/src/test-fixtures/project/context/a.md": "fix2" }],
    ["a new file in the package", { "packages/framework/src/new.ts": "new1" }],
    ["the lockfile", { "package-lock.json": "lock2" }],
    ["the root manifest", { "package.json": "root2" }],
    ["the workflow", { ".github/workflows/test.yml": "wf2" }],
    ["the key script", { "scripts/ci-key.mjs": "key2" }],
    ["the suite map", { "scripts/affected.mjs": "aff2" }],
    ["an unknown file", { "something/new.txt": "x" }],
  ]) {
    assert.notEqual(key(framework, changes), base, what);
  }
  assert.notEqual(key(framework, {}, { ...image, ImageVersion: "20261207.1" }), base, "the runner image");
  assert.notEqual(key({ ...framework, node: "24" }), base, "the Node version");
  assert.notEqual(key({ ...framework, runsOn: "macos-latest" }), base, "the runner");
});

test("what a suite does not read leaves its key alone", () => {
  const base = key(framework);
  for (const [what, changes] of [
    ["a repository doc", { "CONTRIBUTING.md": "contrib2" }],
    ["the site", { "website/src/pages/index.astro": "web2" }],
    ["an example", { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }],
  ]) {
    assert.equal(key(framework, changes), base, what);
  }
});

test("a suite's own inputs, and only those, change its key", () => {
  const examples = { suite: "examples", runsOn: "ubuntu-24.04", node: "22.12" };
  assert.notEqual(key(examples, { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }), key(examples));
  assert.notEqual(key(examples, { "scripts/check-projects.mjs": "cp2" }), key(examples));
  // The examples are built on the framework, so its code is theirs too.
  assert.notEqual(key(examples, { "packages/framework/src/index.ts": "src2" }), key(examples));
  const website = { suite: "website", runsOn: "ubuntu-24.04", node: "24" };
  assert.equal(key(website, { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }), key(website));
});

test("a key holds the files a suite's tests read, beyond what affected.mjs maps to it", () => {
  const scaffolders = { suite: "scaffolders", runsOn: "ubuntu-24.04", node: "22.12" };
  // template-check runs the framework's CLI; scaffold.test reads the agent guide.
  const test = "packages/create-curb.js/test/scaffold.test.mjs";
  assert.notEqual(key(scaffolders, { [test]: "s2" }), key(scaffolders));
  for (const suite of ["examples", "smoke", "browser", "package"]) {
    const other = { suite, runsOn: "ubuntu-24.04", node: "24" };
    assert.equal(key(other, { [test]: "s2" }), key(other));
  }
  assert.notEqual(key(scaffolders, { "packages/framework/src/index.ts": "src2" }), key(scaffolders));
  assert.notEqual(key(scaffolders, { "packages/framework/docs/agent-guide/x.md": "g2" }), key(scaffolders));
  // build-your-own.test reads the agent guide; the framework's other docs count too.
  assert.notEqual(key(framework, { "packages/framework/docs/agent-guide/testing-foundation.md": "g2" }), key(framework));
  assert.notEqual(key(framework, { "packages/framework/docs/build-verification.md": "doc2" }), key(framework));
  // build-your-own.test copies the scaffolder template.
  assert.notEqual(key(framework, { "packages/create-curb.js/templates/default/src/agent/agent.tsx": "t2" }), key(framework));
  // The site reads the CLI's source (agent-prompt.test) and the template's AGENTS.md.
  const site = { suite: "website", runsOn: "ubuntu-24.04", node: "24" };
  assert.notEqual(key(site, { "packages/framework/src/cli/main.ts": "m2" }), key(site));
  assert.notEqual(key(site, { "packages/create-curb.js/templates/default/AGENTS.md": "a2" }), key(site));
  assert.equal(key(site, { "packages/framework/src/index.ts": "src2" }), key(site), "the site is not built on the framework");
  // The site reads CHANGELOG.md, which affected.mjs ignores.
  const website = { suite: "website", runsOn: "ubuntu-24.04", node: "24" };
  assert.notEqual(key(website, { "CHANGELOG.md": "c2" }), key(website));
  // The scripts suite reads the framework's test file list, and everything else.
  const scripts = { suite: "scripts", runsOn: "ubuntu-24.04", node: "22.12" };
  assert.notEqual(key(scripts, { "packages/framework/src/new.test.ts": "t1" }), key(scripts));
  // Framework-only tests and vitest.config.ts do not invalidate downstream runtime/packaging suites.
  for (const suite of ["scaffolders", "examples", "smoke", "browser", "package", "website"]) {
    const check = { suite, runsOn: "ubuntu-24.04", node: suite === "website" ? "24" : "22.12" };
    assert.equal(key(check, { "packages/framework/src/new.test.ts": "t1" }), key(check), `${suite} ignores framework test`);
    assert.equal(key(check, { "packages/framework/vitest.config.ts": "vc1" }), key(check), `${suite} ignores vitest config`);
  }
});

test("the website key holds every repo file a website source names", () => {
  const root = new URL("../", import.meta.url);
  const tracked = gitEntries(fileURLToPath(root));
  const held = new Set(suiteInputs("website", tracked).map(({ path }) => path));
  const named = new Set();
  for (const { path } of tracked.filter(({ path }) => /^website\/.*\.(ts|mjs|astro)$/.test(path))) {
    const source = readFileSync(new URL(path, root), "utf8");
    for (const [, name] of source.matchAll(/['"`](?:\.\.?\/)*((?:packages\/|CHANGELOG|README)[\w./-]*)['"`]/g)) named.add(name);
  }
  assert.ok(named.has("packages/framework/src/cli/main.ts"), "the scan finds the site's reads");
  for (const name of named) {
    // A name is a file or a directory the site reads whole; a bare `README.md` may be a guide page.
    const files = tracked.filter(({ path }) => path === name || path.startsWith(`${name}/`));
    for (const { path } of files) assert.ok(held.has(path), `${path} is read by the website and not in its key`);
  }
});

test("the type check reads what the framework suite reads", () => {
  const types = { suite: "types", runsOn: "ubuntu-24.04", node: "22.12" };
  assert.notEqual(key(types, { "packages/framework/src/index.ts": "src2" }), key(types));
  assert.equal(key(types, { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }), key(types));
  assert.match(key(types), /^types-[0-9a-f]{40}$/);
});

const checks = checksFor({ event: "pull_request" });

test("a check runs when affected and unproven, and is reused when proven", async () => {
  const provenKey = checkKey(checks.find((c) => c.suite === "framework"), entries(), image);
  const decided = await decide({
    checks,
    affected: ["framework", "examples"],
    entries: entries(),
    env: image,
    proven: async (k) => (k === provenKey ? "https://github.com/o/r/actions/runs/1" : null),
  });
  const by = (job, suite) => decided.find((c) => c.job === job && c.suite === suite);
  assert.equal(by("linux", "framework").run, false);
  assert.equal(by("linux", "framework").why, "reused https://github.com/o/r/actions/runs/1");
  assert.equal(by("linux", "types").run, true, "the type check follows the framework suite");
  assert.equal(by("linux", "examples").run, true);
  assert.equal(by("website", "website").run, false);
  assert.equal(by("linux", "scaffolders").run, false, "not affected");
});

test("Windows proves both suites with keys that cannot reuse Linux passes", async () => {
  const windows = checks.filter((check) => check.job === "windows");
  assert.deepEqual(windows.map(({ suite, runsOn }) => [suite, runsOn]), [
    ["framework", "windows-latest"],
    ["scaffolders", "windows-latest"],
  ]);
  const linuxKeys = new Set(checks.filter((check) => check.job === "linux").map((check) => checkKey(check, entries(), image)));
  const affected = ["framework", "scaffolders"];
  const options = { checks: windows, affected, entries: entries(), env: image };
  const decided = await decide({ ...options, proven: async (key) => linuxKeys.has(key) ? "linux-proof" : null });
  assert.ok(decided.every((check) => check.run));
  const windowsKeys = new Set(decided.map(({ key }) => key));
  const reused = await decide({ ...options, proven: async (key) => windowsKeys.has(key) ? "windows-proof" : null });
  assert.ok(reused.every((check) => !check.run && check.why === "reused windows-proof"));
});

/** What scripts/ci-key.mjs prints for a job, with no token, so no proof is reused. */
const decisions = (env) =>
  execFileSync(process.execPath, ["scripts/ci-key.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });

test("Windows asks for what Linux does of its two suites: unit tests on a push, everything in the release", () => {
  const pushed = decisions({ GITHUB_EVENT_NAME: "push", CI_JOB: "windows", CI_NODE: "22.12" });
  assert.match(pushed, /framework: \d+ unit test files run here, \d+ integration files in the release/);
  assert.match(pushed, /^run +windows framework /m);
  assert.match(pushed, /^skip +windows scaffolders /m);
  assert.doesNotMatch(pushed, / linux | website /, "it decides its own job only");
  const released = decisions({ GITHUB_EVENT_NAME: "push", CI_JOB: "windows", CI_NODE: "22.12", CI_SUITES: "framework scaffolders" });
  assert.doesNotMatch(released, /unit test files run here/, "the release runs every file");
  assert.match(released, /^run +windows framework /m);
  assert.match(released, /^run +windows scaffolders /m);
  // publish.yml gives each suite its own machine, which must not run the other's.
  const alone = decisions({ GITHUB_EVENT_NAME: "push", CI_JOB: "windows", CI_NODE: "22.12", CI_SUITES: "scaffolders" });
  assert.match(alone, /^run +windows scaffolders /m);
  assert.doesNotMatch(alone, / windows framework /);
  const all = checksFor({ event: "pull_request" });
  assert.ok(checksOf({ checks: all }).every(({ job }) => job !== "windows"));
  assert.deepEqual(checksOf({ checks: all, named: ["types"] }).map(({ suite }) => suite), ["types", "website"]);
});

test("the Windows tests a pull request leaves out run on a schedule in compat-nightly.yml", () => {
  const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
  const job = (text, name) => text.slice(text.indexOf(`\n  ${name}:\n`)).split(/\n {2}(?=[\w-]+:\n)/)[1];
  const nightly = job(read("compat-nightly.yml"), "windows-node22");
  assert.match(nightly, /runs-on: windows-latest/);
  for (const suite of ["framework", "create-curb.js"]) {
    assert.match(nightly, new RegExp(`run: npm test --workspace packages/${suite.replace(".", "\\.")}(\n|$)`));
  }
});

test("a pull request runs the Windows job only for a change to paths, processes or the filesystem", () => {
  const src = "packages/framework/src/";
  const sources = {
    [`${src}a.ts`]: 'import { join } from "node:path";',
    [`${src}b.ts`]: 'import fs from "fs/promises";',
    [`${src}c.ts`]: "if (process.platform === 'x') run();",
    [`${src}d.tsx`]: "export const D = () => process.env.NAME;",
    [`${src}e.test.ts`]: 'import { mkdtemp } from "node:fs/promises";',
    [`${src}f.test.ts`]: "expect(1).toBe(1);",
    [`${src}g.ts`]: 'import { connect } from "node:net";',
    [`${src}h.ts`]: 'import { WebSocketServer } from "ws";',
    [`${src}i.ts`]: "process.stdout.write(text);",
    [`${src}j.ts`]: 'const readline = await import("readline/promises");',
    [`${src}k.ts`]: 'const tty = require("tty");',
  };
  const needed = (...changed) => windowsNeeded(changed, { exists: (file) => file in sources, read: (file) => sources[file] });
  for (const file of ["a.ts", "b.ts", "c.ts", "e.test.ts", "deleted.ts", "g.ts", "h.ts", "i.ts", "j.ts", "k.ts"]) assert.ok(needed(`${src}${file}`), file);
  for (const file of ["d.tsx", "f.test.ts"]) assert.ok(!needed(`${src}${file}`), file);
  for (const file of [
    "package-lock.json",
    "examples/ops-agent/package.json",
    "packages/framework/vitest.config.ts",
    "packages/framework/bin/curb.js",
    "packages/create-curb.js/index.js",
    ".github/workflows/test.yml",
    "scripts/ci-key.mjs",
  ]) {
    assert.ok(needed(file), file);
  }
  assert.ok(!needed("README.md", "website/package-lock.json", "packages/create-curb.js/templates/default/README.md", "website/src/guide.ts", "packages/framework/docs/agent-guide/hosting.md", `${src}d.tsx`));
  assert.ok(needed("README.md", `${src}a.ts`), "one such file is enough");

  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const windows = testYml.slice(testYml.indexOf("\n  windows:\n"), testYml.indexOf("\n  gate:\n"));
  assert.match(windows, /- id: needed\n {8}run: node scripts\/ci-key\.mjs windows-needed\n/);
  for (const id of ["decide", "node", "modules", "install"]) {
    assert.match(windows, new RegExp(`- id: ${id}\\n {8,}if: .*steps\\.needed\\.outputs\\.needed == 'true'`), id);
  }
});

test("what does not depend on the system runs on Linux with the Node floor and nowhere else in CI", () => {
  for (const path of LINUX_TESTS) assert.ok(existsSync(fileURLToPath(new URL(`../${path}`, import.meta.url))), path);
  assert.deepEqual(leftToOthers({ ci: true, platform: "linux", node: "24.1.0" }), LINUX_TESTS);
  assert.deepEqual(leftToOthers({ ci: false, platform: "darwin", node: "24.1.0" }), []);
  const left = leftToOthers({ ci: true, platform: "win32", node: "22.12.0" });
  const layered = "packages/framework/src/bundler/layered-build.test.ts";
  const onMac = leftToOthers({ ci: true, platform: "darwin", node: "22.12.0" });
  assert.deepEqual(onMac.filter((path) => path !== layered), left);
  assert.ok(onMac.includes(layered));
  for (const list of [onMac, left]) assert.ok(!list.includes("packages/framework/src/server/voice/livekit-host/native-packages.test.ts"));
  const { unit, integration } = frameworkFileGroups();
  const listed = LINUX_TESTS.map((path) => path.slice("packages/framework/".length));
  const all = [...unit, ...integration];
  assert.deepEqual(listed.filter((file) => !all.includes(file)), []);
  // A list vitest.config.ts excludes whole would end the Windows step with "no test files".
  assert.deepEqual(runsHere(listed, { job: "windows" }), []);
  assert.deepEqual(runsHere(listed, { job: "linux" }), listed);
  const onWindows = runsHere(all, { job: "windows" });
  assert.equal(onWindows.length, all.length - left.length);
  for (const path of LINUX_TESTS) assert.ok(left.includes(path), path);
  // Linux with the Node floor runs every unit test, and every file runs on it or on all of the others.
  const onFloor = runsHere(all, { job: "linux" });
  assert.deepEqual(unit.filter((file) => !onFloor.includes(file)), []);
  assert.deepEqual(all.filter((file) => !onFloor.includes(file) && !onWindows.includes(file)), []);
  assert.ok(onFloor.includes("src/bundler/layer-escape-exit.test.ts") && !onFloor.includes("src/bundler/layered-build.test.ts"));
  // The other platforms keep the integration tests LINUX_TESTS does not name, and the tests of paths and files.
  assert.deepEqual(integration.filter((file) => !onWindows.includes(file) && !listed.includes(file)), []);
  for (const file of ["src/cli/args.test.ts", "src/cli/dev.test.ts", "src/cli/run.test.ts", "src/bundler/layered-build.test.ts"]) assert.ok(onWindows.includes(file), file);
});

test("a test uses the system by its own code or a test helper's, not by a comment or a type", () => {
  const uses = (files) => usesSystem("packages/framework/src/a.test.ts", (path) => files[path] ?? "");
  const one = (text) => uses({ "packages/framework/src/a.test.ts": text });
  assert.equal(one(`import { expect } from "vitest";\nprocess.env.X;\n`), false);
  assert.equal(one(`// process.platform\n/* "node:fs" */\nimport type { Server } from "node:http";\n`), false);
  assert.equal(one(`import { join } from "node:path";\n`), true);
  assert.equal(one(`if (process.platform === "darwin") {}\n`), true);
  const helper = "packages/framework/src/cli/test-project.ts";
  assert.equal(uses({ "packages/framework/src/a.test.ts": `import { x } from "./cli/test-project.js";\n`, [helper]: `import "node:fs";\n` }), true);
});

test("the Windows jobs hand vitest its file list without cmd.exe, within what Windows takes", () => {
  // npm runs a script through cmd.exe, which fails over 8,191 characters; a process takes 32,767.
  const text = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const job = text.slice(text.indexOf("\n  windows:\n")).split(/\n {2}(?=[\w-]+:\n)/)[1];
  assert.match(job, /node \.\.\/\.\.\/node_modules\/vitest\/vitest\.mjs run \$FILES\n/, "test.yml");
  assert.doesNotMatch(job, /npm test [^\n]*\$FILES/, "test.yml");
  const { unit, integration } = frameworkFileGroups();
  assert.ok([...unit, ...integration].join(" ").length < 30_000, "pass the files another way before Windows refuses them");
});

test("every job that downloads Node takes the same one, held to the same checksum", () => {
  // The steps by platform: Windows in test.yml and compat-nightly.yml, Linux in test.yml and publish.yml.
  const steps = { "win-x64": [], "linux-x64": [] };
  for (const file of ["test.yml", "publish.yml", "compat-nightly.yml"]) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    for (const [, step] of text.matchAll(/\n {10}- id: node\n([\s\S]*?)\n {10}- id: modules\n/g)) {
      assert.match(step, /NODE: node-v22\.12\.0-[\s\S]*SHA256: [0-9a-f]{64}\n[\s\S]*sha256sum -c -/, file);
      // Strip optional step-level `if:` (e.g. proven-skip in compat-nightly.yml) when comparing the download block.
      const body = step.replace(/^ {12}if: .*\n/, "");
      steps[/NODE: node-v[\d.]+-(.*)/.exec(body)[1]].push(body);
    }
  }
  assert.equal(steps["win-x64"].length, 2);
  assert.equal(steps["linux-x64"].length, 2);
  for (const same of Object.values(steps)) assert.equal(new Set(same).size, 1);
});

test("the workflows restore and save the directory vitest keeps its module cache in", () => {
  const config = readFileSync(new URL("../packages/framework/vitest.config.ts", import.meta.url), "utf8");
  const [, directory] = /fsModuleCachePath: join\(homedir\(\), "([^"]+)"\)/.exec(config);
  assert.doesNotMatch(directory, /node_modules/, "npm ci deletes node_modules");
  let uses = 0;
  for (const file of ["test.yml", "publish.yml", "compat-nightly.yml"]) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    for (const [, path] of text.matchAll(/path: (.*)\n +key: vitest-modules-/g)) {
      assert.equal(path, `~/${directory}`, file);
      uses++;
    }
    assert.equal((text.match(/ key: vitest-modules-/g) ?? []).length, (text.match(/path: .*\n +key: vitest-modules-/g) ?? []).length, file);
  }
  assert.ok(uses >= 8, `${uses} uses found`);
});

test("a change to the installer gets modules of its own, a new proof and every test it installs for", () => {
  const installer = "scripts/install-tested-packages.mjs";
  let keys = 0;
  for (const file of ["test.yml", "compat-nightly.yml"]) {
    const text = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    const own = text.match(/ key: node-modules-.*-tested-packages-.*/g) ?? [];
    for (const key of own) assert.match(key, /hashFiles\([^)]*'scripts\/install-tested-packages\.mjs'\)/, `${file}: ${key}`);
    assert.ok(own.length > 0 && text.includes(`run: node ${installer}`), file);
    keys += own.length;
  }
  assert.equal(keys, 5, "each restore and save");
  for (const suite of ["framework", "scaffolders"]) {
    const check = checksFor({ event: "pull_request" }).find((c) => c.job === "windows" && c.suite === suite);
    const at = (blob) => checkKey(check, [...entries(), { mode: "100644", blob, path: installer }], image);
    assert.notEqual(at("one"), at("two"), suite);
    assert.ok(pullRequestSuites([installer]).includes(suite), suite);
  }
  const { unit } = frameworkFileGroups();
  const { files } = pullRequestFrameworkFiles([installer]);
  assert.deepEqual(unit.filter((file) => !files.includes(file)), []);
});

test("a push to main saves missing modules even when it reuses every result, so pull requests restore them", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const installs = testYml.match(/- id: install\n {8}if: .*/g);
  assert.equal(installs.length, 2, "Linux and Windows");
  for (const install of installs) {
    assert.ok(install.includes("(steps.decide.outputs.checks != ' ' || github.event_name != 'pull_request') && steps.modules.outputs.cache-hit != 'true'"), install);
  }
});

test("Node 24 Linux and macOS run in compat-nightly.yml rather than test.yml", async () => {
  const all = async () => "https://github.com/o/r/actions/runs/1";
  assert.equal(checks.filter((c) => c.job === "macos").length, 0, "no macOS in test.yml on pull requests");
  const onPush = await decide({ checks: checksFor({ event: "push" }), affected: ["framework", "scaffolders"], entries: entries(), env: image, proven: all });
  assert.equal(onPush.filter((c) => c.job === "macos").length, 0, "no macOS in test.yml on pushes");
  assert.ok(onPush.filter((c) => c.job === "linux" && c.suite === "framework").every((c) => !c.run));
  const nightly = readFileSync(new URL("../.github/workflows/compat-nightly.yml", import.meta.url), "utf8");
  assert.match(nightly, /node-v24\.|node-version: '24'/);
  assert.match(nightly, /runs-on: macos-latest/);
});

test("a framework-internal change asks a pull request for the framework's own suites only", () => {
  assert.deepEqual(pullRequestSuites(["packages/framework/src/cli/dev.ts"]), ["framework"]);
  assert.deepEqual(pullRequestSuites(["packages/framework/src/server/voice/s2s/call.ts", "packages/framework/src/x.test.ts"]), ["framework"]);
  for (const file of [
    "packages/framework/src/index.ts",
    "packages/framework/src/providers.ts",
    "packages/framework/src/orchestration.ts",
    "packages/framework/src/client/index.ts",
    "packages/framework/src/testing/index.ts",
    "packages/framework/src/public-api.txt",
    "packages/framework/package.json",
    "packages/framework/bin/curb.js",
    "packages/framework/scripts/build-dist.ts",
    "packages/framework/tsconfig.dist.json",
    "packages/framework/tsconfig.json",
    "packages/framework/index.html",
    "packages/framework/src/vite/preview-config.ts",
    "packages/framework/NOTICE",
  ]) {
    for (const suite of ["scaffolders", "scripts", "browser"]) {
      assert.ok(pullRequestSuites([file]).includes(suite), `${file} asks for ${suite}`);
    }
    // Source waits for the release for the suites that build or pack whole projects; what builds or ships
    // the tarball beside it does not.
    // So does the manifest, which asks for every suite, as the lockfile does.
    const waits = /^packages\/framework\/((src|bin)\/|package\.json$)/.test(file);
    for (const suite of RELEASE_ONLY) {
      assert.equal(pullRequestSuites([file]).includes(suite), !waits, `${file} and ${suite}`);
    }
  }
  // A framework file with a rule of its own keeps it: the README is checked by the tarball build.
  assert.deepEqual(pullRequestSuites(["packages/framework/README.md"]), ["package", "website"]);
  // A change to a dependent itself still asks for it.
  assert.ok(pullRequestSuites(["examples/insurance-agent/src/agent/agent.tsx"]).includes("examples"));
  assert.ok(pullRequestSuites(["compat/projects/a/package.json"]).includes("examples"));
  assert.ok(pullRequestSuites(["packages/create-curb.js/templates/default/package.json"]).includes("browser"));
  assert.ok(pullRequestSuites(["scripts/npm-package.mjs"]).includes("package"));
  // What asks for everything leaves only the release's suites to the release, unless the same pull
  // request changes what one of them runs on.
  for (const file of ["package-lock.json", "package.json", ".github/workflows/test.yml", "scripts/ci-key.mjs", "something/new.txt"]) {
    assert.deepEqual(pullRequestSuites([file]), SUITES.filter((suite) => !RELEASE_ONLY.includes(suite)), file);
  }
  assert.ok(pullRequestSuites(["package-lock.json", "examples/ops-agent/package.json"]).includes("examples"));
  assert.ok(pullRequestSuites(["package-lock.json", "scripts/npm-package.mjs"]).includes("package"));
});

test("the release runs what a push to main leaves out, and nothing is published without it", () => {
  assert.deepEqual(RELEASE_ONLY, ["examples", "smoke", "package"]);
  const onMain = runSuites({ event: "push", changed: null });
  assert.deepEqual(
    RELEASE_ONLY.filter((suite) => onMain.includes(suite)),
    [],
  );
  assert.deepEqual(onMain, ["framework", "scripts", "website"]);
  // Of the framework, a push to main runs the unit files; the release and a dispatch run every file.
  const unit = ["src/a.test.ts"];
  assert.deepEqual(pushedFrameworkFiles({ event: "push", changed: null, unit }), unit);
  assert.equal(pushedFrameworkFiles({ event: "push", changed: null, named: ["framework"], unit }), null);
  assert.equal(pushedFrameworkFiles({ event: "workflow_dispatch", changed: null, unit }), null);
  // A dispatch of test.yml runs everything else, the framework's integration tests included.
  const dispatched = runSuites({ event: "workflow_dispatch", changed: null });
  const publishYml = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  const verifies = [...publishYml.matchAll(/^ {14}CI_SUITES: (.*)$/gm)].flatMap((match) => match[1].split(" "));
  const released = runSuites({ event: "push", changed: null, named: verifies });
  assert.deepEqual(dispatched, SUITES.filter((suite) => ![...RELEASE_ONLY, "browser"].includes(suite)));
  // examples and smoke run in compat-nightly.yml; the static browser build runs in compat-nightly, and in verify unless its inputs are proven.
  const nightlyYml = readFileSync(new URL("../.github/workflows/compat-nightly.yml", import.meta.url), "utf8");
  for (const command of ["check:examples", "smoke:self-host", "smoke:examples", "check:browser"]) {
    assert.match(nightlyYml, new RegExp(`npm run ${command}\\b`), command);
  }
  assert.match(publishYml, /run: nice -n 19 npm run check:browser\n/);
  // So are the starter templates and the framework's integration tests.
  for (const suite of ["scaffolders", "framework", "browser"]) assert.ok(verifies.includes(suite) && released.includes(suite), `verify runs ${suite}`);
  assert.match(publishYml, /- id: scaffolders\n.*\n {12}run: nice -n 19 npm test --workspace packages\/create-curb\.js\n/);
  assert.match(publishYml, /FILES: \$\{\{ steps\.decide\.outputs\.files_framework \}\}\n {12}run: npm test --workspace packages\/framework -- \$FILES\n/);
  // package has no step condition in verify: it packs, installs and dry-runs on every release.
  assert.match(publishYml, /node scripts\/release-install-test\.mjs out\n/);
  assert.doesNotMatch(publishYml, /continue-on-error: true\n(?:      )?  (?:if|run): .*(check:browser|release-install)/);
  for (const job of ["tag", "publish", "release"]) {
    assert.match(publishYml, new RegExp(`\\n  ${job}:\\n[\\s\\S]*?needs: \\[[^\\]]*\\bverify\\b`), `${job} needs verify`);
  }
});

/**
 * The ids of the steps that can run at the same moment, one list per moment, for each job of a
 * workflow. A background step runs until the `wait` that names it, or `wait-all`; the steps of a
 * `parallel` group run beside each other and beside every background step still running.
 */
function overlaps(yml) {
  const moments = [];
  for (const job of yml.slice(yml.indexOf("\njobs:\n")).split(/^ {2}(?=[\w-]+:\n)/m).slice(1)) {
    const running = new Set();
    for (const step of job.split(/^ {6}- /m).slice(1)) {
      const waited = /^wait: \[?([\w, -]+)\]?\n/.exec(step);
      if (waited) for (const id of waited[1].split(/,\s*/)) assert.ok(running.delete(id), `wait: ${id} names a running step`);
      else if (step.startsWith("wait-all:")) running.clear();
      else if (step.startsWith("parallel:\n")) moments.push([...running, ...step.split(/^ {10}- /m).slice(1).map((member) => /^id: ([\w-]+)/.exec(member)?.[1] ?? "unnamed")]);
      else {
        const id = /^id: ([\w-]+)/.exec(step)?.[1] ?? "unnamed";
        moments.push([...running, id]);
        if (/^ {8}background: true$/m.test(step)) running.add(id);
      }
    }
    assert.deepEqual([...running], [], "every background step is waited for");
  }
  return moments;
}

test("steps that write the same files never run side by side", () => {
  const workflow = (file) => overlaps(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
  const moments = [...workflow("test.yml"), ...workflow("publish.yml")];
  const together = ["framework", "types", "scaffolders", "scripts", "browser"];
  assert.ok(moments.some((ids) => together.every((id) => ids.includes(id))), "what most pull requests run, side by side");
  for (const ids of moments) {
    assert.ok(ids.length <= 10, `GitHub runs at most ten steps at once: ${ids.join(", ")}`);
  }
});

test("a background step overlaps what follows it until it is waited for", () => {
  const step = (id) => `      - id: ${id}\n        background: true\n        run: x\n`;
  const job = (steps) => `name: x\n\njobs:\n  one:\n    steps:\n${steps}`;
  assert.deepEqual(overlaps(job(`${step("a")}${step("b")}      - wait: a\n${step("c")}      - wait-all:\n      - run: y\n`)), [["a"], ["a", "b"], ["b", "c"], ["unnamed"]]);
  assert.throws(() => overlaps(job(step("a"))), /every background step is waited for/);
  assert.throws(() => overlaps(job(`      - wait: a\n`)), /names a running step/);
});

test("every check has exactly one step and one proof in its job", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const jobs = Object.fromEntries(
    testYml.slice(testYml.indexOf("\njobs:\n")).split(/^ {2}(?=[\w-]+:\n)/m).slice(1).map((body) => [body.split(":")[0], body]),
  );
  const jobOf = { linux: "test", website: "test", windows: "windows" };
  for (const name of Object.values(jobOf)) {
    // ready is a plain step (default success()), after the install and before every check.
    assert.match(jobs[name], /- id: ready\n {8}run: /, `${name} has its ready step`);
  }
  for (const event of ["pull_request", "push"]) {
    for (const { job, suite } of checksFor({ event })) {
      const body = jobs[jobOf[job]];
      // The site's check is decided by a step of its own in the Linux job, for its own Node.
      const from = `steps\\.${job === "website" ? "site" : "decide"}\\.outputs`;
      assert.equal((body.match(new RegExp(`- id: ${suite}\\n`, "g")) ?? []).length, 1, `${job} runs ${suite} once`);
      assert.match(body, new RegExp(`contains\\(${from}\\.checks, ' ${suite} '\\)`), `${job} runs ${suite} only when asked`);
      assert.equal((body.match(new RegExp(`name: pass-\\$\\{\\{ ${from}\\.key_${suite} \\}\\}`, "g")) ?? []).length, 1, `${job} proves ${suite} once`);
      // The check runs only on a good setup, and its proof uploads only when its own step succeeded.
      assert.match(body, new RegExp(`- id: ${suite}\\n(?: {8,}.*\\n)*? {8,}if: \\$\\{\\{ !cancelled\\(\\) && steps\\.ready\\.outcome == 'success' && contains\\(`));
      assert.match(body, new RegExp(`- id: ${suite}\\n[\\s\\S]*?- if: \\$\\{\\{ !cancelled\\(\\) && steps\\.${suite}\\.outcome == 'success' \\}\\}\\n {8,}uses: actions/upload-artifact@`));
    }
  }
});

test("matrices group a job's checks per Node version, with each check's key", async () => {
  const decided = await decide({ checks: checksFor({ event: "push" }), affected: ["framework", "website"], entries: entries(), env: image, proven: async () => null });
  const out = matrices(decided);
  const linux = JSON.parse(out.linux).include;
  assert.deepEqual(linux.map((e) => e.node), ["22.12"]);
  assert.equal(linux[0].checks, " framework types ");
  assert.match(linux[0].key_framework, /^framework-[0-9a-f]{40}$/);
  assert.equal(out["linux-runs"], "true");
  const none = matrices(await decide({ checks, affected: ["website"], entries: entries(), env: image, proven: async () => null }));
  assert.equal(none["linux-runs"], "false");
  assert.deepEqual(JSON.parse(none.linux), { include: [] });
  assert.equal(none["website-runs"], "true");
});

test("test.yml runs Linux on the engines floor (Node 22.12) in a single job without sharding", () => {
  const nodes = (event) => [...new Set(checksFor({ event }).filter((c) => c.job === "linux").map((c) => c.node))];
  assert.deepEqual(nodes("pull_request"), ["22.12"]);
  assert.deepEqual(nodes("push"), ["22.12"]);
});

/** A fake artifacts API answering with these artifacts. */
const api = (artifacts, ok = true) => async () => ({ ok, json: async () => ({ artifacts }) });
const artifact = (name, run = {}) => ({
  name,
  expired: false,
  workflow_run: { id: 42, repository_id: 7, head_repository_id: 7, ...run },
});
const proofs = (fetchImpl) => githubProofs({ token: "t", repository: "o/r", repositoryId: 7, fetchImpl });

test("a proof counts only from a run of this repository, unexpired, under the exact name", async () => {
  assert.equal(await proofs(api([artifact("pass-k")]))("k"), "https://github.com/o/r/actions/runs/42");
  assert.equal(await proofs(api([artifact("pass-k", { head_repository_id: 99 })]))("k"), null, "a fork's pull request");
  assert.equal(await proofs(api([artifact("pass-k", { repository_id: 99 })]))("k"), null, "another repository");
  assert.equal(await proofs(api([{ ...artifact("pass-k"), expired: true }]))("k"), null, "expired");
  assert.equal(await proofs(api([artifact("pass-k2")]))("k"), null, "another key");
  assert.equal(await proofs(api([], false))("k"), null, "an API error runs the check");
  assert.equal(await proofs(async () => { throw new Error("ECONNRESET"); })("k"), null, "a failed request runs the check");
});

test("a pull request's framework check runs the test files its change reaches, and its key names them", async () => {
  const some = await decide({ checks, affected: ["framework"], entries: entries(), env: image, proven: async () => null, frameworkFiles: ["src/a.test.ts"] });
  const all = await decide({ checks, affected: ["framework"], entries: entries(), env: image, proven: async () => null });
  const framework = (decided) => decided.find((c) => c.suite === "framework");
  assert.deepEqual(framework(some).files, ["src/a.test.ts"]);
  assert.notEqual(framework(some).key, framework(all).key);
  assert.equal(JSON.parse(matrices(some).linux).include[0].files_framework, "src/a.test.ts");
  assert.equal(JSON.parse(matrices(all).linux).include[0].files_framework, undefined, "no list: every file");
  const none = await decide({ checks, affected: ["framework"], entries: entries(), env: image, proven: async () => null, frameworkFiles: [] });
  assert.equal(framework(none).run, false);
  assert.equal(framework(none).why, "no unit test reaches the change; the integration tests run in the release");
  assert.equal(none.find((c) => c.suite === "types").run, true, "the type check still runs");
});

test("a pull request runs the unit tests its change reaches, and the CLI smoke test only for a CLI change", () => {
  const core = pullRequestFrameworkFiles(["packages/framework/src/components.tsx"]);
  assert.ok(core.files.includes("src/compiler.test.tsx"), "a unit test it reaches");
  assert.ok(!core.files.includes("src/cli/check.test.ts"), "integration tests run in the release");
  assert.ok(!core.files.includes("src/cli/args.test.ts"), "no smoke without a CLI change");
  const cli = pullRequestFrameworkFiles(["packages/framework/src/cli/info.ts"]);
  assert.ok(cli.files.includes("src/cli/args.test.ts"), "the CLI smoke test");
  assert.ok(!cli.files.includes("src/cli/dev.test.ts"));
  assert.ok(pullRequestFrameworkFiles(["packages/framework/src/bundler/layers.ts"]).smoke);
  // A unit test whose imports reach a module that runs git is still a unit test.
  assert.ok(pullRequestFrameworkFiles(["packages/framework/src/testing/results.ts"]).files.includes("src/testing/results.test.ts"));
});

test("calls played in real time run on a pull request only when it changes what they are about", () => {
  const src = "packages/framework/src";
  const voice = `${src}/server/voice/livekit-host`;
  const played = (changed) => pullRequestFrameworkFiles([changed]).files.filter((file) => /echo-session|noisy-microphone/.test(file));
  const echo = "src/server/voice/livekit-host/echo-session.test.tsx";
  const noisy = ["browser", "phone"].map((kind) => `src/server/voice/livekit-host/noisy-microphone-${kind}.test.tsx`);
  assert.deepEqual(played(`${src}/components.tsx`), []);
  for (const file of ["echo-guard", "echo-matcher", "echo-canceller", "turn-boundary", "noise-guard", "reply-audio", "reply-cut", "host"]) {
    assert.ok(existsSync(fileURLToPath(new URL(`../${voice}/${file}.ts`, import.meta.url))), file);
    assert.deepEqual(played(`${voice}/${file}.ts`), [echo, ...noisy], file);
  }
  assert.deepEqual(played(`${src}/server/voice/relay-host/relay-call-room.ts`), [echo, ...noisy]);
  assert.deepEqual(played(`${src}/test-fixtures/synthetic-voice.ts`), [echo, ...noisy]);
  assert.deepEqual(played(`${src}/test-fixtures/noisy-calls.tsx`), noisy);
  assert.deepEqual(played(`${voice}/noisy-microphone-phone.test.tsx`), noisy);
  assert.deepEqual(played(`${voice}/echo-session.test.tsx`), [echo]);
  // Left out of other pull requests, so they must still run before a release.
  for (const test of Object.keys(RUNS_ON_CHANGE)) {
    assert.ok(RELEASE_ONLY_TESTS[test], test);
    assert.ok(LINUX_TESTS.includes(test), test);
    assert.ok(frameworkFileGroups().integration.includes(test.slice("packages/framework/".length)), test);
  }
});

test("test.yml runs a single Node 22.12 Linux job without matrix sharding", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  assert.match(testYml, /CI_NODE: '22\.12'/);
  assert.doesNotMatch(testYml, /^\s*suites:/m, "no matrix suite sharding");
});

test("publish.yml verify reuses test.yml proofs via ci-key.mjs", () => {
  const publishYml = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  assert.match(publishYml, /actions: read/);
  assert.match(publishYml, /run: node scripts\/ci-key\.mjs/);
  assert.match(publishYml, /contains\(steps\.decide\.outputs\.checks, ' framework '\)/);
});

test("files that change shared state run isolated; the rest share modules; a path inside another goes with it", () => {
  const texts = {
    "packages/framework/src/a.test.ts": "vi.mock('./x.js')",
    "packages/framework/src/a.test.tsx": "plain",
    "packages/framework/src/b.test.ts": "process.env.KEY = 'x'",
    "packages/framework/src/c.test.ts": "plain",
    "packages/framework/src/d.test.ts": "vi.resetModules()",
  };
  const names = Object.keys(texts).map((p) => p.slice("packages/framework/".length));
  const { shared, isolated } = splitByIsolation(names, (p) => texts[p], names);
  assert.deepEqual(shared, ["src/c.test.ts"]);
  assert.deepEqual(isolated, ["src/a.test.ts", "src/a.test.tsx", "src/b.test.ts", "src/d.test.ts"]);
});

test("the three files that failed when sharing modules run isolated", () => {
  const { isolated } = pullRequestFrameworkFiles(["packages/framework/src/components.tsx"]);
  for (const file of ["src/voice-lifecycle.test.tsx", "src/voice-host-rate-limit.test.ts", "src/cli/test-mixed-mcp.test.ts"]) {
    assert.ok(isolated.includes(file), file);
  }
});

test("the framework step runs everything without a list, and the listed files in one Vitest pass via vitest.config.ts projects", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  assert.match(testYml, /if \[ "\$ALL" = true \]; then exec npm test --workspace packages\/framework; fi/);
  assert.match(testYml, /exec npm test --workspace packages\/framework -- \$FILES/);
  // On Linux and Windows alike.
  assert.equal(testYml.match(/name: pass-\$\{\{ steps\.decide\.outputs\.key_framework_unit \}\}/g)?.length, 2);
  // The two framework uploads run side by side, so the second must not upload the first one's name.
  assert.equal(testYml.match(/steps\.decide\.outputs\.key_framework_unit != steps\.decide\.outputs\.key_framework \}\}/g)?.length, 2);
});

test("main reuses a PR's full unit-test proof and runs only the remaining integration files while uploading the full proof", async () => {
  const unitFiles = ["src/a.test.ts", "src/b.test.ts"];
  const integrationFiles = ["src/cli/dev.test.ts"];
  const prDecided = await decide({
    checks,
    affected: ["framework"],
    entries: entries(),
    env: image,
    proven: async () => null,
    frameworkFiles: [...unitFiles, "src/cli/args.test.ts"],
    frameworkUnitFiles: unitFiles,
    frameworkIntegrationFiles: integrationFiles,
  });
  const prFramework = prDecided.find((c) => c.suite === "framework");
  const expectedUnitKey = checkKey({ ...framework, files: unitFiles }, entries(), image);
  assert.equal(prFramework.unitKey, expectedUnitKey);
  assert.equal(JSON.parse(matrices(prDecided).linux).include[0].key_framework_unit, expectedUnitKey);

  // On main (push), when the full suite is unproven but the unit proof exists, run only integration
  // files while keeping the full suite key so uploading it proves the complete suite.
  const mainDecided = await decide({
    checks: checksFor({ event: "push" }),
    affected: ["framework"],
    entries: entries(),
    env: image,
    proven: async (k) => (k === expectedUnitKey ? "https://github.com/o/r/actions/runs/99" : null),
    frameworkUnitFiles: unitFiles,
    frameworkIntegrationFiles: integrationFiles,
  });
  const mainFramework = mainDecided.find((c) => c.suite === "framework");
  assert.equal(mainFramework.run, true);
  assert.deepEqual(mainFramework.files, integrationFiles);
  assert.equal(mainFramework.key, checkKey(framework, entries(), image));
  assert.match(mainFramework.why, /reused unit proof https:\/\/github\.com\/o\/r\/actions\/runs\/99; running 1 integration files/);
});

test("a listed file whose name an unlisted, isolated file contains runs isolated, since vitest would run both", () => {
  const texts = { "packages/framework/src/a.test.ts": "plain", "packages/framework/src/a.test.tsx": "vi.mock('./y.js')" };
  const { shared, isolated } = splitByIsolation(["src/a.test.ts"], (p) => texts[p], ["src/a.test.ts", "src/a.test.tsx"]);
  assert.deepEqual(shared, []);
  assert.deepEqual(isolated, ["src/a.test.ts"]);
});

test("global writes through a cast or an alias, process-wide setters and the clock count as shared state", () => {
  const isolated = (text) => splitByIsolation(["src/x.test.ts"], () => text, ["src/x.test.ts"]).isolated.length === 1;
  for (const text of [
    "(globalThis as { k?: number }).k = 1",
    "const scope = globalThis as unknown as { y: number }; scope.y = 2",
    "setGlobalDispatcher(agent)",
    "setBundledAgentRegistry(registry)",
    "Date.now = () => 0",
    "process.env.KEY ??= 'x'",
    "delete globalThis.WebSocket",
    "Object.assign(process.env, { A: '1' })",
    "process.env = { ...saved }",
    "trace.setGlobalTracerProvider(provider)",
    "globalThis.a.b = 1",
    "vi.doUnmock('./a')",
  ]) {
    assert.ok(isolated(text), text);
  }
  assert.ok(!isolated("const now = Date.now(); expect(globalThis.fetch).toBeDefined();"));
  assert.ok(splitByIsolation(["src/server/voice/providers.test.ts"], () => "plain", ["src/server/voice/providers.test.ts"]).isolated.length === 1);
});

test("spies, stubs and fake timers share modules: vitest.config.ts puts them back after every test", () => {
  const isolated = (text) => splitByIsolation(["src/x.test.ts"], () => text, ["src/x.test.ts"]).isolated.length === 1;
  for (const text of ["vi.spyOn(a, 'b')", "vi.stubEnv('A', '1')", "vi.stubGlobal('fetch', f)", "vi.useFakeTimers()"]) {
    assert.ok(!isolated(text), text);
  }
  const config = readFileSync(new URL("../packages/framework/vitest.config.ts", import.meta.url), "utf8");
  for (const option of ["restoreMocks: true", "unstubEnvs: true", "unstubGlobals: true", "./src/test-fixtures/restore-timers.ts"]) {
    assert.ok(config.includes(option), option);
  }
});

test("every test isolated by name still exists, so a rename cannot silently share its modules", () => {
  for (const file of ISOLATED_BY_NAME) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), file);
  }
});
