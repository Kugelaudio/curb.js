#!/usr/bin/env node
// Maps the files a pull request changes to the test suites it can affect. test.yml reads
// the result, so a pull request runs only those. A file no rule knows runs everything, so
// a new path can never skip a test by accident.

import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const SUITES = ["framework", "scaffolders", "scripts", "examples", "smoke", "browser", "package", "website"];

const IGNORED = [
  /^packages\/framework\/docs\/(?!agent-guide\/)/,
  /^\.github\/(assets|ISSUE_TEMPLATE)\//,
  /^\.github\/(dependabot\.yml|AGENTS\.md)$/,
  /^(?!README\.md$)[^/]+\.md$/,
  /^(LICENSE|NOTICE|\.gitignore|cliff\.toml)$/,
];

const RULES = [
  // The site renders the agent guide, and website/src/seo.test.ts holds every README and both
  // manifests to its tagline.
  // scripts/dependency-pins.test.mjs reads every lockfile and both published manifests.
  [/^website\/package-lock\.json$/, ["scripts", "website"]],
  // The framework's tests read the agent guide too (build-your-own, the API reference, what the model
  // receives).
  [/^packages\/framework\/docs\/agent-guide\//, ["framework", "website"]],
  [/^(website\/|README\.md$)/, ["website"]],
  // scripts/pages-workflow.test.mjs and scripts/workflow-safety.test.mjs read it, so an edit can fail them.
  [/^\.github\/workflows\/pages\.yml$/, ["scripts", "website"]],
  [/^packages\/(framework|create-curb\.js)\/README\.md$/, ["package", "website"]],
  [/^packages\/framework\/package\.json$/, ["framework", "scaffolders", "scripts", "examples", "smoke", "browser", "package", "website"]],
  [/^packages\/create-curb\.js\/package\.json$/, ["scaffolders", "scripts", "package", "website"]],
  // Framework test files, test fixtures, and Vitest config are never shipped or read by examples,
  // smoke, browser, or tarball packaging (`tsconfig.dist.json` excludes them).
  [/^packages\/framework\/(?:src\/(?:.*\.test\.tsx?|test-fixtures\/)|vitest\.config\.ts)$/, ["framework"]],
  [/^packages\/framework\//, ["framework", "scaffolders", "scripts", "examples", "smoke", "browser", "package"]],
  // src/testing/nova-template.test.ts plays calls of the Nova template itself.
  [/^packages\/create-curb\.js\/templates\/nova\/src\//, ["framework", "scaffolders", "browser", "package"]],
  [/^packages\/create-curb\.js\/templates\//, ["scaffolders", "browser", "package"]],
  // Neither shipped in the tarball nor read by another suite.
  [/^packages\/create-curb\.js\/test\//, ["scaffolders"]],
  [/^packages\/create-curb\.js\//, ["scaffolders", "package"]],
  // scripts/check-projects.test.mjs reads every project and both smoke scripts, to hold that each project
  // that needs a build has one, so a change to any of them runs the scripts suite too.
  // The smoke tests build the insurance agent and play the reference examples' calls.
  [/^examples\/(insurance-agent|self-host-sip|mastra-brain)\//, ["scripts", "examples", "smoke"]],
  [/^(examples|compat)\//, ["scripts", "examples"]],
  // scripts/pr-rules.test.mjs reads the template, so an edit to it can fail that test.
  [/^\.github\/(workflows\/(publish|published|pr-rules|compat-nightly)\.yml|pull_request_template\.md)$/, ["scripts"]],
  [/^scripts\/check-projects\./, ["scripts", "examples"]],
  [/^scripts\/(self-host-smoke|reference-examples-smoke)\./, ["scripts", "smoke"]],
  [/^scripts\/lib\/mock-llm\./, ["smoke"]],
  // It decides what the Windows and macOS jobs of these two suites have installed.
  [/^scripts\/install-tested-packages\.mjs$/, ["framework", "scaffolders", "scripts"]],
  [/^scripts\/browser-build-check\./, ["scripts", "browser"]],
  [/^scripts\/(npm-package|release-install-test|release-version)\./, ["scripts", "package"]],
  // These decide which checks run, and how: like this workflow, a change runs everything.
  [/^scripts\/(ci-key|ci-graph|affected)\.mjs$/, SUITES],
  [/^scripts\//, ["scripts"]],
];

/** The suites these changed files can affect, in the order of SUITES. */
export function affectedSuites(files) {
  const suites = new Set();
  for (const file of files) {
    if (IGNORED.some((pattern) => pattern.test(file))) continue;
    const rule = RULES.find(([pattern]) => pattern.test(file));
    for (const suite of rule ? rule[1] : SUITES) suites.add(suite);
  }
  return SUITES.filter((suite) => suites.has(suite));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A pull request's checkout is its merge commit, so the first parent is the base it merges into.
  const files =
    process.env.GITHUB_EVENT_NAME === "pull_request"
      ? execFileSync("git", ["diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"], { encoding: "utf8" })
          .split("\n")
          .filter(Boolean)
      : null;
  const suites = files ? affectedSuites(files) : SUITES;
  console.log(`suites: ${suites.join(" ") || "none"}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `suites=${suites.join(" ")}\n`);
  }
}
