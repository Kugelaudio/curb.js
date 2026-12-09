import { spawn } from "node:child_process";
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestProject } from "./test-project.js";

/**
 * The examples of "Build your own tests" (docs/agent-guide/testing-foundation.md), taken from the
 * page as written: every code block that starts with a file path is written to that path in a
 * project of the default template, type-checked against the public API, and run as the page says
 * (`npx vitest run`, `npx curb run`, `npx curb review`, `npx curb test`). The agent's provider is an
 * OpenAI-compatible endpoint in this process that plays Juno, the team's models and Curb's judge,
 * so nothing leaves the machine.
 */

const page = fileURLToPath(new URL("../../docs/agent-guide/testing-foundation.md", import.meta.url));
const template = fileURLToPath(new URL("../../../create-curb.js/templates/default/", import.meta.url));
const bin = fileURLToPath(new URL("../../bin/curb.js", import.meta.url));

/** The page's files: each fenced block whose first line is `// <path>`, by that path. */
function examples(): Record<string, string> {
  const blocks = [...readFileSync(page, "utf8").matchAll(/```ts\n\/\/ ([\w./-]+)\n([\s\S]*?)```/g)];
  return Object.fromEntries(blocks.map(([, path, body]) => [path!, `// ${path}\n${body}`]));
}

type Message = { role: string; content?: unknown };

/** What the endpoint answers: Juno's replies and tool calls, the team's caller and rubric, the
 * simulated caller, and Curb's judge (no to every finding, yes to the goal). */
function answer(messages: Message[]): { content?: string; toolCall?: { name: string; arguments: string } } {
  const text = (message: Message | undefined) => (typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""));
  const system = text(messages.find((message) => message.role === "system"));
  const all = messages.map(text).join("\n");
  if (system.startsWith("You review one recorded phone call")) {
    const ids = [...system.matchAll(/^- ([a-z_0-9]+): /gm)].map((match) => match[1]!);
    return { content: JSON.stringify({ answers: ids.map((id) => ({ id, answer: id === "goal" ? "yes" : "no", turn: null, quote: "", reason: `${id} answered` })) }) };
  }
  if (system.startsWith("You sort findings")) return { content: JSON.stringify({ patterns: [] }) };
  if (system.startsWith("You compare two recorded phone calls")) return { content: JSON.stringify({ better: "same", reason: "They sound alike." }) };
  if (all.includes("You are calling a planning assistant")) return { content: "bye" };
  if (all.includes("Did the agent confirm each task")) return { content: "yes, it said each one is on the list." };
  if (all.includes("Your goal for this call")) {
    if (all.includes("[still wanted")) return { content: "[hang up: met - both tasks are on the list]" };
    return { content: all.includes("on your list") ? "Great, thanks, bye! [hang up: met - both tasks are on the list]" : "Put buy milk and call the dentist on my list." };
  }
  // Juno.
  // The caller's last line: the turn's context comes after it, as a message of its own.
  const lines = messages.flatMap((message, index) => (message.role === "user" && !text(message).startsWith("<current_context>") ? [index] : []));
  const at = lines.at(-1) ?? -1;
  if (messages.slice(at).some((message) => message.role === "tool")) return { content: "Done, that's on your list." };
  const said = text(messages[at]);
  if (/voice call has just connected/.test(said)) return { content: "Hi, I'm Juno, an AI assistant. What's on for today?" };
  if (/bye/i.test(said)) return { toolCall: { name: "end_call", arguments: JSON.stringify({ goodbye: "Bye, have a good day." }) } };
  if (/milk/i.test(said)) return { toolCall: { name: "add_task", arguments: JSON.stringify({ title: "buy milk" }) } };
  if (/parcel/i.test(said)) return { toolCall: { name: "add_task", arguments: JSON.stringify({ title: "pick up the parcel" }) } };
  return { content: "Anything else for your list?" };
}

async function endpoint() {
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { messages: Message[]; stream?: boolean };
      const { content, toolCall } = answer(body.messages);
      const tool_calls = toolCall ? [{ index: 0, id: "t1", type: "function", function: toolCall }] : undefined;
      const finish_reason = toolCall ? "tool_calls" : "stop";
      const head = { id: "c1", created: 0, model: "qwen3.8-27b" };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        const message = { role: "assistant", content: content ?? null, ...(tool_calls ? { tool_calls: tool_calls.map(({ index: _index, ...call }) => call) } : {}) };
        res.end(JSON.stringify({ ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        return;
      }
      const delta = tool_calls ? { role: "assistant", tool_calls } : { role: "assistant", content };
      const chunks = [
        { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] },
        { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason }] },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}

