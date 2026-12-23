import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { SUITES, affectedSuites } from "./affected.mjs";

test("docs the site does not render run nothing", () => {
  assert.deepEqual(
    affectedSuites(["CONTRIBUTING.md", "packages/framework/docs/build-verification.md", ".github/assets/logo.png"]),
    [],
  );
});

test("repository settings no test reads run nothing", () => {
  for (const file of [".github/dependabot.yml", ".github/AGENTS.md", ".github/ISSUE_TEMPLATE/bug_report.md"]) {
    assert.deepEqual(affectedSuites([file]), []);
  }
});

test("what the site reads runs the website suite", () => {
  for (const file of ["website/src/pages/index.astro", "README.md"]) {
    assert.deepEqual(affectedSuites([file]), ["website"]);
  }
  // The framework's tests read the agent guide as well.
  assert.deepEqual(affectedSuites(["packages/framework/docs/agent-guide/tools.md"]), ["framework", "website"]);
});

test("the manifests the site checks run the website suite with their own suites", () => {
  assert.ok(affectedSuites(["packages/framework/package.json"]).includes("website"));
  assert.ok(affectedSuites(["packages/framework/package.json"]).includes("framework"));
  assert.deepEqual(affectedSuites(["packages/create-curb.js/package.json"]), ["scaffolders", "scripts", "package", "website"]);
  assert.ok(affectedSuites(["packages/framework/package.json"]).includes("scripts"));
  assert.deepEqual(affectedSuites(["website/package-lock.json"]), ["scripts", "website"]);
  assert.deepEqual(affectedSuites(["packages/framework/README.md"]), ["package", "website"]);
  assert.deepEqual(affectedSuites(["packages/create-curb.js/README.md"]), ["package", "website"]);
  assert.ok(!affectedSuites(["packages/framework/src/index.ts"]).includes("website"));
});

test("create-curb tests run only the scaffolder checks", () => {
  assert.deepEqual(affectedSuites(["packages/create-curb.js/test/scaffold.test.mjs"]), ["scaffolders"]);
});

test("framework code runs what is built on it", () => {
  assert.deepEqual(affectedSuites(["packages/framework/src/index.ts"]), [
    "framework",
    "scaffolders",
    "scripts",
    "examples",
    "smoke",
    "browser",
    "package",
  ]);
});

test("the starter project is what the static browser build runs on", () => {
  assert.ok(affectedSuites(["packages/framework/src/browser/browser-build.ts"]).includes("browser"));
  assert.ok(affectedSuites(["packages/create-curb.js/templates/default/package.json"]).includes("browser"));
  assert.deepEqual(affectedSuites(["scripts/browser-build-check.mjs"]), ["scripts", "browser"]);
});

test("the files the scripts suite tests run that suite", () => {
  for (const file of ["workflows/publish.yml", "workflows/pr-rules.yml", "pull_request_template.md"]) {
    assert.deepEqual(affectedSuites([`.github/${file}`]), ["scripts"]);
  }
});

test("the pages workflow runs the site and the tests that read it", () => {
  assert.deepEqual(affectedSuites([".github/workflows/pages.yml"]), ["scripts", "website"]);
});

test("the release notes config runs nothing", () => {
  assert.deepEqual(affectedSuites(["cliff.toml"]), []);
});

test("a scaffolder runs the scaffolder tests and packs what it ships", () => {
  assert.deepEqual(affectedSuites(["packages/create-curb.js/bin/create-curb.js"]), ["scaffolders", "package"]);
  assert.deepEqual(affectedSuites(["packages/create-curb.js/templates/default/README.md"]), [
    "scaffolders",
    "browser",
    "package",
  ]);
});

// The scripts suite holds that each project that needs a build has one (check-projects.test.mjs), from every
// project's directory, manifest and sources and from the smoke scripts, so each of those runs it. A
// project added or deleted is its files added or deleted: the diff names them either way.
test("an example or a frozen project runs the examples and the scripts, and the ones the smoke tests use run those too", () => {
  for (const project of ["examples/pipeline", "examples/new-agent", "compat/projects/1.4.33"]) {
    for (const file of ["package.json", "src/agent/agent.tsx", "src/other.ts"]) {
      assert.deepEqual(affectedSuites([`${project}/${file}`]), ["scripts", "examples"], `${project}/${file}`);
    }
  }
  for (const example of ["insurance-agent", "self-host-sip", "mastra-brain"]) {
    for (const file of ["package.json", "src/agent/agent.tsx"]) {
      assert.deepEqual(affectedSuites([`examples/${example}/${file}`]), ["scripts", "examples", "smoke"], `${example}/${file}`);
    }
  }
  for (const file of ["self-host-smoke.mjs", "reference-examples-smoke.mjs"]) {
    assert.deepEqual(affectedSuites([`scripts/${file}`]), ["scripts", "smoke"]);
  }
  assert.deepEqual(affectedSuites(["scripts/lib/mock-llm.mjs"]), ["smoke"]);
});

test("the installer of the Windows and macOS jobs runs the suites it installs for", () => {
  assert.deepEqual(affectedSuites(["scripts/install-tested-packages.mjs"]), ["framework", "scaffolders", "scripts"]);
});

