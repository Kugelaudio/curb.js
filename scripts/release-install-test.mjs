#!/usr/bin/env node
// Proves the tarballs about to be published work the way a user meets them.
//
//   node scripts/release-install-test.mjs <tarball-dir>
//
// A local registry serves the tarballs and sends every other package on to npm, so the real
// `npm create curb.js` runs in an empty folder before anything is published, and `npm create curb`
// and `npm create kugelaudio` beside it must write the same files. The project it creates must depend on
// `"curb": "npm:curb.js@<version>"`, and `curb check`, `curb build` (verification on) and `curb upgrade --check` must all work through that alias. The command
// must also start outside a project, where it has no generated tsconfig to read.
//
// The workflows run the `npm publish --dry-run`s beside this one, so it only reads the tarballs.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { fileHashes, PACKAGE_DIRECTORY, verifyPackedTarball } from "./npm-package.mjs";

const UPSTREAM = "https://registry.npmjs.org";
const RELEASE_TARBALL = /^(curb\.js|create-curb\.js|create-curb|create-kugelaudio)-(.+)\.tgz$/;
// Only installing or running curb writes these, and the twin scaffolds skip installing.
const INSTALLED = /^(node_modules|package-lock\.json|\.curb)(\/|$)/;

/** The channel a version is published on, as its npm dist-tag. */
export function channelOf(version) {
  return /-preview\.\d+$/.test(version) ? "preview" : "latest";
}

/** A one-version npm packument for a packed tarball. */
export function packument(manifest, tarball, tarballUrl) {
  const bytes = readFileSync(tarball);
  const hash = (algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding);
  const dist = {
    tarball: tarballUrl,
    shasum: hash("sha1", "hex"),
    integrity: `sha512-${hash("sha512", "base64")}`,
  };
  return {
    name: manifest.name,
    "dist-tags": { latest: manifest.version, [channelOf(manifest.version)]: manifest.version },
    versions: { [manifest.version]: { ...manifest, dist } },
  };
}

export function readTarballs(directory) {
  const found = readdirSync(directory).flatMap((file) => {
    const match = RELEASE_TARBALL.exec(file);
    if (!match) return [];
    const path = join(directory, file);
    const text = execFileSync("tar", ["-xzOf", path, "package/package.json"], { encoding: "utf8" });
    return [{ file, path, manifest: JSON.parse(text) }];
  });
  const version = found[0]?.manifest.version;
  const names = found.map(({ manifest }) => manifest.name).sort();
  if (names.join() !== "create-curb,create-curb.js,create-kugelaudio,curb.js" || found.some(({ manifest }) => manifest.version !== version)) {
    throw new Error(`${directory} must hold curb.js, create-curb.js, create-curb and create-kugelaudio at one version, found ${found.map(({ file }) => file)}`);
  }
  return { tarballs: found, version };
}

