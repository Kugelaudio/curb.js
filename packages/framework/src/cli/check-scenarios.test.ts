import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveredAgent } from "../agent.node.js";
import type { AuthoringDiagnostic } from "../authoring.js";
import { toolLikeNames } from "../instruction-tool-diagnostics.js";
import { configureMcp, McpManager } from "../mcp/manager.js";
import { diagnoseMcpToolsStale } from "../mcp-tools-stale.js";
import { diagnoseScenarios } from "../scenario-diagnostics.js";
import type { Scenario } from "../testing/scenario.js";
import { startOrdersMcpServer } from "../test-fixtures/orders-mcp-process.js";
import { checkProject, listReachableMcpTools } from "./check.js";
import { createTestProject } from "./test-project.js";

const noTypeCheck = async () => ({ diagnostics: [], checkedFiles: 0, unlisted: 0 });

const AGENT = [
  'import { Agent, Skill, Skills, SystemPrompt, defineAgent } from "curb";',
  "",
  "export function App() {",
  "  return (",
  "    <Agent>",
  "      <SystemPrompt>{`",
  "        You help with orders.",
  "        Call lookup_ordr before you answer a question about an order.",
  "      `}</SystemPrompt>",
  "      <Skills>",
  '        <Skill path="/orders" description="Use for anything about an order.">Orders</Skill>',
  "      </Skills>",
  "    </Agent>",
  "  );",
  "}",
  "",
  "export const agent = defineAgent({ app: App });",
  "",
].join("\n");

const ORDERS = [
  'import { Instruction, Tool, defineTool, z, type SkillMeta } from "curb";',
  "",
  "export const meta = {",
  '  title: "Orders",',
  '  description: "Looks orders up.",',
  '  info: z.object({ "order.id": z.string() }),',
  "} satisfies SkillMeta;",
  "",
  "export const lookupOrder = defineTool({",
  '  name: "lookup_order",',
  '  description: "Look an order up by its number.",',
  '  schema: z.object({ order_number: z.string().describe("The order number.") }),',
  '  onSubmit: async () => ({ ok: true, message: "Found." }),',
  "});",
  "",
  "export default function Orders() {",
  "  return (",
  "    <>",
  "      <Instruction>{`",
  "        Ask for the order_number, then use lookup_order.",
  "        Use the tool cancel_order only when the caller asks to cancel.",
  "        Read the details from order_notes.md when the caller asks.",
  "      `}</Instruction>",
  "      <Tool {...lookupOrder} />",
  "    </>",
  "  );",
  "}",
  "",
].join("\n");

const FAULTY_SCENARIO = [
  'import { fake, scenario } from "curb/testing";',
  'import * as Orders from "./skill.js";',
  'import { lookupOrder } from "./skill.js";',
  "",
  "export default scenario({",
  '  start: { skills: [Orders, "/ordrs"], info: {} },',
  '  turns: ["Where is my order?"],',
  '  fakes: [fake(lookupOrder, { ok: true, message: "Found." }), fake("issue_refnd", { ok: true })],',
  "  expect: ({ called, opened, transcript }) => [",
  "    called(lookupOrder),",
  '    called("lookup_ordr"),',
  '    opened("/ordrs"),',
  '    ...(transcript.length > 3 ? [called("refund_all")] : []),',
  "  ],",
  "});",
  "",
].join("\n");

const CLEAN_SCENARIO = [
  'import { fake, scenario } from "curb/testing";',
  'import * as Orders from "./skill.js";',
  'import { lookupOrder } from "./skill.js";',
  "",
  "export default scenario({",
  '  start: { skills: [Orders], info: { "order.id": "A-1042" } },',
  '  turns: ["Where is my order?"],',
  '  fakes: [fake(lookupOrder, { ok: true, message: "Found." })],',
  "  expect: ({ called, calledInOrder, opened, notOpened, transcript }) => [",
  "    called(lookupOrder, { order_number: transcript[0]!.reply }),",
  '    calledInOrder("lookup_order", ["end_call", {}]),',
  "    opened(Orders),",
  '    notOpened("/orders"),',
  "  ],",
  "});",
  "",
].join("\n");

const summary = (diagnostics: readonly AuthoringDiagnostic[], prefix: string) =>
  diagnostics
    .filter((diagnostic) => diagnostic.code.startsWith(prefix))
    .map((diagnostic) => `${diagnostic.code} ${diagnostic.severity} ${diagnostic.location.source}:${diagnostic.location.line ?? "-"} ${diagnostic.message}`);

