#!/usr/bin/env node
// Decides which checks of test.yml run. A check is one suite on one runner and Node version, and all
// of a runner's checks run in one job, so the job installs once. Its key is a hash of everything it
// reads: the blob id of every file its suite reads (READS, and affected.mjs's map; a file no rule
// knows maps to every suite, so the lockfiles, the root manifest and this workflow are in every key),
// this script and affected.mjs themselves, the runner label, the Node version and the image of the
// runner deciding.
//
// What a pull request asks for: the suites its changes can affect. The ones that build or pack whole
// projects (examples, smoke, package) it asks for only when it changes what they alone run on, such as
// an example or the pack script: not for framework source, and not for a change that asks for
// everything, such as the lockfile. A change inside the framework (not its public surface) does not
// ask for the browser build either. publish.yml's verify job runs the Node 22.12 framework,
// scaffolders, scripts, types and browser checks (each unless already proven for the same inputs)
// and the tarball pack/install/dry-run before tagging, and
// compat-nightly.yml runs examples, smoke, browser, Node 24 Linux, macOS and Windows integration
// tests nightly and on workflow_dispatch. Windows asks for the same of its two suites, framework
// and scaffolders, as Linux does: unit tests here, and the integration tests and the scaffolder's
// in compat-nightly.yml. A pull request runs the Windows job only when it changes something that
// touches paths, processes or the filesystem (windowsNeeded): other code behaves the same as on
// Linux, and compat-nightly.yml runs Windows twice a week.
//
// A check runs when its suite is affected and no green result exists for its key. A green result is
// an artifact named `pass-<key>`, uploaded right after that check's own step passed, on a setup that
// succeeded. Only runs of this repository count: a fork's pull request cannot write a proof that
// another run trusts. So a push that leaves a suite's inputs alone reuses the result an earlier push
// proved, main reuses what the pull request proved for the same inputs, and publish.yml's verify
// job reuses the full-suite proofs from main before packing and dry-running the release tarballs.
// Anyone who can push a branch here could write a proof by editing the workflow: the same trust as
// merging.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SUITES, affectedSuites } from "./affected.mjs";
import { isIntegration, leftToOthers, needsIsolation, PACKAGE, reached, RUNS_ON_CHANGE, SMOKE_TEST, SMOKE_TRIGGER, spawnRoots, testFiles, trackedFiles, SYSTEM_API, usesSystem } from "./ci-graph.mjs";

/** Files every key reads, whatever affected.mjs maps them to. */
export const ALWAYS = ["scripts/ci-key.mjs", "scripts/affected.mjs", "scripts/ci-graph.mjs"];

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
/** Non-test files under packages/: framework test files, test fixtures, and vitest.config.ts are
 * excluded from `tsconfig.dist.json` and never read by scaffolders, examples, smoke,
 * browser, or package suites (the `framework`, `types`, and `scripts` suites still hash
 * all of packages/). create-curb's tests are not published either; only `scaffolders` runs them. */
