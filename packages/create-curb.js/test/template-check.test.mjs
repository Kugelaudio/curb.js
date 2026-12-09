// Every template, scaffolded the way a repo checkout scaffolds it (curb linked to the framework
// beside it), passes `curb check`: it type-checks the project and renders its agent. A starter
// that writes something its framework refuses, such as a model it does not take, fails here
// instead of in a new project's first run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const pkg = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(pkg, "../..");
const createCurb = join(pkg, "bin/create-curb.js");
const curb = join(repo, "packages/framework/bin/curb.js");

/** The environment a fresh project meets: no key, no LiveKit or Curb settings. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name !== "KUGELAUDIO_API_KEY" && !name.startsWith("LIVEKIT_") && !name.startsWith("CURB_")),
);

describe("template checks", { concurrency: true }, () => {
  for (const template of readdirSync(join(pkg, "templates"))) {
    test(`a new ${template} project type-checks and its agent renders`, { timeout: 120_000 }, async (t) => {
      // Inside the repository, so the project resolves curb, react and the rest from its node_modules.
      const root = mkdtempSync(join(repo, ".template-check-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const project = join(root, "app");
      await execFileAsync(process.execPath, [createCurb, project, "--template", template, "--skip-install", "--skip-git"], {
        env,
        encoding: "utf8",
      });
      const check = await execFileAsync(process.execPath, [curb, "check"], {
        cwd: project,
        env: { ...env, HOME: root },
        encoding: "utf8",
        timeout: 110_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.match(check.stdout, /No authoring diagnostics/);
    });
  }
});
