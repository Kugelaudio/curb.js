#!/usr/bin/env node
// Builds the tarballs npm receives from the source at this commit.
//
//   node scripts/npm-package.mjs <version> <out-dir> [--notes <file>]
//
// Each package is packed as it stands, then stamped: the repository holds no release version,
// so the version comes from scripts/release-version.mjs. The framework is `curb` here and
// `curb.js` on npm, because `curb` belongs to someone else there; projects keep
// `import ... from "curb"` through the alias `"curb": "npm:curb.js@<version>"`. `create-curb` and
// `create-kugelaudio` are packages/create-curb.js packed again under other names, so
// `npm create curb` and `npm create kugelaudio` run the same files as `npm create curb.js` and
// there is nothing to keep in step. Only
// package.json and the release notes may differ from the packed source: every other file is
// compared by hash after packing, and any other difference fails the script. Build output
// under `.curb/` fails it too: `files` ignores .gitignore, so a test run leaves it packable. So
// does a package that would lose its npm page: each package.json holds that page's fields, and
// this script stamps only the name and version.

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// The order matters: create-curb.js pins curb.js, so curb.js reaches npm first.
export const PACKAGES = ["packages/framework", "packages/create-curb.js"];
export const SHIPPED = {
  "packages/framework": ["LICENSE", "NOTICE", "README.md", "THIRD_PARTY_NOTICES.md", "bin", "dist", "docs", "package.json"],
  "packages/create-curb.js": ["LICENSE", "NOTICE", "README.md", "bin", "package.json", "templates"],
};
export const PACKAGE_DIRECTORY = {
  "curb.js": "packages/framework",
  "create-curb.js": "packages/create-curb.js",
  "create-curb": "packages/create-curb.js",
  "create-kugelaudio": "packages/create-curb.js",
};
const NPM_NAMES = { curb: ["curb.js"], "create-curb.js": ["create-curb.js", "create-curb", "create-kugelaudio"] };
const MANIFEST = "package.json";
const NOTES = "RELEASE_NOTES.md";
const README = "README.md";
const PAGE_FIELDS = ["description", "author", "license", "homepage", "bugs"];
const KEYWORDS = { min: 10, max: 15 };

/** The names npm publishes a package under, its main name first. */
export function npmNames(manifest) {
  const names = NPM_NAMES[manifest.name];
  if (!names) throw new Error(`expected a package Curb publishes, found ${manifest.name}`);
  return names;
}

/** A package's manifest as npm publishes it. */
export function npmManifest(manifest, version, name = npmNames(manifest)[0]) {
  if (!npmNames(manifest).includes(name)) throw new Error(`${manifest.name} is not published as ${name}`);
  const { private: _private, publishConfig, ...published } = manifest;
  // Under a second name the command follows, so `npm i create-curb` installs `create-curb`.
  const bin = name === npmNames(manifest)[0] ? {} : { bin: { [name]: published.bin[manifest.name] } };
  // A checkout resolves the framework's TypeScript source; npm receives the compiled dist/
  // (`packages/framework/scripts/build-dist.ts`), which `publishConfig.exports` names, as pnpm
  // reads it. npm itself keeps the rest of `publishConfig`.
  const { exports: publishedExports, ...npmConfig } = publishConfig ?? {};
  return {
    ...published,
    ...(publishedExports ? { exports: publishedExports } : {}),
    ...(Object.keys(npmConfig).length > 0 ? { publishConfig: npmConfig } : {}),
    ...bin,
    name,
    version,
  };
}

/** Every link and image in a README, code blocks aside. */
export function readmeLinks(readme) {
  const prose = readme.replace(/^```[\s\S]*?^```$/gm, "");
  return [...prose.matchAll(/\]\(([^)\s]+)\)|\b(?:href|src|srcset)="([^"]+)"/g)].map((match) => match[1] ?? match[2]);
}

/** What a package would lack on its npm page. Links must open for a reader on npm: there, a
 *  relative path resolves to nothing and a GitHub path needs access to the repository. */
