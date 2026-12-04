import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentLlmClient } from "../agent-session.js";
import type { AgentRunRequest } from "../llm/types.js";
import type { ReplyStore, StoredReply } from "../testing/index.js";
import { createAgentSession } from "../server/bootstrap.js";
import { createTestProject } from "../test-fixtures/test-project.js";
import { testCommand, type TestHost } from "./test.js";

/** A store in memory that counts what it is asked. */
function memoryStore() {
  const replies = new Map<string, StoredReply>();
  const store: ReplyStore & { gets: number; puts: number } = {
    gets: 0,
    puts: 0,
    async get(key) {
      store.gets += 1;
      return replies.get(key) ?? null;
    },
    async put(key, reply) {
      store.puts += 1;
      if (!replies.has(key)) replies.set(key, reply);
    },
  };
  return store;
}

/** The fixture project's agent on a model that always answers "Sure.", 12 tokens a request,
 * counting what it was asked, and a judge that answers "yes" for 12 tokens, counted in `judged`.
 * `rules` is the spoken-reply suffix of its system prompt. */
function modelHost(rules = "## Spoken-reply rules (test)") {
  const requests: AgentRunRequest[] = [];
  const judged: unknown[] = [];
  const host: TestHost = {
    async createBundle() {
      let answered = 0;
      const llm: AgentLlmClient = async (request) => {
        requests.push(request);
        answered += 1;
        return { text: "Sure.", toolCalls: [] };
      };
      const { runtime, session } = await createAgentSession(llm, undefined, undefined, { spokenStyleSuffix: rules });
      return { runtime, session, tokens: () => ({ inputTokens: 10 * answered, outputTokens: 2 * answered, cacheReadTokens: 0, cacheWriteTokens: 0 }) };
    },
    simulator: (_llm, _role, onUsage) => async (request) => {
      judged.push(request);
      onUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return { text: "yes", toolCalls: [] };
    },
  };
  return { host, requests, judged };
}

const scenarioFile = (second: string) => `import { scenario } from "curb/testing";

export default scenario({
  name: "asks twice",
  turns: ["Hi, can you help me?", ${JSON.stringify(second)}],
});
`;

/** A scripted scenario whose checks across its runs ask the judge model `asks` times with `prompt`. */
const acrossRunsFile = (prompt: string, asks = 1) => `import { scenario } from "curb/testing";

export default scenario({
  name: "checks its runs",
  turns: ["Hi, can you help me?"],
  runs: 2,
  expectRuns: async (runs, { check, model }) => {
    const answers = [];
    for (let at = 0; at < ${asks}; at += 1) answers.push(await model(${JSON.stringify(prompt)}, \`\${runs.length} runs, ask \${at}\`));
    return [check("the judge was asked", true, String(answers.length))];
  },
});
`;

type Json = Record<string, any>;

