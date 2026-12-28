// The channel a run releases to comes from the same expression everywhere, and a preview dispatch
// needs nothing but the channel. The checks below read publish.yml as text.
//
// A tarball path in a workflow must reach npm as a path. npm reads a bare `out/x.tgz` as the
// GitHub repository out/x.tgz and fails in git, which no check caught before the first release
// run, because a path written any other way passes. So this runs real `npm publish --dry-run`
// with each path exactly as the workflows spell it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const workflows = fileURLToPath(new URL("../.github/workflows", import.meta.url));

/** The quoted `.tgz` arguments of every npm command in a workflow's text. */
export function npmTarballArgs(text) {
  return text
    .split("\n")
    .filter((line) => /(^|\s)npm\s/.test(line))
    .flatMap((line) => [...line.matchAll(/"([^"\s]+\.tgz)"/g)].map((match) => match[1]));
}

const publishYml = readFileSync(join(workflows, "publish.yml"), "utf8");
const testYml = readFileSync(join(workflows, "test.yml"), "utf8");

/** The text of one job, up to the next job or the end of the file. */
function job(name) {
  const start = publishYml.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `publish.yml has no ${name} job`);
  const next = publishYml.slice(start + 1).search(/\n {2}[a-z]+:\n/);
  return next === -1 ? publishYml.slice(start) : publishYml.slice(start, start + 1 + next);
}

/** What a job's `needs:` lists. */
function needs(name) {
  const list = /^ {4}needs: \[(.*)\]$/m.exec(job(name))?.[1];
  assert.ok(list, `the ${name} job has no needs list`);
  return list.split(", ");
}

/** Runs the tag job's script with a stand-in for gh: GET_REF is what the lookup prints, and it fails
 * when empty, the way gh does on a 404. POST_FAILS makes the create fail. */
function runTagStep(t, { getRef = "", postFails = false }) {
  const script = /run: \|\n((?: {10}.*\n)+)/.exec(job("tag"))?.[1].replace(/^ {10}/gm, "");
  assert.ok(script, "the tag job has no script");
  const bin = mkdtempSync(join(tmpdir(), "curb-tag-step-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const calls = join(bin, "calls");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
echo "$*" >> "${calls}"
if [[ "$*" == *"--method POST"* ]]; then
  [[ -z "$POST_FAILS" ]] || { echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; }
  exit 0
fi
[[ -n "$GET_REF" ]] || exit 1
echo "$GET_REF"
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SHA: "abc",
      GIT_TAG: "v9.9.9",
      GET_REF: getRef,
      POST_FAILS: postFails ? "1" : "",
    },
  });
  const posted = existsSync(calls) && readFileSync(calls, "utf8").includes("--method POST");
  return { ...result, posted };
}

/** Runs the publish job's publishing step in a folder holding the four tarballs, with a stand-in
 * for npm and a `sleep` that returns at once and is counted. npm serves every name in `served`
 * from the start. A publish makes npm serve the name at once, except a name in `held`, which npm
 * takes and never serves, and a name in `staged`, which npm refuses as a version it already holds;
 * `refused` is refused for another reason. `late` maps a name to how many reads npm answers with
 * nothing after its publish before it serves it. `polls` cuts the step's 300 reads to that many: each
 * is a handful of processes here, and the ten-minute budget has a test of its own. Returns the npm commands in the order they ran, how
 * often it slept, and the step's result. */
