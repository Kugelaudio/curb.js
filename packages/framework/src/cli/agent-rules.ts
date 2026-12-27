// The rules Curb keeps in a project's AGENTS.md. A scaffolded AGENTS.md is the project's own file
// and never changes again, so what a coding agent must know about the installed version sits in
// one marked block, which `curb upgrade` replaces with the block the new version ships.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BLOCK = /<!-- BEGIN:curb-rules\b[\s\S]*?<!-- END:curb-rules -->/;

/** The paragraph projects created with v1.39 and v1.40 have where the block is now. */
const PARAGRAPH_BEFORE_THE_BLOCK = `**Keep Curb current.** When you start work on this project, and whenever a feature the docs
describe is missing or Curb itself misbehaves, run \`npx curb upgrade --check\` first and
\`npx curb upgrade\` when it finds a newer release; then read the guide again, since it ships with
Curb. \`npx curb check\` warns with \`CURB_OUTDATED\` when npm has a newer Curb than this project.`;

/** `agentsMd` with `block` in it: in place of the block or paragraph it has, else at the end. */
export function withAgentRules(agentsMd: string, block: string): string {
  const text = agentsMd.replaceAll("\r\n", "\n");
  const rules = block.replaceAll("\r\n", "\n").trim();
  let next: string;
  // Replaced through a function: `$` in the block is text, not a replacement pattern.
  if (BLOCK.test(text)) next = text.replace(BLOCK, () => rules);
  else if (text.includes(PARAGRAPH_BEFORE_THE_BLOCK)) next = text.replace(PARAGRAPH_BEFORE_THE_BLOCK, () => rules);
  else next = `${text.trimEnd()}\n\n${rules}\n`.trimStart();
  if (next === text) return agentsMd;
  return agentsMd.includes("\r\n") ? next.replaceAll("\n", "\r\n") : next;
}

/**
 * Puts the installed Curb's rules into the project's AGENTS.md and says whether the file changed.
 * A project without an AGENTS.md gets none, and a Curb that ships no rules changes nothing.
 */
export function refreshAgentRules(projectRoot: string): boolean {
  const agentsPath = join(projectRoot, "AGENTS.md");
  const rulesPath = join(projectRoot, "node_modules", "curb", "docs", "agent-rules.md");
  if (!existsSync(agentsPath) || !existsSync(rulesPath)) return false;
  const before = readFileSync(agentsPath, "utf8");
  const after = withAgentRules(before, readFileSync(rulesPath, "utf8"));
  if (after === before) return false;
  writeFileSync(agentsPath, after);
  return true;
}
