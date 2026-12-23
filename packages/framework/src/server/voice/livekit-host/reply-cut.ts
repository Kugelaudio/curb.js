/**
 * Why a reply was cut, for `voice_reply_interrupted`: a caller who hangs up while the agent speaks
 * cuts the reply just as one who speaks over it does, and the reply's ID cannot tell them apart.
 *
 * LiveKit keeps the first cause of each interruption on its speech, and knows only three: the
 * caller's voice, the caller's turn, and code. Curb is that code, so what it ends a reply for is
 * marked here before it does. The first cause stands: a caller who speaks over a reply and then
 * hangs up spoke over it.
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

  return {
    speechCreated(speech) {
      going.add(speech);
      if (ending) ended.add(speech);
      speech.addDoneCallback(() => going.delete(speech));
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
      if (speech ? ended.has(speech) : ending) return "call_ended";
      return "other";
    },
  };
}
