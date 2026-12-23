// Every template, scaffolded the way a repo checkout scaffolds it (curb linked to the framework
// beside it), passes `curb check`: it type-checks the project and renders its agent. A starter
// that writes something its framework refuses, such as a model it does not take, fails here
// instead of in a new project's first run. The projects are checked by one process
// (check-projects-once.mjs); the `curb` command itself is covered by the framework's CLI tests.
// Types and rendered text are the same on every system, so CI checks them on Linux only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const pkg = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(pkg, "../..");
const createCurb = join(pkg, "bin/create-curb.js");
const checkOnce = join(pkg, "test/check-projects-once.mjs");

/** The environment a fresh project meets: no key, no LiveKit or Curb settings. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name !== "KUGELAUDIO_API_KEY" && !name.startsWith("LIVEKIT_") && !name.startsWith("CURB_")),
);

const skip = Boolean(process.env.GITHUB_ACTIONS) && process.platform !== "linux";

describe("template checks", { skip }, () => {
  const templates = readdirSync(join(pkg, "templates"));
  // Inside the repository, so the projects resolve curb, react and the rest from its node_modules.
  const root = mkdtempSync(join(repo, ".template-check-"));
  const projects = Object.fromEntries(templates.map((template) => [template, join(root, template)]));
  let results;

  before(
    async () => {
      await Promise.all(
        templates.map((template) =>
          execFileAsync(process.execPath, [createCurb, projects[template], "--template", template, "--skip-install", "--skip-git"], {
            env,
            encoding: "utf8",
          }),
        ),
      );
      // What bin/curb.js writes for one project, here for all of them and the framework's source.
      const tsconfig = join(root, "tsx.tsconfig.json");
      writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { jsx: "react-jsx" }, include: ["../packages/framework/src/**/*", "*/src/**/*"] }));
      mkdirSync(join(root, "home"));
      const check = await execFileAsync(process.execPath, ["--import", "tsx", checkOnce, ...Object.values(projects)], {
        cwd: repo,
        env: { ...env, HOME: join(root, "home"), TSX_TSCONFIG_PATH: tsconfig },
        encoding: "utf8",
        timeout: 110_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      results = JSON.parse(check.stdout.trimEnd().split("\n").at(-1));
    },
    { timeout: 120_000 },
  );
  after(() => rmSync(root, { recursive: true, force: true }));

  for (const template of templates) {
    test(`a new ${template} project type-checks and its agent renders`, () => {
      const { code, output } = results[projects[template]];
      assert.equal(code, 0, output);
      assert.match(output, /No authoring diagnostics/);
    });
  }
});