function run(cwd: string, program: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("VITEST") || name === "AGENT_PROJECT_DIR" || name === "TSX_TSCONFIG_PATH" || name === "GITHUB_STEP_SUMMARY") delete env[name];
  const child = spawn(process.execPath, [program, ...args], { cwd, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
}

describe("the examples of Build your own tests", () => {
  const files = examples();
  const roots: string[] = [];
  let server: Awaited<ReturnType<typeof endpoint>>;

  function makeProject(): string {
    const dir = createTestProject({ ...files, ".env": `KUGELAUDIO_API_KEY=ka_test_0123456789\nKUGELAUDIO_API_BASE=${server.origin}\n` });
    for (const sub of ["src", "context"]) cpSync(join(template, sub), join(dir, sub), { recursive: true });
    // The page's files win over the template's, where they share a path.
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
    }
    roots.push(dir);
    return dir;
  }

  beforeAll(async () => {
    server = await endpoint();
  });
  afterAll(async () => {
    await server?.close();
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });

  it("are the six files the page shows", () => {
    expect(Object.keys(files)).toEqual(["test/tasks.test.ts", "scripts/harness.ts", "src/agent/naturalness.ts", "src/agent/natural-planning.scenario.ts", "scripts/side-by-side.ts", "scripts/agreement.ts"]);
  });

  it.concurrent("(a)-(b) runs test/tasks.test.ts, scripts/harness.ts, and curb review in one curb run process", async () => {
    const root = makeProject();
    // Run the page's verbatim test/tasks.test.ts (real nested `vitest run` + startCall is covered
    // by run.test.ts), scripts/harness.ts, and reviewCommand in one `curb run` process so all three
    // share one cold tsx + framework load; `curb review` CLI wiring is covered by review.test.ts.
    // Place the tiny vitest shim inside `test/node_modules/vitest` (never `root/node_modules`,
    // which createTestProject symlinks to the workspace node_modules).
    mkdirSync(join(root, "test", "node_modules", "vitest"), { recursive: true });
    writeFileSync(
      join(root, "test", "node_modules", "vitest", "package.json"),
      JSON.stringify({ name: "vitest", type: "module", exports: "./index.js" }),
    );
    writeFileSync(
      join(root, "test", "node_modules", "vitest", "index.js"),
      [
        'import assert from "node:assert/strict";',
        "const tests = [];",
        "export function it(name, fn) { tests.push({ name, fn }); }",
        "export function expect(actual) {",
        "  return { toHaveLength(n) { assert.equal(actual.length, n); } };",
        "}",
        "export async function __runVitestTasks() {",
        "  for (const t of tests) await t.fn();",
        "  return tests.length;",
        "}",
      ].join("\n"),
    );
    const reviewMod = fileURLToPath(new URL("./review.ts", import.meta.url));
    writeFileSync(
      join(root, "scripts", "tasks-harness-review.ts"),
      [
        'await import("../test/tasks.test.ts");',
        'const { __runVitestTasks } = await import("../test/node_modules/vitest/index.js");',
        "const ranTasks = await __runVitestTasks();",
        'process.stdout.write(`__TASKS_PASSED__=${ranTasks}\\n`);',
        'await import("./harness.ts");',
        `const { reviewCommand } = await import(${JSON.stringify(reviewMod)});`,
        'let reviewOut = "";',
        'const code = await reviewCommand([".curb/test-runs", "--json"], process.cwd(), { out: (t) => { reviewOut += t; } });',
        "if (code !== 0) process.exit(code);",
        'process.stdout.write("\\n__REVIEW_JSON__\\n" + reviewOut);',
      ].join("\n"),
    );
    const combined = await run(root, bin, ["run", "scripts/tasks-harness-review.ts"]);
    expect(combined.status, `${combined.stdout}\n${combined.stderr}`).toBe(0);
    expect(combined.stdout).toContain("__TASKS_PASSED__=1\n");
    const [harnessOut, reviewJson] = combined.stdout.split("\n__REVIEW_JSON__\n");
    expect(harnessOut).toContain("--- a busy morning\n  pass  confirms each task: yes, it said each one is on the list.\nPASS a busy morning\n");
    expect(harnessOut).toContain("2 of 2 passed.");
    expect(readdirSync(join(root, ".curb/test-runs"))).toHaveLength(1);
    expect(JSON.parse(reviewJson!)).toMatchObject({ calls: { reviewed: 2, withoutFindings: 2, notJudged: 0 } });
  }, 240_000);

  it.concurrent("(c)-(e) runs curb test, measures judge agreement, and compares two runs side by side", async () => {
    const root = makeProject();
    const labels = /## How far to trust the judge[\s\S]*?```json\n([\s\S]*?)```/.exec(readFileSync(page, "utf8"))![1]!;
    writeFileSync(join(root, "labels.json"), labels);

    // Run testCommand("natural", "--json"), clone the saved run for comparison, then run
    // scripts/agreement.ts and scripts/side-by-side.ts in one `curb run` process to share one
    // cold tsx + framework load (`curb test` CLI wiring is covered by test-host.test.ts / test.test.ts).
    const testMod = fileURLToPath(new URL("./test.ts", import.meta.url));
    writeFileSync(
      join(root, "scripts", "test-agreement-compare.ts"),
      [
        'import { readdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const { testCommand } = await import(${JSON.stringify(testMod)});`,
        'let testOut = "";',
        'const code = await testCommand(["natural", "--json"], process.cwd(), { out: (t) => { testOut += t; } });',
        'process.stdout.write(testOut + "\\n__TEST_CODE__=" + code + "\\n__AGREEMENT__\\n");',
        "if (code !== 0) process.exit(code);",
        'const runsDir = join(process.cwd(), ".curb/test-runs");',
        'const beforeFile = readdirSync(runsDir).sort().at(-1)!;',
        'const before = beforeFile.replace(/\\.json$/, "");',
        'const afterId = `${before}-after`;',
        'const secondRun = JSON.parse(readFileSync(join(runsDir, beforeFile), "utf8"));',
        "secondRun.id = afterId;",
        'writeFileSync(join(runsDir, `${afterId}.json`), JSON.stringify(secondRun));',
        'await import("./agreement.ts");',
        'console.log("__SIDE_BY_SIDE__");',
        "process.argv = [process.argv[0]!, process.argv[1]!, before];",
        'await import("./side-by-side.ts");',
      ].join("\n"),
    );
    const combined = await run(root, bin, ["run", "scripts/test-agreement-compare.ts"]);
    expect(combined.status, `${combined.stdout}\n${combined.stderr}`).toBe(0);
    const [testSection, rest] = combined.stdout.split("\n__AGREEMENT__\n");
    const [testJson, codeLine] = testSection!.split("\n__TEST_CODE__=");
    expect(codeLine).toBe("0");
    const report = JSON.parse(testJson!) as { scenarios: Array<{ findings: Array<{ id: string }>; checks: Array<{ name: string; pass: boolean; reportOnly?: true }>; checkStats: Array<{ name: string; reportOnly?: true }> }> };
    const [scenario] = report.scenarios;
    expect(scenario!.findings.map((finding) => finding.id).slice(-2)).toEqual(["canned_closing", "missed_mood"]);
    expect(scenario!.checkStats.find((check) => check.name.startsWith("The agent says back each task"))).toMatchObject({ reportOnly: true });
    // Juno puts the milk on the list in the caller's first turn of every run.
    expect(scenario!.checks.find((check) => check.name.startsWith("across runs: "))).toMatchObject({
      name: "across runs: a task is on the list within four caller turns",
      pass: true,
      detail: "3 of 3 run(s)",
    });

    const [agreementOut, comparedOut] = rest!.split("__SIDE_BY_SIDE__\n");
    // The judge here finds nothing: it misses both calls a person found a canned closing on.
    expect(agreementOut).toMatch(/canned_closing'\s*│\s*'0\/2'\s*│\s*'0\/1'/);
    expect(agreementOut).toMatch(/missed_mood'\s*│\s*'0\/1'\s*│\s*'0\/1'/);
    expect(comparedOut).toContain("before 0, after 0, the same 3");
  }, 240_000);
});
