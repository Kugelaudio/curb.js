import type { stt } from "@livekit/agents";

/**
 * Approximate end of the audio behind a Kugel final on performance.now()'s clock.
 * A revision changes the words, not the turn. Keep this metadata local to the
 * event so overlapping calls and reconnects can never share a timestamp.
 */
export const finalBoundaryMs = new WeakMap<stt.SpeechEvent, number>();
