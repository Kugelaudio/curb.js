import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DECLARATIONS_COMMAND, runDeclarationsChild } from "../bundler/declarations-child.js";
import { isLayerEscapeError, LAYER_ESCAPE_EXIT_CODE, layerEscapeLine } from "../bundler/layer-escape.js";
import { resolveAgentDir, resolveProjectRoot } from "../project.node.js";
import { curbVersion } from "../version.js";
import { applyPortFlag, parseBuildArgs, wantsHelp } from "./args.js";
import { reportCliException } from "./exception-report.js";
import { type PreparedProject, prepareProject } from "./prepare-project.js";
import { runUpgrade } from "./upgrade.js";

const USAGE = `Usage: curb <command>

Run from your project root (the directory containing src/agent/).

Commands:
  dev        Start everything (preview, chat, voice agent) on one port (default 4000)
             and open the preview in your browser (--no-open or CURB_NO_OPEN=1 to skip).
             Saving a file under src/ (or context/*.md, .env) reloads the agent.
             --port <n> serves on exactly that port.
  check      Type-check src/ and run authoring diagnostics; exits 1 when errors are found.
  say        Run one caller turn headlessly and print the reply, tool calls and context
             change; successive calls continue one conversation (--new, --client key=value,
             --json; see curb say --help).
  test       Run the conversation scenarios in src/**/*.scenario.ts headlessly, in text, and
             print each transcript with pass or fail per check; exits 1 when one fails
             (<filter>, --runs <n> for rates over repeated runs, --rejudge <run>, --json; see
             curb test --help).
  review     Read many calls (files, folders, or the last conversations of curb dev) and
             report what goes wrong on them as patterns, each with quotes and a scenario
             that would reproduce it (--last <n>, --judge-model <id>, --json; see curb review --help).
  mcp snapshot
             Connect to the agent's MCP servers and write the tools each lists to
             mcp.tools.json, which a hermetic test offers without connecting (see curb mcp --help).
  run        Run a script of your own with the project loaded (TypeScript, JSX, .env, the login
             key), such as a test harness built on curb/testing; its exit code is the
             command's (curb run <script> [args...]; see curb run --help).
  hook       Run the agent's afterCall or afterEvaluation once, on a call from a fixture file,
             with the project's .env; nothing else fires them on this machine (see curb hook --help).
  conversations
             Print the recorded conversations of curb dev with every tool call
             and result, to see what went wrong (--last <n>, --id <id>, --json).
  start      Run the agent's LiveKit voice worker in production mode; the framework runs
             the voice session.
             With CURB_MANAGEMENT_ADDR and CURB_MANAGEMENT_TOKEN set, dev and start also
             serve host protocol v1 for the calls they run (see docs/agent-guide/host-protocol.md).
  server     Start only the agent WebSocket server (no preview); --port <n> as for dev.
  build      Bundle the project into .curb/standalone (--out <dir> for another folder) so it
             starts with no npm install and no tsc.
             The finished artifact is started in isolation to prove it runs
             (--no-verify to skip that check).
             --emit-layers <dir> also records the dependency layer split for a hosted builder;
             --dependency-layer <descriptor.json> builds only the app layer, and exits 75
             when the project reaches past the recorded build inputs.
  voices     List the KugelAudio voices this project can use, with the id kugelaudio.tts({ voice })
             takes (--language <code>, --json; see curb voices --help).
  upgrade    Update this project's curb dependency to the latest published version (--check to only report, --preview for the newest preview).
  info       Print the versions, providers and environment variable names a bug report needs.
             Runs anywhere and starts nothing. Prints names only, never a value.
  --version  Print the curb version.
  --help     Print this help (curb <command> --help prints it too, and runs nothing).

KugelAudio hosting (see docs/agent-guide/deploying.md):
  login      Sign in with your KugelAudio account in the browser (--url <web> for another app URL,
             --no-open to only print the sign-in URL, --device to sign in with a code from a browser
             on any machine; chosen on its own over SSH, in a container or a cloud VM). Stored in
             ~/.config/curb/; a Curb project then runs on your login, with no key in .env (a
             KUGELAUDIO_API_KEY you set wins).
  logout     Revoke this machine's session and delete the stored credentials and project keys.
  deploy     Upload this project and make it the agent's live production deployment.
             The first run picks or creates the agent and saves it in .curb/link.json.
             --agent <id> to choose the agent, -m, --message <text> to name this version in the
             dashboard (first line, at most 160 characters), --no-activate to build without going live,
             --json to print the result as one JSON line on stdout (progress on stderr).
  secrets push
             Set every variable in .env on the agent's production environment
             (--file <path> for another file, --agent <id> as for deploy). Prints names only, never values.
`;