function runPublishStep(t, { distTag, kugelaudioTag, served = [], held = [], staged = [], refused = [], late = {}, polls = null }) {
  const step = "Publish what npm lacks";
  const start = job("publish").indexOf(`- name: ${step}\n`);
  assert.notEqual(start, -1, `the publish job has no step named ${step}`);
  let script = /run: \|\n((?: {10}.*\n)+)/.exec(job("publish").slice(start))?.[1].replace(/^ {10}/gm, "");
  if (polls) {
    assert.match(script, /\$\(seq 1 \d+\)/, "the step reads npm a fixed number of times");
    script = script.replace(/\$\(seq 1 \d+\)/, `$(seq 1 ${polls})`);
  }
  const bin = mkdtempSync(join(tmpdir(), "curb-publish-step-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const cwd = join(bin, "work");
  mkdirSync(join(cwd, "out"), { recursive: true });
  for (const state of ["integrity", "known", "held", "staged", "refused", "late"]) mkdirSync(join(bin, state));
  for (const name of ["curb.js", "create-curb.js", "create-curb", "create-kugelaudio"]) {
    const tarball = Buffer.from(`${name} 9.9.9 tarball`);
    writeFileSync(join(cwd, "out", `${name}-9.9.9.tgz`), tarball);
    writeFileSync(join(bin, "known", name), `sha512-${createHash("sha512").update(tarball).digest("base64")}`);
    if (served.includes(name)) writeFileSync(join(bin, "integrity", name), readFileSync(join(bin, "known", name)));
    for (const [state, names] of Object.entries({ held, staged, refused })) {
      if (names.includes(name)) writeFileSync(join(bin, state, name), "");
    }
  }
  for (const [name, reads] of Object.entries(late)) writeFileSync(join(bin, "late", name), "x\n".repeat(reads));
  const calls = join(bin, "calls");
  const sleeps = join(bin, "sleeps");
  writeFileSync(
    join(bin, "npm"),
    `#!/usr/bin/env bash
echo "$*" >> "${calls}"
if [[ "$1" == view ]]; then
  name="\${2%@*}"
  if [[ -f "${bin}/sent-$name" && -s "${bin}/late/$name" ]]; then sed -i.old 1d "${bin}/late/$name"; exit 1; fi
  [[ -f "${bin}/integrity/$name" ]] || exit 1
  if [[ "$3" == dist.integrity ]]; then echo "served $name" >> "${calls}"; cat "${bin}/integrity/$name"; else echo 9.9.9; fi
  exit 0
fi
[[ "$1" == publish ]] || exit 0
name="\${@: -1}"; name="\${name#./out/}"; name="\${name%-9.9.9.tgz}"
echo "npm notice Publishing to https://registry.npmjs.org/" >&2
if [[ -f "${bin}/staged/$name" ]]; then
  echo "npm error code E409" >&2
  echo "npm error 409 Conflict - PUT https://registry.npmjs.org/$name - Cannot publish over previously staged version \\"9.9.9\\"." >&2
  exit 1
fi
if [[ -f "${bin}/refused/$name" ]]; then
  echo "npm error code E403" >&2
  echo "npm error 403 Forbidden - PUT https://registry.npmjs.org/$name" >&2
  exit 1
fi
echo "+ $name@9.9.9"
touch "${bin}/sent-$name"
[[ -f "${bin}/held/$name" ]] || cp "${bin}/known/$name" "${bin}/integrity/$name"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash\necho "$*" >> "${sleeps}"\n`, { mode: 0o755 });
  const result = spawnSync("bash", ["-e", "-c", script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      VERSION: "9.9.9",
      DIST_TAG: distTag,
      KUGELAUDIO_TAG: kugelaudioTag,
    },
  });
  const ran = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
  const slept = existsSync(sleeps) ? readFileSync(sleeps, "utf8").split("\n").filter(Boolean).length : 0;
  return {
    ...result,
    ran,
    slept,
    published: ran.filter((line) => line.startsWith("publish ")),
    /** The specs whose integrity the step asked npm for, in order. */
    viewed: ran.filter((line) => line.startsWith("view ") && line.endsWith(" dist.integrity")).map((line) => line.split(" ")[1]),
  };
}

/** The lines of a workflow_dispatch input, up to the next input. */
function dispatchInput(name) {
  const match = new RegExp(`^      ${name}:\\n((?:        .*\\n)+)`, "m").exec(publishYml);
  assert.ok(match, `publish.yml has no ${name} input`);
  return match[1];
}

function tarballArgs() {
  return readdirSync(workflows).flatMap((file) => npmTarballArgs(readFileSync(join(workflows, file), "utf8")));
}

/** `npm publish --dry-run <arg>` from a folder holding a small package at that path, against a
 * local registry that knows no package. Git cannot reach anything, so the run stays offline. */
async function dryRun(t, arg) {
  const root = mkdtempSync(join(tmpdir(), "curb-publish-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = "curb-publish-path-check";
  const relative = arg.replaceAll("$name", name).replaceAll("$VERSION", "9.9.9");
  const pkg = join(root, "package");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version: "9.9.9" }));
  mkdirSync(join(root, "out"));
  execFileSync("tar", ["-czf", join(root, relative), "-C", root, "package"]);
  const registry = createServer((request, response) => response.writeHead(404).end("{}"));
  await new Promise((listening) => registry.listen(0, "127.0.0.1", listening));
  t.after(() => registry.close());
  const args = ["publish", "--dry-run", "--access", "public", relative];
  args.push(`--registry=http://127.0.0.1:${registry.address().port}/`);
  return new Promise((done) => {
    const child = spawn("npm", args, {
      cwd: root,
      env: { ...process.env, GIT_SSH_COMMAND: "false" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => done({ status, stderr }));
  });
}

test("the workflows publish both tarballs, in both dry runs and for real", () => {
  assert.deepEqual(tarballArgs().length, 3);
});

test("npm reads every tarball path in a workflow as a file", async (t) => {
  await Promise.all(
    tarballArgs().map(async (arg) => {
      const result = await dryRun(t, arg);
      assert.equal(result.status, 0, `npm publish --dry-run ${arg}\n${result.stderr}`);
    }),
  );
});

test("npm does not read a bare path as a file, which is why the ./ is there", async (t) => {
  const result = await dryRun(t, "out/$name-$VERSION.tgz");
  assert.notEqual(result.status, 0);
});

test("finds a bare path, the form npm takes for a repository", () => {
  const line = '            npm publish --access public --tag "$DIST_TAG" "out/$name-$VERSION.tgz"';
  assert.deepEqual(npmTarballArgs(line), ["out/$name-$VERSION.tgz"]);
  assert.deepEqual(npmTarballArgs('tarball="out/$name-$VERSION.tgz"'), []);
});

test("a dispatch chooses its channel, and preview is the default", () => {
  const channel = dispatchInput("channel");
  assert.match(channel, /options: \[preview, stable\]/);
  assert.match(channel, /default: preview/);
});

test("a preview dispatch does not need a semver", () => {
  const semver = dispatchInput("semver");
  assert.doesNotMatch(semver, /required: true/);
  assert.doesNotMatch(semver, /default:/, "a stable dispatch that forgets semver must fail, not guess");
});

test("the channel reads the same in the concurrency group and in plan, and a push is preview", () => {
  const expression = "inputs.channel || 'preview'";
  assert.ok(publishYml.includes(`group: release-\${{ ${expression} }}`));
  assert.ok(publishYml.includes(`CHANNEL: \${{ ${expression} }}`));
  assert.doesNotMatch(publishYml, /github\.event_name/);
});

test("the package suite runs publish.yml's tarball commands", () => {
  for (const command of [
    'node scripts/npm-package.mjs "$VERSION" out',
    "node scripts/release-install-test.mjs out",
    'for name in curb.js create-curb.js create-curb create-kugelaudio; do',
    '"./out/$name-$VERSION.tgz"',
  ]) {
    assert.ok(publishYml.includes(command), `publish.yml no longer runs ${command}`);
    assert.ok(testYml.includes(command), `test.yml no longer runs ${command}`);
  }
});

test("a release without the variable publishes three names and is not held up", (t) => {
  const { status, stderr, stdout, published, slept } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "" });
  assert.equal(status, 0, stderr);
  // curb.js first; the two scaffolders go out side by side, in either order.
  assert.equal(published[0], 'publish --access public --tag latest ./out/curb.js-9.9.9.tgz');
  assert.deepEqual(published.slice(1).sort(), [
    'publish --access public --tag latest ./out/create-curb-9.9.9.tgz',
    'publish --access public --tag latest ./out/create-curb.js-9.9.9.tgz',
  ]);
  for (const name of ["curb.js", "create-curb.js", "create-curb"]) assert.match(stdout, new RegExp(`^${name}@9\\.9\\.9 is on npm$`, "m"));
  assert.doesNotMatch(stdout, /create-kugelaudio@/);
  assert.equal(slept, 0);
});