const PACKAGES_RUNTIME = /^(?!packages\/framework\/(?:src\/(?:.*\.test\.tsx?|test-fixtures\/)|vitest\.config\.ts)$|packages\/create-curb\.js\/test\/)packages\//;
export const READS = {
  framework: [PACKAGES],
  scaffolders: [PACKAGES_RUNTIME, /^packages\/create-curb\.js\/test\//],
  scripts: [/./],
  examples: [PACKAGES_RUNTIME, /^examples\//, /^compat\//, /^scripts\//],
  smoke: [PACKAGES_RUNTIME, /^examples\//, /^scripts\//],
  browser: [PACKAGES_RUNTIME, /^scripts\//],
  package: [PACKAGES_RUNTIME, /^scripts\//],
  // The site does not build on the framework: it reads these files, and no others.
  website: [
    /^website\//,
    /^[^/]+\.md$/,
    /^packages\/framework\/docs\/agent-guide\//,
    /^packages\/(framework|create-curb\.js)\/(package\.json|README\.md)$/,
    /^packages\/create-curb\.js\/templates\/default\/AGENTS\.md$/,
    /^packages\/framework\/src\/cli\/main\.ts$/,
  ],
};

/** The input entries of a suite, from `gitEntries`. */
export function suiteInputs(suite, entries) {
  const own = inputSuite(suite);
  const reads = READS[own] ?? [/./];
  return entries.filter(
    ({ path }) =>
      ALWAYS.includes(path) ||
      reads.some((pattern) => pattern.test(path)) ||
      affectedSuites([path]).includes(own),
  );
}

/** The key of one check. `check` holds suite, runsOn and node; `env` the runner's image. */
export function checkKey(check, entries, env = {}) {
  const hash = createHash("sha256");
  hash.update(`check ${check.suite} ${check.runsOn} node ${check.node}\n`);
  // A pull request's framework check runs only the test files its change reaches: those are part of
  // what it proves.
  if (check.files) hash.update(`files ${check.files.join(" ")}\n`);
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

/** The suites built on the framework, which a framework-internal change does not ask for on a pull
 * request. */
export const DEPENDENTS = ["scaffolders", "scripts", "examples", "smoke", "browser", "package"];

/** What a project sees of the framework: its entry points and public API, its manifest and its CLI
 * shim. A change here asks for the suites built on it on a pull request too. */
export const PUBLIC_SURFACE = [
  /^packages\/framework\/src\/(index|orchestration|providers)\.ts$/,
  /^packages\/framework\/src\/(client|testing)\/index\.ts$/,
  /^packages\/framework\/src\/public-api\.txt$/,
  /^packages\/framework\/(package\.json|bin\/)/,
  // What builds the tarball and goes into it: only the package and browser checks run it.
  /^packages\/framework\/(scripts\/|tsconfig(\.dist)?\.json$|index\.html$|components\.json$|LICENSE$|NOTICE$|THIRD_PARTY_NOTICES\.md$)/,
  /^packages\/framework\/src\/vite\//,
];

/** The suites that build or pack whole projects: beside everything else they take a job past 90 s. A
 * push to main and a dispatch of test.yml do not run them, and a pull request does not ask for them
 * because of framework source or a change that asks for every suite. publish.yml's verify job runs
 * package (pack, release-install-test and dry-run) before tagging, and a failure blocks the publish;
 * compat-nightly.yml runs examples and smoke nightly and on dispatch. */
export const RELEASE_ONLY = ["examples", "smoke", "package"];

/** The framework files whose changes wait for the release for those suites. What builds the tarball
 * (scripts/, tsconfig, the manifest, licenses) still asks for them on the pull request. */
const FRAMEWORK_SOURCE = /^packages\/framework\/(src|bin)\//;

/** The suites affected.mjs gives any framework file with no rule of its own. */
const FRAMEWORK_DEFAULT = affectedSuites(["packages/framework/src/x.ts"]).join(" ");

/** The suites a pull request asks for: affected.mjs's, but a framework file that only the generic
 * framework rule covers asks for no RELEASE_ONLY suite when it is source, and for the framework's own
 * suites only when it is not public surface. A file that asks for every suite (the lockfile, a
 * manifest, test.yml, a file no rule knows) asks for no RELEASE_ONLY suite. Any other file with a rule of its own (the README, the manifest, the agent guide) keeps what its rule says. */
export function pullRequestSuites(files) {
  const suites = new Set();
  for (const file of files) {
    const generic = file.startsWith("packages/framework/") && affectedSuites([file]).join(" ") === FRAMEWORK_DEFAULT;
    const internal = generic && !PUBLIC_SURFACE.some((pattern) => pattern.test(file));
    const source = generic && FRAMEWORK_SOURCE.test(file);
    const everything = affectedSuites([file]).length === SUITES.length;
    for (const suite of affectedSuites([file])) {
      if (internal && DEPENDENTS.includes(suite)) continue;
      if ((source || everything) && RELEASE_ONLY.includes(suite)) continue;
      suites.add(suite);
    }
  }
  return SUITES.filter((suite) => suites.has(suite));
}

/** All framework unit and integration test files, relative to the package, sorted. */
export function frameworkFileGroups({ tracked = trackedFiles(), roots = spawnRoots() } = {}) {
  const all = testFiles(tracked);
  const unit = [];
  const integration = [];
  for (const test of all) {
    const rel = test.slice(PACKAGE.length);
    if (isIntegration(test, { tracked, roots })) integration.push(rel);
    else unit.push(rel);
  }
  return { unit, integration };
}

/** `files` (relative to the package) without those the job's runner leaves to another one. Every job but Windows' own
 * decides for Linux on the Node floor. */
export function runsHere(files, { job }) {
  const skipped = new Set(leftToOthers({ ci: true, platform: job === "windows" ? "win32" : "linux", node: "22.12.0" }));
  return files.filter((file) => !skipped.has(`${PACKAGE}${file}`));
}

/** The framework test files a pull request runs, relative to the package: the unit tests its
 * change reaches, the release-only tests about what it changes (RUNS_ON_CHANGE), and the CLI smoke
 * test when it changes the CLI, the bundler or the shim. */
export function pullRequestFrameworkFiles(changed, { tracked = trackedFiles(), roots = spawnRoots() } = {}) {
  const reachedFiles = reached(changed, { tracked, roots });
  const unit = reachedFiles.filter((test) => !isIntegration(test, { tracked, roots }));
  const smoke = changed.some((file) => SMOKE_TRIGGER.test(file));
  const about = Object.entries(RUNS_ON_CHANGE)
    .filter(([, pattern]) => changed.some((file) => pattern.test(file)))
    .map(([test]) => test);
  const files = [...new Set([...unit, ...about, ...(smoke ? [SMOKE_TEST] : [])])].sort().map((path) => path.slice(PACKAGE.length));
  return { files, ...splitByIsolation(files, undefined, testFiles(tracked).map((path) => path.slice(PACKAGE.length))), picked: reachedFiles.length, total: testFiles(tracked).length, unit: unit.length, smoke };
}

/** Changes that can matter on Windows whatever their text says: what is installed, how the tests
 * run, the command shim, and the scaffolder's own code, which writes projects to disk (not the text of what it writes). The website, which
 * Windows never builds, is left out. */
export const WINDOWS_ALWAYS = [
  /^(?!website\/)(.*\/)?(package\.json|package-lock\.json|tsconfig[^/]*\.json|vitest\.config\.ts|\.gitattributes)$/,
  /^\.github\/workflows\/test\.yml$/,
  /^scripts\/(ci-key|ci-graph|affected|install-tested-packages)\.mjs$/,
  /^packages\/framework\/bin\//,
  /^packages\/create-curb\.js\/(?!templates\/)/,
];

/** Source that can behave differently by system: what marks a test as such (SYSTEM_API), and the
 * builtins for files, processes, sockets and terminals imported without `node:`. */
const SYSTEM_SOURCE = new RegExp(
  `${SYSTEM_API.source}|["'](child_process|cluster|dgram|dns|fs|http|http2|https|module|net|os|path|process|readline|tls|tty|url|worker_threads)(/[\\w/]+)?["']`,
);

const FRAMEWORK_CODE = /^packages\/framework\/(src|scripts)\/.*\.(ts|tsx|js|mjs|cjs)$/;

/** Whether a pull request's changed files can behave differently on Windows than on Linux. A
 * deleted file counts: its text is gone. */
export function windowsNeeded(changed, { exists = existsSync, read = (path) => readFileSync(path, "utf8") } = {}) {
  return changed.some((file) => {
    if (WINDOWS_ALWAYS.some((pattern) => pattern.test(file))) return true;
    if (!FRAMEWORK_CODE.test(file)) return false;
    if (!exists(file)) return true;
    return /\.test\.tsx?$/.test(file) ? usesSystem(file, read) || SYSTEM_SOURCE.test(read(file)) : SYSTEM_SOURCE.test(read(file));
  });
}

/** test.yml's run of a push to main, which keeps to unit tests. publish.yml names its suites in
 * CI_SUITES, so it still gets those; so does a dispatch of test.yml. */
function mainPush({ event, changed, named }) {
  return !changed && event === "push" && !named;
}

/** The suites a push to main also leaves to the release: they build whole projects (the static
 * browser build, and the scaffolders suite, which builds every starter template). */
const NOT_ON_MAIN = [...RELEASE_ONLY, "browser", "scaffolders"];

/** The suites a run can ask for. A pull request: what its change reaches. A push to main: all but
 * NOT_ON_MAIN, which publish.yml runs. A dispatch: all but RELEASE_ONLY and the browser build, which
 * compat-nightly.yml and publish.yml run. A job that names its suites chooses among all of them. */
export function runSuites({ event, changed, named }) {
  if (changed) return pullRequestSuites(changed);
  if (mainPush({ event, changed, named })) return SUITES.filter((suite) => !NOT_ON_MAIN.includes(suite));
  return named ? SUITES : SUITES.filter((suite) => ![...RELEASE_ONLY, "browser"].includes(suite));
}

/** The framework test files a push to main runs: the unit tests, since the integration tests run in
 * the release. null: this run is not a push to main. */
export function pushedFrameworkFiles({ event, changed, named, unit }) {
  return mainPush({ event, changed, named }) ? unit : null;
}

/** The files that may share one module cache per worker (vitest --no-isolate) and those that run
 * isolated, because they change shared state. vitest takes a path as a substring filter, so a file
 * whose path another contains goes with it to the isolated run. */
export function splitByIsolation(files, read, allTests = testFiles().map((path) => path.slice(PACKAGE.length))) {
  const needs = (file) => needsIsolation(`${PACKAGE}${file}`, read);
  const isolated = new Set(files.filter(needs));
  // vitest takes each path as a substring filter, so a listed file also runs every test file whose
  // path contains it, listed or not: if one of those needs isolation, so does this run of it.
  for (const file of files) {
    if (allTests.some((other) => other !== file && other.includes(file) && needs(other))) isolated.add(file);
  }
  let moved = true;
  while (moved) {
    moved = false;
    for (const file of files) {
      if (isolated.has(file)) continue;
      if ([...isolated].some((other) => other.includes(file) || file.includes(other))) {
        isolated.add(file);
        moved = true;
      }
    }
  }
  return { shared: files.filter((file) => !isolated.has(file)), isolated: files.filter((file) => isolated.has(file)) };
}

/** The checks one kind of run asks for. test.yml runs every Linux suite in one job on the engines
 * floor (Node 22.12), with native Windows framework and scaffolder checks. Node 24 Linux and
 * macOS run in compat-nightly.yml. */
export function checksFor({ event }) {
  const linux = ["framework", "types", "scaffolders", "scripts", "examples", "smoke", "browser", "package"].map(
    (suite) => ({ suite, job: "linux", runsOn: "ubuntu-24.04", node: "22.12" }),
  );
  const website = [{ suite: "website", job: "website", runsOn: "ubuntu-24.04", node: "24" }];
  const windows = ["framework", "scaffolders"].map(
    (suite) => ({ suite, job: "windows", runsOn: "windows-latest", node: "22.12" }),
  );
  return [...linux, ...website, ...windows];
}

/** The checks the deciding job answers for. The Windows job decides its own; every other job decides
 * the rest. Of the Windows and Linux ones, only those CI_SUITES names. */
export function checksOf({ checks, job, named }) {
  return checks.filter((check) => {
    if ((check.job === "windows") !== (job === "windows")) return false;
    return check.job === "website" || !named || named.includes(check.suite);
  });
}

/** Which checks run. `affected` is the suites the change can reach; `proven(key)` resolves to the
 * URL of a green run for that key, or null. The key names the image of the Linux runner deciding,
 * not the macOS one, so a macOS check (main only) always runs. */
export async function decide({
  checks,
  affected,
  entries,
  env,
  proven,
  frameworkFiles = null,
  frameworkSplit = null,
  frameworkUnitFiles = null,
  frameworkIntegrationFiles = null,
}) {
  return Promise.all(
    checks.map(async (original) => {
      // On a pull request the framework check runs the test files the change reaches (null: all),
      // those that change no shared state sharing modules (frameworkSplit).
      const check =
        original.suite === "framework" && frameworkFiles ? { ...original, files: frameworkFiles, ...(frameworkSplit ?? {}) } : original;
      if (check.files && !check.files.length) {
        return { ...check, key: checkKey(check, entries, env), run: false, why: "no unit test reaches the change; the integration tests run in the release" };
      }
      const key = checkKey(check, entries, env);
      if (!affected.includes(inputSuite(check.suite))) {
        return { ...check, key, run: false, why: "not affected" };
      }
      if (check.runsOn.startsWith("macos")) {
        return { ...check, key, run: true, why: "macOS runs on every push to main" };
      }
      // When a pull request runs every non-integration unit test, also record the unit-set proof
      // key so main can reuse it and run only the remaining integration tests for the same tree.
      const coversAllUnit =
        original.suite === "framework" &&
        frameworkFiles &&
        frameworkUnitFiles &&
        frameworkUnitFiles.length > 0 &&
        frameworkUnitFiles.every((file) => frameworkFiles.includes(file));
      const unitKey = coversAllUnit ? checkKey({ ...original, files: frameworkUnitFiles }, entries, env) : undefined;
      const url = await proven(key);
      if (url) {
        return { ...check, key, ...(unitKey ? { unitKey } : {}), run: false, why: `reused ${url}` };
      }
      // On main (full framework suite), if a trusted run already proved every non-integration unit
      // test for this exact tree, run only the remaining integration files and still upload `key`
      // (proving the complete suite once integration passes).
      if (
        original.suite === "framework" &&
        !frameworkFiles &&
        frameworkUnitFiles &&
        frameworkUnitFiles.length > 0 &&
        frameworkIntegrationFiles &&
        frameworkIntegrationFiles.length > 0
      ) {
        const pushUnitKey = checkKey({ ...original, files: frameworkUnitFiles }, entries, env);
        const unitUrl = await proven(pushUnitKey);
        if (unitUrl) {
          return {
            ...check,
            files: frameworkIntegrationFiles,
            key,
            run: true,
            why: `reused unit proof ${unitUrl}; running ${frameworkIntegrationFiles.length} integration files`,
          };
        }
      }
      return { ...check, key, ...(unitKey ? { unitKey } : {}), run: true, why: "no green result for these inputs" };
    }),
  );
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

/** One job's checks on one Node version as step outputs: `checks` (" a b ", " " for none), `key_<suite>` and
 * `files_<suite>`. */
export function legOutputs(decided, job, node) {
  const entry = JSON.parse(matrices(decided)[job]).include.find((e) => e.node === node) ?? { checks: " " };
  return Object.entries(entry)
    .filter(([name]) => name !== "node")
    .map(([name, value]) => `${name}=${value}`);
}

/** The matrix each job of test.yml reads: one entry per runner and Node version that has a check to
 * run, naming its checks (" a b ", padded so `contains` matches whole names) and each one's key. */
export function matrices(decided) {
  const out = {};
  for (const job of ["linux", "macos", "website", "windows"]) {
    const groups = new Map();
    for (const check of decided.filter((c) => c.job === job && c.run)) {
      const entry = groups.get(check.node) ?? { node: check.node, checks: " " };
      entry.checks += `${check.suite} `;
      entry[`key_${check.suite}`] = check.key;
      if (check.unitKey) entry[`key_${check.suite}_unit`] = check.unitKey;
      if (check.files) entry[`files_${check.suite}`] = check.files.join(" ");
      if (check.shared) entry[`shared_${check.suite}`] = check.shared.join(" ");
      if (check.isolated) entry[`isolated_${check.suite}`] = check.isolated.join(" ");
      groups.set(check.node, entry);
    }
    const include = [...groups.values()];
    out[job] = JSON.stringify({ include });
    out[`${job}-runs`] = include.length ? "true" : "false";
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const event = process.env.GITHUB_EVENT_NAME ?? "push";
  // A pull request's checkout is its merge commit, so the first parent is the base it merges into.
  const changed =
    event === "pull_request"
      ? execFileSync("git", ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean)
      : null;
  // The Windows job asks this before it sets anything up: `node scripts/ci-key.mjs windows-needed`.
  if (process.argv[2] === "windows-needed") {
    const needed = !changed || windowsNeeded(changed);
    console.log(needed ? "Windows runs" : "Windows skipped: no change to paths, processes or the filesystem");
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `needed=${needed}\n`);
    process.exit(0);
  }
  // publish.yml and test.yml's website decision name the suites they decide.
  const suites = process.env.CI_SUITES?.split(" ");
  const affected = runSuites({ event, changed, named: suites });
  const checks = checksOf({ checks: checksFor({ event }), job: process.env.CI_JOB, named: suites });
  // A pull request runs the framework's unit test files its change reaches by the import graph
  // (scripts/ci-graph.mjs), and one CLI smoke test when it changes the CLI, the bundler or the shim.
  // A push to main runs every unit test file. The integration tests (processes, builds) run in the
  // release and on a dispatch, which run every test file.
  let frameworkFiles = null;
  let frameworkSplit = null;
  let frameworkUnitFiles = null;
  let frameworkIntegrationFiles = null;
  // The import graph takes seconds, so only the job that runs the framework's tests builds it.
  if (affected.includes("framework") && checks.some((check) => check.suite === "framework")) {
    const groups = frameworkFileGroups();
    const job = process.env.CI_JOB;
    frameworkUnitFiles = runsHere(groups.unit, { job });
    frameworkIntegrationFiles = runsHere(groups.integration, { job });
    if (changed) {
      const { files, shared, isolated, picked, total, unit, smoke } = pullRequestFrameworkFiles(changed);
      frameworkFiles = runsHere(files, { job });
      frameworkSplit = { shared: runsHere(shared, { job }), isolated: runsHere(isolated, { job }) };
      console.log(
        `framework: ${picked} of ${total} test files reach the change; ` +
          `${unit} unit tests run here${smoke ? " with the CLI smoke test" : ""}, the integration tests in the release`,
      );
    }
    const pushed = pushedFrameworkFiles({ event, changed, named: suites, unit: frameworkUnitFiles });
    if (pushed) {
      frameworkFiles = pushed;
      frameworkSplit = splitByIsolation(pushed);
      console.log(`framework: ${pushed.length} unit test files run here, ${frameworkIntegrationFiles.length} integration files in the release`);
    }
  }
  const trusted = process.env.GITHUB_TOKEN && process.env.CURB_PROOFS !== "off";
  const proven = trusted
    ? githubProofs({
        token: process.env.GITHUB_TOKEN,
        repository: process.env.GITHUB_REPOSITORY,
        repositoryId: process.env.GITHUB_REPOSITORY_ID,
      })
    : async () => null;
  const decided = await decide({
    checks,
    affected,
    entries: gitEntries(),
    env: process.env,
    proven,
    frameworkFiles,
    frameworkSplit,
    frameworkUnitFiles,
    frameworkIntegrationFiles,
  });
  for (const { job, suite, node, run, why } of decided) {
    console.log(`${run ? "run   " : "skip  "} ${job} ${suite} node ${node}: ${why}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(matrices(decided)).map(([name, value]) => `${name}=${value}`);
    // A job that decides runs its own checks: its Node version's entry, flat.
    if (process.env.CI_NODE) lines.push(...legOutputs(decided, process.env.CI_JOB ?? "linux", process.env.CI_NODE));
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = decided
      .filter(({ why }) => why !== "not affected")
      .map(({ job, suite, node, why }) => `| ${job} | ${suite} | ${node} | ${why} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| job | check | node | decision |\n|---|---|---|---|\n${rows.join("\n")}\n`);
  }
}
