import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkProject, printCheckReport } from "./check.js";
import { storeProjectKey } from "./cloud/credentials.js";
import { useLoginKey } from "./cloud/project-key.js";
import { applyProjectDotEnv } from "./prepare-project.js";
import { createTestProject, SEEDED_FAULT_FILES } from "./test-project.js";
import type { TypeCheckResult, typeCheckProject } from "./typecheck.js";

/** `curb check` exactly as a project runs it: the bin shim, tsx, the project's own files.
 * `unset` names variables of this environment the check must not see. */
function curbCheckAsync(cwd: string, unset: readonly string[] = [], extra: Record<string, string> = {}) {
  // Hermetic: the real CLI would ask npm whether a newer Curb is out (`CURB_OUTDATED`).
  const env: NodeJS.ProcessEnv = { ...process.env, CURB_NO_UPDATE_CHECK: "1", ...extra };
  for (const name of ["AGENT_PROJECT_DIR", "TSX_TSCONFIG_PATH", ...unset]) delete env[name];
  const bin = fileURLToPath(new URL("../../bin/curb.js", import.meta.url));
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "check"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const NOOP_TYPECHECK = async (): Promise<TypeCheckResult> => ({ diagnostics: [], checkedFiles: 0, unlisted: 0 });

/** Run `curb check` in-process (same `checkProject` + `printCheckReport` as `curb check`),
 * capturing stdout/stderr and isolating the requested environment variables without a cold CLI spawn. */
async function curbCheckInProcess(
  cwd: string,
  options: {
    unset?: readonly string[];
    extra?: Record<string, string>;
    skipTypeCheck?: boolean;
    typeCheck?: typeof typeCheckProject;
    keysPath?: string;
  } = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["AGENT_PROJECT_DIR", "TSX_TSCONFIG_PATH", ...(options.unset ?? [])]) delete env[name];
  applyProjectDotEnv(cwd, env);
  Object.assign(env, options.extra);
  const loginKey = options.keysPath ? useLoginKey(cwd, env, options.keysPath) : null;
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => void stdoutLines.push(args.map(String).join(" ")));
  const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => void stderrLines.push(args.map(String).join(" ")));
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => void stderrLines.push(args.map(String).join(" ")));
  try {
    const typeCheck = options.typeCheck ?? (options.skipTypeCheck ? NOOP_TYPECHECK : undefined);
    const report = await checkProject(cwd, {
      env,
      loginKey,
      ...(typeCheck ? { typeCheck } : {}),
    });
    const status = printCheckReport(report);
    return { status, stdout: `${stdoutLines.join("\n")}\n`, stderr: `${stderrLines.join("\n")}\n` };
  } finally {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

describe("curb check", () => {
  const root = createTestProject({
    ...SEEDED_FAULT_FILES,
    "src/orchestration/session.ts": "export const leftover = true;\n",
  });
  const emptyDir = mkdtempSync(join(tmpdir(), "curb-check-empty-"));
  let cliNoProjectResult: Promise<{ status: number | null; stdout: string; stderr: string }>;

  beforeAll(() => {
    // Verify the real CLI shim and `check` dispatch exit cleanly on a non-project directory
    // without paying a second cold TypeScript compiler load in a child process.
    cliNoProjectResult = curbCheckAsync(emptyDir);
    cliNoProjectResult.catch(() => {});
  });

  afterAll(async () => {
    await cliNoProjectResult?.catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyDir, { recursive: true, force: true });
  });

  it("passes a tool that reads its key from process.env", async () => {
    const clean = createTestProject({
      "src/agent/agent.tsx": [
        'import { Agent, Skill, Skills, SystemPrompt, defineAgent } from "curb";',
        "",
        "export function App() {",
        "  return (",
        "    <Agent>",
        "      <SystemPrompt>{`",
        "        You look up orders.",
        "        Keep every reply short.",
        "      `}</SystemPrompt>",
        "      <Skills>",
        '        <Skill path="/orders" description="Use for looking up an order.">Orders</Skill>',
        "      </Skills>",
        "    </Agent>",
        "  );",
        "}",
        "",
        "export const agent = defineAgent({ app: App });",
        "",
      ].join("\n"),
      "src/agent/orders/skill.tsx": [
        'import { Tool, z, type SkillMeta } from "curb";',
        "",
        'export const meta: SkillMeta = { title: "Orders" };',
        "",
        'const lookupSchema = z.object({ order: z.string().min(1).describe("Order number.") });',
        "",
        "export default function Orders() {",
        "  return (",
        "    <Tool",
        '      name="lookup_order"',
        '      description="Look up an order."',
        "      schema={lookupSchema}",
        "      onSubmit={async ({ order }) => {",
        "        const apiKey = process.env.SOME_KEY;",
        '        if (!apiKey) return { ok: false, message: "The order system is not configured." };',
        "        return { ok: true, message: `Order ${order} is on its way.` };",
        "      }}",
        "    />",
        "  );",
        "}",
        "",
      ].join("\n"),
      ".env.example": "SOME_KEY=\n",
    });
    try {
      // Type-checking Node types (process.env, Buffer) is covered by typecheck.test.ts;
      // skip the redundant type-check pass here.
      const result = await curbCheckInProcess(clean, { unset: ["SOME_KEY"], skipTypeCheck: true });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).toBe(0);
      expect(output).not.toContain("AGENT_TYPE_ERROR");
      expect(output).not.toContain("AGENT_NODE_TYPES_MISSING");
      expect(result.stdout).toMatch(/^ {4}SOME_KEY +missing {2}src\/agent\/orders\/skill\.tsx:14$/m);
      expect(result.stdout).toContain("No authoring diagnostics: the agent is clean.");
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails a project from before the agent level with one error per leftover, each saying what to move", async () => {
    // The shape every project had: a home skill at src/agent/skill.tsx, loaded first and
    // linked from the skills index. /notes is linked from the home skill only.
    const agentLines = [
      'import { Agent, Skill, Skills, SystemPrompt, createAgentStore, defineAgent } from "curb";',
      "",
      'export const useTasks = createAgentStore<{ tasks: string[]; add: (title: string) => void }>("old-tasks", (set) => ({',
      "  tasks: [],",
      "  add: (title) => set((state) => ({ tasks: [...state.tasks, title] })),",
      "}));",
      "",
      "export function App() {",
      "  return (",
      "    <Agent>",
      "      <SystemPrompt>{`You plan the caller's day.`}</SystemPrompt>",
      "      <Skills>",
      '        <Skill path="/">Today</Skill>',
      "      </Skills>",
      "    </Agent>",
      "  );",
      "}",
      "",
      'export const agent = defineAgent({ app: App, initialPath: "/" });',
      "",
    ];
    const old = createTestProject({
      "src/agent/agent.tsx": agentLines.join("\n"),
      "src/agent/skill.tsx": [
        'import { Instruction, Skill, Tool, type SkillMeta } from "curb";',
        'import { useTasks } from "./agent.js";',
        "",
        'export const meta: SkillMeta = { title: "Today", description: "Return to today." };',
        "",
        "export default function Today() {",
        "  const add = useTasks((state) => state.add);",
        "  return (",
        "    <>",
        "      <Instruction>{`Help the caller plan the day.`}</Instruction>",
        '      <Tool name="add_task" description="Add a task." onSubmit={() => {',
        '        add("milk");',
        "        return { ok: true };",
        "      }} />",
        '      <Skill path="/notes">Notes</Skill>',
        "    </>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "src/agent/notes/skill.tsx": [
        'import { Text, type SkillMeta } from "curb";',
        "",
        'export const meta: SkillMeta = { title: "Notes", description: "Use for notes the caller wants kept." };',
        "",
        "export default function Notes() {",
        "  return <Text>No notes yet.</Text>;",
        "}",
        "",
      ].join("\n"),
    });
    /** Where `text` starts in agent.tsx, as `line:column`. */
    const at = (text: string) => {
      const index = agentLines.findIndex((line) => line.includes(text));
      return `${index + 1}:${agentLines[index]!.indexOf(text) + 1}`;
    };
    try {
      // Type-checking legacy home-skill projects is covered by typecheck.test.ts; avoid a second
      // cold compiler startup in this worker while verifying checkProject and printCheckReport.
      const result = await curbCheckInProcess(old, {
        typeCheck: async () => ({ diagnostics: [], checkedFiles: 2, unlisted: 0 }),
      });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).toBe(1);
      expect(result.stderr).toContain(
        "[agent:agent] [AGENT_HOME_SKILL_REMOVED] ERROR: src/agent/skill.tsx is no longer a skill, so nothing in it " +
          "reaches the model: a conversation starts at the agent level, src/agent/agent.tsx, and opens skills only when needed.\n" +
          "Location: src/agent/skill.tsx\n" +
          "Fix: Move its instructions into the <SystemPrompt> of src/agent/agent.tsx, its tools into <GlobalTools> (add_task), " +
          "and its <Skill> links into the agent's <Skills> list (/notes), then delete src/agent/skill.tsx.",
      );
      expect(result.stderr).toContain(
        '[agent:agent] [AGENT_HOME_SKILL_REMOVED] ERROR: defineAgent({ initialPath: "/" }) does nothing any more: ' +
          "every conversation starts at the agent level, with no skill loaded.\n" +
          `Location: src/agent/agent.tsx:${at("initialPath")}\n` +
          "Fix: Delete the initialPath line from defineAgent in src/agent/agent.tsx.",
      );
      expect(result.stderr).toContain(
        '[agent:agent] [AGENT_HOME_SKILL_REMOVED] ERROR: <Skill path="/"> links the home skill, which is gone: ' +
          "a conversation starts at the agent level, and the agent level is not a skill to read.\n" +
          `Location: src/agent/agent.tsx:${at('<Skill path="/">')}\n` +
          'Fix: Delete this <Skill path="/"> link.',
      );
      // One diagnostic per leftover: not the type error of the removed option, not an
      // unknown route for "/", not /notes as unreachable (its link moves with the rest).
      expect(output).not.toContain("AGENT_TYPE_ERROR");
      expect(output).not.toContain("AGENT_INVALID_ROUTE");
      expect(output).not.toContain("AGENT_UNREACHABLE_SKILL");
      expect(result.stdout).toContain("Type-checked 2 file(s) under src/");
      expect(result.stdout).toContain("3 error(s), 0 warning(s).");
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  }, 120_000);

  it("lists every variable the agent needs, set or missing, never a value, and still passes", async () => {
    const secrets = {
      KUGELAUDIO_API_KEY: "never-printed-kugel",
      ORDERS_API_URL: "https://orders.example/never-printed-url",
    };
    const project = createTestProject({
      "package.json": `${JSON.stringify({ name: "orders", private: true, type: "module", curb: { requiredRuntimeSecrets: ["WEBHOOK_SECRET"] } })}\n`,
      "src/agent/agent.tsx": [
        'import { Agent, Skill, Skills, SystemPrompt, defineAgent } from "curb";',
        'import { elevenlabs, kugelaudio } from "curb/providers";',
        "",
        "export function App() {",
        "  return (",
        "    <Agent stt={kugelaudio.stt()} tts={kugelaudio.tts()}>",
        "      <SystemPrompt>{`You look up orders.`}</SystemPrompt>",
        "      <Skills>",
        '        <Skill path="/orders" description="Use for looking up an order." tts={elevenlabs.tts()}>Orders</Skill>',
        "      </Skills>",
        "    </Agent>",
        "  );",
        "}",
        "",
        "export const agent = defineAgent({ app: App });",
        "",
      ].join("\n"),
      "src/agent/orders/skill.tsx": [
        'import { Tool, z, type SkillMeta } from "curb";',
        "",
        'export const meta: SkillMeta = { title: "Orders" };',
        "",
        "const { ORDERS_API_TOKEN } = process.env;",
        'const lookupSchema = z.object({ order: z.string().min(1).describe("Order number.") });',
        "",
        "export default function Orders() {",
        "  return (",
        '    <Tool name="lookup_order" description="Look up an order." schema={lookupSchema} onSubmit={async ({ order }) => {',
        "      const base = process.env.ORDERS_API_URL;",
        '      if (!base || !ORDERS_API_TOKEN) return { ok: false, message: "The order system is not configured." };',
        "      return { ok: true, message: `Order ${order} is on its way.` };",
        "    }} />",
        "  );",
        "}",
        "",
      ].join("\n"),
      ".env": Object.entries(secrets).map(([name, value]) => `${name}=${value}\n`).join(""),
      // A commented entry lists an optional variable as well as a plain one.
      ".env.example": "KUGELAUDIO_API_KEY=\n# ORDERS_API_TOKEN=\n",
    });
    try {
      const result = await curbCheckInProcess(project, {
        unset: [
          ...Object.keys(secrets),
          "ELEVEN_API_KEY",
          "ELEVENLABS_API_KEY",
          "ORDERS_API_TOKEN",
          "WEBHOOK_SECRET",
        ],
        skipTypeCheck: true,
      });
      const output = `${result.stdout}\n${result.stderr}`;

      // Missing values are information: a hosted agent gets them from curb secrets push.
      expect(result.status, output).toBe(0);
      expect(result.stderr).toContain(
        "[agent:agent] [AGENT_ENV_NOT_DECLARED] WARNING: The code reads ORDERS_API_URL from the environment, but .env.example does not list it.\n" +
          "Location: src/agent/orders/skill.tsx:11:20\n" +
          "Fix: Add ORDERS_API_URL= to .env.example, with no value, so whoever deploys the agent knows to set it.",
      );
      expect(result.stdout).toContain(
        [
          "Configuration (names only, never values; looked up in .env and the environment):",
          "  Providers:",
          "    KUGELAUDIO_API_KEY  set      llm kugelaudio, stt kugelaudio, tts kugelaudio",
          "    ELEVEN_API_KEY      missing  tts elevenlabs in /orders",
          "  Project code:",
          "    ORDERS_API_TOKEN    missing  src/agent/orders/skill.tsx:5",
          "    ORDERS_API_URL      set      src/agent/orders/skill.tsx:11",
          "    WEBHOOK_SECRET      missing  declared in package.json",
          "  A missing value does not fail the check: set it in .env to run locally.",
          "  A hosted agent gets ELEVEN_API_KEY, ORDERS_API_TOKEN and WEBHOOK_SECRET only from `npx curb secrets push` (which sends .env) or the agent's Variables page in the dashboard.",
        ].join("\n"),
      );
      expect(result.stdout).toContain("0 error(s), 1 warning(s).");
      expect(output).not.toMatch(/never-printed|orders\.example/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 120_000);

  // `curb login` keeps the project key in its own store: a project linked to that project runs
  // on it, and the check says so by who and which project; a KUGELAUDIO_API_KEY in .env wins.
  it("runs on the key curb login stored for the linked project, and a key in .env wins", async () => {
    const config = mkdtempSync(join(tmpdir(), "curb-config-"));
    const keysPath = join(config, "curb", "project-keys.json");
    storeProjectKey(
      {
        apiKey: "never-printed-login-key",
        keyId: 100,
        orgId: "org_pub_acme",
        orgName: "Acme",
        projectId: "prj_pub_voice",
        projectName: "Voice",
        webUrl: "https://www.kugelaudio.com",
        email: "dev@example.com",
      },
      keysPath,
    );
    const project = createTestProject({
      "src/agent/agent.tsx": [
        'import { Agent, SystemPrompt, defineAgent } from "curb";',
        'import { kugelaudio } from "curb/providers";',
        "",
        "export function App() {",
        "  return (",
        "    <Agent stt={kugelaudio.stt()} tts={kugelaudio.tts()}>",
        "      <SystemPrompt>{`You help.`}</SystemPrompt>",
        "    </Agent>",
        "  );",
        "}",
        "",
        "export const agent = defineAgent({ app: App });",
        "",
      ].join("\n"),
      ".curb/link.json": JSON.stringify({ webUrl: "https://www.kugelaudio.com", orgId: "org_pub_acme", projectId: "prj_pub_voice" }),
      ".env.example": "# KUGELAUDIO_API_KEY=\n",
    });
    try {
      const fromLogin = await curbCheckInProcess(project, {
        unset: ["KUGELAUDIO_API_KEY"],
        skipTypeCheck: true,
        keysPath,
      });
      expect(fromLogin.status, fromLogin.stderr).toBe(0);
      expect(fromLogin.stdout).toContain(
        "    KUGELAUDIO_API_KEY  from your login (dev@example.com, Acme / Voice)  llm kugelaudio, stt kugelaudio, tts kugelaudio",
      );
      expect(`${fromLogin.stdout}${fromLogin.stderr}`).not.toContain("never-printed");

      writeFileSync(join(project, ".env"), "KUGELAUDIO_API_KEY=never-printed-env-key\n");
      const fromEnv = await curbCheckInProcess(project, {
        unset: ["KUGELAUDIO_API_KEY"],
        skipTypeCheck: true,
        keysPath,
      });
      expect(fromEnv.stdout).toContain("    KUGELAUDIO_API_KEY  set      llm kugelaudio, stt kugelaudio, tts kugelaudio");
      expect(`${fromEnv.stdout}${fromEnv.stderr}`).not.toContain("never-printed");
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(config, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails on faults no render reaches, and warns on JSX prose and a leftover src/orchestration", async () => {
    // Real type-checking of SEEDED_FAULT_FILES is covered by typecheck.test.ts; stub it here so
    // this worker checks printCheckReport formatting and authoring warnings without another cold compiler pass.
    const seededTypeCheck: typeof typeCheckProject = async (_projectRoot, agentId) => ({
      diagnostics: [
        {
          code: "AGENT_TYPE_ERROR",
          severity: "error",
          message: "Cannot find name 'finsh'. Did you mean 'finish'? (TS2552)",
          location: { agentId, source: "src/agent/tasks/skill.tsx", line: 13, column: 9 },
          fix: "Declare or import this name.",
        },
        {
          code: "AGENT_TYPE_ERROR",
          severity: "error",
          message: "Cannot find name 'summary'. (TS2304)",
          location: { agentId, source: "src/agent/tasks/skill.tsx", line: 17, column: 16 },
          fix: "Declare or import this name.",
        },
      ],
      checkedFiles: 2,
      unlisted: 0,
    });
    const [result, cliNoProject] = await Promise.all([
      curbCheckInProcess(root, { typeCheck: seededTypeCheck }),
      cliNoProjectResult,
    ]);
    expect(cliNoProject.status, cliNoProject.stderr).toBe(1);
    expect(cliNoProject.stderr).toContain("src/agent");
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(1);
    expect(result.stderr).toContain(
      "[agent:agent] [AGENT_TYPE_ERROR] ERROR: Cannot find name 'finsh'. Did you mean 'finish'? (TS2552)\n" +
        "Location: src/agent/tasks/skill.tsx:13:9",
    );
    expect(result.stderr).toContain(
      "[agent:agent] [AGENT_TYPE_ERROR] ERROR: Cannot find name 'summary'. (TS2304)\nLocation: src/agent/tasks/skill.tsx:17:16",
    );
    expect(result.stderr).toContain(
      "[AGENT_ORCHESTRATION_IGNORED] WARNING: The framework runs the voice session on every route; these files are not used.\n" +
        "Location: src/orchestration/\n" +
        "Fix: Delete src/orchestration/ (voice settings go on <Agent>).",
    );
    expect(result.stderr).toContain("[AGENT_PROSE_JSX_TEXT] WARNING: <SystemPrompt> has prose on 2 lines");
    expect(result.stderr).toContain("Location: src/agent/agent.tsx:12");
    expect(result.stderr).toContain("<SystemPrompt>{`\n  You are a test agent.\n  Keep every reply short.\n`}</SystemPrompt>");
    // Errors inside the framework's own source are not the project's.
    expect(output).not.toContain("node_modules");
    expect(result.stdout).toContain("Type-checked 2 file(s) under src/");
    expect(result.stdout).toContain("2 error(s), 2 warning(s).");
  }, 120_000);
});

describe("curb check and a newer Curb on npm", () => {
  const root = createTestProject({});
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reports CURB_OUTDATED as a warning that does not fail the check", async () => {
    const { outdatedDiagnostic } = await import("./update-check.js");
    const report = await checkProject(root, {
      env: { KUGELAUDIO_API_KEY: "k" },
      typeCheck: NOOP_TYPECHECK,
      outdated: async () => [outdatedDiagnostic({ current: "1.38.0", latest: "1.39.0" })],
    });
    const outdated = report.diagnostics.filter((diagnostic) => diagnostic.code === "CURB_OUTDATED");
    expect(outdated).toEqual([expect.objectContaining({ severity: "warning" })]);
    expect(outdated[0]!.fix).toContain("npx curb upgrade");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(printCheckReport({ ...report, diagnostics: outdated })).toBe(0);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
