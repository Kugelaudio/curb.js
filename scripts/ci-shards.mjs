#!/usr/bin/env node
// Splits the framework's test files into shards of about equal time, from the times in
// ci-timings.json (milliseconds per file, measured on a CI run). A file with no time yet counts as
// the median, so a new test file always lands in some shard. Every file is in exactly one shard.
//
//   node scripts/ci-shards.mjs 2/4                         prints shard 2 of 4, one path per line,
//                                                          relative to packages/framework
//   node scripts/ci-shards.mjs --verify 2/4 vitest.json    fails unless the files in vitest's JSON
//                                                          report are exactly shard 2 of 4

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** How many shards each runner splits the framework suite into. The longest file (about 110 s,
 * most of it waiting on timers) bounds a shard however many there are: on Linux vitest runs three
 * files at once and three shards reach that bound, on macOS two at once and two shards do. */
export const shardCounts = { linux: 3, macos: 2 };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE = "packages/framework/";
const TEST_FILE = /^src\/.*\.test\.tsx?$/;

/** The framework's test files, the ones vitest.config.ts includes, relative to the package. */
export function testFiles(cwd = ROOT) {
  return execFileSync("git", ["ls-files", "-z", "--", `${PACKAGE}src`], { cwd, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((path) => path.slice(PACKAGE.length))
    .filter((path) => TEST_FILE.test(path))
    .sort();
}

/** Each file's shard, by longest processing time first: the longest file goes to the emptiest shard. */
export function plan(files, timings, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count ${count} is not a positive integer`);
  const known = files.map((file) => timings[file]).filter((ms) => typeof ms === "number").sort((a, b) => a - b);
  const median = known.length ? known[Math.floor(known.length / 2)] : 1;
  const msOf = (file) => (typeof timings[file] === "number" ? timings[file] : median);
  // vitest takes each path as a filter that matches every file containing it, so
  // src/a.test.ts also runs src/a.test.tsx. Such files go to the same shard as one unit.
  const parent = new Map(files.map((file) => [file, file]));
  const root = (file) => (parent.get(file) === file ? file : root(parent.get(file)));
  for (const file of files) {
    for (const other of files) {
      if (other !== file && other.includes(file)) {
        const [a, b] = [root(file), root(other)].sort();
        if (a !== b) parent.set(b, a);
      }
    }
  }
  const unitOf = new Map(files.map((file) => [file, root(file)]));
  const units = new Map();
  for (const file of files) {
    const unit = units.get(unitOf.get(file)) ?? { files: [], ms: 0, first: unitOf.get(file) };
    unit.files.push(file);
    unit.ms += msOf(file);
    units.set(unit.first, unit);
  }
  const weighted = [...units.values()].sort((a, b) => b.ms - a.ms || (a.first < b.first ? -1 : 1));
  const shards = Array.from({ length: count }, () => ({ ms: 0, files: [] }));
  for (const unit of weighted) {
    const emptiest = shards.reduce((best, shard, index) => (shard.ms < shards[best].ms ? index : best), 0);
    shards[emptiest].ms += unit.ms;
    shards[emptiest].files.push(...unit.files);
  }
  for (const [index, shard] of shards.entries()) {
    // vitest with no file filter runs every file, so an empty shard would not be empty.
    if (!shard.files.length) throw new Error(`shard ${index + 1}/${count} has no test file`);
    shard.files.sort();
  }
  return shards;
}

/** The test files a vitest JSON report ran, relative to the package, sorted. */
export function reportedFiles(report, packageDir) {
  const prefix = packageDir.endsWith("/") ? packageDir : `${packageDir}/`;
  return report.testResults
    .map(({ name }) => (name.startsWith(prefix) ? name.slice(prefix.length) : name))
    .sort();
}

/** What differs between the planned files and the ones that ran. */
export function compare(planned, ran) {
  const missing = planned.filter((file) => !ran.includes(file));
  const extra = ran.filter((file) => !planned.includes(file));
  const twice = ran.filter((file, index) => ran.indexOf(file) !== index);
  return { missing, extra, twice, ok: !missing.length && !extra.length && !twice.length };
}

export const readTimings = () => JSON.parse(readFileSync(new URL("./ci-timings.json", import.meta.url), "utf8"));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const verify = process.argv[2] === "--verify";
  const args = verify ? process.argv.slice(3) : process.argv.slice(2);
  const match = /^(\d+)\/(\d+)$/.exec(args[0] ?? "");
  if (!match) {
    console.error("usage: node scripts/ci-shards.mjs [--verify] <index>/<count> [vitest.json]");
    process.exit(2);
  }
  const [index, count] = [Number(match[1]), Number(match[2])];
  if (index < 1 || index > count) {
    console.error(`shard ${index} is not in 1..${count}`);
    process.exit(2);
  }
  const shard = plan(testFiles(), readTimings(), count)[index - 1];
  if (verify) {
    const report = JSON.parse(readFileSync(args[1], "utf8"));
    const result = compare(shard.files, reportedFiles(report, fileURLToPath(new URL(`../${PACKAGE}`, import.meta.url))));
    for (const kind of ["missing", "extra", "twice"]) {
      for (const file of result[kind]) console.error(`${kind}: ${file}`);
    }
    if (!result.ok) process.exit(1);
    console.log(`shard ${index}/${count}: ran exactly its ${shard.files.length} files`);
    process.exit(0);
  }
  console.error(`shard ${index}/${count}: ${shard.files.length} files, about ${Math.round(shard.ms / 1000)} s measured`);
  console.log(shard.files.join("\n"));
}