test("a stable release with create-kugelaudio held leaves its latest alone", (t) => {
  const { status, stderr, published } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "preview" });
  assert.equal(status, 0, stderr);
  assert.equal(published.at(-1), "publish --access public --tag preview ./out/create-kugelaudio-9.9.9.tgz");
  assert.equal(published.length, 4);
  assert.equal(published.filter((line) => line.includes("--tag latest")).length, 3);
});

test("create-kugelaudio goes to latest only when plan says so, and always last", (t) => {
  const { published, viewed } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "latest" });
  assert.equal(published.at(-1), "publish --access public --tag latest ./out/create-kugelaudio-9.9.9.tgz");
  // And it is read back like the others.
  assert.ok(viewed.includes("create-kugelaudio@9.9.9"));
});

// npm printed "+ curb.js@1.34.0" and served the version 55 minutes later, while the scaffolders that
// pin it were public within five: `npm create curb.js@latest` set up projects that could not install.
test("no scaffolder is sent before npm serves the curb.js it pins", (t) => {
  const { status, stderr, ran } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "" });
  assert.equal(status, 0, stderr);
  const served = ran.indexOf("served curb.js");
  const scaffolder = ran.findIndex((line) => line.startsWith("publish ") && line.includes("create-curb"));
  assert.ok(served !== -1 && served < scaffolder, ran.join("\n"));
});