if (process.argv[2] === "--version" || process.argv[2] === "-v" || process.argv[2] === "version") {
  console.log(curbVersion());
  process.exit(0);
}

// Help runs nothing, wherever it is asked for: `curb dev --help` must not start a server. What
// follows `curb run <script>` is the script's own, its --help included.
const helpArgs = process.argv[2] === "run" ? process.argv.slice(2, 4) : process.argv.slice(2);
if (process.argv[2] === "help" || wantsHelp(helpArgs)) {
  const usages: Record<string, () => Promise<string>> = {
    say: async () => (await import("./say.js")).SAY_USAGE,
    conversations: async () => (await import("./conversations.js")).CONVERSATIONS_USAGE,
    test: async () => (await import("./test.js")).TEST_USAGE,
    review: async () => (await import("./review.js")).REVIEW_USAGE,
    run: async () => (await import("./run.js")).RUN_USAGE,
    hook: async () => (await import("./hook.js")).HOOK_USAGE,
    voices: async () => (await import("./voices.js")).VOICES_USAGE,
    mcp: async () => (await import("./mcp.js")).MCP_USAGE,
  };
  const command = process.argv[2] ?? "";
  const usage = Object.hasOwn(usages, command) ? await usages[command]!() : USAGE;
  process.stdout.write(`${usage}\n`, () => process.exit(0));
  await new Promise(() => {});
}

/**
 * prepareProject, after finishing a sign-in a stopped `curb login` left pending
 * (`pending-login.json`, see cloud/device-login.ts) when the person has approved it since, so
 * the project runs on the key it brings. A coding agent's `curb login` may be stopped when its
 * turn ends; the next command it runs completes the login.
 */
async function prepareProjectAfterLogin(): Promise<PreparedProject> {
  const { credentialsPath } = await import("./cloud/credentials.js");
  if (existsSync(join(dirname(credentialsPath()), "pending-login.json"))) {
    const { finishPendingLoginBeforeRun } = await import("./cloud/device-login.js");
    await finishPendingLoginBeforeRun();
  }
  return prepareProject();
}

async function dev(): Promise<void> {
  // The environment before the project's .env: the agent server loads the .env itself each
  // time it starts, so a changed key applies on save (see dev.ts).
  const baseEnv = { ...process.env };
  const { projectRoot } = await prepareProjectAfterLogin();
  applyPortFlag(process.argv.slice(3));
  // ONE port (default http://127.0.0.1:4000) for the preview, chat and voice; the agent
  // server runs behind it and reloads when the project's files change.
  const { runDev } = await import("./dev.js");
  await runDev({
    projectRoot,
    baseEnv,
    // Land the human in the preview. Skipped for automation (CI, agents, piped output)
    // and on request.
    open: !(
      process.argv.includes("--no-open") ||
      Boolean(process.env.CURB_NO_OPEN) ||
      Boolean(process.env.CI) ||
      !process.stdout.isTTY
    ),
  });
}

async function check(): Promise<void> {
  const { projectRoot, loginKey } = await prepareProjectAfterLogin();
  const { checkProject, printCheckReport } = await import("./check.js");
  const { curbOutdatedDiagnostics } = await import("./update-check.js");
  process.exitCode = printCheckReport(
    await checkProject(projectRoot, { loginKey, outdated: () => curbOutdatedDiagnostics({ projectRoot }) }),
  );
}