describe("curb test and the reply store", () => {
  const projects: string[] = [];
  const project = (files: Record<string, string>) => {
    const root = createTestProject(files);
    projects.push(root);
    return root;
  };
  afterEach(() => {
    for (const root of projects.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  async function run(args: string[], root: string, host: TestHost, stores: ReplyStore[]) {
    const out: string[] = [];
    const code = await testCommand(args, root, { host, stores, out: (text) => void out.push(text), env: {} });
    return { code, printed: out.join("") };
  }
  /** The project at `root` with `file` as it is now: a project of its own holding the same saved
   * runs, since this process keeps the scenario module it imported first. */
  const edited = (root: string, file: string, content: string) => {
    const next = project({ [file]: content });
    if (existsSync(join(root, ".curb"))) cpSync(join(root, ".curb"), join(next, ".curb"), { recursive: true });
    return next;
  };
  const savedRuns = (root: string) => {
    try {
      return readdirSync(join(root, ".curb/test-runs"));
    } catch {
      return [];
    }
  };

  it("answers a second run from the store, says so per scenario, and splits the tokens", async () => {
    const root = project({ "src/agent/asks.scenario.ts": scenarioFile("Thanks, bye") });
    const store = memoryStore();
    const first = modelHost();

    const one = await run(["--json"], root, first.host, [store]);
    expect(one.code).toBe(0);
    const report = JSON.parse(one.printed) as Json;
    const asked = first.requests.length;
    expect(asked).toBeGreaterThan(0);
    expect(report.store).toEqual({ hits: 0, misses: asked, liveTokens: 12 * asked, savedTokens: 0 });
    expect(report.scenarios[0].replies).toEqual({ stored: 0, live: asked, summary: "live from turn 1 (no earlier run to compare with)" });
    // The saved conversation says what the store answered, request by request.
    const saved = JSON.parse(readFileSync(join(root, ".curb/test-runs", savedRuns(root)[0]!), "utf8")) as Json;
    expect(saved.conversations[0].replies).toMatchObject({ stored: 0, live: asked, from: { turn: 1, role: "agent" } });
    expect(saved.conversations[0].replies.requests).toHaveLength(asked);

    const second = modelHost();
    const two = await run([], root, second.host, [store]);
    expect(two.code).toBe(0);
    expect(second.requests).toHaveLength(0);
    expect(two.printed).toContain("  replies  stored\n");
    expect(two.printed).toMatch(new RegExp(`Tokens: .*${12 * asked} saved by the reply store \\(${asked} of ${asked} request\\(s\\) answered from it\\)`));
  });

  it("--dry calls no model, saves nothing, and names the turn and the part that changed", async () => {
    const first = project({ "src/agent/asks.scenario.ts": scenarioFile("Thanks, bye") });
    const store = memoryStore();
    await run([], first, modelHost().host, [store]);

    // The caller's second line changed: the store answers turn 1, and turn 2 would go live.
    const root = edited(first, "src/agent/asks.scenario.ts", scenarioFile("One more question, please"));
    const before = savedRuns(root);
    const dry = modelHost();
    const line = await run(["--dry"], root, dry.host, [store]);
    expect(dry.requests).toHaveLength(0);
    expect(line.code).toBe(0);
    expect(line.printed).toContain("Dry run, no model called: 1 of 1 scenario(s) would go live.");
    expect(line.printed).toContain("  asks twice (src/agent/asks.scenario.ts): live from turn 2 (the caller's words changed)");
    expect(savedRuns(root)).toEqual(before);

    // The system prompt changed: every request differs from the first one on.
    const rules = modelHost("## Spoken-reply rules (changed)");
    const json = await run(["--dry", "--json"], root, rules.host, [store]);
    expect(rules.requests).toHaveLength(0);
    const report = JSON.parse(json.printed) as Json;
    expect(report).toMatchObject({ dry: true, exitCode: 0, scenarios: [{ name: "asks twice", live: true, summary: "live from turn 1 (system prompt changed)" }] });
    expect(report.scenarios[0].runs).toEqual([{ run: 1, from: { turn: 1, role: "agent", changed: "system prompt changed" } }]);

    // Unchanged, nothing would go live.
    const same = await run(["--dry"], first, modelHost().host, [store]);
    expect(same.printed).toContain("Dry run, no model called: 0 of 1 scenario(s) would go live.");
    expect(same.printed).toContain("  asks twice (src/agent/asks.scenario.ts): stored");
  });

  it("--dry copies no reply one store answered into the store before it", async () => {
    const root = project({ "src/agent/asks.scenario.ts": scenarioFile("Thanks, bye") });
    const local = memoryStore();
    const remote = memoryStore();
    await run([], root, modelHost().host, [remote]);
    const dry = modelHost();
    const { printed } = await run(["--dry"], root, dry.host, [local, remote]);
    expect(dry.requests).toHaveLength(0);
    expect(printed).toContain("Dry run, no model called: 0 of 1 scenario(s) would go live.");
    expect(local.puts).toBe(0);
  });

  it("--dry counts the requests of the checks across runs", async () => {
    const first = project({ "src/agent/runs.scenario.ts": acrossRunsFile("Did every run go well?") });
    const store = memoryStore();
    expect((await run([], first, modelHost().host, [store])).code).toBe(0);

    const same = modelHost();
    const unchanged = JSON.parse((await run(["--dry", "--json"], first, same.host, [store])).printed) as Json;
    expect(unchanged.scenarios[0]).toMatchObject({ live: false, summary: "stored", acrossRuns: "stored" });

    // The check's prompt changed: every conversation is stored, the check is not.
    const root = edited(first, "src/agent/runs.scenario.ts", acrossRunsFile("Did any run go badly?"));
    const dry = modelHost();
    const report = JSON.parse((await run(["--dry", "--json"], root, dry.host, [store])).printed) as Json;
    expect(dry.requests).toHaveLength(0);
    expect(dry.judged).toHaveLength(0);
    expect(report.scenarios[0]).toMatchObject({ live: true, summary: "live in the checks across runs", acrossRuns: "live" });
    expect(report.scenarios[0].runs.every((entry: Json) => entry.from === null)).toBe(true);

    // A run that would go live leaves the checks across runs unknown: they read every run.
    const turned = edited(first, "src/agent/runs.scenario.ts", acrossRunsFile("Did every run go well?").replace("Hi, can you help me?", "Hello, one question"));
    const cut = modelHost();
    const unknown = JSON.parse((await run(["--dry", "--json"], turned, cut.host, [store])).printed) as Json;
    expect(cut.judged).toHaveLength(0);
    expect(unknown.scenarios[0]).toMatchObject({ live: true, acrossRuns: "unknown" });
    expect(unknown.scenarios[0].summary).toMatch(/^live from turn 1 /);
  });

  it("counts the requests of the checks across runs in a real run's reply line", async () => {
    const first = project({ "src/agent/runs.scenario.ts": acrossRunsFile("Did every run go well?") });
    const store = memoryStore();
    expect((await run([], first, modelHost().host, [store])).code).toBe(0);

    const same = modelHost();
    const unchanged = JSON.parse((await run(["--json"], first, same.host, [store])).printed) as Json;
    expect(same.judged).toHaveLength(0);
    expect(unchanged.scenarios[0].replies).toMatchObject({ live: 0, summary: "stored" });

    // The check's prompt changed: every conversation is stored, and the check asks the model.
    const root = edited(first, "src/agent/runs.scenario.ts", acrossRunsFile("Did any run go badly?"));
    const live = modelHost();
    const report = JSON.parse((await run(["--json"], root, live.host, [store])).printed) as Json;
    expect(live.requests).toHaveLength(0);
    expect(live.judged).toHaveLength(1);
    // The check's request moved from stored to live; the conversations' stayed stored.
    expect(report.scenarios[0].replies).toEqual({ stored: unchanged.scenarios[0].replies.stored - 1, live: 1, summary: "live in the checks across runs" });
  });

  it("--rejudge stops at --max-tokens too", async () => {
    const root = project({ "src/agent/runs.scenario.ts": acrossRunsFile("Did every run go well?", 3) });
    await run([], root, modelHost().host, []);
    const judge = modelHost();
    const { code, printed } = await run(["--json", "--rejudge", "latest", "--max-tokens", "1"], root, judge.host, []);
    expect(code).toBe(3);
    expect(judge.judged).toHaveLength(1);
    const report = JSON.parse(printed) as Json;
    expect(report.limit).toMatchObject({ maxTokens: 1, liveTokens: 12, refused: 1 });
    // The checks across runs were cut short by the limit, not failed by the agent.
    expect(report.scenarios[0].outcome).toBe("error");
  });

  it("--max-tokens reached by the checks across runs makes the scenario an error, not a failure", async () => {
    const root = project({ "src/agent/runs.scenario.ts": acrossRunsFile("Did every run go well?") });
    // What the runs alone cost: the budget then covers every run and none of the checks.
    const measured = modelHost();
    await run(["--live"], root, measured.host, []);
    const budget = 12 * measured.requests.length;

    const limited = modelHost();
    const { code, printed } = await run(["--json", "--live", "--max-tokens", String(budget)], root, limited.host, []);
    expect(code).toBe(3);
    expect(limited.judged).toHaveLength(0);
    const scenario = (JSON.parse(printed) as Json).scenarios[0];
    expect(scenario.runs.map((entry: Json) => entry.outcome)).toEqual(["pass", "pass"]);
    expect(scenario.outcome).toBe("error");
    expect(scenario.checks).toContainEqual(expect.objectContaining({ name: "across runs: not made", pass: false, notJudged: true }));
  });

  it("--max-tokens starts no live request past the limit and exits 3", async () => {
    const root = project({ "src/agent/asks.scenario.ts": scenarioFile("Thanks, bye") });
    const limited = modelHost();
    const { code, printed } = await run(["--json", "--max-tokens", "1"], root, limited.host, [memoryStore()]);
    expect(code).toBe(3);
    expect(limited.requests).toHaveLength(1);
    const report = JSON.parse(printed) as Json;
    expect(report.outcome).toBe("limit");
    expect(report.limit).toMatchObject({ maxTokens: 1, liveTokens: 12 });
    expect(report.limit.refused).toBeGreaterThan(0);
    // The run that needed the model is an error, not a failure of the agent.
    expect(report.scenarios[0].runs[0].outcome).toBe("error");

    const text = await run(["--max-tokens", "1"], root, modelHost().host, [memoryStore()]);
    expect(text.code).toBe(3);
    expect(text.printed).toContain("Stopped at --max-tokens 1: the live requests used 12 tokens");
  });

  it("--live asks the model every time and leaves the store alone", async () => {
    const root = project({ "src/agent/asks.scenario.ts": scenarioFile("Thanks, bye") });
    const store = memoryStore();
    await run([], root, modelHost().host, [store]);
    const gets = store.gets;

    const live = modelHost();
    const { code, printed } = await run(["--json", "--live"], root, live.host, [store]);
    expect(code).toBe(0);
    expect(live.requests.length).toBeGreaterThan(0);
    expect(store.gets).toBe(gets);
    const report = JSON.parse(printed) as Json;
    expect(report).not.toHaveProperty("store");
    expect(report.scenarios[0]).not.toHaveProperty("replies");
  });

  it("runs the scenarios a change since the last commit can affect first", async () => {
    const root = project({
      "src/agent/a-first.scenario.ts": scenarioFile("Thanks, bye").replace("asks twice", "first"),
      "src/agent/b-second.scenario.ts": scenarioFile("Thanks, bye").replace("asks twice", "second"),
    });
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "scenarios");
    writeFileSync(join(root, "src/agent/b-second.scenario.ts"), scenarioFile("Bye then").replace("asks twice", "second"));

    const { printed } = await run(["--json"], root, modelHost().host, [memoryStore()]);
    expect((JSON.parse(printed) as Json).scenarios.map((entry: Json) => entry.name)).toEqual(["second", "first"]);
  });
});