test("when npm answers late, no scaffolder is sent until it serves curb.js, and every name is waited for", (t) => {
  const { status, stderr, stdout, ran, slept } = runPublishStep(t, {
    distTag: "latest",
    kugelaudioTag: "latest",
    late: { "curb.js": 40, "create-curb.js": 5, "create-curb": 20, "create-kugelaudio": 10 },
  });
  assert.equal(status, 0, stderr);
  assert.equal(slept, 75, "it slept once for each late answer");
  const served = ran.indexOf("served curb.js");
  const scaffolders = ran.flatMap((line, at) => (/^publish .*\/create-/.test(line) ? [at] : []));
  assert.equal(scaffolders.length, 3);
  assert.ok(served !== -1 && scaffolders.every((at) => at > served), ran.join("\n"));
  for (const name of ["curb.js", "create-curb.js", "create-curb", "create-kugelaudio"]) {
    assert.match(stdout, new RegExp(`^${name}@9\\.9\\.9 is on npm$`, "m"));
  }
});

test("a scaffolder npm refuses fails the release and holds back only create-kugelaudio", (t) => {
  const { status, published } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "latest", refused: ["create-curb.js"] });
  assert.notEqual(status, 0);
  assert.ok(published.some((line) => line.includes("create-curb-9.9.9")));
  assert.ok(!published.some((line) => line.includes("create-kugelaudio")));
});

test("a curb.js npm took and does not serve stops the release before any scaffolder, and says what to do", (t) => {
  const { status, stderr, published, slept } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "", held: ["curb.js"], polls: 3 });
  assert.notEqual(status, 0);
  assert.deepEqual(published, ['publish --access public --tag latest ./out/curb.js-9.9.9.tgz']);
  assert.match(stderr, /npm took curb\.js@9\.9\.9 and serves nothing for it, expected sha512-/);
  assert.match(stderr, /staged version/);
  assert.match(stderr, /Staged Packages/);
  assert.match(stderr, /Re-run failed jobs/);
  assert.match(stderr, /Nothing that pins curb\.js@9\.9\.9 was published\./);
  assert.equal(slept, 3, "it waited after every read");
});

