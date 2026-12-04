import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { agentLoadFailure, discoverAgent, type DiscoveredAgent } from "../agent.node.js";
import { agentToolInventory, diagnoseAgentAuthoring, type AgentToolInventory, type DiagnosableAgent } from "../authoring-diagnostics.js";
import {
  AUTHORING_DIAGNOSTIC_CODES,
  formatAuthoringDiagnostic,
  mergeAuthoringDiagnostics,
  type AuthoringDiagnostic,
} from "../authoring.js";
import { experimentDeclarations } from "../experiments.js";
import { isRemoteConfig, type McpAnyServerConfig, type McpServerConfig } from "../mcp/config.js";
import { getMcpManager } from "../mcp/manager.js";
import type { McpToolInfo } from "../mcp/to-tool-definition.js";
import { MCP_TOOLS_FILE, parseMcpToolsSnapshot, type McpToolsSnapshot } from "../mcp/snapshot.js";
import { diagnoseMcpToolsStale, snapshotToolNames } from "../mcp-tools-stale.js";
import { resolveAgentDir } from "../project.node.js";
import { diagnoseScenarios, writtenToolNames, type CheckedScenario } from "../scenario-diagnostics.js";
import type { Env } from "../provider-keys.js";
import type { StoredProjectKey } from "./cloud/credentials.js";
import { checkConfiguration, formatConfiguration, projectEnvironment, type Configuration } from "./check-env.js";
import { Worker } from "node:worker_threads";
import { COMPILED, frameworkModule } from "../layout.js";
import { typeCheckProject, type TypeCheckResult } from "./typecheck.js";
import { diagnoseVoices, type findVoice } from "./voices.js";

/** The single agent a project keeps in src/agent/ (see `discoverAgent`). */
const AGENT_ID = "agent";

export type CheckReport = {
  diagnostics: AuthoringDiagnostic[];
  typeCheck: TypeCheckResult;
  typeCheckMs: number;
  /** The environment variables the project needs, set or missing (names only). */
  configuration: Configuration;
  /** What could not be checked and why (a voice lookup that did not get an answer). */
  notes: string[];
};

/**
 * Everything `curb check` knows about a project: its TypeScript errors under src/, a leftover
 * src/orchestration/, the authoring diagnostics of the rendered agent, which include what a
 * project from before the agent level still has to move, and the environment variables the
 * project needs (`check-env.ts`). The type check runs first and does not need the agent to
 * load, so a project whose module throws on import still gets the type error behind it.
 * `env` is the process environment the variables are looked up in, under the project's .env.
 * `loginKey` is the key `curb login` stored that this run uses, when it uses one.
 */
export async function checkProject(
  projectRoot: string,
  options: {
    typeCheck?: typeof typeCheckProject;
    env?: Env;
    loginKey?: StoredProjectKey | null;
    findVoice?: typeof findVoice;
    /** What each reachable MCP server of the agent lists now, by server id (tests stand in). */
    listMcpTools?: typeof listReachableMcpTools;
  } = {},
): Promise<CheckReport> {
  const root = realpathSync(projectRoot);
  const started = Date.now();
  // The type check does not need the agent to load: it runs in a worker beside the agent's load,
  // so a project whose module throws on import still gets the type error behind it.
  const typeChecking = (options.typeCheck ? options.typeCheck(root, AGENT_ID) : typeCheckBeside(root, AGENT_ID)).then((result) => ({
    result,
    ms: Date.now() - started,
  }));
  let agent: DiscoveredAgent | null = null;
  let loadFailure: AuthoringDiagnostic | null = null;
  try {
    agent = await discoverAgent(resolveAgentDir(root), AGENT_ID);
  } catch (error) {
    loadFailure = agentLoadFailure(error, root, AGENT_ID);
  }
  const { result: typeCheck, ms: typeCheckMs } = await typeChecking;

  const diagnostics: AuthoringDiagnostic[] = [...typeCheck.diagnostics];
  if (existsSync(join(root, "src", "orchestration"))) diagnostics.push(orchestrationIgnored());
  if (loadFailure) diagnostics.push(loadFailure);
  const notes: string[] = [];
  if (agent) {
    const diagnosable: DiagnosableAgent = {
      id: agent.id,
      definition: agent.definition,
      routes: agent.routes,
      source: agent.source,
      projectRoot: root,
      homeSkill: agent.homeSkill,
      writtenTools: sourceFiles(join(root, "src")).flatMap((file) => writtenToolNames(readFileSync(file, "utf8"))),
    };
    diagnostics.push(...diagnoseAgentAuthoring(diagnosable));
    const mcp = readProjectMcpSnapshot(root, notes);
    // One offline render: the scenarios are checked against it, and its inline <Mcp url> servers
    // are listed with the declared ones.
    const inventory = agentToolInventory(diagnosable);
    diagnostics.push(...(await checkScenarios(root, diagnosable, inventory, mcp, notes)));
    if (mcp) {
      const listed = await (options.listMcpTools ?? listReachableMcpTools)(agent, inventory.renderedMcpServers);
      diagnostics.push(...diagnoseMcpToolsStale({ agentId: agent.id, snapshot: mcp, listed }));
    }
  }
  const environment = await checkConfiguration({
    projectRoot: root,
    agent,
    agentId: AGENT_ID,
    ...(options.env ? { env: options.env } : {}),
    loginKey: options.loginKey ?? null,
  });
  diagnostics.push(...environment.diagnostics);
  const voices = await diagnoseVoices({
    uses: (environment.uses ?? []).map((use) => ({ where: use.where, tts: use.settings.tts })),
    env: projectEnvironment(root, options.env ?? process.env),
    agentId: AGENT_ID,
    agentSource: "src/agent/agent.tsx",
    ...(options.findVoice ? { find: options.findVoice } : {}),
  });
  diagnostics.push(...voices.diagnostics);
  return {
    diagnostics: mergeAuthoringDiagnostics(diagnostics),
    typeCheck,
    typeCheckMs,
    configuration: environment.configuration,
    notes: [...notes, ...voices.notes],
  };
}

