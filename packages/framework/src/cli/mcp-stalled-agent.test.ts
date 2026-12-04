import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createTestProject } from "../test-fixtures/test-project.js";

/** An agent module that waits on a promise nothing settles, holding no timer, socket or file. */
const STALLED_AGENT = `await new Promise<void>(() => {});
export const agent = undefined;
`;

describe("curb mcp snapshot in a process of its own", () => {
  const root = createTestProject({ "src/agent/agent.tsx": STALLED_AGENT });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reports the deadline and exits 1 when an agent module stalls without keeping the process alive", () => {
    // The command exactly as `curb mcp snapshot` runs it, with a 1 s deadline instead of 30 s.
    const mcp = fileURLToPath(new URL("./mcp.ts", import.meta.url));
    const script = `const { mcpCommand } = await import(${JSON.stringify(mcp)});
const code = await mcpCommand(["snapshot"], ${JSON.stringify(root)}, { timeoutMs: 1000 });
process.stdout.write("exit " + code + "\\n");
process.exitCode = code;`;
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_PROJECT_DIR: root };
    delete env.TSX_TSCONFIG_PATH;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.stderr, output).toContain("Loading the agent and rendering its skills did not finish within 1 s");
    expect(result.stdout, output).toContain("exit 1");
    expect(result.status, output).toBe(1);
  });
});
