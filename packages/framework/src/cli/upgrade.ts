// `curb upgrade`: repoint the project's "curb" dependency at the newest release on npm and
// reinstall, then say what changed and check the project on it. npm's dist-tags say what is
// newest: `latest` for stable, `preview` for previews.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { curbVersion } from "../version.js";
import { refreshAgentRules } from "./agent-rules.js";
import { rejectUnknownArguments } from "./args.js";

/** An env override with no trailing slash, for a project behind a registry mirror. */
export function npmRegistry(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CURB_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/$/, "");
}

/** The project's "curb" dependency spec; `null` means there is none. */
export function curbDepSpec(pkgJsonText: string): string | null {
  const pkg = JSON.parse(pkgJsonText) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return pkg.dependencies?.curb ?? pkg.devDependencies?.curb ?? null;
}

/** file: specs are repo-linked checkouts (symlinked package), updated via git. */
export function isFileSpec(spec: string): boolean {
  return spec.startsWith("file:");
}

/** Projects import "curb"; npm holds it as curb.js, so they depend on it through this alias. */
const NPM_ALIAS = "npm:curb.js";

/** npm alias specs: the project follows npm's dist-tags. */
export function isNpmSpec(spec: string): boolean {
  return spec === NPM_ALIAS || spec.startsWith(`${NPM_ALIAS}@`);
}

/** Semver precedence of two prerelease strings: per dot field, numbers compare as numbers and
 * rank below words, and with every field equal the longer one is higher. */
function comparePrereleases(a: string, b: string): number {
  const fieldsA = a.split(".");
  const fieldsB = b.split(".");
  for (let i = 0; i < Math.min(fieldsA.length, fieldsB.length); i++) {
    const rawA = fieldsA[i]!;
    const rawB = fieldsB[i]!;
    if (rawA === rawB) continue;
    const numericA = /^\d+$/.test(rawA);
    const numericB = /^\d+$/.test(rawB);
    if (numericA && numericB) return Number(rawA) < Number(rawB) ? -1 : 1;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return rawA < rawB ? -1 : 1;
  }
  if (fieldsA.length === fieldsB.length) return 0;
  return fieldsA.length < fieldsB.length ? -1 : 1;
}

/**
 * Semver-ish compare: numeric per dot segment, missing segments are 0; a
 * release outranks its own prereleases, which compare by semver precedence;
 * non-numeric core segments fall back to plain string compare. Returns -1 / 0 / 1.
 */
export function compareVersions(a: string, b: string): number {
  const splitOnce = (v: string): [string, string] => {
    const at = v.indexOf("-");
    return at === -1 ? [v, ""] : [v.slice(0, at), v.slice(at + 1)];
  };
  const [coreA, preA] = splitOnce(a.trim());
  const [coreB, preB] = splitOnce(b.trim());
  const partsA = coreA.split(".");
  const partsB = coreB.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const rawA = partsA[i] ?? "0";
    const rawB = partsB[i] ?? "0";
    const numA = Number(rawA);
    const numB = Number(rawB);
    if (Number.isNaN(numA) || Number.isNaN(numB)) {
      if (rawA !== rawB) return rawA < rawB ? -1 : 1;
      continue;
    }
    if (numA !== numB) return numA < numB ? -1 : 1;
  }
  if (preA === preB) return 0;
  if (preA === "") return 1;
  if (preB === "") return -1;
  return comparePrereleases(preA, preB);
}

export type UpgradeDecision = "up-to-date" | "upgrade" | "ahead";

/** Pure decision: "ahead" means the installed version is NEWER than the published latest (never downgrade). */
export function resolveUpgrade({ current, latest }: { current: string; latest: string }): UpgradeDecision {
  const order = compareVersions(current, latest);
  if (order === 0) return "up-to-date";
  return order > 0 ? "ahead" : "upgrade";
}

/**
 * Rewrite the "curb" dependency to `spec`, preserving every other entry and
 * key order, and re-serialize the way the scaffolder writes package.json
 * (2-space indent, trailing newline). Throws when there is no curb dep.
 */