test("a script runs what depends on it", () => {
  for (const file of ["npm-package", "release-install-test", "release-version"]) {
    assert.deepEqual(affectedSuites([`scripts/${file}.mjs`]), ["scripts", "package"]);
  }
  assert.deepEqual(affectedSuites(["scripts/check-projects.mjs"]), ["scripts", "examples"]);
});

test("the lockfile, the root manifest, this workflow and any unknown file run everything", () => {
  for (const file of [
    "package-lock.json",
    "package.json",
    ".github/workflows/test.yml",
    ".github/workflows/new.yml",
    ".github/CODEOWNERS",
    "something/new.txt",
  ]) {
    assert.deepEqual(affectedSuites([file]), SUITES);
  }
});

test("the docs of a package do not pack it", () => {
  assert.ok(!affectedSuites(["packages/framework/docs/agent-guide/tools.md"]).includes("package"));
});

test("several files add up", () => {
  assert.deepEqual(affectedSuites(["compat/projects/a/package.json", "CONTRIBUTING.md", "scripts/x.mjs"]), [
    "scripts",
    "examples",
  ]);
});

const testYml = readFileSync(new URL("../.github/workflows/test.yml", import.meta.url), "utf8");
const gateJob = testYml.slice(testYml.indexOf("\n  gate:\n"));

/** Runs gate's own script, the way a GitHub step does, with these job results. */
function gate(results) {
  const script = /run: \|\n((?:          .*\n)+)/.exec(gateJob)[1];
  return spawnSync("bash", ["-e", "-c", script], { env: { ...process.env, WINDOWS: "success", ...results } }).status;
}

test("gate is skipped only when its script would pass, and waits for every job", () => {
  assert.match(gateJob, /needs: \[test, website, windows\]/);
  const condition = /^ {4}if: \$\{\{ always\(\) && (.*) \}\}$/m.exec(gateJob)[1];
  const runs = new Function("TEST", "WEBSITE", "WINDOWS", `return ${condition
    .replaceAll("needs.test.result", "TEST")
    .replaceAll("needs.website.result", "WEBSITE")
    .replaceAll("needs.windows.result", "WINDOWS")};`);
  const results = ["success", "failure", "cancelled", "skipped"];
  for (const TEST of results) {
    for (const WEBSITE of results) {
      for (const WINDOWS of results) {
        const pass = TEST === "success" && WINDOWS === "success" && ["success", "skipped"].includes(WEBSITE);
        assert.equal(runs(TEST, WEBSITE, WINDOWS), !pass, `test ${TEST}, website ${WEBSITE}, windows ${WINDOWS}`);
        assert.equal(gate({ TEST, WEBSITE, WINDOWS }), pass ? 0 : 1);
      }
    }
  }
  assert.match(gateJob, /TEST: \$\{\{ needs\.test\.result \}\}/);
  assert.match(gateJob, /WEBSITE: \$\{\{ needs\.website\.result \}\}/);
  assert.match(gateJob, /WINDOWS: \$\{\{ needs\.windows\.result \}\}/);
});

test("gate fails when the website suite fails, and when it is cancelled", () => {
  for (const WEBSITE of ["failure", "cancelled"]) {
    for (const TEST of ["success", "skipped"]) {
      assert.equal(gate({ TEST, WEBSITE }), 1, `test ${TEST}, website ${WEBSITE}`);
    }
  }
});

test("gate fails when the Linux job fails, and when it is cancelled", () => {
  for (const TEST of ["failure", "cancelled"]) {
    assert.equal(gate({ TEST, WEBSITE: "success" }), 1, `test ${TEST}`);
  }
});

test("gate fails when the Linux job fails, whatever the website suite did", () => {
  assert.equal(gate({ TEST: "failure", WEBSITE: "success" }), 1);
  assert.equal(gate({ TEST: "failure", WEBSITE: "skipped" }), 1);
});

test("gate passes a website suite that was not needed, and needs the Linux job, which decides", () => {
  assert.equal(gate({ TEST: "success", WEBSITE: "success" }), 0);
  assert.equal(gate({ TEST: "success", WEBSITE: "skipped" }), 0, "website is skipped when test's decide step says no website check is needed");
  assert.equal(gate({ TEST: "skipped", WEBSITE: "success" }), 1, "the Linux job decides; skipped is no answer");
});

test("a change only the website suite covers installs nothing in a pull request's Linux job", () => {
  // The node_modules restore runs beside the decide step, so it cannot wait for the answer; the install does.
  assert.match(testYml, /- id: decide\n(?: {12,}.*\n)+(?: {10}- .*\n(?: {12,}.*\n)+)*? {10}- id: modules\n/, "decide and the restore, side by side");
  assert.match(testYml, /- id: install\n {8}if: \$\{\{ \(steps\.decide\.outputs\.checks != ' ' \|\| github\.event_name != 'pull_request'\) && steps\.modules\.outputs\.cache-hit != 'true' \}\}\n {8}run: \|\n {10}npm ci/);
  assert.deepEqual(affectedSuites(["README.md"]).join(" "), "website");
});

test("the scripts that decide which checks run ask for every suite, as the workflow does", () => {
  for (const file of ["scripts/ci-key.mjs", "scripts/ci-graph.mjs", "scripts/affected.mjs"]) {
    assert.deepEqual(affectedSuites([file]), SUITES, file);
  }
  assert.deepEqual(affectedSuites(["scripts/ci-key.test.mjs"]), ["scripts"]);
});