async function say(): Promise<void> {
  const { projectRoot } = await prepareProjectAfterLogin();
  const { sayCommand } = await import("./say.js");
  const code = await sayCommand(process.argv.slice(3), projectRoot);
  // The agent's MCP clients and the LLM's sockets may hold the process open; the turn is
  // done once the result is written.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function test(): Promise<void> {
  const { projectRoot } = prepareProject();
  const { testCommand } = await import("./test.js");
  const code = await testCommand(process.argv.slice(3), projectRoot);
  // As for say: open MCP clients and LLM sockets must not keep a finished run alive.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function review(): Promise<void> {
  const { projectRoot } = prepareProject();
  const { reviewCommand } = await import("./review.js");
  const code = await reviewCommand(process.argv.slice(3), projectRoot);
  // As for say: open MCP clients and LLM sockets must not keep a finished run alive.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function mcp(): Promise<void> {
  const { projectRoot } = prepareProject();
  const { mcpCommand } = await import("./mcp.js");
  const code = await mcpCommand(process.argv.slice(3), projectRoot);
  // The MCP clients it opened must not keep a finished snapshot alive.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function runCommand(): Promise<void> {
  const [script, ...args] = process.argv.slice(3);
  const { RUN_USAGE, runScript } = await import("./run.js");
  if (!script) throw new Error(`curb run: give the script to run.\n\n${RUN_USAGE}`);
  const { projectRoot } = prepareProject();
  const code = await runScript(script, args, projectRoot);
  // As for say: the agent's MCP clients and the LLM's sockets must not keep a finished script alive.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function hook(): Promise<void> {
  const { projectRoot } = prepareProject();
  const { hookCommand } = await import("./hook.js");
  const code = await hookCommand(process.argv.slice(3), projectRoot);
  // As for say: a hook's sockets must not keep a finished run alive.
  process.stdout.write("", () => process.exit(code));
  await new Promise(() => {});
}

async function server(): Promise<void> {
  prepareProject();
  applyPortFlag(process.argv.slice(3));
  const { createAgentServer } = await import("../server/main.js");
  const agentServer = await createAgentServer();
  await agentServer.listen();
}

async function start(): Promise<void> {
  const { projectRoot } = prepareProject();
  const hasFlag = (name: string) =>
    process.argv.some((value) => value === name || value.startsWith(`${name}=`));
  const missingCredentials = [
    ["LIVEKIT_URL", "--url"],
    ["LIVEKIT_API_KEY", "--api-key"],
    ["LIVEKIT_API_SECRET", "--api-secret"],
  ].filter(([environment, flag]) => !process.env[environment] && !hasFlag(flag));
  if (missingCredentials.length > 0) {
    throw new Error(
      "Cannot start the hosted voice worker: missing " +
        `${missingCredentials.map(([environment]) => environment).join(", ")}. ` +
        "Add the LiveKit credentials to the project's .env or hosting secret store.",
    );
  }
  // Before the worker registers: an agent that cannot work (a missing or refused key, a voice
  // that does not exist) stops here with the reason, instead of taking calls it answers with silence.
  const { assertAgentStartup, StartupCheckError, startupCheckOff } = await import("../server/startup-check.js");
  try {
    if (!startupCheckOff()) await assertAgentStartup();
  } catch (error) {
    if (!(error instanceof StartupCheckError)) throw error;
    process.stderr.write("", () => process.exit(78)); // EX_CONFIG; the report is printed
    await new Promise(() => {});
  }
  const { loadVoiceWorkerConfig } = await import("../orchestration.node.js");
  const { entry, agentName } = await loadVoiceWorkerConfig(projectRoot);
  const { cli: livekitCli, ServerOptions } = await import("@livekit/agents");

  // LiveKit forks one process per job. The framework itself registers tsx in
  // this process, while those children inherit only Node's execArgv, so install
  // the same TypeScript loader there: every job loads the framework's voice
  // session and the project's agent from TypeScript source.
  const tsxLoader = import.meta.resolve("tsx");
  const alreadyLoadsTsx = process.execArgv.some((value) => value.includes("tsx"));
  if (!alreadyLoadsTsx) process.execArgv.push("--import", tsxLoader);

  // The host protocol's management port, when CURB_MANAGEMENT_ADDR and CURB_MANAGEMENT_TOKEN
  // are both set: every call a job runs is registered on it under its room name. Opened
  // before the worker forks its job processes, which inherit the link to it.
  const { openWorkerManagement } = await import("../hosted/serve-call.js");
  const management = await openWorkerManagement();
  if (management !== null) {
    console.log(`curb: host protocol v1 on http://${management.address}/v1 (calls by room name)`);
  }

  livekitCli.runApp(new ServerOptions({ agent: entry, agentName }));
}

