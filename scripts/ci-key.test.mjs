import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkKey, checksFor, decide, githubProofs, matrices } from "./ci-key.mjs";
import { compare, plan, reportedFiles, shardCounts, testFiles } from "./ci-shards.mjs";

/** A small checkout: each path with a blob id. */
const tree = {
  "package-lock.json": "lock1",
  "package.json": "root1",
  ".github/workflows/test.yml": "wf1",
  "scripts/ci-key.mjs": "key1",
  "scripts/affected.mjs": "aff1",
  "scripts/ci-shards.mjs": "sh1",
  "scripts/ci-timings.json": "tim1",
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

const framework = { suite: "framework", runsOn: "ubuntu-24.04", node: "22.12", shard: "1/4" };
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
    ["the shard planner", { "scripts/ci-shards.mjs": "sh2" }],
    ["the shard timings", { "scripts/ci-timings.json": "tim2" }],
    ["an unknown file", { "something/new.txt": "x" }],
  ]) {
    assert.notEqual(key(framework, changes), base, what);
  }
  assert.notEqual(key(framework, {}, { ...image, ImageVersion: "20261207.1" }), base, "the runner image");
  assert.notEqual(key({ ...framework, node: "24" }), base, "the Node version");
  assert.notEqual(key({ ...framework, runsOn: "macos-latest" }), base, "the runner");
  assert.notEqual(key({ ...framework, shard: "2/4" }), base, "the shard");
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
  // Only the framework's shards read the shard plan.
  assert.equal(key(examples, { "scripts/ci-timings.json": "tim2" }), key(examples));
  const website = { suite: "website", runsOn: "ubuntu-24.04", node: "24" };
  assert.equal(key(website, { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }), key(website));
});

test("a key holds the files a suite's tests read, beyond what affected.mjs maps to it", () => {
  const scaffolders = { suite: "scaffolders", runsOn: "ubuntu-24.04", node: "22.12" };
  // template-check runs the framework's CLI; scaffold.test reads the agent guide.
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
  // The site reads CHANGELOG.md, which affected.mjs ignores.
  const website = { suite: "website", runsOn: "ubuntu-24.04", node: "24" };
  assert.notEqual(key(website, { "CHANGELOG.md": "c2" }), key(website));
  // The scripts suite reads the framework's test file list, and everything else.
  const scripts = { suite: "scripts", runsOn: "ubuntu-24.04", node: "22.12" };
  assert.notEqual(key(scripts, { "packages/framework/src/new.test.ts": "t1" }), key(scripts));
});

test("the type check reads what the framework suite reads", () => {
  const types = { suite: "types", runsOn: "ubuntu-24.04", node: "22.12" };
  assert.notEqual(key(types, { "packages/framework/src/index.ts": "src2" }), key(types));
  assert.equal(key(types, { "examples/insurance-agent/src/agent/agent.tsx": "ex2" }), key(types));
  assert.match(key(types), /^types-[0-9a-f]{40}$/);
});

const checks = checksFor({ event: "pull_request", shards: { linux: 2, macos: 1 } });

test("a check runs when affected and unproven, and is reused when proven", async () => {
  const provenKey = checkKey({ ...checks.find((c) => c.suite === "framework" && c.shard === "1/2") }, entries(), image);
  const decided = await decide({
    checks,
    affected: ["framework", "examples"],
    entries: entries(),
    env: image,
    proven: async (k) => (k === provenKey ? "https://github.com/o/r/actions/runs/1" : null),
  });
  const by = (job, suite, shard) => decided.find((c) => c.job === job && c.suite === suite && (c.shard ?? "") === (shard ?? ""));
  assert.equal(by("test", "framework", "1/2").run, false);
  assert.equal(by("test", "framework", "1/2").why, "reused https://github.com/o/r/actions/runs/1");
  assert.equal(by("test", "framework", "2/2").run, true);
  assert.equal(by("test", "types").run, true, "the type check follows the framework suite");
  assert.equal(by("test", "examples").run, true);
  assert.equal(by("test", "website") ?? by("website", "website").run, false);
  assert.equal(by("test-macos", "framework", "1/1").run, true);
  assert.equal(by("test", "scaffolders").run, false, "not affected");
});

test("a macOS check reuses a proof only on a pull request; main runs it", async () => {
  const all = async () => "https://github.com/o/r/actions/runs/1";
  const onPush = await decide({ checks: checksFor({ event: "push", shards: { linux: 2, macos: 1 } }), affected: ["framework"], entries: entries(), env: image, proven: all, event: "push" });
  assert.ok(onPush.filter((c) => c.job === "test-macos" && c.suite === "framework").every((c) => c.run));
  assert.ok(onPush.filter((c) => c.job === "test" && c.suite === "framework").every((c) => !c.run));
  const onPr = await decide({ checks, affected: ["framework"], entries: entries(), env: image, proven: all, event: "pull_request" });
  assert.ok(onPr.filter((c) => c.job === "test-macos").every((c) => !c.run));
});

test("every check has the step that runs it, so no proof is earned by running nothing", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const jobs = Object.fromEntries(
    testYml.slice(testYml.indexOf("\njobs:\n")).split(/^ {2}(?=[\w-]+:\n)/m).slice(1).map((body) => [body.split(":")[0], body]),
  );
  for (const event of ["pull_request", "push"]) {
    for (const { job, suite } of checksFor({ event, shards: shardCounts })) {
      if (job === "website") {
        assert.match(jobs.website, /run: npm test\n {8}working-directory: website/);
        continue;
      }
      const steps = jobs[job].match(new RegExp(`if: matrix\\.suite == '${suite}'`, "g")) ?? [];
      assert.equal(steps.length, 1, `${job} has ${steps.length} steps for ${suite}`);
    }
  }
});

