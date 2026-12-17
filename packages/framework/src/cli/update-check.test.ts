import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUTHORING_DIAGNOSTIC_CODES } from "../authoring.js";
import {
  CHECK_TTL_MS,
  FAILED_CHECK_TTL_MS,
  curbCacheDir,
  curbOutdatedDiagnostics,
  outdatedCurb,
  outdatedNotice,
  printOutdatedNotice,
} from "./update-check.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project on `spec`, a cache of its own, and an npm whose `latest` is `latest` (or offline). */
function setup(spec = "npm:curb.js@1.38.0", latest: string | Error = "1.39.0") {
  const projectRoot = mkdtempSync(join(tmpdir(), "curb-update-check-"));
  const cacheHome = mkdtempSync(join(tmpdir(), "curb-update-cache-"));
  dirs.push(projectRoot, cacheHome);
  writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ dependencies: { curb: spec } }));
  const asked: string[] = [];
  let now = 1_000_000;
  const options = {
    projectRoot,
    env: { XDG_CACHE_HOME: cacheHome } as NodeJS.ProcessEnv,
    current: "1.38.0",
    now: () => now,
    fetchLatest: async (registry: string) => {
      asked.push(registry);
      if (latest instanceof Error) throw latest;
      return latest;
    },
  };
  return { options, asked, cacheHome, advance: (ms: number) => (now += ms) };
}

describe("the cached outdated-version check", () => {
  it("says a project on an older release is behind, and asks npm once per six hours", async () => {
    const { options, asked, cacheHome, advance } = setup();
    expect(await outdatedCurb(options)).toEqual({ current: "1.38.0", latest: "1.39.0" });
    expect(asked).toEqual(["https://registry.npmjs.org"]);
    const cached = JSON.parse(readFileSync(join(curbCacheDir(options.env), "latest-version.json"), "utf8"));
    expect(curbCacheDir(options.env)).toBe(join(cacheHome, "curb"));
    expect(cached["https://registry.npmjs.org"]).toMatchObject({ latest: "1.39.0" });

    advance(CHECK_TTL_MS - 1);
    expect(await outdatedCurb(options)).toEqual({ current: "1.38.0", latest: "1.39.0" });
    expect(asked).toHaveLength(1);
    advance(2);
    await outdatedCurb(options);
    expect(asked).toHaveLength(2);
  });

  it("is silent for an up-to-date or newer project", async () => {
    expect(await outdatedCurb({ ...setup().options, current: "1.39.0" })).toBeNull();
    expect(await outdatedCurb({ ...setup().options, current: "1.40.0-preview.2" })).toBeNull();
  });

  it("asks nothing in CI, when turned off, offline in npm's sense, or for a project not on npm", async () => {
    for (const env of [{ CI: "true" }, { CI: "1" }, { CURB_NO_UPDATE_CHECK: "1" }, { npm_config_offline: "true" }]) {
      const { options, asked } = setup();
      expect(await outdatedCurb({ ...options, env: { ...options.env, ...env } })).toBeNull();
      expect(asked).toEqual([]);
    }
    for (const spec of ["file:../../packages/framework", "^1.0.0"]) {
      const { options, asked } = setup(spec);
      expect(await outdatedCurb(options)).toBeNull();
      expect(asked).toEqual([]);
    }
    // CI=false is a person's machine.
    const { options } = setup();
    expect(await outdatedCurb({ ...options, env: { ...options.env, CI: "false" } })).not.toBeNull();
  });

  it("stays silent offline, and waits an hour before asking again", async () => {
    const { options, asked, advance } = setup(undefined, new Error("getaddrinfo ENOTFOUND registry.npmjs.org"));
    expect(await outdatedCurb(options)).toBeNull();
    advance(FAILED_CHECK_TTL_MS - 1);
    expect(await outdatedCurb(options)).toBeNull();
    expect(asked).toHaveLength(1);
    advance(2);
    await outdatedCurb(options);
    expect(asked).toHaveLength(2);
  });

  it("rewrites a damaged cache, and survives a project without package.json", async () => {
    const { options, asked } = setup();
    const file = join(curbCacheDir(options.env), "latest-version.json");
    await outdatedCurb(options);
    writeFileSync(file, "not json");
    expect(await outdatedCurb(options)).not.toBeNull();
    expect(asked).toHaveLength(2);
    rmSync(join(options.projectRoot, "package.json"));
    expect(await outdatedCurb(options)).toBeNull();
  });

  it("reports CURB_OUTDATED for curb check and one line for deploy and info, both pointing at npx curb upgrade", async () => {
    const { options } = setup();
    const [diagnostic, ...rest] = await curbOutdatedDiagnostics(options);
    expect(rest).toEqual([]);
    expect(diagnostic).toMatchObject({ code: AUTHORING_DIAGNOSTIC_CODES.curbOutdated, severity: "warning", location: { source: "package.json" } });
    expect(diagnostic!.message).toContain("v1.38.0");
    expect(diagnostic!.message).toContain("v1.39.0");
    expect(diagnostic!.fix).toContain("npx curb upgrade");
    const printed: string[] = [];
    await printOutdatedNotice(options, (line) => printed.push(line));
    expect(printed).toEqual([outdatedNotice({ current: "1.38.0", latest: "1.39.0" })]);
    expect(printed[0]).toContain("npx curb upgrade");
    expect(await curbOutdatedDiagnostics({ ...options, current: "1.39.0" })).toEqual([]);
  });
});
