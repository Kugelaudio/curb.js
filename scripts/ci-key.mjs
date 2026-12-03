#!/usr/bin/env node
// Decides which checks of test.yml run. A check is one suite (or one shard of it) on one runner and
// Node version. Its key is a hash of everything it reads: the blob id of every file that
// affected.mjs maps to its suite (a file no rule knows maps to every suite, so the lockfiles, the
// root manifest and this workflow are in every key), this script and affected.mjs themselves, the
// runner label, the Node version, the shard and the image of the runner deciding.
//
// A check runs when its suite is affected and no green result exists for its key. A green result is
// an artifact named `pass-<key>`, which a check uploads as its last step, only when every step before
// it passed. Only runs of this repository count: a fork's pull request cannot write a proof that
// another run trusts. So a push that leaves a suite's inputs alone reuses the result an earlier push
// proved, and main reuses what the pull request proved for the same inputs. Anyone who can push a
// branch here could write a proof by editing the workflow: the same trust as merging.
//
// publish.yml's verify job is not part of this: it runs every suite again before a release.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SUITES, affectedSuites } from "./affected.mjs";

/** Files every key reads, whatever affected.mjs maps them to. */
export const ALWAYS = ["scripts/ci-key.mjs", "scripts/affected.mjs"];

/** Files that decide which test files a framework shard runs. */
export const SHARDING = ["scripts/ci-shards.mjs", "scripts/ci-timings.json"];

/** The suite whose inputs a check reads: the type check reads what the framework suite reads. */
export const inputSuite = (suite) => (suite === "types" ? "framework" : suite);

/** What each suite reads, beyond what affected.mjs maps to it. affected.mjs answers "which suites
 * can this change break", for a pull request's scope; a key needs every file a suite's tests read,
 * which is more, and a fine-grained list of that keeps missing something: the framework's tests copy
 * the scaffolder template, the scaffolder tests run the framework's CLI, the site reads the CLI's
 * source and CHANGELOG.md, the scripts suite reads everything. So every suite reads all of
 * packages/, plus its own directories. A key with too many inputs only reruns; one with too few
 * skips wrongly. */