export function rewriteCurbDep(pkgJsonText: string, spec: string): string {
  const pkg = JSON.parse(pkgJsonText) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const deps =
    pkg.dependencies?.curb !== undefined
      ? pkg.dependencies
      : pkg.devDependencies?.curb !== undefined
        ? pkg.devDependencies
        : null;
  if (!deps) throw new Error('package.json has no "curb" dependency to rewrite.');
  deps.curb = spec;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/** A dependency of the project raised to what the new curb needs. */
export interface RaisedDependency {
  name: string;
  from: string;
  to: string;
}

/**
 * Raise every dependency the project declares that is also a peer dependency of the new curb, when
 * the lowest version the project's range allows is below the lowest the peer range allows: npm
 * refuses to install curb next to a React the project pins below its floor. Ranges either side
 * that are not plain semver (a tag, a URL, an alias) are left alone, and every other byte of
 * package.json keeps its order and formatting.
 */
export function raisePeerFloors(
  pkgJsonText: string,
  peers: Record<string, string>,
): { text: string; raised: RaisedDependency[] } {
  const pkg = JSON.parse(pkgJsonText) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const raised: RaisedDependency[] = [];
  for (const deps of [pkg.dependencies, pkg.devDependencies]) {
    if (!deps) continue;
    for (const [name, peer] of Object.entries(peers)) {
      const from = deps[name];
      if (from === undefined || name === "curb") continue;
      const floor = lowestVersion(peer);
      const current = lowestVersion(from);
      if (floor === null || current === null || compareVersions(current, floor) >= 0) continue;
      deps[name] = peer;
      raised.push({ name, from, to: peer });
    }
  }
  return { text: raised.length > 0 ? `${JSON.stringify(pkg, null, 2)}\n` : pkgJsonText, raised };
}

/**
 * The lowest version a single-comparator range allows (`19.2.7`, `^19.2.7`, `~19.2`, `>=19.3.0`);
 * `null` for anything else, which is left as the project wrote it. No semver package: the CLI
 * runs from runtime dependencies alone.
 */
export function lowestVersion(range: string): string | null {
  const match = /^(?:\^|~|>=|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[0-9A-Za-z.-]+)?$/.exec(range.trim());
  if (!match) return null;
  const [, major, minor = "0", patch = "0", prerelease = ""] = match;
  return `${major}.${minor}.${patch}${prerelease}`;
}

/** The peer dependencies one published version of curb.js declares. Every failure names the URL. */
export async function fetchPeerDependencies(
  registry: string,
  version: string,
  timeoutMs = 10_000,
): Promise<Record<string, string>> {
  const manifest = await fetchRegistryJson(`${registry}/curb.js/${version}`, timeoutMs);
  const peers = (manifest as { peerDependencies?: unknown } | null)?.peerDependencies;
  if (peers === undefined) return {};
  if (typeof peers !== "object" || peers === null) {
    throw new Error(`The npm manifest of curb.js ${version} has no readable peerDependencies.`);
  }
  return Object.fromEntries(
    Object.entries(peers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** The version a dist-tag of curb.js on npm points at. Every failure names the URL and a fix. */
export async function fetchNpmVersion(registry: string, tag: string, timeoutMs = 10_000): Promise<string> {
  const url = `${registry}/-/package/curb.js/dist-tags`;
  const tags = await fetchRegistryJson(url, timeoutMs);
  const version = (tags as Record<string, unknown> | null)?.[tag];
  if (typeof version !== "string" || version === "") {
    throw new Error(`curb.js has no "${tag}" release on npm (${url}).`);
  }
  return version;
}

async function fetchRegistryJson(url: string, timeoutMs: number): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not reach npm at ${url} (${reason}). Check your network, or set CURB_NPM_REGISTRY to a mirror.`,
    );
  }
  if (!response.ok) throw new Error(`npm returned HTTP ${response.status} for ${url}.`);
  try {
    return await response.json();
  } catch {
    throw new Error(`The npm response at ${url} is not valid JSON.`);
  }
}

const RELEASES_PAGE = "https://github.com/Kugelaudio/curb.js/releases";
const RELEASES_API = "https://api.github.com/repos/Kugelaudio/curb.js/releases?per_page=100";

/**
 * What changed after `current`, up to and including `latest`: each release's notes, newest first,
 * and where to read them all. The notes are a help, never a reason to fail or hold up an upgrade,
 * so without them (offline, GitHub's rate limit) this is the link alone.
 */
async function whatChanged(current: string, latest: string, timeoutMs = 5_000): Promise<string> {
  const link = `Release notes: ${RELEASES_PAGE}`;
  let releases: { tag_name: string; body: string | null }[];
  try {
    const response = await fetch(RELEASES_API, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return link;
    releases = (await response.json()) as typeof releases;
  } catch {
    // KEEP-JUSTIFIED: the link says where the notes are when GitHub does not answer.
    return link;
  }
  const notes = releases
    .map(({ tag_name, body }) => ({ version: tag_name.replace(/^v/, ""), body: (body ?? "").trim() }))
    .filter(({ version, body }) => body !== "" && compareVersions(version, current) > 0 && compareVersions(version, latest) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version))
    .map(({ version, body }) => `## v${version}\n${body.replace(/(\r?\n){2,}/g, "\n")}`);
  return notes.length === 0 ? link : `What changed since v${current}:\n\n${notes.join("\n\n")}\n\n${link}`;
}

/** Runs a command in the project and says whether it succeeded, or why not. */
export type ProjectCommand = (cwd: string, command: string) => { ok: true } | { ok: false; cause: string };

const runInProject: ProjectCommand = (cwd, command) => {
  // Through the shell: npm and npx are .cmd shims on Windows, which Node starts no other way.
  const run = spawnSync(command, { cwd, stdio: "inherit", shell: true });
  if (!run.error && run.status === 0) return { ok: true };
  return { ok: false, cause: run.error ? run.error.message : `exit code ${run.status ?? "signal"}` };
};

/** Brings AGENTS.md to the installed version's rules, and says so when that changed the file. */
function updateAgentRules(cwd: string): void {
  if (refreshAgentRules(cwd)) console.log("AGENTS.md: updated the block of Curb rules for coding agents.");
}

/** Why a project outside npm gets no update, and the command that moves it there. */
function notOnNpmMessage(spec: string, tag: string): string {
  return (
    `This project's "curb" dependency is ${spec}, and \`curb upgrade\` reads npm only. Change it to ` +
    `"${NPM_ALIAS}@<version>" by running \`npm install curb@${NPM_ALIAS}@${tag}\`. ` +
    "Hosted deploys accept a project that installs Curb from npm."
  );
}

/** The `curb upgrade` command. Throws with an actionable message on failure (the CLI maps that to exit 1). */
export async function runUpgrade(
  args: string[],
  cwd = process.cwd(),
  run: ProjectCommand = runInProject,
): Promise<void> {
  // A typo must not read as a plain `curb upgrade`, which rewrites package.json and installs.
  rejectUnknownArguments(args, "upgrade", { flags: ["--check", "--preview"], values: {} });
  const checkOnly = args.includes("--check");
  const preview = args.includes("--preview");
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`No package.json in ${cwd}. Run \`curb upgrade\` from your project root.`);
  }
  const pkgText = readFileSync(pkgPath, "utf8");
  let spec: string | null;
  try {
    spec = curbDepSpec(pkgText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${pkgPath} is not valid JSON (${reason}). Fix it, then run \`curb upgrade\` again.`);
  }
  if (spec === null) {
    throw new Error(
      `package.json in ${cwd} has no "curb" dependency, so this is not a curb project. Run \`curb upgrade\` from a project created with \`npm create curb.js\`.`,
    );
  }
  if (isFileSpec(spec)) {
    console.log(
      "This project links curb from a repo checkout (file: dependency). Update it with git in the framework repo; `curb upgrade` only manages installs from npm.",
    );
    return;
  }

  const tag = preview ? "preview" : "latest";
  if (!isNpmSpec(spec)) throw new Error(notOnNpmMessage(spec, tag));

  const latest = await fetchNpmVersion(npmRegistry(), tag);
  const current = curbVersion();
  const decision = resolveUpgrade({ current, latest });
  if (decision === "up-to-date") {
    console.log(`curb v${current} is up to date.`);
    // An upgrade runs the old version's code, which may not know the block yet.
    if (!checkOnly) updateAgentRules(cwd);
    return;
  }
  if (decision === "ahead") {
    console.log(
      `Installed curb v${current} is newer than the latest published v${latest}; nothing to do.`,
    );
    return;
  }
  if (checkOnly) {
    console.log(`curb v${current} → v${latest} is available. Run \`curb upgrade${preview ? " --preview" : ""}\` to update.`);
    console.log(await whatChanged(current, latest));
    return;
  }

  const peers = await fetchPeerDependencies(npmRegistry(), latest);
  const { text: nextText, raised } = raisePeerFloors(rewriteCurbDep(pkgText, `${NPM_ALIAS}@${latest}`), peers);
  for (const { name, from, to } of raised) {
    console.log(`curb v${latest} needs ${name} ${to}: raising ${name} from ${from} to ${to}.`);
  }
  writeFileSync(pkgPath, nextText);
  const install = run(cwd, "npm install");
  if (!install.ok) {
    writeFileSync(pkgPath, pkgText);
    throw new Error(
      `npm install failed (${install.cause}); package.json was restored to v${current}. Fix the npm error above and re-run \`curb upgrade\`.`,
    );
  }
  const alsoRaised = raised.length > 0 ? ` ${raised.map(({ name, to }) => `${name} is now ${to}`).join(", ")}.` : "";
  console.log(
    `curb updated: v${current} → v${latest}.${alsoRaised} The agent docs in node_modules/curb/docs/agent-guide/ were updated with it.`,
  );
  updateAgentRules(cwd);
  console.log(`${await whatChanged(current, latest)}\n`);

  // The version just installed checks the project, so its own diagnostics say what to change.
  const check = run(cwd, "npx --no-install curb check");
  if (!check.ok) {
    throw new Error(
      `curb v${latest} is installed, but \`curb check\` failed on this project (${check.cause}). Fix what it reports above, run \`npx curb check\` again, then \`npx curb test\`.`,
    );
  }
  console.log("Next: run `npx curb test` to see that the agent still behaves as you expect.");
}

/**
 * Passive update notice for `curb dev`: fire-and-forget, never awaited by the
 * boot path. Prints one line when npm has a newer version; stays silent for a
 * project that does not install curb from npm and on any failure.
 */
export function notifyIfUpdateAvailable(projectRoot: string): void {
  (async () => {
    const spec = curbDepSpec(readFileSync(join(projectRoot, "package.json"), "utf8"));
    if (spec === null || !isNpmSpec(spec)) return;
    const latest = await fetchNpmVersion(npmRegistry(), "latest", 3_000);
    const current = curbVersion();
    if (resolveUpgrade({ current, latest }) === "upgrade") {
      console.log(`[curb] update available: v${current} → v${latest}: run \`curb upgrade\``);
    }
  })().catch(() => {
    // KEEP-JUSTIFIED: the update notice is best-effort telemetry; it must never break or delay dev.
  });
}