describe("curb check reads scenarios and instruction text", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reports unknown skills, unknown tools and missing start info in a scenario, and unknown tools in instructions", async () => {
    const project = createTestProject({
      "src/agent/agent.tsx": AGENT,
      "src/agent/orders/skill.tsx": ORDERS,
      "src/agent/orders/refund.scenario.ts": FAULTY_SCENARIO,
      "src/agent/orders/clean.scenario.ts": CLEAN_SCENARIO,
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck });

      expect(summary(report.diagnostics, "SCENARIO_")).toEqual([
        'SCENARIO_INFO_MISSING error src/agent/orders/refund.scenario.ts:6 Scenario "refund" starts in skill /orders, whose meta.info requires call info that start.info does not give: "order.id" is missing. The run fails before turn 1.',
        'SCENARIO_UNKNOWN_SKILL error src/agent/orders/refund.scenario.ts:6 Scenario "refund" names the skill "/ordrs" in start.skills[1], but the agent has no skill at that path.',
        'SCENARIO_UNKNOWN_SKILL error src/agent/orders/refund.scenario.ts:12 Scenario "refund" names the skill "/ordrs" in opened(), but the agent has no skill at that path.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/refund.scenario.ts:8 Scenario "refund" fakes "issue_refnd", but no tool of the agent is named that, so the fake never stands in for a call.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/refund.scenario.ts:11 Scenario "refund" checks called() with "lookup_ordr", but no tool of the agent is named that, so the check can never mean what it says.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/refund.scenario.ts:13 Scenario "refund" checks called() with "refund_all", but no tool of the agent is named that, so the check can never mean what it says.',
      ]);
      const misspelled = report.diagnostics.find((diagnostic) => diagnostic.message.includes('"lookup_ordr", but'));
      expect(misspelled?.fix).toMatch(/^Write "lookup_order" if that is the tool it means\./);

      expect(summary(report.diagnostics, "INSTRUCTION_")).toEqual([
        'INSTRUCTION_UNKNOWN_TOOL warning src/agent/agent.tsx:8 The system prompt tells the model to use "lookup_ordr", but no tool of the agent is named that.',
        'INSTRUCTION_UNKNOWN_TOOL warning src/agent/orders/skill.tsx:21 Skill /orders\'s instruction tells the model to use "cancel_order", but no tool of the agent is named that.',
      ]);
      // The diagnostics there were before are unchanged: this project has none of them.
      expect(report.diagnostics.filter((diagnostic) => !/^(SCENARIO|INSTRUCTION)_/.test(diagnostic.code))).toEqual([]);
      expect(report.notes).toEqual([]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("notes a scenario file that does not load instead of failing the check", async () => {
    const project = createTestProject({
      "src/agent/agent.tsx": AGENT.replace("Call lookup_ordr", "Call lookup_order"),
      "src/agent/orders/skill.tsx": ORDERS.replace("Use the tool cancel_order", "Cancel"),
      "src/agent/orders/broken.scenario.ts": 'throw new Error("not today");\n',
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck });
      expect(report.diagnostics).toEqual([]);
      expect(report.notes).toEqual([
        'Scenario "broken" was not checked: src/agent/orders/broken.scenario.ts could not be loaded: not today',
      ]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the checks a scenario writes", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("are read from Curb's helpers in the scenario that owns them, its expectRuns included", async () => {
    const scenarios = [
      'import { scenario } from "curb/testing";',
      'import * as Orders from "./skill.js";',
      "",
      "// Helpers of the file's own, given names that are no tools.",
      "const fake = (label: string) => ({ label });",
      "const called = (label: string) => label;",
      'fake("not_a_tool");',
      "",
      "export const first = scenario({",
      '  start: { skills: [Orders], info: { "order.id": "A-1" } },',
      '  turns: ["Hi"],',
      '  expect: (context) => [context.called("first_typo"), context.check(called("ignored_too"), true)],',
      "  expectRuns: (runs, { check }) => [",
      '    check("every run", runs.every((run) => run.called("runs_typo").pass)),',
      '    check("first run", runs[0]!.opened("/nowhere").pass),',
      "  ],",
      "});",
      "",
      "export const second = scenario({",
      '  turns: ["Hi"],',
      '  expect: ({ notCalled: never }) => [never("second_typo")],',
      "});",
      "",
      "export const third = scenario({",
      '  turns: ["Hi"],',
      "  expect: ({ called, check }) => {",
      "    {",
      "      const called = (label: string) => check(label, true);",
      '      called("fixture_name");',
      "    }",
      '    return [called("third_typo")];',
      "  },",
      "});",
      "",
    ].join("\n");
    const project = createTestProject({
      "src/agent/agent.tsx": AGENT,
      "src/agent/orders/skill.tsx": ORDERS,
      "src/agent/orders/two.scenario.ts": scenarios,
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck });
      expect(summary(report.diagnostics, "SCENARIO_")).toEqual([
        'SCENARIO_UNKNOWN_SKILL error src/agent/orders/two.scenario.ts:15 Scenario "first" names the skill "/nowhere" in opened(), but the agent has no skill at that path.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/two.scenario.ts:12 Scenario "first" checks called() with "first_typo", but no tool of the agent is named that, so the check can never mean what it says.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/two.scenario.ts:14 Scenario "first" checks called() with "runs_typo", but no tool of the agent is named that, so the check can never mean what it says.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/two.scenario.ts:21 Scenario "second" checks notCalled() with "second_typo", but no tool of the agent is named that, so the check can never mean what it says.',
        'SCENARIO_UNKNOWN_TOOL error src/agent/orders/two.scenario.ts:31 Scenario "third" checks called() with "third_typo", but no tool of the agent is named that, so the check can never mean what it says.',
      ]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("check start info with the experiment variants each run gets", async () => {
    const agent = AGENT.replace("Call lookup_ordr", "Call lookup_order").replace(
      "defineAgent({ app: App })",
      "defineAgent({ app: App, experiments: { checkout: { variants: { quick: 1, full: 1 } } } })",
    );
    const skill = (info: string) =>
      ORDERS.replace("Use the tool cancel_order", "Cancel").replace('info: z.object({ "order.id": z.string() })', `info: z.object({ "order.id": z.string(), "experiment.checkout": ${info} })`);
    const scenario = (runs: number) =>
      [
        'import { scenario } from "curb/testing";',
        'import * as Orders from "./skill.js";',
        "",
        "export default scenario({",
        '  start: { skills: [Orders], info: { "order.id": "A-1" } },',
        '  turns: ["Hi"],',
        `  runs: ${runs},`,
        "});",
        "",
      ].join("\n");

    const drawn = createTestProject({
      "src/agent/agent.tsx": agent,
      "src/agent/orders/skill.tsx": skill('z.enum(["quick", "full"])'),
      "src/agent/orders/checkout.scenario.ts": scenario(2),
    });
    vi.stubEnv("AGENT_PROJECT_DIR", drawn);
    try {
      const report = await checkProject(drawn, { env: {}, typeCheck: noTypeCheck });
      expect(summary(report.diagnostics, "SCENARIO_")).toEqual([]);
    } finally {
      rmSync(drawn, { recursive: true, force: true });
    }

    const one = createTestProject({
      "src/agent/agent.tsx": agent,
      "src/agent/orders/skill.tsx": skill('z.literal("quick")'),
      "src/agent/orders/checkout.scenario.ts": scenario(2),
    });
    vi.stubEnv("AGENT_PROJECT_DIR", one);
    try {
      const report = await checkProject(one, { env: {}, typeCheck: noTypeCheck });
      const [missing, ...rest] = summary(report.diagnostics, "SCENARIO_");
      expect(rest).toEqual([]);
      expect(missing).toMatch(/^SCENARIO_INFO_MISSING error .* does not give on some of its runs: "experiment\.checkout" /);
    } finally {
      rmSync(one, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("a tool rendered only once something happened in the call", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is known from the source that writes it, and <Handoff>'s callback tool from its default name", async () => {
    const agent = [
      'import { Agent, GlobalTools, Handoff, SystemPrompt, defineAgent } from "curb";',
      'import { RefundTool } from "./refund-tool.js";',
      "",
      "export function App() {",
      "  return (",
      "    <Agent>",
      "      <SystemPrompt>{`",
      "        You help with orders. Use issue_refund once the order is confirmed.",
      "      `}</SystemPrompt>",
      "      <RefundTool />",
      "      <GlobalTools>",
      '        <Handoff to="+15550100" hours={{ timeZone: "UTC", open: { "mon-fri": "08:00-17:00" } }} />',
      "      </GlobalTools>",
      "    </Agent>",
      "  );",
      "}",
      "",
      "export const agent = defineAgent({ app: App });",
      "",
    ].join("\n");
    const refundTool = [
      'import { useState } from "react";',
      'import { Tool, z } from "curb";',
      "",
      "export function RefundTool() {",
      "  const [confirmed] = useState(false);",
      "  if (!confirmed) return null;",
      "  return (",
      "    <Tool",
      '      name="issue_refund"',
      '      description="Refund the confirmed order."',
      "      schema={z.object({})}",
      '      onSubmit={async () => ({ ok: true, message: "Refunded." })}',
      "    />",
      "  );",
      "}",
      "",
    ].join("\n");
    const scenario = [
      'import { scenario } from "curb/testing";',
      "",
      "export default scenario({",
      '  turns: ["I want my money back"],',
      '  expect: ({ called, notCalled }) => [called("issue_refund"), notCalled("request_callback"), called("handoff")],',
      "});",
      "",
    ].join("\n");
    const project = createTestProject({
      "src/agent/agent.tsx": agent,
      "src/agent/refund-tool.tsx": refundTool,
      "src/agent/refund.scenario.ts": scenario,
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck });
      expect(report.diagnostics.filter((diagnostic) => /^(SCENARIO|INSTRUCTION)_/.test(diagnostic.code))).toEqual([]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("INSTRUCTION_UNKNOWN_TOOL looks only at names used as a tool", () => {
  it.each([
    ["Call lookup_order before you answer.", ["lookup_order"]],
    ["Use the tool `cancel_order` when asked.", ["cancel_order"]],
    ["Run send_receipt() at the end.", ["send_receipt"]],
    ["The book_slot tool books it.", ["book_slot"]],
    ["Rufe das Tool termin_buchen auf.", ["termin_buchen"]],
    ["Call the caller back if the line drops.", []],
    ["Ask for the policy_number first.", []],
    ["Use order_info.id for the reference.", []],
    ["Read faq_list.md when asked.", []],
    ["The account_status is shown to you.", []],
  ])("%s", (text, names) => {
    expect(toolLikeNames(text)).toEqual(names);
  });
});

describe("MCP_TOOLS_STALE", () => {
  afterEach(() => vi.unstubAllEnvs());

  const snapshot = {
    format: "curb.mcp-tools",
    version: 1,
    servers: {
      tracker: { tools: [{ name: "list_items", description: "List the items." }, { name: "old_tool", description: "Gone." }] },
      offline: { tools: [{ name: "ping" }] },
      same: { tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] },
    },
  };

  it("warns for a reachable server whose tools differ from mcp.tools.json, and not for one it cannot reach", async () => {
    const project = createTestProject({
      "src/agent/agent.tsx": AGENT.replace("Call lookup_ordr", "Answer"),
      "mcp.tools.json": `${JSON.stringify(snapshot, null, 2)}\n`,
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const listMcpTools = vi.fn(async () => ({
        tracker: [
          { name: "list_items", description: "List every item." },
          { name: "add_item", description: "Add an item." },
        ],
        // The same schema with its keys in another order is the same.
        same: [{ name: "echo", description: "Echo.", inputSchema: { properties: { text: { type: "string" } }, type: "object" } }],
        fresh: [{ name: "hello" }],
      }));
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck, listMcpTools });

      expect(listMcpTools).toHaveBeenCalledTimes(1);
      expect(summary(report.diagnostics, "MCP_")).toEqual([
        'MCP_TOOLS_STALE warning mcp.tools.json:- mcp.tools.json is out of date for MCP server "fresh": the file holds no tools of it, and it lists 1. A hermetic test run offers the file\'s tools, not the server\'s.',
        'MCP_TOOLS_STALE warning mcp.tools.json:- mcp.tools.json is out of date for MCP server "tracker": it lists "add_item", which the file does not; the file holds "old_tool", which it no longer lists; "list_items" has another description or input schema. A hermetic test run offers the file\'s tools, not the server\'s.',
      ]);
      expect(report.diagnostics.find((diagnostic) => diagnostic.code === "MCP_TOOLS_STALE")?.fix).toBe("Run `npx curb mcp snapshot` to write the file again, check that the tests still pass, and commit it.");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("notes an mcp.tools.json it cannot read and checks the rest", async () => {
    const project = createTestProject({ "src/agent/agent.tsx": AGENT });
    mkdirSync(join(project, "mcp.tools.json"));
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const listMcpTools = vi.fn(async () => ({}));
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck, listMcpTools });
      expect(report.notes).toEqual(["mcp.tools.json could not be read (EISDIR); it was not compared with the MCP servers."]);
      expect(listMcpTools).not.toHaveBeenCalled();
      expect(summary(report.diagnostics, "INSTRUCTION_")).toHaveLength(1);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("notes an mcp.tools.json that is not a snapshot and checks the rest", async () => {
    const project = createTestProject({ "src/agent/agent.tsx": AGENT, "mcp.tools.json": '{"servers":{}}' });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const listMcpTools = vi.fn(async () => ({}));
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck, listMcpTools });
      expect(report.notes).toEqual([
        '[MCP_TOOLS_INVALID] mcp.tools.json is not an MCP tools snapshot (format "curb.mcp-tools", version 1, servers).\n' +
          "Fix: run `npx curb mcp snapshot` with the servers reachable to write it again.\nIt was not compared with the MCP servers.",
      ]);
      expect(listMcpTools).not.toHaveBeenCalled();
      expect(summary(report.diagnostics, "INSTRUCTION_")).toHaveLength(1);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not open a server the agent sets enabled: false", async () => {
    configureMcp([]);
    const createServer = vi.fn(() => new McpServer({ name: "off", version: "0.0.0" }));
    const agent = { definition: { mcpServers: [{ id: "off", enabled: false, createServer }] } } as unknown as DiscoveredAgent;
    expect(await listReachableMcpTools(agent)).toEqual({});
    expect(createServer).not.toHaveBeenCalled();
  });

  it("closes the connection of a server that refuses to list its tools", async () => {
    let closed = false;
    const createServer = () => {
      const server = new Server({ name: "refuses", version: "0.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => {
        throw new Error("no tools today");
      });
      server.onclose = () => {
        closed = true;
      };
      return server as unknown as McpServer;
    };
    const manager = new McpManager([{ id: "refuses", createServer }]);
    await manager.connectServer("refuses");
    expect(manager.resolve("refuses").status).toBe("error");
    expect(closed).toBe(true);
  });

  it("keeps a disconnect made while a refused connection closes", async () => {
    const createServer = () => {
      const server = new Server({ name: "refuses", version: "0.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => {
        throw new Error("no tools today");
      });
      return server as unknown as McpServer;
    };
    const original = InMemoryTransport.prototype.close;
    let closing = () => {};
    const closeStarted = new Promise<void>((resolve) => (closing = resolve));
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const close = vi.spyOn(InMemoryTransport.prototype, "close").mockImplementation(async function (this: InMemoryTransport) {
      if (first) {
        first = false;
        closing();
        await released;
      }
      return original.call(this);
    });
    try {
      const manager = new McpManager([{ id: "refuses", createServer }]);
      const connecting = manager.connectServer("refuses");
      await closeStarted;
      await manager.disconnectServer("refuses");
      release();
      await connecting;
      expect(manager.resolve("refuses").status).toBe("disconnected");
    } finally {
      close.mockRestore();
    }
  });

  it("connects to nothing when the project has no mcp.tools.json", async () => {
    const project = createTestProject({ "src/agent/agent.tsx": AGENT.replace("Call lookup_ordr", "Answer") });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const listMcpTools = vi.fn(async () => ({}));
      await checkProject(project, { env: {}, typeCheck: noTypeCheck, listMcpTools });
      expect(listMcpTools).not.toHaveBeenCalled();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("warns for an inline <Mcp url> server the offline render found, which defineAgent does not declare", async () => {
    configureMcp([]);
    const server = await startOrdersMcpServer();
    vi.stubEnv("ORDERS_MCP_URL", server.url);
    // The snapshot describes find_order "(from mcp.tools.json)"; the server does not.
    const project = createTestProject({
      "src/agent/agent.tsx": [
        'import { Agent, GlobalTools, Mcp, SystemPrompt, defineAgent } from "curb";',
        "",
        "export function App() {",
        "  return (",
        "    <Agent>",
        "      <SystemPrompt>You help customers with their orders.</SystemPrompt>",
        "      <GlobalTools>",
        '        <Mcp id="orders" url={process.env.ORDERS_MCP_URL} auth={{ kind: "none" }} />',
        "      </GlobalTools>",
        "    </Agent>",
        "  );",
        "}",
        "",
        "export const agent = defineAgent({ app: App });",
        "",
      ].join("\n"),
      "mcp.tools.json": readFileSync(new URL("../test-fixtures/declared-mcp-project/mcp.tools.json", import.meta.url), "utf8"),
    });
    vi.stubEnv("AGENT_PROJECT_DIR", project);
    try {
      const report = await checkProject(project, { env: {}, typeCheck: noTypeCheck });

      expect(summary(report.diagnostics, "MCP_")).toEqual([
        'MCP_TOOLS_STALE warning mcp.tools.json:- mcp.tools.json is out of date for MCP server "orders": "find_order" has another description or input schema. A hermetic test run offers the file\'s tools, not the server\'s.',
      ]);
      // Listed once the render was done, and disconnected afterwards: the render itself sent nothing.
      expect(server.requests.some((request) => request.startsWith("POST tools/list"))).toBe(true);
      expect(server.requests.filter((request) => request.startsWith("POST tools/call"))).toEqual([]);
    } finally {
      server.child.kill();
      configureMcp([]);
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("lists what a server the agent declares lists now, and disconnects it afterwards", async () => {
    const manager = configureMcp([]);
    try {
      const createServer = () => {
        const server = new McpServer({ name: "tracker", version: "0.0.0" });
        server.registerTool("list_items", { description: "List the items.", inputSchema: {} }, async () => ({ content: [] }));
        return server;
      };
      const agent = { definition: { mcpServers: [{ id: "tracker", createServer }] } } as unknown as DiscoveredAgent;

      const listed = await listReachableMcpTools(agent);

      expect(Object.keys(listed)).toEqual(["tracker"]);
      expect(listed.tracker?.map((tool) => [tool.name, tool.description])).toEqual([["list_items", "List the items."]]);
      expect(manager.resolve("tracker").status).toBe("disconnected");
    } finally {
      configureMcp([]);
    }
  });

  it("closes a connection still listing its tools when it is disconnected, and keeps nothing it answers later", async () => {
    let asked = () => {};
    const askedForTools = new Promise<void>((resolve) => (asked = resolve));
    let answer = () => {};
    const createServer = () => {
      const server = new Server({ name: "slow", version: "0.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => {
        asked();
        return new Promise((resolve) => (answer = () => resolve({ tools: [{ name: "late", inputSchema: { type: "object" } }] })));
      });
      return server as unknown as McpServer;
    };
    const manager = new McpManager([{ id: "slow", createServer }]);
    const connecting = manager.connectServer("slow");
    await askedForTools;
    expect(manager.resolve("slow").status).toBe("connecting");

    await manager.disconnectServer("slow");
    answer();
    await connecting;

    expect(manager.resolve("slow").status).toBe("disconnected");
    expect(await manager.callTool("slow", "late", {})).toEqual({ ok: false, message: 'MCP server "slow" is not connected.' });
  });
});

describe("a server named like a property of Object", () => {
  it("is compared by its own snapshot entry only", () => {
    const stale = diagnoseMcpToolsStale({
      agentId: "agent",
      snapshot: { format: "curb.mcp-tools", version: 1, servers: {} },
      listed: { constructor: [{ name: "lookup" }] },
    });
    expect(stale.map((diagnostic) => `${diagnostic.code} ${diagnostic.message}`)).toEqual([
      'MCP_TOOLS_STALE mcp.tools.json is out of date for MCP server "constructor": the file holds no tools of it, and it lists 1. A hermetic test run offers the file\'s tools, not the server\'s.',
    ]);
  });

  it("leaves a scenario's tool of that server unchecked when the snapshot does not list it", async () => {
    const diagnostics = await diagnoseScenarios({
      agentId: "agent",
      routes: [],
      tools: [],
      mcpServers: ["constructor"],
      mcpTools: {},
      scenarios: [{ file: "a.scenario.ts", name: "a", scenario: { fakes: { constructor__lookup: {} } } as unknown as Scenario }],
    });
    expect(diagnostics).toEqual([]);
  });
});
