import { voice } from "@livekit/agents";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { logError } from "../../log.js";

/**
 * The moment a caller first hears the agent.
 *
 * LiveKit moves the agent to `speaking` when the audio output reports its first frame captured
 * for playout (`PLAYBACK_STARTED`), i.e. the first agent frame published into the room. That is
 * the moment a caller can first hear the agent.
 *
 * It is recorded twice, for two readers:
 * - `curb.agent_audio_started` on the call's own record, with the wall-clock time the audio
 *   started. A host measures "call start to first answer" from it. The `curb.latency` records
 *   are written when a reply is committed to the conversation, which is after it has PLAYED, so
 *   their `at` includes the whole greeting; their durations stay what they are.
 * - `onFirstAudio`, on the runner's monotonic clock, which a managed runner announces as its
 *   `first-audio` lifecycle record (the end of the warm-runner latency budget).
 *
 * Once per call and never again: a second record would move the measurement to a later reply.
 */

/** A reply as the first-audio record describes it. LiveKit's `SpeechHandle` fits. */
export type StartedReply = { readonly allowInterruptions: boolean };

/** The subset of `voice.AgentSession` the watch needs, so it is testable. */
export type AgentAudioSource = {
  on(event: typeof voice.AgentSessionEventTypes.AgentStateChanged, listener: (event: AgentStateChange) => void): unknown;
  off(event: typeof voice.AgentSessionEventTypes.AgentStateChanged, listener: (event: AgentStateChange) => void): unknown;
  on(event: typeof voice.AgentSessionEventTypes.SpeechCreated, listener: (event: SpeechCreated) => void): unknown;
  off(event: typeof voice.AgentSessionEventTypes.SpeechCreated, listener: (event: SpeechCreated) => void): unknown;
};
type AgentStateChange = { newState: string; createdAt?: number };
type SpeechCreated = { speechHandle: StartedReply };

/** The payload of `curb.agent_audio_started`. */
export type AgentAudioStarted = {
  /** Unix epoch milliseconds at which the first agent audio frame was published. */
  startedAt: number;
  /** True when that audio is the call's opening line (`firstTurn: "agent"` or `{ say }`). */
  opening: boolean;
  /** Whether the caller could interrupt that reply. Absent when the reply is unknown. */
  interruptible?: boolean;
};

export type FirstAgentAudioOptions = {
  /** The call's record. Absent on a call that keeps none. */
  reporter?: CallReporter;
  /** Called once, on the monotonic clock. */
  onFirstAudio?: (monotonicMs: number) => void;
  /** True when `reply` is the call's opening line. */
  isOpening?: (reply: StartedReply) => boolean;
  now?: () => number;
  wallClock?: () => number;
};

export function watchFirstAgentAudio(session: AgentAudioSource, options: FirstAgentAudioOptions): void {
  const { reporter, onFirstAudio } = options;
  if (reporter === undefined && onFirstAudio === undefined) return;
  const now = options.now ?? (() => performance.now());
  const wallClock = options.wallClock ?? (() => Date.now());
  const STATE = voice.AgentSessionEventTypes.AgentStateChanged;
  const CREATED = voice.AgentSessionEventTypes.SpeechCreated;

  // While a reply plays no other speech starts (an interruption replaces it), so the newest
  // handle is the one whose first frame moved the agent to `speaking`.
  let latest: StartedReply | null = null;
  const created = (event: SpeechCreated) => {
    latest = event.speechHandle;
  };
  const changed = (change: AgentStateChange) => {
    if (change.newState !== "speaking") return;
    session.off(STATE, changed);
    session.off(CREATED, created);
    const monotonicMs = now();
    const reply = latest;
    try {
      const payload: AgentAudioStarted = {
        startedAt: Math.round(change.createdAt ?? wallClock()),
        opening: reply !== null && (options.isOpening?.(reply) ?? false),
        ...(reply === null ? {} : { interruptible: reply.allowInterruptions }),
      };
      reporter?.event("agent_audio_started", payload);
      onFirstAudio?.(monotonicMs);
    } catch (error) {
      // KEEP-JUSTIFIED: latency telemetry must not terminate a person's call. The failure
      // is loud in the runner log, and the record is simply absent rather than invented.
      logError(
        "voice",
        `could not report first agent audio: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  session.on(CREATED, created);
  session.on(STATE, changed);
}
