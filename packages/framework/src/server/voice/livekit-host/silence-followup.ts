/**
 * The check-in after a silence: the agent finished or skipped a turn and the caller said
 * nothing for a while. Its own module because the timer outlives what started it.
 *
 * Every voice call has one: the cascaded pipeline checks in after a skipped turn (`host.ts`),
 * and a call on a speech-to-speech model after the model's line (`../s2s/call.ts`).
 */

import type { Env } from "../../../provider-keys.js";

/** How long a speech-to-speech call waits in silence after the model's line before it checks in:
 * `VOICE_SILENCE_FOLLOWUP_MS`, 6 s by default. */
export function silenceFollowupDelayMs(env: Env): number {
  return Number(env.VOICE_SILENCE_FOLLOWUP_MS ?? 6000);
}

/** A skipped turn that was not asked for is likely a request cut short or misjudged: pick it up
 * quickly. */
const SKIP_FOLLOWUP_MS = 2500;
/** A caller who asked for time gets it. */
const ASKED_TO_WAIT_FOLLOWUP_MS = 15_000;

/** How long a call waits after a skipped turn before it checks in: `VOICE_SILENCE_FOLLOWUP_MS`
 * when set, else 2.5 s, and at least 15 s when the caller asked for time. 0 turns it off, except
 * while an answer is `owed`: that is not a check-in the caller can do without. */
export function skipFollowupDelayMs(env: Env, askedToWait: boolean, owed = false): number {
  let delayMs = Number(env.VOICE_SILENCE_FOLLOWUP_MS ?? SKIP_FOLLOWUP_MS);
  if (owed && delayMs <= 0) delayMs = SKIP_FOLLOWUP_MS;
  return askedToWait && delayMs > 0 ? Math.max(delayMs, ASKED_TO_WAIT_FOLLOWUP_MS) : delayMs;
}

export interface SilenceFollowupOptions {
  delayMs: number;
  /** The caller is talking to someone else, not quiet. */
  handedOff: () => boolean;
  /** Nobody is on the line to check on. */
  callerAway: () => boolean;
  /** The caller is speaking right now, whether or not their words were transcribed yet: a
   * check-in would talk over them. Absent, only `cancel` says the caller spoke. */
  callerSpeaking?: () => boolean;
  reply: () => void;
  onError: (error: unknown) => void;
}

export interface SilenceFollowup {
  /** Start the wait over, of `delayMs` or the call's own delay. */
  arm: (delayMs?: number) => void;
  cancel: () => void;
  /** The session is over: nothing may arm again. */
  stop: () => void;
}

export function createSilenceFollowup(options: SilenceFollowupOptions): SilenceFollowup {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const cancel = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  return {
    arm: (delayMs = options.delayMs) => {
      if (stopped || options.handedOff() || options.callerAway() || delayMs <= 0) return;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        if (options.callerSpeaking?.()) return;
        try {
          options.reply();
        } catch (error) {
          // KEEP-JUSTIFIED: a throw in a timer ends the process, and with it every other call
          // the process holds. This call only loses a check-in; the cause is reported.
          options.onError(error);
        }
      }, delayMs);
    },
    cancel,
    stop: () => {
      stopped = true;
      cancel();
    },
  };
}
