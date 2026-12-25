import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { compatKey } from "./compat-proof.mjs";

const node = { node: "v24.1.0", ImageOS: "ubuntu24", ImageVersion: "1" };
const file = (path, blob = "a") => ({ mode: "100644", blob, path });
const tree = [file("packages/framework/src/x.ts"), file("website/src/index.astro"), file("examples/ops-agent/package.json")];
const changed = (path) => tree.map((entry) => (entry.path === path ? file(path, "b") : entry));

test("the key follows what the job reads, its Node version and its image, and nothing else", () => {
  const key = compatKey("linux", tree, node);
  assert.equal(compatKey("linux", changed("website/src/index.astro"), node), key);
  for (const path of ["packages/framework/src/x.ts", "examples/ops-agent/package.json"]) {
    assert.notEqual(compatKey("linux", changed(path), node), key, path);
  }
  assert.notEqual(compatKey("linux", tree, { ...node, node: "v24.2.0" }), key);
  assert.notEqual(compatKey("linux", tree, { ...node, ImageVersion: "2" }), key);
  assert.notEqual(compatKey("macos", tree, node), key);
  assert.throws(() => compatKey("solaris", tree, node), /unknown compat job/);
});

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
/** One job's text, up to the next job. */
const job = (yml, name) => new RegExp(`\\n  ${name}:\\n((?:(?: {4}.*)?\\n| {2}#.*\\n)+)`).exec(yml)?.[1] ?? "";
const commands = (text) => [...text.matchAll(/npm (?:run|test)[^\n&|]*/g)].map(([command]) => command.trim()).sort();

test("a release records a green job only for what the nightly would run", () => {
  const nightly = workflow("compat-nightly.yml");
  const release = workflow("publish.yml");
  for (const [night, name] of [["linux-node24", "linux"], ["macos-node22", "macos"], ["windows-node22", "windows"]]) {
    for (const text of [job(nightly, night), job(release, name)]) {
      assert.match(text, new RegExp(`run: node scripts/compat-proof\\.mjs ${name}\n`));
      assert.match(text, /name: pass-\$\{\{ steps\.proof\.outputs\.key \}\}/);
    }
    // Windows runs vitest without npm in the release, which the scaffolders' command does not show.
    if (name !== "windows") assert.deepEqual(commands(job(release, name)), commands(job(nightly, night)), name);
    assert.match(job(release, name), /CURB_PROOFS: 'off'/, "the release skips nothing on a compat proof");
  }
});

test("only the scheduled nightly skips", () => {
  const nightly = workflow("compat-nightly.yml");
  assert.equal(nightly.match(/CURB_PROOFS: \$\{\{ github\.event_name != 'schedule' && 'off' \|\| 'on' \}\}/g)?.length, 3);
});