test("a rerun while npm still holds the version waits for it instead of failing on the refusal", (t) => {
  const { status, stderr, stdout, published, slept } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "", staged: ["curb.js"], polls: 3 });
  assert.notEqual(status, 0);
  // npm's own refusal is shown, and it is read as "already sent", not as a failed publish.
  assert.match(stderr, /Cannot publish over previously staged version/);
  assert.match(stdout, /npm already holds curb\.js@9\.9\.9 and has not released it yet/);
  assert.ok(slept > 0);
  assert.match(stderr, /Staged Packages/);
  assert.deepEqual(published, ['publish --access public --tag latest ./out/curb.js-9.9.9.tgz']);
});

test("a rerun after npm released the version skips it and finishes the release", (t) => {
  const { status, stderr, stdout, published } = runPublishStep(t, {
    distTag: "latest",
    kugelaudioTag: "",
    served: ["curb.js", "create-curb.js"],
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^curb\.js@9\.9\.9 is already on npm$/m);
  assert.deepEqual(published, ['publish --access public --tag latest ./out/create-curb-9.9.9.tgz']);
  for (const name of ["curb.js", "create-curb.js", "create-curb"]) assert.match(stdout, new RegExp(`^${name}@9\\.9\\.9 is on npm$`, "m"));
});

test("a publish npm refuses for another reason stops at once", (t) => {
  const { status, stderr, published, slept } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "", refused: ["curb.js"] });
  assert.notEqual(status, 0);
  assert.match(stderr, /E403/);
  assert.equal(published.length, 1);
  assert.equal(slept, 0);
});

test("a scaffolder npm does not serve fails the release, after the wait", (t) => {
  const { status, stderr, slept } = runPublishStep(t, { distTag: "latest", kugelaudioTag: "", held: ["create-curb.js"], polls: 3 });
  assert.notEqual(status, 0);
  assert.match(stderr, /npm took create-curb\.js@9\.9\.9 and serves nothing for it/);
  assert.equal(slept, 3, "it waited after every read");
});

test("the tag create-kugelaudio gets comes from plan, for every job that needs it", () => {
  assert.match(job("plan"), /CREATE_KUGELAUDIO: \$\{\{ vars\.CREATE_KUGELAUDIO \}\}/);
  assert.match(job("plan"), /kugelaudio_tag: \$\{\{ steps\.version\.outputs\.kugelaudio_tag \}\}/);
  for (const name of ["publish", "installed"]) {
    assert.ok(job(name).includes("KUGELAUDIO_TAG: ${{ needs.plan.outputs.kugelaudio_tag }}"), name);
  }
});