/** The type check in a worker thread (`typecheck-worker.ts`); in this thread when no worker can
 * start or it fails, so a check never loses its type errors to the worker. */
async function typeCheckBeside(root: string, agentId: string): Promise<TypeCheckResult> {
  try {
    return await new Promise<TypeCheckResult>((resolve, reject) => {
      const worker = new Worker(frameworkModule("typecheck-worker"), {
        workerData: { projectRoot: root, agentId },
        // From the TypeScript source in a checkout, the worker loads it the way this thread does.
        execArgv: COMPILED ? [] : ["--import", import.meta.resolve("tsx")],
      });
      worker.once("message", (message: { ok: true; result: TypeCheckResult } | { ok: false; error: string }) => {
        void worker.terminate();
        if (message.ok) resolve(message.result);
        else reject(new Error(message.error));
      });
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`the type-check worker exited with ${code}`)));
    });
  } catch {
    return typeCheckProject(root, agentId);
  }
}

/** The project's `mcp.tools.json`, or null when it has none; a file that cannot be read is a note. */
function readProjectMcpSnapshot(root: string, notes: string[]): McpToolsSnapshot | null {
  const file = join(root, MCP_TOOLS_FILE);
  if (!existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    // KEEP-JUSTIFIED: a file that cannot be read (a directory, no permission) is a note; the rest
    // of the project is still checked.
    notes.push(`${MCP_TOOLS_FILE} could not be read (${(error as NodeJS.ErrnoException).code ?? String(error)}); it was not compared with the MCP servers.`);
    return null;
  }
  try {
    return parseMcpToolsSnapshot(text, MCP_TOOLS_FILE);
  } catch (error) {
    // KEEP-JUSTIFIED: a file that is not a snapshot is a note; the rest of the project is still checked.
    notes.push(`${error instanceof Error ? error.message : String(error)}\nIt was not compared with the MCP servers.`);
    return null;
  }
}

/** SCENARIO_* for every scenario of the project. A file that does not load is a note: `curb test`
 * reports why. */
async function checkScenarios(
  root: string,
  agent: DiagnosableAgent,
  inventory: AgentToolInventory,
  mcp: McpToolsSnapshot | null,
  notes: string[],
): Promise<AuthoringDiagnostic[]> {
  const { findScenarioFiles, loadScenarios } = await import("./test.js");
  const files = findScenarioFiles(root);
  if (files.length === 0) return [];
  const { runVariants } = await import("./scenarios/run.js");
  const declared = experimentDeclarations(agent.definition.experiments);
  const scenarios: CheckedScenario[] = [];
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    for (const loaded of await loadScenarios(root, file)) {
      if ("error" in loaded) {
        notes.push(`Scenario ${JSON.stringify(loaded.name)} was not checked: ${loaded.error}`);
        continue;
      }
      const { scenario, name, exportName } = loaded;
      // The variants each run gets, as `curb test` plays it. A pin the agent does not declare
      // fails the run with its own message; the pins alone are checked then.
      let variants: Array<Record<string, string>> | undefined;
      try {
        variants = Array.from({ length: Math.max(1, scenario.runs ?? 1) }, (_, run) => runVariants({ file, name }, declared, scenario, run));
      } catch {
        // KEEP-JUSTIFIED: a pin the agent does not declare fails the run with its own message in
        // curb test; the pins alone are checked here then.
        variants = undefined;
      }
      scenarios.push({ file, name, exportName, scenario, source, ...(variants ? { runVariants: variants } : {}) });
    }
  }
  // An agent that does not render has its error already; its tools are not all known.
  if (!inventory.rendered) return [];
  return diagnoseScenarios({
    agentId: agent.id,
    routes: agent.routes,
    tools: inventory.tools,
    mcpServers: inventory.mcpServers,
    writtenTools: agent.writtenTools ?? [],
    mcpTools: mcp ? snapshotToolNames(mcp) : null,
    scenarios,
  });
}

