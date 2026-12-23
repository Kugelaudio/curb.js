import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { closure, isIntegration, reached, resolve, SMOKE_TEST, spawnRoots, testFiles, trackedFiles } from "./ci-graph.mjs";

const P = "packages/framework/";
const tracked = trackedFiles();
const roots = spawnRoots();
const graph = (file) => closure(`${P}${file}`, { tracked, roots });
const reaches = (change) => reached(change, { tracked, roots }).map((path) => path.slice(P.length));

test("the spawn roots are the CLI shim and every module layout.ts loads by path", () => {
  assert.ok(roots.includes(`${P}bin/curb.js`));
  for (const module of ["src/index.ts", "src/cli/main.ts", "src/cli/dev-child.ts", "src/bundler/hosted-runtime.ts"]) {
    assert.ok(roots.includes(`${P}${module}`), module);
  }
});

test("imports resolve the way TypeScript and tsx do; packages are left to the lockfile", () => {
  const exists = (path) => ["packages/framework/src/a.ts", "packages/framework/src/b/index.tsx", "packages/framework/src/c.json"].includes(path);
  assert.equal(resolve(`${P}src/x.ts`, "./a.js", exists), `${P}src/a.ts`);
  assert.equal(resolve(`${P}src/x.ts`, "./b", exists), `${P}src/b/index.tsx`);
  assert.equal(resolve(`${P}src/x/y.ts`, "@/a.js", exists), `${P}src/a.ts`);
  assert.equal(resolve(`${P}src/x.ts`, "./c.json", exists), `${P}src/c.json`);
  assert.equal(resolve(`${P}src/x.ts`, "react", exists), null);
  assert.equal(resolve(`${P}src/x.ts`, "./missing.js", exists), undefined);
});

test("repository paths have forward slashes on Windows too, or no lookup there matches", () => {
  const source = readFileSync(new URL("./ci-graph.mjs", import.meta.url), "utf8");
  const [, names] = /import \{([^}]*)\} from "node:path";/.exec(source);
  assert.deepEqual(names.split(",").map((name) => name.trim()), ["join", "posix"]);
  // The platform's join is for the disk alone.
  for (const [call] of source.matchAll(/(?<!posix)(?<![.\w])join\([^,)]*/g)) assert.equal(call, "join(ROOT");
});

test("a test that starts the CLI reads what the CLI loads, and the package's own files", () => {
  const { files, broad } = graph("src/cli/check.test.ts");
  assert.equal(broad, false);
  for (const path of ["src/cli/main.ts", "src/cli/info.ts", "src/layout.ts", "src/index.ts", "package.json", "bin/curb.js"]) {
    assert.ok(files.has(`${P}${path}`), path);
  }
});

test("a test reaches itself, and the fixtures and the lockfile reach every test", () => {
  assert.ok(reaches([`${P}src/cli/info.test.ts`]).includes("src/cli/info.test.ts"));
  const all = testFiles(tracked).length;
  assert.equal(reaches([`${P}src/test-fixtures/project/src/agent/agent.tsx`]).length, all);
  assert.equal(reaches(["package-lock.json"]).length, all);
  assert.equal(reaches([`${P}vitest.config.ts`]).length, all);
  // So does a change to how the tests run.
  assert.equal(reaches([".github/workflows/test.yml"]).length, all);
  assert.equal(reaches(["scripts/ci-key.mjs"]).length, all);
});

test("a change the CLI never loads leaves the CLI tests the graph can judge out", () => {
  const picked = reaches([`${P}src/browser/serve-static.ts`]);
  assert.ok(!picked.includes("src/cli/check.test.ts"));
  assert.ok(picked.length < testFiles(tracked).length / 2, `${picked.length} test files`);
});

test("a test that reads or runs files by a path it builds always runs", () => {
  for (const file of ["src/public-api.test.ts", "src/cli/dev.test.ts", "src/bundler/layered-build.test.ts"]) {
    assert.equal(graph(file).broad, true, file);
  }
  // public-api.test.ts reads the entry points and the CLI through a TypeScript program and resolve():
  for (const change of ["src/index.ts", "src/cli/main.ts", "src/public-api.txt"]) {
    assert.ok(reaches([`${P}${change}`]).includes("src/public-api.test.ts"), change);
  }
});