test("the test workflow cannot publish", () => {
  const steps = testYml.replace(/^\s*#.*$/gm, "");
  const publishes = steps.split("\n").filter((line) => /(^|\s)npm publish\s/.test(line));
  assert.equal(publishes.length, 1);
  assert.match(publishes[0], /--dry-run/);
  assert.doesNotMatch(publishes[0], /--tag latest/);
  assert.doesNotMatch(steps, /id-token/);
  assert.doesNotMatch(steps, /^\s*environment:/m);
  assert.doesNotMatch(steps, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./);
});

test("npm gets ten minutes per package to serve a publication, inside the job's timeout", () => {
  const text = job("publish");
  const attempts = Number(/for attempt in \$\(seq 1 (\d+)\)/.exec(text)?.[1]);
  const seconds = Number(/sleep (\d+)/.exec(text)?.[1]);
  const timeout = Number(/timeout-minutes: (\d+)/.exec(text)?.[1]);
  assert.ok(attempts * seconds >= 600, `the read-back waits ${attempts * seconds} s`);
  assert.ok(timeout * 60 > 4 * attempts * seconds, `${timeout} minutes does not fit all four packages`);
});

// GitHub can refuse GITHUB_TOKEN a ref on a commit whose workflow files differ from main's, and a
// rerun does not clear that. A publish before the tag once left a version on npm that no rerun could
// finish, so the tag has to exist before npm can hear of the version.
test("npm hears of a version only after its tag exists", () => {
  assert.deepEqual(needs("tag"), ["plan", "verify", "suites", "linux", "macos", "windows"]);
  assert.ok(needs("publish").includes("tag"));
  // The checks run on any ref; plan refuses all but main, and verify, tag and publish wait for it.
  assert.match(job("plan"), /if: github\.ref != 'refs\/heads\/main'\n[\s\S]*?exit 1\n/);
  assert.match(job("verify"), /\n {4}needs: plan\n/);
  for (const name of ["tag", "publish"]) assert.ok(needs(name).includes("plan"), name);
  assert.ok(needs("release").includes("publish"));
  assert.doesNotMatch(job("tag"), /npm publish/);
  assert.doesNotMatch(job("verify"), /git\/refs/);
});

test("a release and a pull request both run the static browser build", () => {
  assert.match(job("linux"), /run: npm run check:browser\n/);
  assert.match(testYml, /run: npm run check:browser\n/);
});

test("a dry run neither tags nor publishes", () => {
  for (const name of ["tag", "publish"]) assert.match(job(name), /if: \$\{\{ !inputs\.dry_run \}\}/);
});

test("only tag and release can write to the repository, and neither can reach npm", () => {
  const writers = ["plan", "linux", "macos", "windows", "suites", "verify", "tag", "publish", "installed", "release"].filter((name) =>
    /contents: write/.test(job(name)),
  );
  assert.deepEqual(writers, ["tag", "release"]);
  for (const name of writers) assert.doesNotMatch(job(name), /id-token/);
});

test("the tag step creates a missing tag", (t) => {
  const result = runTagStep(t, {});
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.posted);
});

