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
const CREATED = voice.AgentSessionEventTypes.SpeechCreated;

function recordedCall() {
  const journal = new EventJournal();
  const records: JournalRecord[] = [];
  journal.subscribe(0, (record) => records.push(record));
  const reporter = createCallReporter({ journal, producer: "sess_a", now: () => 9_999 });
  const events = (kind: string) =>
    records
      .map((record) => record.body as { type: string; kind?: string; payload?: unknown; at: number })
      .filter((body) => body.type === "event" && body.kind === kind);
  return { reporter, events };
}

function speaking(session: EventEmitter, createdAt: number) {
  session.emit(STATE, { type: "agent_state_changed", oldState: "thinking", newState: "speaking", createdAt });
}

describe("watchFirstAgentAudio", () => {
  it("records when the opening line started playing, once, with LiveKit's wall-clock time", () => {
    const session = new EventEmitter();
    const { reporter, events } = recordedCall();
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
    session.emit(CREATED, { speechHandle: greeting });
    expect(events("curb.agent_audio_started")).toEqual([]);

    clock = 250;
    speaking(session, 1_764_400_000_123);
    // The greeting finished, and the next reply starts: neither is the first audio.
    session.emit(STATE, { type: "agent_state_changed", oldState: "speaking", newState: "listening" });
    session.emit(CREATED, { speechHandle: { allowInterruptions: true } });
    clock = 900;
    speaking(session, 1_764_400_009_000);

    expect(events("curb.agent_audio_started").map((event) => event.payload)).toEqual([
      { startedAt: 1_764_400_000_123, opening: true, interruptible: false },
    ]);
    expect(monotonic).toEqual([250]);
    // Unsubscribed after it fired, so a long call does not keep a dead listener per reply.
    expect(session.listenerCount(STATE)).toBe(0);
    expect(session.listenerCount(CREATED)).toBe(0);
  });

  it("says the first audio was not the opening when the caller spoke first", () => {
    const session = new EventEmitter();
    const { reporter, events } = recordedCall();
    watchFirstAgentAudio(session, { reporter, isOpening: () => false, wallClock: () => 5 });

    session.emit(CREATED, { speechHandle: { allowInterruptions: true } });
    // A state change without LiveKit's time falls back to the wall clock.
    session.emit(STATE, { type: "agent_state_changed", oldState: "thinking", newState: "speaking" });

    expect(events("curb.agent_audio_started").map((event) => event.payload)).toEqual([
      { startedAt: 5, opening: false, interruptible: true },
    ]);
  });

  it("reads LiveKit's own session: its state change carries the time the audio started", () => {
    initializeLogger({ pretty: false, level: "warn" });
    const session = new voice.AgentSession({});
    const { reporter, events } = recordedCall();
    const before = Date.now();
    watchFirstAgentAudio(session, { reporter });
    // What the audio output's first frame does inside LiveKit (`tryStartAgentSpeech`).
    session._updateAgentState("speaking");

    const [started] = events("curb.agent_audio_started");
    const payload = started?.payload as { startedAt: number; opening: boolean };
    expect(payload.opening).toBe(false);
    expect(payload.startedAt).toBeGreaterThanOrEqual(before);
    expect(payload.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("writes nothing and watches nothing when nobody reads it", () => {
    const session = new EventEmitter();
    watchFirstAgentAudio(session, {});
    expect(session.listenerCount(STATE)).toBe(0);
    expect(session.listenerCount(CREATED)).toBe(0);
  });

  it("never lets a failing observer reach the call", () => {
    const session = new EventEmitter();
    watchFirstAgentAudio(session, {
      onFirstAudio: () => {
        throw new Error("the journal is gone");
      },
      now: () => 1,
    });
    // Telemetry about the call must not end the call.
    expect(() => speaking(session, 1)).not.toThrow();
  });
});