export function npmPageProblems(manifest, readme) {
  const problems = PAGE_FIELDS.filter((field) => !manifest[field]).map((field) => `no ${field}`);
  if (!manifest.repository?.url || !manifest.repository.directory) problems.push("no repository with a directory");
  const keywords = manifest.keywords?.length ?? 0;
  if (keywords < KEYWORDS.min || keywords > KEYWORDS.max) {
    problems.push(`${keywords} keywords, expected ${KEYWORDS.min} to ${KEYWORDS.max}`);
  }
  if (!readme?.trim()) return [...problems, `no ${README}`];
  const broken = readmeLinks(readme).filter(
    (link) => !/^(https:\/\/|#)/.test(link) || /raw\.githubusercontent\.com|github\.com\/Kugelaudio/i.test(link),
  );
  return [...problems, ...broken.map((link) => `a ${README} link npm cannot show: ${link}`)];
}

/** Every file under `root` that `keep` accepts with its sha256, keyed by its path below `root`. */
export function fileHashes(root, keep = () => true) {
  const hashes = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (!keep(rel)) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) hashes.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(root);
  return hashes;
}

/** The paths that differ between two trees, package.json and the release notes aside. */
export function unexpectedDifferences(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => path !== MANIFEST && path !== NOTES && before.get(path) !== after.get(path))
    .sort();
}

/** The paths under a `.curb/` directory, which only a build or a test run writes. */
export function buildOutput(paths) {
  return [...paths].filter((path) => path.split(sep).includes(".curb")).sort();
}

function unpack(tarball) {
  const directory = mkdtempSync(join(tmpdir(), "curb-npm-"));
  execFileSync("tar", ["-xzf", tarball, "-C", directory]);
  return join(directory, "package");
}

/** Packs `cwd`; `ignoreScripts` skips `prepack`, for a tree that was packed (and built) already. */
export function npmPack(cwd, { ignoreScripts = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "curb-npm-pack-"));
  const flags = ignoreScripts ? ["--ignore-scripts"] : [];
  // The tarball's name is the last line: a `prepack` script prints its own output first.
  const packed = execFileSync("npm", ["pack", "--silent", ...flags, "--pack-destination", directory], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  })
    .trim()
    .split("\n")
    .at(-1);
  return join(directory, packed);
}