test("matrices list only the checks that run, and say when a job has none", async () => {
  const decided = await decide({ checks, affected: ["website"], entries: entries(), env: image, proven: async () => null });
  const out = matrices(decided);
  assert.equal(out["test-runs"], "false");
  assert.deepEqual(JSON.parse(out.test), { include: [] });
  assert.equal(out["website-runs"], "true");
  const [entry] = JSON.parse(out.website).include;
  assert.equal(entry.suite, "website");
  assert.match(entry.key, /^website-[0-9a-f]{40}$/);
});

test("a pull request runs the engines floor; main runs 24 too", () => {
  const nodes = (event) => [...new Set(checksFor({ event, shards: shardCounts }).filter((c) => c.job === "test").map((c) => c.node))];
  assert.deepEqual(nodes("pull_request"), ["22.12"]);
  assert.deepEqual(nodes("push"), ["22.12", "24"]);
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

test("the workflow uploads a proof only after every step of a check", () => {
  const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
  const jobs = testYml.slice(testYml.indexOf("\njobs:\n")).split(/^ {2}(?=[\w-]+:\n)/m).slice(1);
  for (const job of jobs.filter((body) => /^(test|test-macos|package|website):/.test(body))) {
    const uploads = [...job.matchAll(/actions\/upload-artifact@/g)];
    assert.equal(uploads.length, 1, job.split("\n")[0]);
    const after = job.slice(job.indexOf("actions/upload-artifact@"));
    assert.doesNotMatch(after, /^ {6}- (run|uses):/m, `${job.split("\n")[0]} runs a step after its proof`);
    assert.match(after, /name: pass-\$\{\{ matrix\.key \}\}/);
    const upload = job.slice(job.lastIndexOf("\n      - ", job.indexOf("actions/upload-artifact@")));
    assert.doesNotMatch(upload.split("\n      - ")[1] ?? "", /if:/, "the proof step must keep the default success() condition");
  }
});

test("every framework test file is in exactly one shard, at every count", () => {
  const files = testFiles();
  assert.ok(files.length > 100, `found ${files.length} test files`);
  for (const count of [1, 2, 3, 4, 6, 8]) {
    const shards = plan(files, {}, count);
    const all = shards.flatMap((shard) => shard.files);
    assert.deepEqual([...all].sort(), files, `${count} shards`);
  }
});

test("shards balance by measured time and a new file still gets one", () => {
  const timings = { "src/a.test.ts": 100, "src/b.test.ts": 60, "src/c.test.ts": 40 };
  const shards = plan(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/new.test.ts"], timings, 2);
  // The new file counts as the median, 60 ms: a=100 | b=60, new=60 | then c=40 joins the lighter a.
  assert.deepEqual(shards.map((s) => s.files), [["src/a.test.ts", "src/c.test.ts"], ["src/b.test.ts", "src/new.test.ts"]]);
});

test("files contained in one another form one unit however they chain", () => {
  const files = ["src/a.test.ts", "src/a.test.tsx", "src/b.test.ts", "src/b.test.tsx", "src/x/src/a.test.ts"];
  const timings = Object.fromEntries(files.map((f) => [f, 10]));
  for (const count of [2, 3, 4]) {
    const shards = plan([...files, "src/c.test.ts", "src/d.test.ts", "src/e.test.ts"], timings, count);
    const holder = shards.find((s) => s.files.includes("src/a.test.ts"));
    for (const f of ["src/a.test.tsx", "src/x/src/a.test.ts"]) assert.ok(holder.files.includes(f), `${f} at ${count}`);
  }
});

test("a file whose path another contains shares that file's shard, since vitest filters by substring", () => {
  const files = ["src/a.test.ts", "src/a.test.tsx", "src/b.test.ts", "src/c.test.ts"];
  const timings = { "src/a.test.ts": 10, "src/a.test.tsx": 10, "src/b.test.ts": 15, "src/c.test.ts": 15 };
  for (const shards of [plan(files, timings, 2), plan(files, timings, 3)]) {
    const holder = shards.find((s) => s.files.includes("src/a.test.ts"));
    assert.ok(holder.files.includes("src/a.test.tsx"));
  }
});

test("a shard with no file is refused, because vitest would run them all", () => {
  assert.throws(() => plan(["src/a.test.ts"], {}, 2), /has no test file/);
});

test("verification finds a lost, an extra and a repeated file", () => {
  const ran = reportedFiles({ testResults: [{ name: "/w/packages/framework/src/a.test.ts" }, { name: "/w/packages/framework/src/x.test.ts" }, { name: "/w/packages/framework/src/x.test.ts" }] }, "/w/packages/framework");
  const result = compare(["src/a.test.ts", "src/b.test.ts"], ran);
  assert.deepEqual(result, { missing: ["src/b.test.ts"], extra: ["src/x.test.ts", "src/x.test.ts"], twice: ["src/x.test.ts"], ok: false });
  assert.equal(compare(["src/a.test.ts"], ["src/a.test.ts"]).ok, true);
});
