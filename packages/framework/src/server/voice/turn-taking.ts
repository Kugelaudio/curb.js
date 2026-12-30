import type { AgentTurnTaking } from "../../config.js";
import type { SttDescriptor } from "../../providers.js";
import { isTurnDescriptor, type TurnDescriptor } from "../../turn-descriptor.js";

/** The pause a turn ends after when nothing sets one. */
export const DEFAULT_TURN_PAUSE_MS = 300;

/** Who decides that the caller has finished: the agent's `turnTaking.endOfTurn`. */
export type EndOfTurn = "auto" | "pause" | TurnDescriptor;

/** One call's turn-taking: `defineAgent({ turnTaking })` with its defaults filled in. */
export type TurnTaking = { endOfTurn: EndOfTurn; pauseMs: number; earlyRequest: boolean; earlySpeech: boolean };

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
    earlyRequest: turnTaking?.earlyRequest ?? false,
    earlySpeech: turnTaking?.earlySpeech ?? false,
  };
}

/** Why `kugelaudio.stt({ speakerLabels: true })` cannot run with `endOfTurn: "pause"`. */
export const SPEAKER_LABELS_NEED_SERVICE_TURNS =
  'defineAgent({ turnTaking: { endOfTurn: "pause" } }) opens a new speech-to-text stream for every turn, and ' +
  "kugelaudio.stt({ speakerLabels: true }) only tells people apart within one stream; drop speakerLabels, or use " +
  'endOfTurn "auto" or kugelaudio.turn() to let the service end the turn.';

/**
 * Why this speech-to-text cannot run with the agent's `endOfTurn`, or null when it can.
 * `kugelaudio.turn()` names KugelTurn, which runs inside `kugelaudio.stt()`: another
 * speech-to-text has no KugelTurn to ask, and the Kugel one must not carry a second,
 * possibly different, turn setting of its own. `"pause"` ends the turn in Curb, so a Kugel
 * turn setting would do nothing.
 */
export function turnTakingIssue(stt: SttDescriptor, endOfTurn: EndOfTurn | undefined): string | null {
  const kugelTurn = isTurnDescriptor(endOfTurn);
  if (!kugelTurn && endOfTurn !== "pause") return null;
  if (stt.provider !== "kugelaudio") {
    if (!kugelTurn) return null;
    return (
      `defineAgent({ turnTaking: { endOfTurn: kugelaudio.turn() } }) needs kugelaudio.stt(): KugelTurn runs inside ` +
      `Kugel's speech-to-text and cannot decide for ${stt.provider}.stt(). Use endOfTurn: "pause" to end turns on a ` +
      `pause with ${stt.provider}.stt(), or switch to kugelaudio.stt().`
    );
  }
  if (!kugelTurn && stt.options.speakerLabels) return SPEAKER_LABELS_NEED_SERVICE_TURNS;
  const option =
    stt.options.turnDetection !== undefined
      ? "turnDetection"
      : stt.options.turnDetectionLevel !== undefined
        ? "turnDetectionLevel"
        : null;
  if (!option) return null;
  if (!kugelTurn) {
    return (
      `defineAgent({ turnTaking: { endOfTurn: "pause" } }) ends the caller's turn in Curb, so kugelaudio.stt({ ${option} }) ` +
      'would do nothing; drop it, or use endOfTurn "auto" to let the service decide.'
    );
  }
  return (
    `defineAgent({ turnTaking: { endOfTurn: kugelaudio.turn() } }) already sets KugelTurn, so ` +
    `kugelaudio.stt({ ${option} }) would set it a second time; drop it from kugelaudio.stt().`
  );
}
