// Whether a newer stable Curb is on npm, asked at most once per `CHECK_TTL_MS` per machine: `curb
// check` reports it as `CURB_OUTDATED`, so a coding agent clears it with `npx curb upgrade`, and
// `curb deploy` and `curb info` print one line about it. Never fails a command: CI, an offline
// machine, a project that does not install Curb from npm and every failure stay silent.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AUTHORING_DIAGNOSTIC_CODES, type AuthoringDiagnostic } from "../authoring.js";
import { curbVersion } from "../version.js";
import { curbDepSpec, fetchNpmVersion, isNpmSpec, npmRegistry, resolveUpgrade } from "./upgrade.js";

/** How long an answer from npm is reused. */
export const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
/** How long a failed lookup (offline, a registry that does not answer) waits before the next one. */
export const FAILED_CHECK_TTL_MS = 60 * 60 * 1000;
/** A lookup takes at most this long, so a slow network delays no command by more. */
export const CHECK_TIMEOUT_MS = 2_000;

/** What the cache file holds, per registry. */
type CachedCheck = { checkedAt: number; latest: string | null };

export type UpdateCheckOptions = {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The installed Curb; default the running one. */
  current?: string;
  /** Asks npm for the version of `latest` (tests stand in). */
  fetchLatest?: (registry: string, timeoutMs: number) => Promise<string>;
};

export type OutdatedCurb = { current: string; latest: string };

/** `~/.cache/curb`, or `$XDG_CACHE_HOME/curb`. */
export function curbCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "curb");
}

const truthy = (value: string | undefined) => Boolean(value && !["", "0", "false"].includes(value.trim().toLowerCase()));

/** Why no lookup runs here, or null when one may. */
function skipped(env: NodeJS.ProcessEnv): boolean {
  return truthy(env.CI) || truthy(env.CURB_NO_UPDATE_CHECK) || truthy(env.npm_config_offline);
}

/** The project's Curb when npm's `latest` is newer, else null. Never throws. */
export async function outdatedCurb(options: UpdateCheckOptions): Promise<OutdatedCurb | null> {
  const env = options.env ?? process.env;
  if (skipped(env)) return null;
  try {
    const spec = curbDepSpec(readFileSync(join(options.projectRoot, "package.json"), "utf8"));
    // A `file:` checkout updates with git, and another spec has to move to npm first.
    if (spec === null || !isNpmSpec(spec)) return null;
    const latest = await latestRelease(env, options);
    if (!latest) return null;
    const current = options.current ?? curbVersion();
    return resolveUpgrade({ current, latest }) === "upgrade" ? { current, latest } : null;
  } catch {
    // KEEP-JUSTIFIED: the notice is advice; an unreadable package.json is reported by the command itself.
    return null;
  }
}

/** npm's `latest`, from the cache while it is fresh; null when npm cannot be asked. */
async function latestRelease(env: NodeJS.ProcessEnv, options: UpdateCheckOptions): Promise<string | null> {
  const now = (options.now ?? Date.now)();
  const registry = npmRegistry(env);
  const file = join(curbCacheDir(env), "latest-version.json");
  const cache = readCache(file);
  const cached = cache[registry];
  if (cached && now - cached.checkedAt < (cached.latest ? CHECK_TTL_MS : FAILED_CHECK_TTL_MS) && now >= cached.checkedAt) {
    return cached.latest;
  }
  let latest: string | null = null;
  try {
    latest = await (options.fetchLatest ?? ((at, timeoutMs) => fetchNpmVersion(at, "latest", timeoutMs)))(registry, CHECK_TIMEOUT_MS);
  } catch {
    // KEEP-JUSTIFIED: offline or a registry that does not answer: say nothing, and ask again later.
  }
  writeCache(file, { ...cache, [registry]: { checkedAt: now, latest } });
  return latest;
}

function readCache(file: string): Record<string, CachedCheck> {
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, CachedCheck>) : {};
  } catch {
    // KEEP-JUSTIFIED: a damaged cache is asked again and rewritten.
    return {};
  }
}

function writeCache(file: string, cache: Record<string, CachedCheck>): void {
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache)}\n`);
  } catch {
    // KEEP-JUSTIFIED: a read-only home still gets the notice; it only asks npm more often.
  }
}

/** The one line `curb deploy` and `curb info` print. */
export function outdatedNotice({ current, latest }: OutdatedCurb): string {
  return `curb v${latest} is out (this project has v${current}): run \`npx curb upgrade\` to update.`;
}

/** `CURB_OUTDATED`, as `curb check` reports it. */
export function outdatedDiagnostic({ current, latest }: OutdatedCurb): AuthoringDiagnostic {
  return {
    code: AUTHORING_DIAGNOSTIC_CODES.curbOutdated,
    severity: "warning",
    message: `This project runs curb v${current}, and v${latest} is the latest release: features and fixes the docs describe may be missing here.`,
    location: { source: "package.json" },
    fix:
      "Run `npx curb upgrade`, which moves the curb dependency to the latest release and updates the agent docs in " +
      "node_modules/curb/docs/agent-guide/, then run `npx curb check` again.",
  };
}

/** `CURB_OUTDATED` for `curb check`, or none. */
export async function curbOutdatedDiagnostics(options: UpdateCheckOptions): Promise<AuthoringDiagnostic[]> {
  const outdated = await outdatedCurb(options);
  return outdated ? [outdatedDiagnostic(outdated)] : [];
}

/** Prints the one-line notice when the project's Curb is behind. Never throws. */
export async function printOutdatedNotice(options: UpdateCheckOptions, print: (line: string) => void = console.log): Promise<void> {
  const outdated = await outdatedCurb(options);
  if (outdated) print(outdatedNotice(outdated));
}