test("a rerun finds its own tag and goes on", (t) => {
  const result = runTagStep(t, { getRef: "abc" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.posted, false);
});

test("a tag on another commit stops the run", (t) => {
  const result = runTagStep(t, { getRef: "def" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /v9\.9\.9 is already on def/);
  assert.equal(result.posted, false);
});

test("a refused tag stops the run and says what to do instead of a rerun", (t) => {
  const result = runTagStep(t, { postFails: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /nothing was published/);
  assert.match(result.stdout, /a rerun cannot help: start a new run from main/);
});

/** publish.yml's push paths, in order. */
const publishPaths = (() => {
  const block = /\n {4}paths:\n((?: {6}- .*\n)+)/.exec(publishYml.slice(0, publishYml.indexOf("\n  workflow_dispatch:") + 1))[1];
  return block.split("\n").filter(Boolean).map((line) => line.replace(/^ {6}- /, "").replace(/^'(.*)'$/, "$1"));
})();

/** GitHub's paths filter: patterns apply in order, a later match overrides an earlier one, `**`
 * crosses directories, also none at all (GitHub's docs: the docs-star-star pattern for markdown
 * matches docs/README.md), and `*` does not. */
function publishes(files) {
  const toRegExp = (glob) =>
    new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0001").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\u0001/g, "(?:.*/)?").replace(/\0/g, ".*")}$`);
  return files.some((file) => {
    let included = false;
    for (const pattern of publishPaths) {
      const negated = pattern.startsWith("!");
      if (toRegExp(negated ? pattern.slice(1) : pattern).test(file)) included = !negated;
    }
    return included;
  });
}

test("a merge that changes only tests publishes nothing; anything that ships still publishes", () => {
  assert.equal(publishes(["packages/framework/src/server/voice/s2s/s2s-call.test.tsx", "packages/framework/src/cli/dev.test.ts"]), false);
  assert.equal(publishes(["packages/framework/src/agent-session.test.ts", "packages/framework/src/compiler.test.tsx"]), false, "directly in src/");
  assert.equal(publishes(["packages/framework/src/test-fixtures/project/src/agent/agent.tsx", "packages/framework/vitest.config.ts"]), false);
  assert.equal(publishes(["packages/create-curb.js/test/scaffold.test.mjs"]), false);
  assert.equal(publishes(["packages/framework/README.md", "packages/framework/docs/agent-guide/tools.md"]), false);
  for (const file of [
    "packages/framework/src/server/voice/s2s/call.ts",
    "packages/framework/src/test-helpers.ts",
    "packages/framework/src/bundler/layered-build.fixture.ts",
    "packages/framework/src/hosted/protocol-fixtures/invalid/CallState.unknown.json",
    "packages/framework/package.json",
    "packages/framework/bin/curb.js",
    "packages/framework/scripts/build-dist.ts",
    "packages/create-curb.js/templates/default/package.json",
    "packages/create-curb.js/bin/create-curb.js",
  ]) {
    assert.equal(publishes([file]), true, file);
  }
  assert.equal(publishes(["packages/framework/src/cli/dev.test.ts", "packages/framework/src/cli/dev.ts"]), true, "a test with its source");
});

test("no shipped framework file imports a test file or a test fixture, so skipping them loses nothing", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = execFileSync("git", ["ls-files", "packages/framework/src", "packages/framework/bin", "packages/framework/scripts"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((file) => /\.(ts|tsx|js|mjs)$/.test(file))
    .filter((file) => publishes([file]));
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const [, spec] of text.matchAll(/(?:from|import\(|require\(|import)\s*["']([^"']+)["']/g)) {
      if (/\.test(\.[jt]sx?)?$|(^|\/)test-fixtures(\/|$)|vitest\.config/.test(spec)) offenders.push(`${file} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("a release runs the nightly compatibility commands itself", () => {
  const nightly = readFileSync(join(workflows, "compat-nightly.yml"), "utf8");
  const commands = (text) =>
    [...text.matchAll(/^ *(?:- )?(?:run: )?(?:exec )?(?:nice -n 19 )?((?:npm test|npm run|node --test).*?)(?: &| \|\| .*)?$/gm)].map((match) => match[1]).sort();
  const [nightlyLinux, rest] = nightly.split("\n  macos-node22:\n");
  const [nightlyMacos] = rest.split("\n  windows-node22:\n");
  assert.deepEqual(commands(nightlyLinux), [
    "npm run check:browser",
    "npm run check:examples",
    "npm run smoke:examples",
    "npm run smoke:self-host",
    "npm test --workspace packages/create-curb.js",
    "npm test --workspace packages/framework",
  ]);
  assert.deepEqual(commands(nightlyMacos), ["npm test --workspace packages/create-curb.js", "npm test --workspace packages/framework"]);
  assert.deepEqual(commands(job("linux")), commands(nightlyLinux));
  assert.deepEqual(commands(job("macos")), commands(nightlyMacos));
});

// Beside the framework suite they get almost no CPU, and their wall-clock limits run out.
test("on Linux, the checks that only compute wait for the framework suite", () => {
  const nightly = readFileSync(join(workflows, "compat-nightly.yml"), "utf8").split("\n  macos-node22:\n")[0];
  for (const text of [job("linux"), nightly]) {
    const groups = text.split(/^ {6}- parallel:\n/m);
    const suite = groups.findIndex((group) => group.includes("npm test --workspace packages/framework"));
    assert.ok(suite > 0);
    assert.doesNotMatch(groups[suite], /npm run (smoke|check):/);
    for (const command of ["check:examples", "smoke:self-host", "smoke:examples", "check:browser"]) {
      assert.ok(groups.slice(suite + 1).join("").includes(`npm run ${command}`), command);
    }
  }
});

// A suite split over machines only looks fast. The one matrix installs a release on two Node versions.
test("no check of a release is spread over machines", () => {
  for (const name of ["linux", "macos", "windows", "suites", "verify"]) assert.doesNotMatch(job(name), /matrix|--shard/, name);
  for (const file of ["test.yml", "compat-nightly.yml"]) assert.doesNotMatch(readFileSync(join(workflows, file), "utf8"), /^\s*matrix:|--shard/m, file);
});
