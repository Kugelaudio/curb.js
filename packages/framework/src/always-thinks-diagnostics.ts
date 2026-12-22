/**
 * A Claude model that cannot turn thinking off, on an agent people talk to.
 *
 * Curb turns thinking off because a caller hears it as silence. These models refuse that, so Curb
 * asks for the lowest effort instead, and nothing else shows why replies start later.
 */

import { AUTHORING_DIAGNOSTIC_CODES, AgentAuthoringError, type AuthoringDiagnostic } from "./authoring.js";
import { alwaysThinks } from "./llm/always-thinks.js";
import { providerPropsFromTree } from "./session-settings.js";
import type { SemanticNode } from "./types.js";

/** One warning for the agent, and one for each skill that switches to another such model. */
export function diagnoseAlwaysThinks(options: {
  agentId: string;
  /** The agent rendered with every skill loaded. */
  tree: SemanticNode;
  /** Every skill path; each is checked as the active skill. */
  skillPaths: readonly string[];
}): AuthoringDiagnostic[] {
  const { agentId, tree, skillPaths } = options;
  const finding = (model: string, component: string, location: Record<string, string>): AuthoringDiagnostic => ({
    code: AUTHORING_DIAGNOSTIC_CODES.modelAlwaysThinks,
    severity: "warning",
    message: `<${component}> uses ${model}, which cannot turn thinking off. Curb asks it for the lowest effort, but it can still think before it answers, which a caller hears as a pause.`,
    location: { agentId, component, ...location },
    fix: `Use a model that can turn thinking off, such as anthropic("claude-haiku-5-5"), or keep ${model} if the pause is acceptable.`,
  });
  const atAgent = thinkingModel(tree, "");
  return [
    ...(atAgent ? [finding(atAgent, "Agent", {})] : []),
    ...skillPaths.flatMap((path) => {
      const model = thinkingModel(tree, path);
      return model && model !== atAgent ? [finding(model, `Skill path=${JSON.stringify(path)}`, { skillPath: path })] : [];
    }),
  ];
}

/** The always-thinking model that answers here, or null. With `s2s` no `llm` answers. */
function thinkingModel(tree: SemanticNode, path: string): string | null {
  try {
    const { llm, s2s } = providerPropsFromTree(tree, path);
    if (s2s || llm?.provider !== "anthropic") return null;
    const model = String(llm.options.model);
    return alwaysThinks(model) ? model : null;
  } catch (error) {
    // A refused provider prop has its own diagnostic (`diagnoseVoiceLanguage`).
    if (error instanceof AgentAuthoringError) return null;
    throw error;
  }
}