/**
 * Bundle the project for hosting.
 *
 * This command was deliberately absent for a long time, and the recorded reason was
 * that node-only modules behind runtime guards could not be tree-shaken out of a
 * BROWSER production bundle. That reason does not apply here: `curb build` emits a
 * Node bundle for a server runtime, where those modules are wanted rather than
 * stripped. The browser preview is unchanged and still built by Vite.
 */
async function build(): Promise<void> {
  const { runCurbBuild } = await import("../bundler/index.js");
  const args = process.argv.slice(3);
  const parsed = parseBuildArgs(args);
  const { emitLayers, dependencyLayer } = parsed;

  const result = await runCurbBuild({
    projectRoot: process.cwd(),
    outDir: parsed.outDir,
    skipTrace: parsed.skipTrace,
    skipVerify: parsed.skipVerify,
    emitLayers,
    dependencyLayer,
  });

  const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(2)} MB`;
  console.log(`\ncurb build -> ${result.outDir}`);
  console.log(`  bundle   ${mb(result.bundleBytes)}  ${result.entry}`);
  if (result.layers?.mode === "hit") {
    console.log(
      `  layer    ${result.layers.dependencyFiles} dependency file(s) from ${dependencyLayer}, ` +
        `built against ${result.layers.buildInputs} recorded input(s)`,
    );
  } else if (!args.includes("--no-trace")) {
    console.log(`  runtime  ${mb(result.tracedBytes)}  ${result.tracedFiles} files`);
    // Named rather than folded into the file count: each of these is a dependency the
    // tracer could not see, restored to the version the project installed.
    console.log(`  mirrored ${result.mirroredPackages} package(s) the trace could not reach`);
  }
  if (result.layers?.mode === "emit" && emitLayers !== undefined) {
    console.log(
      `  layers   ${result.layers.dependencyFiles} dependency file(s), ` +
        `${result.layers.buildInputs} build input(s) -> ${resolve(emitLayers)}`,
    );
  }
  // The artifact's IDENTITY, printed because it is what a deployment records and what a
  // runner verifies before it reads a byte of the tree. Two builds of one revision
  // printing two different digests is the determinism assertion failing in the open.
  console.log(`  digest   ${result.treeDigest}`);
  console.log(`           over ${result.manifestFiles} file(s) listed in curb.bundle.json`);

  // The one line that says the artifact RAN, as opposed to compiled. Reported with the
  // entrypoint it started, because "which file does the runner execute" is itself one
  // of the things that has been wrong.
  if (result.verification) {
    const seconds = (result.verification.durationMs / 1000).toFixed(1);
    console.log(
      `  verified started a worker from ${result.verification.entrypoint} in ${seconds}s`,
    );
    // Starting is not the same as having something to say: report what the artifact
    // actually rendered, which is the thing a start marker cannot see.
    const render = result.verification.render;
    if (render) {
      console.log(
        `  rendered  ${render.skills.length} skill(s), ${render.contextDocs.length} ` +
          `context doc(s) from ${render.contextFiles.length} bundled markdown file(s)`,
      );
    }
  } else if (result.layers?.mode === "hit") {
    console.log(
      "  verified NO: a dependency-layer build holds only the app layer; the deployment's " +
        "readiness probe starts the assembled artifact",
    );
  } else {
    console.log("  verified NO: the artifact was not started, so it is not known to run");
  }

  // Warnings are classified, not swallowed and not dumped. ~90 benign warnings would
  // bury the one that actually matters, and a wholesale filter would hide it too.
  const { summarizeWarnings, CLASS_EXPLANATION } = await import("../bundler/warnings.js");
  const summary = summarizeWarnings(result.warnings);

  const benign = Object.entries(summary.counts).filter(
    ([cls, count]) => cls !== "unclassified" && count > 0,
  );
  if (benign.length > 0) {
    console.log("\n  known-benign trace warnings:");
    for (const [cls, count] of benign) {
      const why = CLASS_EXPLANATION[cls as keyof typeof CLASS_EXPLANATION];
      console.log(`    ${String(count).padStart(3)}  ${why}`);
    }
  }

  if (summary.unclassified.length > 0) {
    console.log(
      `\n  \u001b[31m${summary.unclassified.length} UNRECOGNISED warning(s)\u001b[0m, ` +
        "each may be a module missing at runtime:",
    );
    for (const warning of summary.unclassified) console.log(`    - ${warning}`);
  }

  console.log();
}

async function voices(): Promise<void> {
  await prepareProjectAfterLogin();
  const { voicesCommand } = await import("./voices.js");
  process.exitCode = await voicesCommand(process.argv.slice(3));
}

async function conversations(): Promise<void> {
  const { conversationsCommand } = await import("./conversations.js");
  process.exitCode = conversationsCommand(process.argv.slice(3), resolveProjectRoot());
}

async function upgrade(): Promise<void> {
  await runUpgrade(process.argv.slice(3));
}

async function info(): Promise<void> {
  const { infoReport } = await import("./info.js");
  const { printOutdatedNotice } = await import("./update-check.js");
  const projectRoot = resolveProjectRoot();
  console.log(await infoReport(projectRoot));
  await printOutdatedNotice({ projectRoot });
}

async function cloudCommand(name: "login" | "logout" | "deploy" | "secrets"): Promise<void> {
  const cloud = await import("./cloud/commands.js");
  const args = process.argv.slice(3);
  if (name === "login") return cloud.loginCommand(args);
  if (name === "logout") return cloud.logoutCommand(args);
  // The same "run this from the project root" error every other project command gives.
  resolveAgentDir(resolveProjectRoot());
  if (name === "deploy") return cloud.deployCommand(args);
  return cloud.secretsCommand(args);
}

const command = process.argv[2];
const commands: Record<string, () => Promise<void>> = {
  dev,
  check,
  say,
  test,
  review,
  mcp,
  run: runCommand,
  hook,
  start,
  server,
  build,
  upgrade,
  info,
  conversations,
  voices,
  login: () => cloudCommand("login"),
  logout: () => cloudCommand("logout"),
  deploy: () => cloudCommand("deploy"),
  secrets: () => cloudCommand("secrets"),
  // Not in USAGE: the child `curb build` reads the agent's goals and experiments in.
  [DECLARATIONS_COMMAND]: () => runDeclarationsChild(process.argv[3]),
};
const run = command ? commands[command] : undefined;

/** Commands people reach for that curb does not have, each with what to run instead. */
const INSTEAD: Record<string, string> = {
  whoami: 'To see or change the KugelAudio account, run `npx curb login`: it signs in and prints "Signed in as <email>".',
};

if (!run || !command) {
  const instead = command && Object.hasOwn(INSTEAD, command) ? ` ${INSTEAD[command]}` : "";
  console.error(command ? `${USAGE}\nUnknown command "${command}".${instead}` : USAGE);
  process.exit(1);
}

try {
  await run();
} catch (error) {
  if (isLayerEscapeError(error)) {
    // Not a failure of the project: the hosted builder falls back to a full build in the same
    // attempt. The prose goes to stdout so stderr carries exactly the one line it parses, and
    // the exit waits for that line to flush.
    console.log(`curb build: ${error.message}`);
    process.stderr.write(`${layerEscapeLine(error)}\n`, () => process.exit(LAYER_ESCAPE_EXIT_CODE));
    await new Promise(() => {});
  }
  // CLI contract: failures surface as a readable message (agents consume
  // these); set DEBUG=1 for the full stack.
  if (process.env.DEBUG) console.error(error);
  else console.error(error instanceof Error ? error.message : String(error));
  if (command !== DECLARATIONS_COMMAND) await reportCliException(error, command);
  process.exit(1);
}
