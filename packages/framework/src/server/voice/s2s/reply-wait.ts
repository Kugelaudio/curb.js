import type { CallReporter } from "../../../hosted/call-reporter.js";
import { logError } from "../../log.js";

/**
 * How long the caller waited for each reply on a speech-to-speech call: from the end of the
 * caller's speech to the agent's first audio, recorded as the `end_to_end` latency a cascaded
 * call records per reply.
 *
 * The model hears and speaks by itself, so a call has no transcription, model or speech stage to
 * time; it has the caller's audio, which the call watches (`callerAudio`), and the moment the
 * agent's audio starts. The audio watch says "stopped" only after `pauseMs` of quiet, so the
 * caller's last word ended `pauseMs` earlier, and an agent that starts in that pause has already
 * answered.
 *
 * A reply is measured only when it answers the caller: not the opening line, not a second line
 * before the caller spoke again, and not one that starts while the caller is still talking. An
 * unmeasured reply has no record, never a guessed one.
 */
export type ReplyWait = {
  /** The caller's audio started (true) or stopped (false) carrying speech. */
  callerAudio(speaking: boolean): void;
  /** The agent's audio started, at `at` (epoch milliseconds) when the event says. */
  agentSpeaking(at?: number): void;
};

export type ReplyWaitOptions = {
  reporter?: CallReporter;
  /** Quiet that ends a burst of the caller's speech in the audio watch. */
  pauseMs: number;
  now?: () => number;
};

export function createReplyWait(options: ReplyWaitOptions): ReplyWait {
  const { reporter, pauseMs } = options;
  const now = options.now ?? (() => Date.now());
  let callerSpeaking = false;
  /** When the caller's last unanswered line ended. */
  let callerEndedAt: number | null = null;
  /** The agent's audio started while the audio watch still counted the caller's pause. */
  let startedInPause: number | null = null;

  const report = (ms: number) => {
    try {
      reporter?.event("latency", { metric: "end_to_end" }, Math.round(ms));
    } catch (error) {
      // KEEP-JUSTIFIED: latency telemetry must not end a person's call; the reply stays
      // unmeasured and the failure is in the runner log.
      logError("voice", `could not report a reply's latency: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    callerAudio(speaking) {
      if (speaking) {
        callerSpeaking = true;
        callerEndedAt = null;
        startedInPause = null;
        return;
      }
      if (!callerSpeaking) return;
      callerSpeaking = false;
      const endedAt = now() - pauseMs;
      const started = startedInPause;
      startedInPause = null;
      if (started === null) callerEndedAt = endedAt;
      // Started before the caller's last word ended: the two talked over each other.
      else if (started >= endedAt) report(started - endedAt);
    },
    agentSpeaking(at) {
      const startedAt = at ?? now();
      if (callerSpeaking) {
        startedInPause ??= startedAt;
        return;
      }
      if (callerEndedAt === null) return;
      const waited = startedAt - callerEndedAt;
      callerEndedAt = null;
      if (waited >= 0) report(waited);
    },
  };
}
