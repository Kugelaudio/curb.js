import type { stt } from "@livekit/agents";

/** What one stretch of a caller's turn said, and who said it. `speaker` is null when the
 * service heard no speech there. */
export type SpeakerPart = { speaker: string | null; text: string };

/** Who spoke in one turn. `parts` only when more than one person did. */
export type TurnSpeakers = { speaker: string; parts?: SpeakerPart[] };

/**
 * One turn's speaker labels. They settle a few seconds after the turn's text, and again when a
 * late revision changes that text, so the turn is reported first and its labels follow.
 */
export class TurnLabels {
  private latest: TurnSpeakers | null = null;
  private listener: ((speakers: TurnSpeakers) => void) | null = null;

  set(speakers: TurnSpeakers): void {
    this.latest = speakers;
    this.listener?.(speakers);
  }

  /** Calls `listener` with the labels already here and with every later answer. */
  listen(listener: (speakers: TurnSpeakers) => void): void {
    this.listener = listener;
    if (this.latest) listener(this.latest);
  }
}

/**
 * The labels of a Kugel final, for a stream with `speakerLabels`. Local to the event, like
 * `finalBoundaryMs`, so calls and reconnects can never mix their turns.
 */
export const turnLabels = new WeakMap<stt.SpeechEvent, TurnLabels>();

/** The turn's speakers as the service's `speaker_labels` frame says, or null when it heard
 * nobody. `rename` maps the stream's label to the call's. */
export function readTurnSpeakers(
  frame: { speaker?: unknown; speaker_parts?: unknown },
  rename: (label: string) => string,
): TurnSpeakers | null {
  if (typeof frame.speaker !== "string") return null;
  const parts: SpeakerPart[] = [];
  for (const part of Array.isArray(frame.speaker_parts) ? frame.speaker_parts : []) {
    const { speaker, text } = part as { speaker?: unknown; text?: unknown };
    if (typeof text !== "string" || !text.trim()) continue;
    parts.push({ speaker: typeof speaker === "string" ? rename(speaker) : null, text: text.trim() });
  }
  const speaker = rename(frame.speaker);
  return new Set(parts.map((part) => part.speaker)).size > 1 ? { speaker, parts } : { speaker };
}