/** The project's own TypeScript under `dir`, without its scenarios and tests. */
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : sourceFiles(path);
    return /\.(?:ts|tsx|mts)$/.test(entry.name) && !/\.(?:scenario|test|spec)\.[mc]?tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

/** How long `curb check` waits for the agent's MCP servers to list their tools, at most. */
const MCP_LIST_TIMEOUT_MS = 10_000;

/**
 * What each MCP server of the agent lists now, by server id: those `defineAgent({ mcpServers })`
 * declares and each `<Mcp url>` the diagnostic render registered (`rendered`, from
 * `agentToolInventory`: that render is offline, so they are connected here). A server that does
 * not answer in time, fails, or needs a sign-in is left out: it is not compared. Every server is
 * disconnected afterwards, so the check exits.
 */
export async function listReachableMcpTools(
  agent: DiscoveredAgent,
  rendered: readonly McpServerConfig[] = [],
): Promise<Record<string, McpToolInfo[]>> {
  const manager = getMcpManager();
  for (const server of [...((agent.definition.mcpServers ?? []) as McpAnyServerConfig[]), ...rendered]) {
    // A server the agent turns off is not opened, as at startup (`connectAll`).
    if (server.enabled === false) continue;
    if (isRemoteConfig(server)) manager.ensureServer(server);
    else if (!manager.serverIds().includes(server.id)) {
      manager.configure([server]);
      void manager.connectServer(server.id);
    }
  }
  const ids = manager.serverIds();
  if (ids.length === 0) return {};
  const connecting = () => ids.some((id) => manager.resolve(id).status === "connecting");
  if (connecting()) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(done, MCP_LIST_TIMEOUT_MS);
      const stop = manager.onChange(() => {
        if (!connecting()) done();
      });
    });
  }
  const listed: Record<string, McpToolInfo[]> = {};
  for (const id of ids) {
    const state = manager.resolve(id);
    if (state.status === "ready") listed[id] = state.tools;
  }
  await Promise.all(ids.map((id) => manager.disconnectServer(id)));
  return listed;
}

/**
 * The report as `curb check` prints it. Returns the exit code: 1 when anything is an error. A
 * missing value in the Configuration block is not one: a hosted agent gets its values from the
 * platform.
 */
export function printCheckReport(report: CheckReport): number {
  const { diagnostics, typeCheck, typeCheckMs, configuration, notes } = report;
  for (const diagnostic of diagnostics) {
    const output = `[agent:${diagnostic.location.agentId ?? AGENT_ID}] ${formatAuthoringDiagnostic(diagnostic)}`;
    if (diagnostic.severity === "error") console.error(output);
    else console.warn(output);
  }
  if (typeCheck.unlisted > 0) {
    console.error(
      `... and ${typeCheck.unlisted} more type error(s), not listed. Fix the ones above and run check again.`,
    );
  }
  if (typeCheck.checkedFiles > 0) {
    console.log(
      `Type-checked ${typeCheck.checkedFiles} file(s) under src/ in ${(typeCheckMs / 1000).toFixed(1)}s.`,
    );
  }
  for (const line of formatConfiguration(configuration)) console.log(line);
  for (const note of notes) console.log(note);
  const errors =
    diagnostics.filter((diagnostic) => diagnostic.severity === "error").length + typeCheck.unlisted;
  const warnings = diagnostics.length + typeCheck.unlisted - errors;
  console.log(
    errors + warnings === 0
      ? "No authoring diagnostics: the agent is clean."
      : `${errors} error(s), ${warnings} warning(s).`,
  );
  return errors > 0 ? 1 : 0;
}

function orchestrationIgnored(): AuthoringDiagnostic {
  return {
    code: AUTHORING_DIAGNOSTIC_CODES.orchestrationIgnored,
    severity: "warning",
    message: "The framework runs the voice session on every route; these files are not used.",
    location: { agentId: AGENT_ID, source: "src/orchestration/" },
    fix: "Delete src/orchestration/ (voice settings go on <Agent>).",
  };
}