const PACKAGES = /^packages\//;
export const READS = {
  framework: [PACKAGES],
  scaffolders: [PACKAGES],
  scripts: [/./],
  examples: [PACKAGES, /^examples\//, /^scripts\//],
  compat: [PACKAGES, /^compat\//, /^scripts\//],
  smoke: [PACKAGES, /^examples\//, /^scripts\//],
  browser: [PACKAGES, /^scripts\//],
  package: [PACKAGES, /^scripts\//],
  website: [PACKAGES, /^website\//, /^[^/]+\.md$/],
};

/** The input entries of a suite, from `gitEntries`. */
export function suiteInputs(suite, entries) {
  const own = inputSuite(suite);
  const reads = READS[own] ?? [/./];
  // The shard plan decides only which files a framework shard runs (and the scripts suite tests it).
  if (own !== "framework" && own !== "scripts") entries = entries.filter(({ path }) => !SHARDING.includes(path));
  return entries.filter(
    ({ path }) =>
      ALWAYS.includes(path) ||
      (own === "framework" && SHARDING.includes(path)) ||
      reads.some((pattern) => pattern.test(path)) ||
      affectedSuites([path]).includes(own),
  );
}

/** The key of one check. `check` holds suite, runsOn, node and shard; `env` the runner's image. */
export function checkKey(check, entries, env = {}) {
  const hash = createHash("sha256");
  hash.update(`check ${check.suite} ${check.runsOn} node ${check.node} shard ${check.shard ?? "-"}\n`);
  hash.update(`image ${env.ImageOS ?? "-"} ${env.ImageVersion ?? "-"}\n`);
  for (const { mode, blob, path } of suiteInputs(check.suite, entries)) hash.update(`${mode} ${blob} ${path}\n`);
  return `${check.suite}-${hash.digest("hex").slice(0, 40)}`;
}

/** `git ls-files -s` of the checkout as `{ mode, blob, path }`, sorted by path. */
export function gitEntries(cwd = process.cwd()) {
  return execFileSync("git", ["ls-files", "-s", "-z"], { cwd, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t");
      const [mode, blob] = meta.split(" ");
      return { mode, blob, path };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The checks one kind of run asks for. A pull request runs the engines floor; main also runs 24. */
export function checksFor({ event, shards }) {
  const nodes = event === "pull_request" ? ["22.12"] : ["22.12", "24"];
  const linux = nodes.flatMap((node) => [
    ...Array.from({ length: shards.linux }, (_, i) => ({ suite: "framework", shard: `${i + 1}/${shards.linux}` })),
    { suite: "types" },
    { suite: "scaffolders" },
    { suite: "scripts" },
    { suite: "examples" },
    { suite: "compat" },
    { suite: "smoke" },
  ].map((check) => ({ ...check, job: "test", runsOn: "ubuntu-24.04", node })));
  const macos = [
    ...Array.from({ length: shards.macos }, (_, i) => ({ suite: "framework", shard: `${i + 1}/${shards.macos}` })),
    { suite: "scaffolders" },
  ].map((check) => ({ ...check, job: "test-macos", runsOn: "macos-latest", node: "22.12" }));
  const one = [
    { suite: "browser", job: "package" },
    { suite: "package", job: "package" },
  ].map((check) => ({ ...check, runsOn: "ubuntu-24.04", node: "22.12" }));
  const website = [{ suite: "website", job: "website", runsOn: "ubuntu-24.04", node: "24" }];
  return [...linux, ...macos, ...one, ...website];
}

/** Which checks run. `affected` is the suites the change can reach; `proven(key)` resolves to the
 * URL of a green run for that key, or null. The key names the image of the Linux runner deciding,
 * not the macOS one, so a macOS check reuses a proof only on pull requests (from any pull request
 * with the same key); every push to main runs it. */
export async function decide({ checks, affected, entries, env, proven, event = "pull_request" }) {
  const decided = [];
  for (const check of checks) {
    const key = checkKey(check, entries, env);
    if (!affected.includes(inputSuite(check.suite))) {
      decided.push({ ...check, key, run: false, why: "not affected" });
      continue;
    }
    if (check.runsOn.startsWith("macos") && event !== "pull_request") {
      decided.push({ ...check, key, run: true, why: "macOS runs on every push to main" });
      continue;
    }
    const url = await proven(key);
    decided.push({ ...check, key, run: !url, why: url ? `reused ${url}` : "no green result for these inputs" });
  }
  return decided;
}

/** A proof lookup against GitHub's artifacts API that trusts only runs of this repository. */
export function githubProofs({ token, repository, repositoryId, fetchImpl = fetch }) {
  return async (key) => {
    const url = `https://api.github.com/repos/${repository}/actions/artifacts?name=pass-${key}&per_page=20`;
    let artifacts;
    try {
      const response = await fetchImpl(url, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return null;
      ({ artifacts = [] } = await response.json());
    } catch {
      // A failed or stalled lookup is no proof: the check runs.
      return null;
    }
    const proof = artifacts.find(
      (artifact) =>
        !artifact.expired &&
        artifact.name === `pass-${key}` &&
        String(artifact.workflow_run?.repository_id) === String(repositoryId) &&
        String(artifact.workflow_run?.head_repository_id) === String(repositoryId),
    );
    return proof ? `https://github.com/${repository}/actions/runs/${proof.workflow_run.id}` : null;
  };
}

/** The matrix each job of test.yml reads: one entry per check that runs. */
export function matrices(decided) {
  const out = {};
  for (const job of ["test", "test-macos", "package", "website"]) {
    const include = decided
      .filter((check) => check.job === job && check.run)
      .map(({ suite, shard, node, key }) => ({ suite, shard: shard ?? "", node, key }));
    out[job] = JSON.stringify({ include });
    out[`${job}-runs`] = include.length ? "true" : "false";
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { shardCounts } = await import("./ci-shards.mjs");
  const event = process.env.GITHUB_EVENT_NAME ?? "push";
  // A pull request's checkout is its merge commit, so the first parent is the base it merges into.
  const affected =
    event === "pull_request"
      ? affectedSuites(
          execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean),
        )
      : SUITES;
  const trusted = process.env.GITHUB_TOKEN && process.env.CURB_PROOFS !== "off";
  const proven = trusted
    ? githubProofs({
        token: process.env.GITHUB_TOKEN,
        repository: process.env.GITHUB_REPOSITORY,
        repositoryId: process.env.GITHUB_REPOSITORY_ID,
      })
    : async () => null;
  const decided = await decide({
    checks: checksFor({ event, shards: shardCounts }),
    affected,
    entries: gitEntries(),
    env: process.env,
    proven,
    event,
  });
  for (const { job, suite, shard, node, run, why } of decided) {
    console.log(`${run ? "run   " : "skip  "} ${job} ${suite}${shard ? ` ${shard}` : ""} node ${node}: ${why}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(matrices(decided)).map(([name, value]) => `${name}=${value}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = decided
      .filter(({ why }) => why !== "not affected")
      .map(({ job, suite, shard, node, why }) => `| ${job} | ${suite} ${shard ?? ""} | ${node} | ${why} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| job | check | node | decision |\n|---|---|---|---|\n${rows.join("\n")}\n`);
  }
}
