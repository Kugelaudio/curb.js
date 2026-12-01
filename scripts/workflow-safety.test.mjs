// A fork's pull request is code nobody here has reviewed, and a self-hosted runner persists between
// jobs. So every job names a GitHub-hosted runner, a fresh machine per job. Skipping a job for a fork
// is no way out: gate passes a skipped job, so a fork could merge untested. The checks below read
// every workflow as text, as publish-workflow.test.mjs does.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workflows = fileURLToPath(new URL("../.github/workflows", import.meta.url));

/** A GitHub-hosted image label. A list, a group, an expression or any other label is not. */
const isHosted = (runsOn) => typeof runsOn === "string" && /^(ubuntu|windows|macos)-[\w.-]+$/.test(runsOn);

/** `{ name, body }` for each job of a workflow's text. */
function jobsOf(text) {
  const parts = text.slice(text.indexOf("\njobs:\n")).split(/^ {2}([\w-]+):\n/m);
  return parts.slice(1).flatMap((part, index, all) => (index % 2 ? [] : [{ name: part, body: all[index + 1] }]));
}

/** Everything after `runs-on:`, or null for a job that has none, such as a reusable workflow's. */
const runsOnOf = ({ body }) => /^ {4}runs-on:(.*)$/m.exec(body)?.[1].trim() ?? null;

const allJobs = readdirSync(workflows).flatMap((file) =>
  jobsOf(readFileSync(join(workflows, file), "utf8")).map((job) => ({ ...job, file, runsOn: runsOnOf(job) })),
);

test("the parser still finds the jobs", () => {
  const names = allJobs.map(({ file, name }) => `${file}:${name}`);
  for (const job of ["pages.yml:build", "pages.yml:deploy", "test.yml:affected", "test.yml:gate", "test.yml:test"]) {
    assert.ok(names.includes(job), job);
  }
});

test("every job in every workflow runs on a GitHub-hosted runner", () => {
  for (const { file, name, runsOn } of allJobs) {
    assert.ok(isHosted(runsOn), `${file}: job ${name} has runs-on ${runsOn}. Name a GitHub-hosted image.`);
  }
});

test("the check refuses a runs-on that can reach a self-hosted runner", () => {
  for (const runsOn of [
    "curb-js-runner",
    "self-hosted",
    "[self-hosted, linux]",
    "${{ matrix.runner }}",
    "${{ github.event_name == 'push' && 'some-runner' || 'ubuntu-24.04' }}",
    "",
    null,
  ]) {
    assert.equal(isHosted(runsOn), false, String(runsOn));
  }
  assert.equal(isHosted("ubuntu-24.04"), true);
  assert.equal(isHosted("macos-latest"), true);
});

test("the check sees a job added at the end of a workflow, and one with no runs-on", () => {
  const text = "name: x\n\njobs:\n  one:\n    runs-on: ubuntu-24.04\n  two:\n    uses: ./.github/workflows/x.yml\n";
  const jobs = jobsOf(text);
  assert.deepEqual(jobs.map(({ name }) => name), ["one", "two"]);
  assert.equal(isHosted(runsOnOf(jobs[1])), false);
});

test("no job is skipped for a fork, because gate would pass it", () => {
  for (const { file, name, body } of allJobs) {
    const conditions = body.split("\n").filter((line) => /^\s*(- )?if:/.test(line));
    for (const condition of conditions) {
      assert.doesNotMatch(condition, /head\.repo|\.fork\b|github\.repository/, `${file}: job ${name}`);
    }
  }
});

test("every checkout leaves no credentials behind", () => {
  for (const { file, name, body } of allJobs) {
    for (const [step] of body.matchAll(/^ {6}- uses: actions\/checkout@.*\n(?: {8}.*\n)*/gm)) {
      assert.match(step, /^ {10}persist-credentials: false$/m, `${file}: job ${name}`);
    }
  }
});