/** Serves the tarballs and redirects everything else upstream. Resolves its base URL. */
export async function startRegistry(tarballs) {
  const packages = new Map(tarballs.map((entry) => [entry.manifest.name, entry]));
  const server = createServer((request, response) => {
    const target = new URL(request.url, "http://registry");
    const path = decodeURIComponent(target.pathname);
    const json = (body) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    const base = `http://127.0.0.1:${server.address().port}`;
    const local = packages.get(path.slice(1));
    const tags = /^\/-\/package\/(.+)\/dist-tags$/.exec(path);
    const file = tarballs.find((entry) => path === `/tarballs/${entry.file}`);
    if (local) json(packument(local.manifest, local.path, `${base}/tarballs/${local.file}`));
    else if (tags && packages.has(tags[1])) {
      const { manifest } = packages.get(tags[1]);
      json({ latest: manifest.version, [channelOf(manifest.version)]: manifest.version });
    } else if (file) response.writeHead(200).end(readFileSync(file.path));
    // Only the path and query go upstream: the redirect never names another host.
    else response.writeHead(307, { location: `${UPSTREAM}/${target.pathname.slice(1)}${target.search}` }).end();
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/** Runs a command, printing its output; resolves that output, and rejects on a non-zero exit. */
export function run(command, args, options) {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  return new Promise((done, failed) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on("error", failed);
    child.on("close", (code) => {
      if (code === 0) return done(stdout);
      // What the command printed travels with the failure, so a caller can tell npm's codes apart.
      failed(Object.assign(new Error(`${command} ${args.join(" ")} exited with ${code}`), { output: stderr }));
    });
  });
}

export function expect(condition, message) {
  if (!condition) throw new Error(`release install test: ${message}`);
}

/** The paths that differ between two scaffolded projects, what installing writes aside. */
export function projectDifferences(first, second) {
  const scaffolded = (path) => !INSTALLED.test(path);
  const [a, b] = [fileHashes(first, scaffolded), fileHashes(second, scaffolded)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((path) => a.get(path) !== b.get(path)).sort();
}

/** Creates a project in a folder named like `project` and fails unless it matches `project`. */
export async function expectSameProject(project, spec, base, { env, attempt = (task) => task() }) {
  const twin = join(base, "twin", spec.replace(/[^a-z0-9._-]+/gi, "_"), basename(project));
  await attempt(() => {
    rmSync(twin, { recursive: true, force: true });
    mkdirSync(twin, { recursive: true });
    return run("npm", ["create", "--yes", spec, ".", "--", "--skip-git", "--skip-install"], { cwd: twin, env });
  });
  const different = projectDifferences(project, twin);
  expect(different.length === 0, `npm create ${spec} wrote a different project: ${different.join(", ")}`);
}

async function main([directory]) {
  if (!directory) throw new Error("usage: release-install-test.mjs <tarball-dir>");
  const { tarballs, version } = readTarballs(resolve(directory));
  for (const entry of tarballs) {
    verifyPackedTarball(entry.path, PACKAGE_DIRECTORY[entry.manifest.name], entry.manifest.name);
  }
  const channel = channelOf(version);
  const { server, url } = await startRegistry(tarballs);
  const work = mkdtempSync(join(tmpdir(), "curb-release-install-"));
  const project = join(work, "release-check");
  mkdirSync(project);

  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(LIVEKIT_|CURB_)/.test(key)),
  );
  const rawCache = process.env.CURB_RELEASE_NPM_CACHE;
  const npmCache = rawCache
    ? resolve(rawCache.startsWith("~/") ? join(homedir(), rawCache.slice(2)) : rawCache)
    : join(work, "npm-cache");
  // Drop cached `_npx` installs so `npm create` always resolves the local tarballs fresh,
  // while keeping upstream registry tarballs warm across runs.
  rmSync(join(npmCache, "_npx"), { recursive: true, force: true });
  mkdirSync(npmCache, { recursive: true });
  const env = {
    ...environment,
    npm_config_registry: url,
    npm_config_cache: npmCache,
    npm_config_prefer_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    CURB_NPM_REGISTRY: url,
  };
  try {
    const spec = channel === "preview" ? "curb.js@preview" : "curb.js";
    await run("npm", ["create", "--yes", spec, ".", "--", "--skip-git"], { cwd: project, env });

    const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    const expected = `npm:curb.js@${version}`;
    expect(manifest.dependencies.curb === expected, `the project depends on ${manifest.dependencies.curb}, expected ${expected}`);
    const installed = JSON.parse(readFileSync(join(project, "node_modules/curb/package.json"), "utf8"));
    expect(installed.name === "curb.js" && installed.version === version, `installed ${installed.name}@${installed.version}`);
    expect(existsSync(join(project, "node_modules/.bin/curb")), "the alias installed no curb command");

    const curb = join(project, "node_modules/.bin/curb");
    const upToDate = `curb v${version} is up to date.`;
    // Seed `.curb/tsx.tsconfig.json` once before running project-scoped commands concurrently,
    // overlapped with twin scaffolds and outside-project commands (INSTALLED ignores `.curb/`).
    const [inProject] = await Promise.all([
      run(curb, ["--version"], { cwd: project, env }),
      ...["curb", "kugelaudio"].map((name) =>
        expectSameProject(project, channel === "preview" ? `${name}@preview` : name, work, { env }),
      ),
      (async () => {
        const printed = await run(curb, ["--version"], { cwd: work, env });
        expect(printed.includes(version), `\`curb --version\` in ${work} printed ${printed}`);
        await run(curb, ["info"], { cwd: work, env });
      })(),
    ]);
    expect(inProject.includes(version), `\`curb --version\` in ${project} printed ${inProject}`);

    await Promise.all([
      (async () => {
        const srcDir = join(project, "src");
        const printed = await run(curb, ["--version"], { cwd: srcDir, env });
        expect(printed.includes(version), `\`curb --version\` in ${srcDir} printed ${printed}`);
        await run(curb, ["info"], { cwd: srcDir, env });
      })(),
      run(curb, ["check"], { cwd: project, env }),
      run(curb, ["build", "--out", join(work, "dist")], { cwd: project, env }),
      run(curb, ["upgrade", "--check"], { cwd: project, env }).then((check) => {
        expect(check.includes(upToDate), "`curb upgrade --check` did not read npm");
      }),
      ...(channel === "preview"
        ? [
            run(curb, ["upgrade", "--check", "--preview"], { cwd: project, env }).then((preview) => {
              expect(preview.includes(upToDate), "`curb upgrade --check --preview` did not read npm");
            }),
          ]
        : []),
    ]);
    console.log(`\n${spec} ${version} installs, checks and builds from its tarballs.`);
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