test("code a test names and runs counts with what it imports", () => {
  // browser-safe.test.ts bundles ./index.ts; wire.ts is what it imports.
  assert.ok(reaches([`${P}src/wire.ts`]).includes("src/client/browser-safe.test.ts"));
  // orchestration.node.test.ts imports the voice worker by a path.
  assert.ok(reaches([`${P}src/hosted/serve-call.ts`]).includes("src/orchestration.node.test.ts"));
});

test("a change the CLI loads reaches the tests that start it", () => {
  const picked = reaches([`${P}src/cli/info.ts`]);
  for (const path of ["src/cli/info.test.ts", "src/cli/check.test.ts", "src/cli/dev.test.ts"]) assert.ok(picked.includes(path), path);
});

test("the preview page's code reaches the curb dev tests, which serve it", () => {
  assert.ok(reaches([`${P}src/blocks/procedure/preview.tsx`]).includes("src/cli/dev.test.ts"));
});

test("a build reaches the framework it bundles", () => {
  for (const change of ["src/index.ts", "src/server/voice/livekit-host/worker.ts"]) {
    assert.ok(reaches([`${P}${change}`]).includes("src/bundler/layered-build.test.ts"), change);
  }
});

test("a file a test names by path is an input: build-your-own copies the scaffolder template", () => {
  assert.ok(reaches(["packages/create-curb.js/templates/default/src/agent/agent.tsx"]).includes("src/cli/build-your-own.test.ts"));
});

test("a helper that starts the CLI reaches what the CLI loads", () => {
  const picked = reaches([`${P}src/cli/main.ts`]);
  for (const path of ["src/bundler/declarations.test.ts", "src/cli/check-env.test.tsx", "src/cli/voices.test.ts"]) assert.ok(picked.includes(path), path);
});

test("the framework imported by its own name resolves to its source", () => {
  assert.equal(resolve(`${P}src/x.ts`, "curb"), `${P}src/index.ts`);
  assert.equal(resolve(`${P}src/x.ts`, "curb/orchestration"), `${P}src/orchestration.ts`);
  const picked = reaches([`${P}src/orchestration.ts`]);
  for (const path of ["src/testing/start.test.ts", "src/cli/test-mixed-mcp.test.ts"]) assert.ok(picked.includes(path), path);
});

test("a deleted or renamed file runs every test", () => {
  assert.equal(reaches([`${P}src/no-such-file.ts`]).length, testFiles(tracked).length);
});

test("the fixture project every test runs with counts with the framework it imports", () => {
  for (const change of ["src/index.ts", "src/components.tsx"]) {
    assert.ok(reaches([`${P}${change}`]).includes("src/server/startup-check.test.ts"), change);
  }
});

test("integration tests are those that start Node or build", () => {
  for (const file of ["src/cli/check.test.ts", "src/bundler/layered-build.test.ts", "src/cli/dev.test.ts"]) {
    assert.equal(isIntegration(`${P}${file}`, { tracked, roots }), true, file);
  }
  assert.equal(isIntegration(`${P}src/compiler.test.tsx`, { tracked, roots }), false);
  // Tests the graph cannot fully judge, by words in comments or in the projects they write, are
  // still unit tests: they run on every pull request.
  // foundation.test.ts runs git, which is no integration either.
  // components.test and typecheck.test only say "node"; api-reference, call-trace and
  // built-on-curb-testing read source files as text, which reach the bundler only as data.
  for (const file of [
    "src/agent.node.test.ts",
    "src/testing/foundation.test.ts",
    "src/public-api.test.ts",
    "src/components.test.tsx",
    "src/cli/typecheck.test.ts",
    "src/api-reference.test.ts",
    "src/call-trace.test.ts",
    "src/cli/built-on-curb-testing.test.ts",
  ]) {
    assert.equal(isIntegration(`${P}${file}`, { tracked, roots }), false, file);
  }
  // Its imports reach a module that runs git, and through the CLI the bundler: still a unit test.
  assert.equal(isIntegration(`${P}src/testing/results.test.ts`, { tracked, roots }), false);
  // The smoke test starts the real CLI, and is fast.
  assert.equal(isIntegration(SMOKE_TEST, { tracked, roots }), true);
});
