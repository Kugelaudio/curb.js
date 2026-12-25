#!/usr/bin/env node
// The key of one compat job (compat-nightly.yml and publish.yml run the same three), and whether it
// is already green: `node scripts/compat-proof.mjs linux|macos|windows` writes `key` and `proven`.
// The key is a hash of the files the job's suites read, the Node version and the runner's image, so
// the job runs again when any of them changes. A green job uploads an artifact `pass-<key>`, as
// test.yml's checks do (ci-key.mjs). Only the scheduled nightly skips on one (CURB_PROOFS=off
// otherwise): the release and a dispatch always run.

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { githubProofs, gitEntries, suiteInputs } from "./ci-key.mjs";

const EVERYWHERE = ["framework", "scaffolders"];

/** The suites each job runs. */
export const COMPAT_SUITES = {
  linux: [...EVERYWHERE, "examples", "smoke", "browser"],
  macos: EVERYWHERE,
  windows: EVERYWHERE,
};

/** What decides how the jobs run, whatever their suites read. */
export const COMPAT_FILES = [
  ".github/workflows/compat-nightly.yml",
  ".github/workflows/publish.yml",
  "scripts/compat-proof.mjs",
  "scripts/install-tested-packages.mjs",
];

export function compatKey(job, entries, { node, ImageOS = "-", ImageVersion = "-" }) {
  const suites = COMPAT_SUITES[job];
  if (!suites) throw new Error(`unknown compat job "${job}": linux, macos or windows`);
  const inputs = new Set(suites.flatMap((suite) => suiteInputs(suite, entries).map(({ path }) => path)));
  const hash = createHash("sha256");
  hash.update(`compat ${job} node ${node}\nimage ${ImageOS} ${ImageVersion}\n`);
  for (const { mode, blob, path } of entries) {
    if (inputs.has(path) || COMPAT_FILES.includes(path)) hash.update(`${mode} ${blob} ${path}\n`);
  }
  return `compat-${job}-${hash.digest("hex").slice(0, 40)}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  // CI_NODE where the tests' Node is not the one running this (Windows downloads it beside this step).
  const key = compatKey(process.argv[2], gitEntries(), {
    node: env.CI_NODE || process.version,
    ImageOS: env.ImageOS,
    ImageVersion: env.ImageVersion,
  });
  const url =
    env.CURB_PROOFS !== "off" && env.GITHUB_TOKEN
      ? await githubProofs({ token: env.GITHUB_TOKEN, repository: env.GITHUB_REPOSITORY, repositoryId: env.GITHUB_REPOSITORY_ID })(key)
      : null;
  console.log(url ? `skip: ${key} is green in ${url}` : `run: ${key}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `key=${key}\nproven=${url !== null}\n`);
}