/** Stamps a packed tarball and writes the result to `outDir`; its path. */
export function stampTarball(tarball, outDir, { version, notes, name }) {
  const source = unpack(resolve(tarball));
  const before = fileHashes(source);

  const manifestPath = join(source, MANIFEST);
  const manifest = npmManifest(JSON.parse(readFileSync(manifestPath, "utf8")), version, name);
  if (notes) {
    copyFileSync(notes, join(source, NOTES));
    manifest.files = [...manifest.files, NOTES];
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // Packed aside, so a tarball this script refuses is never left where publish reads it.
  const result = npmPack(source, { ignoreScripts: true });
  const packed = unpack(result);
  const after = fileHashes(packed);
  const changed = unexpectedDifferences(before, after);
  if (changed.length > 0) throw new Error(`npm pack changed more than package.json: ${changed.join(", ")}`);
  const output = buildOutput(after.keys());
  if (output.length > 0) throw new Error(`${manifest.name} would ship build output: ${output.join(", ")}`);
  const readmePath = join(packed, README);
  const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : undefined;
  const problems = npmPageProblems(manifest, readme);
  if (problems.length > 0) throw new Error(`${manifest.name} would lose its npm page: ${problems.join(", ")}`);
  mkdirSync(resolve(outDir), { recursive: true });
  const destination = join(resolve(outDir), `${manifest.name}-${version}.tgz`);
  copyFileSync(result, destination);
  return destination;
}

/** Verifies an already-packed release tarball's top-level contents, npm page metadata, and exported files. */
export function verifyPackedTarball(tarball, directory, expectedName) {
  const unpacked = mkdtempSync(join(tmpdir(), "curb-npm-verify-"));
  try {
    execFileSync("tar", ["-xzf", resolve(tarball), "-C", unpacked]);
    const packed = join(unpacked, "package");
    const entries = readdirSync(packed).sort();
    const expectedEntries = SHIPPED[directory];
    if (!expectedEntries) throw new Error(`unknown package directory: ${directory}`);
    // Release builds invoked with --notes also stamp RELEASE_NOTES.md at the package root.
    const entriesWithoutNotes = entries.filter((entry) => entry !== NOTES);
    if (entriesWithoutNotes.join("\n") !== expectedEntries.join("\n")) {
      throw new Error(`${expectedName} top-level files [${entries.join(", ")}] did not match expected [${expectedEntries.join(", ")}]`);
    }
    const manifest = JSON.parse(readFileSync(join(packed, MANIFEST), "utf8"));
    if (manifest.name !== expectedName) {
      throw new Error(`tarball manifest name is ${manifest.name}, expected ${expectedName}`);
    }
    const readme = readFileSync(join(packed, README), "utf8");
    const problems = npmPageProblems(manifest, readme);
    if (problems.length > 0) {
      throw new Error(`${expectedName} npm page problems: ${problems.join(", ")}`);
    }
    if (new Set(manifest.keywords).size !== manifest.keywords.length) {
      throw new Error(`${expectedName} has duplicate keywords`);
    }
    if (manifest.homepage !== "https://curbjs.com") {
      throw new Error(`${expectedName} homepage is ${manifest.homepage}, expected https://curbjs.com`);
    }
    if (manifest.repository?.directory !== directory) {
      throw new Error(`${expectedName} repository.directory is ${manifest.repository?.directory}, expected ${directory}`);
    }
    if (manifest.license !== "Apache-2.0") {
      throw new Error(`${expectedName} license is ${manifest.license}, expected Apache-2.0`);
    }
    if ("private" in manifest) {
      throw new Error(`${expectedName} must not set private`);
    }
    // The framework ships compiled: every export it publishes is a file in the tarball's dist/.
    const targets = Object.values(manifest.exports ?? {}).flatMap((target) => (typeof target === "string" ? [target] : Object.values(target)));
    for (const target of targets) {
      if (!existsSync(join(packed, target))) {
        throw new Error(`${target} is exported by ${expectedName} but not packed`);
      }
    }
    if (directory === "packages/framework") {
      if (!targets.filter((target) => target !== "./package.json").every((target) => target.startsWith("./dist/"))) {
        throw new Error(`${expectedName} exports must point under ./dist/`);
      }
      if ("publishConfig" in manifest) {
        throw new Error(`${expectedName} must not retain publishConfig after stamping`);
      }
    }
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}

async function npmPackAsync(cwd, { ignoreScripts = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "curb-npm-pack-"));
  const flags = ignoreScripts ? ["--ignore-scripts"] : [];
  const { stdout, stderr } = await execFileAsync("npm", ["pack", "--silent", ...flags, "--pack-destination", directory], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (stderr) process.stderr.write(stderr);
  const packed = stdout.trim().split("\n").at(-1);
  return join(directory, packed);
}

export async function stampTarballAsync(tarball, outDir, { version, notes, name }) {
  const directory = mkdtempSync(join(tmpdir(), "curb-npm-"));
  await execFileAsync("tar", ["-xzf", resolve(tarball), "-C", directory]);
  const source = join(directory, "package");
  const before = fileHashes(source);

  const manifestPath = join(source, MANIFEST);
  const manifest = npmManifest(JSON.parse(readFileSync(manifestPath, "utf8")), version, name);
  if (notes) {
    copyFileSync(notes, join(source, NOTES));
    manifest.files = [...manifest.files, NOTES];
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const result = await npmPackAsync(source, { ignoreScripts: true });
  const unpacked = mkdtempSync(join(tmpdir(), "curb-npm-"));
  await execFileAsync("tar", ["-xzf", result, "-C", unpacked]);
  const packed = join(unpacked, "package");
  const after = fileHashes(packed);
  const changed = unexpectedDifferences(before, after);
  if (changed.length > 0) throw new Error(`npm pack changed more than package.json: ${changed.join(", ")}`);
  const output = buildOutput(after.keys());
  if (output.length > 0) throw new Error(`${manifest.name} would ship build output: ${output.join(", ")}`);
  const readmePath = join(packed, README);
  const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : undefined;
  const problems = npmPageProblems(manifest, readme);
  if (problems.length > 0) throw new Error(`${manifest.name} would lose its npm page: ${problems.join(", ")}`);
  mkdirSync(resolve(outDir), { recursive: true });
  const destination = join(resolve(outDir), `${manifest.name}-${version}.tgz`);
  copyFileSync(result, destination);
  return destination;
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { notes: { type: "string" } } });
  const [version, outDir] = positionals;
  if (!version || !outDir) throw new Error("usage: npm-package.mjs <version> <out-dir> [--notes <file>]");
  // Pack both workspace packages in parallel (framework runs prepack build:dist while scaffolder packs).
  const results = await Promise.all(
    PACKAGES.map(async (directory) => {
      const tarball = await npmPackAsync(join(ROOT, directory));
      const manifest = JSON.parse(readFileSync(join(ROOT, directory, MANIFEST), "utf8"));
      return Promise.all(
        npmNames(manifest).map((name) => stampTarballAsync(tarball, outDir, { version, notes: values.notes, name })),
      );
    }),
  );
  for (const destination of results.flat()) console.log(destination);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
