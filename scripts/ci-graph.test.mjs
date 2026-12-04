import assert from "node:assert/strict";
import { test } from "node:test";

import { closure, reached, resolve, spawnRoots, testFiles, trackedFiles } from "./ci-graph.mjs";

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
});

test("a change the CLI never loads leaves the CLI tests out", () => {
  const picked = reaches([`${P}src/browser/serve-static.ts`]);
  assert.ok(!picked.includes("src/cli/check.test.ts"));
  assert.ok(!picked.includes("src/cli/dev.test.ts"));
  assert.ok(picked.length < testFiles(tracked).length / 2, `${picked.length} test files`);
});

test("a change the CLI loads reaches the tests that start it", () => {
  const picked = reaches([`${P}src/cli/info.ts`]);
  for (const path of ["src/cli/info.test.ts", "src/cli/check.test.ts", "src/cli/dev.test.ts"]) assert.ok(picked.includes(path), path);
});

test("the preview page's code reaches the curb dev tests, which serve it", () => {
  assert.ok(reaches([`${P}src/blocks/procedure/preview.tsx`]).includes("src/cli/dev.test.ts"));
});

test("a build reaches the framework it bundles", () => {
  const { files } = graph("src/bundler/layered-build.test.ts");
  assert.ok(files.has(`${P}src/index.ts`));
  assert.ok(files.has(`${P}src/server/voice/livekit-host/worker.ts`));
});

test("a file a test names by path is an input: build-your-own copies the scaffolder template", () => {
  const { files } = graph("src/cli/build-your-own.test.ts");
  assert.ok([...files].some((path) => path.startsWith("packages/create-curb.js/templates/default/")));
});
