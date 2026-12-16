/**
 * AGENT_TURN_TAKING_CONFLICT: a speech-to-text that cannot run with the agent's
 * `turnTaking.endOfTurn` (`turnTakingIssue`).
 *
 * Checked for every speech-to-text a call can run on: the agent's own and each skill's
 * `<Skill stt>`. A skill's speech-to-text is built only when the model opens that skill,
 * in the middle of a call, so the conflict is refused here, before any call starts.
 */

import { AUTHORING_DIAGNOSTIC_CODES, AgentAuthoringError, type AuthoringDiagnostic } from "./authoring.js";
import type { SttDescriptor } from "./providers.js";
import { turnTakingIssue, type EndOfTurn } from "./server/voice/turn-taking.js";
import { defaultProviderSettings, providerPropsFromTree, sameDescriptor } from "./session-settings.js";
import type { SemanticNode } from "./types.js";

export function diagnoseTurnTaking(options: {
  agentId: string;
  /** The agent rendered with every skill loaded. */
  tree: SemanticNode;
  /** Every skill path; each is checked as the active skill. */
  skillPaths: readonly string[];
  /** The project-relative file `<Agent>` is written in. */
  agentSource: string;
  endOfTurn: EndOfTurn | undefined;
}): AuthoringDiagnostic[] {
  const { agentId, tree, skillPaths, agentSource, endOfTurn } = options;
  if (endOfTurn === undefined || endOfTurn === "auto") return [];
  const atAgent = props(tree, "");
  // A speech-to-speech model decides the end of a turn itself: `turnTaking` is not its setting.
  if (!atAgent || atAgent.s2s) return [];
  const agentStt = atAgent.stt ?? defaultProviderSettings().stt;
  const finding = (stt: SttDescriptor, path: string | null): AuthoringDiagnostic[] => {
    const issue = turnTakingIssue(stt, endOfTurn);
    if (!issue) return [];
    const component = path === null ? "Agent" : `Skill path=${JSON.stringify(path)}`;
    return [
      {
        code: AUTHORING_DIAGNOSTIC_CODES.turnTakingConflict,
        severity: "error",
        message:
          path === null
            ? issue
            : `While skill ${JSON.stringify(path)} is active, the agent listens with its own stt: ${issue}`,
        location: path === null ? { agentId, source: agentSource, component } : { agentId, skillPath: path, component },
        fix: `Change stt on <${component}>, or the agent's turnTaking.endOfTurn, so the two agree.`,
      },
    ];
  };
  return [
    ...finding(agentStt, null),
    ...skillPaths.flatMap((path) => {
      const stt = props(tree, path)?.stt;
      // A skill that sets no stt of its own listens as the agent does.
      return stt && !sameDescriptor(stt, agentStt) ? finding(stt, path) : [];
    }),
  ];
}

/** A refused provider prop has its own diagnostic (`diagnoseVoiceLanguage`). */
function props(tree: SemanticNode, path: string) {
  try {
    return providerPropsFromTree(tree, path);
  } catch (error) {
    if (error instanceof AgentAuthoringError) return null;
    throw error;
  }
}
