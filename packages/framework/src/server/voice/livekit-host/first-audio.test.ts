import { EventEmitter } from "node:events";
import { initializeLogger, voice } from "@livekit/agents";
import { describe, expect, it } from "vitest";
import { createCallReporter } from "../../../hosted/call-reporter.js";
import { EventJournal, type JournalRecord } from "../../../hosted/event-journal.js";
import { watchFirstAgentAudio, type StartedReply } from "./first-audio.js";

/**
 * The moment a caller first hears the agent.
 *
 * LiveKit moves the agent to `speaking` when the audio output reports its first frame
 * captured for playout, the first agent frame published into the room. A host measures "call
 * start to first answer" against it, so it is recorded once per call and never again: a
 * second record would move the measurement to a later reply. The `curb.latency` records are
 * written when a reply is committed, after it has played, so they cannot stand in for it.
 */

const STATE = voice.AgentSessionEventTypes.AgentStateChanged;

/** LiveKit's session as the watch reads it: state changes, and the activity's current speech. */
class FakeSession extends EventEmitter {
  _activity: { currentSpeech: StartedReply | undefined } | undefined = { currentSpeech: undefined };
  /** What the audio output's first frame does inside LiveKit: `reply` became the current speech
   * when it was scheduled, and its first frame moves the agent to `speaking`. */
  plays(reply: StartedReply | undefined, createdAt?: number) {
    this._activity = { currentSpeech: reply };
    this.emit(STATE, { type: "agent_state_changed", oldState: "thinking", newState: "speaking", createdAt });
  }
}

function recordedCall() {
  const journal = new EventJournal();
  const records: JournalRecord[] = [];
  journal.subscribe(0, (record) => records.push(record));
  const reporter = createCallReporter({ journal, producer: "sess_a", now: () => 9_999 });
  const started = () =>
    records
      .map((record) => record.body as { type: string; kind?: string; payload?: unknown })
      .filter((body) => body.type === "event" && body.kind === "curb.agent_audio_started")
      .map((body) => body.payload);
  return { reporter, started };
}

describe("watchFirstAgentAudio", () => {
  it("records when the opening line started playing, once, with LiveKit's wall-clock time", () => {
    const session = new FakeSession();
    const { reporter, started } = recordedCall();
    const greeting: StartedReply = { allowInterruptions: false };
    const monotonic: number[] = [];
    let clock = 100;
    watchFirstAgentAudio(session, {
      reporter,
      onFirstAudio: (at) => monotonic.push(at),
      isOpening: (reply) => reply === greeting,
      now: () => clock,
    });

    session.emit(STATE, { type: "agent_state_changed", oldState: "initializing", newState: "listening" });
    expect(started()).toEqual([]);

    clock = 250;
    session.plays(greeting, 1_764_400_000_123);
    // The greeting finished, and the next reply starts: it is not the first audio.
    session.emit(STATE, { type: "agent_state_changed", oldState: "speaking", newState: "listening" });
    clock = 900;
    session.plays({ allowInterruptions: true }, 1_764_400_009_000);

    expect(started()).toEqual([{ startedAt: 1_764_400_000_123, opening: true, interruptible: false }]);
    expect(monotonic).toEqual([250]);
    // Unsubscribed after it fired, so a long call does not keep a dead listener per reply.
    expect(session.listenerCount(STATE)).toBe(0);
  });

  it("describes the reply being heard, not a reply queued behind it before its first frame", () => {
    const session = new FakeSession();
    const { reporter, started } = recordedCall();
    const greeting: StartedReply = { allowInterruptions: false };
    watchFirstAgentAudio(session, { reporter, isOpening: (reply) => reply === greeting });

    // The greeting is scheduled, then a second reply is created (a tool or event handler's
    // `say`) before the greeting's first frame. The newest speech is the queued one; the one
    // LiveKit lets start playing is the current speech, the greeting.
    const queued: StartedReply = { allowInterruptions: true };
    session.emit(voice.AgentSessionEventTypes.SpeechCreated, { speechHandle: greeting });
    session.emit(voice.AgentSessionEventTypes.SpeechCreated, { speechHandle: queued });
    session.plays(greeting, 1);

    expect(started()).toEqual([{ startedAt: 1, opening: true, interruptible: false }]);
  });

  it("says the first audio was not the opening when the caller spoke first", () => {
    const session = new FakeSession();
    const { reporter, started } = recordedCall();
    watchFirstAgentAudio(session, { reporter, isOpening: () => false, wallClock: () => 5 });

    // A state change without LiveKit's time falls back to the wall clock.
    session.plays({ allowInterruptions: true });

    expect(started()).toEqual([{ startedAt: 5, opening: false, interruptible: true }]);
  });

  it("leaves out what it cannot know when no reply is current", () => {
    const session = new FakeSession();
    const { reporter, started } = recordedCall();
    watchFirstAgentAudio(session, { reporter, isOpening: () => true });

    session.plays(undefined, 7);

    expect(started()).toEqual([{ startedAt: 7, opening: false }]);
  });

  it("reads LiveKit's own session: its state change carries the time the audio started", () => {
    initializeLogger({ pretty: false, level: "warn" });
    const session = new voice.AgentSession({});
    const { reporter, started } = recordedCall();
    const before = Date.now();
    watchFirstAgentAudio(session, { reporter });
    // What the audio output's first frame does inside LiveKit (`tryStartAgentSpeech`).
    session._updateAgentState("speaking");

    const payload = started()[0] as { startedAt: number; opening: boolean };
    expect(payload.opening).toBe(false);
    expect(payload.startedAt).toBeGreaterThanOrEqual(before);
    expect(payload.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("writes nothing and watches nothing when nobody reads it", () => {
    const session = new FakeSession();
    watchFirstAgentAudio(session, {});
    expect(session.listenerCount(STATE)).toBe(0);
  });

  it("never lets a failing observer reach the call", () => {
    const session = new FakeSession();
    watchFirstAgentAudio(session, {
      onFirstAudio: () => {
        throw new Error("the journal is gone");
      },
      now: () => 1,
    });
    // Telemetry about the call must not end the call.
    expect(() => session.plays({ allowInterruptions: true }, 1)).not.toThrow();
  });
});
