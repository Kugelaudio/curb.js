import type { AgentTurnTaking } from "../../config.js";

/** The pause a turn ends after when nothing sets one. */
export const DEFAULT_TURN_PAUSE_MS = 300;

/** One call's turn-taking: `defineAgent({ turnTaking })` with its defaults filled in. */
export type TurnTaking = { endOfTurn: "auto" | "pause"; pauseMs: number };

/**
 * The agent's `turnTaking` for a call. `pauseMs` falls back to `VOICE_ENDPOINTING_MIN_MS`,
 * the setting that existed before it, so a deployment that sets the variable keeps its pause.
 */
export function resolveTurnTaking(
  turnTaking: AgentTurnTaking | undefined,
  env: Record<string, string | undefined> = process.env,
): TurnTaking {
  return {
    endOfTurn: turnTaking?.endOfTurn ?? "auto",
    pauseMs: turnTaking?.pauseMs ?? Number(env.VOICE_ENDPOINTING_MIN_MS ?? DEFAULT_TURN_PAUSE_MS),
  };
}
