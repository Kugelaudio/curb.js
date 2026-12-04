import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRunRequest, AgentRunResponse } from "../llm/types.js";
import { localReplyStore } from "../testing/index.js";
import { hermeticHost, lastCallerLine } from "../test-fixtures/hermetic-host.js";
import { startOrdersMcpServer } from "../test-fixtures/orders-mcp-process.js";
import { createTestProject } from "../test-fixtures/test-project.js";
import { testCommand } from "./test.js";

/** An agent that declares the orders server, with an mcp.tools.json of it. */
const AGENT_PROJECT = fileURLToPath(new URL("../test-fixtures/declared-mcp-project", import.meta.url));

const SCENARIOS = {
  "src/agent/hermetic-order.scenario.ts": `import { scenario } from "curb/testing";
export default scenario({
  name: "hermetic order",
  turns: ["Where is order H-1?"],
  hermetic: true,
  fakes: { orders__find_order: { ok: true, data: { id: "H-1", status: "shipped" } } },
  expect: ({ called }) => [called("orders__find_order", { id: "H-1" })],
});
`,
  "src/agent/live-order.scenario.ts": `import { scenario } from "curb/testing";
export default scenario({
  name: "live order",
  turns: ["Where is order L-2?"],
  expect: ({ called }) => [called("orders__find_order", { id: "L-2" })],
});
`,
};

/** Looks up the order the caller names, then answers. */
function agent(request: AgentRunRequest): AgentRunResponse {
  if (request.messages.at(-1)?.role === "tool") return { text: "It has shipped.", toolCalls: [] };
  const id = /\b[A-Z]-\d+\b/.exec(lastCallerLine(request))?.[0] ?? "";
  return { text: "", toolCalls: [{ name: "orders__find_order", input: { id } }] };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllEnvs();
});

describe("curb test with hermetic and live scenarios in one run", () => {
  it("connects the agent's MCP server for the live scenarios only", async () => {
    const server = await startOrdersMcpServer();
    cleanups.push(() => void server.child.kill());
    vi.stubEnv("ORDERS_MCP_URL", server.url);
    vi.stubEnv("AGENT_PROJECT_DIR", AGENT_PROJECT);
    const root = createTestProject(SCENARIOS);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const host = hermeticHost({ agent });
    // The reply store a plain `curb test` plays on: its wrapper and --dry's or --max-tokens' token
    // limit sit between startCall and the host, and must hand the host the mcp.tools.json snapshot.
    const storeDir = mkdtempSync(join(tmpdir(), "curb-mixed-mcp-store-"));
    cleanups.push(() => rmSync(storeDir, { recursive: true, force: true }));
    const stores = [localReplyStore({ dir: storeDir })];
    const run = async (args: string[]) => {
      const out: string[] = [];
      const code = await testCommand(args, root, { host, stores, out: (text) => void out.push(text), env: {} });
      return { code, printed: out.join("") };
    };

    // The hermetic scenario alone, first in the process: the preflight of the caller and judge
    // models builds the agent too, and nothing reaches the server.
    const hermetic = await run(["hermetic"]);
    expect(hermetic.printed).toContain("PASS hermetic order");
    expect(hermetic.printed).toContain("[tool orders__find_order faked]");
    expect(hermetic.code).toBe(0);
    expect(server.requests).toEqual([]);

    // The same with --hermetic through the token limit: --dry finds every reply in the store,
    // --max-tokens plays the scenario again.
    for (const [flags, shown] of [
      [["--dry"], "hermetic order (src/agent/hermetic-order.scenario.ts): stored"],
      [["--max-tokens", "100000"], "PASS hermetic order"],
    ] as const) {
      const limited = await run(["hermetic", "--hermetic", ...flags]);
      expect(limited.printed).not.toContain("CURB_TEST_HOST_NOT_HERMETIC");
      expect(limited.printed).toContain(shown);
      expect(limited.code).toBe(0);
    }
    expect(server.requests).toEqual([]);

    // Both groups in one run: the live scenario connects and calls the server, the hermetic one
    // still offers the snapshot's tool and never calls the server.
    const mixed = await run([]);
    expect(mixed.printed).toContain("PASS hermetic order");
    expect(mixed.printed).toContain("PASS live order");
    expect(mixed.code).toBe(0);
    expect(server.requests).toContain('POST tools/call {"id":"L-2"}');
    expect(server.requests.filter((request) => request.includes("H-1"))).toEqual([]);
  });
});
