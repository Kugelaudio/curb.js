import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { refreshAgentRules, withAgentRules } from "./agent-rules.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shipped = readFileSync(join(packageRoot, "docs", "agent-rules.md"), "utf8").replaceAll("\r\n", "\n");
const block = "<!-- BEGIN:curb-rules note -->\nNew rules cost $& and $1.\n<!-- END:curb-rules -->\n";

describe("withAgentRules", () => {
  it("replaces the block and nothing around it", () => {
    const before = "# Mine\n\n<!-- BEGIN:curb-rules -->\nold\n<!-- END:curb-rules -->\n\nMy own rule.\n";
    expect(withAgentRules(before, block)).toBe(`# Mine\n\n${block.trim()}\n\nMy own rule.\n`);
  });

  it("replaces the paragraph v1.40 projects have, rather than saying it twice", () => {
    const paragraph =
      "**Keep Curb current.** When you start work on this project, and whenever a feature the docs\n" +
      "describe is missing or Curb itself misbehaves, run `npx curb upgrade --check` first and\n" +
      "`npx curb upgrade` when it finds a newer release; then read the guide again, since it ships with\n" +
      "Curb. `npx curb check` warns with `CURB_OUTDATED` when npm has a newer Curb than this project.";
    expect(withAgentRules(`# Mine\n\n${paragraph}\n\nMy own rule.\n`, block)).toBe(`# Mine\n\n${block.trim()}\n\nMy own rule.\n`);
  });

  it("adds the block at the end of a file that has neither, and is then stable", () => {
    const once = withAgentRules("# Mine\n", block);
    expect(once).toBe(`# Mine\n\n${block}`);
    expect(withAgentRules(once, block)).toBe(once);
  });

  it("keeps a file's Windows line endings", () => {
    const once = withAgentRules("# Mine\r\n", block);
    expect(once).toBe(`# Mine\n\n${block}`.replaceAll("\n", "\r\n"));
    expect(withAgentRules(once, block)).toBe(once);
  });
});

describe("refreshAgentRules", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function project(rules: string | null, agentsMd: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), "curb-agent-rules-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, "node_modules", "curb", "docs"), { recursive: true });
    if (rules !== null) writeFileSync(join(dir, "node_modules", "curb", "docs", "agent-rules.md"), rules);
    if (agentsMd !== null) writeFileSync(join(dir, "AGENTS.md"), agentsMd);
    return dir;
  }

  it("writes the installed Curb's rules once", () => {
    const dir = project(block, "# Mine\n");
    expect(refreshAgentRules(dir)).toBe(true);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain("New rules cost $& and $1.");
    expect(refreshAgentRules(dir)).toBe(false);
  });

  it("creates no AGENTS.md, and leaves one alone when the installed Curb ships no rules", () => {
    expect(refreshAgentRules(project(block, null))).toBe(false);
    expect(refreshAgentRules(project(null, "# Mine\n"))).toBe(false);
  });
});

it("a new project's AGENTS.md already has the rules this version ships", () => {
  const template = join(packageRoot, "..", "create-curb.js", "templates", "default", "AGENTS.md");
  const agentsMd = readFileSync(template, "utf8");
  expect(withAgentRules(agentsMd, shipped)).toBe(agentsMd);
});
