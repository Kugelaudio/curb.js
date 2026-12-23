/**
 * Why a reply was cut, for `voice_reply_interrupted`: a caller who hangs up while the agent speaks
 * cuts the reply just as one who speaks over it does, and the reply's ID cannot tell them apart.
 *
 * LiveKit keeps the first cause of each interruption on its speech, and knows only three: the
 * caller's voice, the caller's turn, and code. Curb is that code, so what it ends a reply for is
 * marked here before it does. The first cause stands: a caller who speaks over a reply and then
 * hangs up spoke over it.
 *
 * On an output that can pause (a LiveKit room's), the caller's voice only pauses the reply, and
 * LiveKit names no cause until their words are transcribed. So a pause counts as the caller's from
 * its start, until the reply is resumed.
 */

import type { voice } from "@livekit/agents";

/**
 * `caller_speech`: the caller spoke over it, or their next turn replaced it. `call_ended`: the
 * caller left, the room was lost or the call was closed while it was going. `other`: anything
 * else (a typed message, a transfer, the app, a voice that failed).
 */
export type ReplyCutCause = "caller_speech" | "call_ended" | "other";

/** A LiveKit speech, as far as this module reads it. */
export type CuttableSpeech = {
  readonly interrupted: boolean;
  /** LiveKit's internal record, which it exports to traces only. */
  readonly _interruptSource?: voice.InterruptionSource;
  addDoneCallback(callback: () => void): void;
};

export type ReplyCuts = {
  speechCreated(speech: CuttableSpeech): void;
  /** The caller's voice paused the output while `speech` was the one to play. */
  paused(speech: CuttableSpeech | undefined): void;
  /** The output may play again: the pause was a false interruption, or its reply is over. */
  resumed(): void;
  /** Nobody hears the agent any more. Call it before stopping what still plays. */
  callEnding(): void;
  /** The caller is back within the grace: a reply that is still going may be cut by them again. */
  callerReturned(): void;
  causeOf(speech: CuttableSpeech | undefined): ReplyCutCause;
};

export function createReplyCuts(): ReplyCuts {
  /** Speeches that are not over. */
  const going = new Set<CuttableSpeech>();
  /** Speeches that were going, and not cut yet, when the call ended. */
  const ended = new WeakSet<CuttableSpeech>();
  let ending = false;
  /** Speeches the caller's voice paused that never played on. */
  const spokenOver = new WeakSet<CuttableSpeech>();
  /** The speech the output is paused for. */
  let held: CuttableSpeech | undefined;

  return {
    speechCreated(speech) {
      going.add(speech);
      if (ending) ended.add(speech);
      speech.addDoneCallback(() => going.delete(speech));
    },
    paused(speech) {
      if (!speech || speech.interrupted || ended.has(speech)) return;
      held = speech;
      spokenOver.add(speech);
    },
    resumed() {
      // LiveKit also resumes the output once a paused reply is over, for the next one. A reply that
      // was cut, or that the call's end took the audio from, did not play on.
      if (held && !held.interrupted && !ending) spokenOver.delete(held);
      held = undefined;
    },
    callEnding() {
      ending = true;
      for (const speech of going) if (!speech.interrupted) ended.add(speech);
    },
    callerReturned() {
      ending = false;
      for (const speech of going) if (!speech.interrupted) ended.delete(speech);
    },
    causeOf(speech) {
      const source = speech?._interruptSource;
      if (source === "audio_activity" || source === "user_turn") return "caller_speech";
      if (speech && spokenOver.has(speech)) return "caller_speech";
      if (speech ? ended.has(speech) : ending) return "call_ended";
      return "other";
    },
  };
}
