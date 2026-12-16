// `curb check` for several projects in one process, for template-check.test.mjs. Starting one
// process per project loads TypeScript, the framework and its types from cold each time; here the
// later projects reuse what the first one parsed.
import { realpathSync } from "node:fs";
import { checkProject, printCheckReport } from "../../framework/src/cli/check.ts";
import { prepareProject } from "../../framework/src/cli/prepare-project.ts";
import { reloadPublicMarkdownCache } from "../../framework/src/public-context.ts";

const results = {};
const inherited = { ...process.env };
const { log, warn, error } = console;
for (const project of process.argv.slice(2)) {
  const lines = [];
  console.log = console.warn = console.error = (...parts) => lines.push(parts.join(" "));
  process.chdir(project);
  // Each project starts from the environment this process got: preparing one sets
  // AGENT_PROJECT_DIR and loads its .env, which would point the next check at it.
  for (const name of Object.keys(process.env)) if (!(name in inherited)) delete process.env[name];
  Object.assign(process.env, inherited);
  // A check that throws fails its own template, with what it printed, and the others still run.
  let code = 1;
  try {
    const { projectRoot, loginKey } = prepareProject();
    if (projectRoot !== realpathSync(project)) throw new Error(`checked ${projectRoot} instead of ${project}`);
    // The context/ files are read once per process, and each project has its own.
    await reloadPublicMarkdownCache(projectRoot);
    code = printCheckReport(await checkProject(projectRoot, { loginKey }));
  } catch (cause) {
    lines.push(cause instanceof Error ? (cause.stack ?? cause.message) : String(cause));
  }
  Object.assign(console, { log, warn, error });
  results[project] = { code, output: lines.join("\n") };
}
process.stdout.write(`\n${JSON.stringify(results)}\n`, () => process.exit(0));
