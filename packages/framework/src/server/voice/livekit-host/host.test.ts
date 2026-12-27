import { initializeLogger, VADEventType } from "@livekit/agents";
import * as silero from "@livekit/agents-plugin-silero";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALLER, mixed, pcm16, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import { loadSileroVad, waitForCurrentReply, type PlayingReply } from "./host.js";

describe("loadSileroVad", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The Node plugin takes milliseconds, where the Python one takes seconds: 0.15 here is a
  // fraction of one frame, and any click opens a turn.
  it("asks the detector for 150 ms of speech to open a turn and 200 ms of silence to close it, in milliseconds", async () => {
    const vad = {} as silero.VAD;
    const load = vi.spyOn(silero.VAD, "load").mockResolvedValue(vad);
    await expect(loadSileroVad()).resolves.toBe(vad);
    expect(load).toHaveBeenCalledWith({ minSpeechDuration: 150, minSilenceDuration: 200, activationThreshold: 0.55 });
  });

  // The real detector on speech with a break of about 100 ms in it, as between two words.
  it("hears words with a short break between them as one stretch of speech", async () => {
    initializeLogger({ pretty: false, level: "silent" });
    const stream = (await loadSileroVad()).stream();
    const said = mixed(
      startingAt(500, speech(CALLER, 6, 900)),
      startingAt(1500, speech(CALLER, 26, 900)),
      new Float32Array(3.2 * VOICE_RATE),
    );
    // Silero looks at 32 ms at a time.
    const windows = 100;
    for (let i = 0; i < windows; i++) stream.pushFrame(new AudioFrame(pcm16(said, i * 32, 32), VOICE_RATE, 1, 512));

    const heard: VADEventType[] = [];
    for (let seen = 0; seen < windows; ) {
      const { value, done } = await stream.next();
      if (done) break;
      if (value.type === VADEventType.INFERENCE_DONE) seen += 1;
      else heard.push(value.type);
    }
    stream.close();

    expect(heard).toEqual([VADEventType.START_OF_SPEECH, VADEventType.END_OF_SPEECH]);
  });
});

/**
 * A host's stop with a grace: the agent finishes the reply it is speaking, then leaves.
 * The grace is an upper bound, never a delay: a reply that ends early ends the wait early,
 * and one that never ends is cut at the bound.
 */
describe("waitForCurrentReply", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A reply whose playout finishes when `finish` is called, and not before. */
  function fakeReply(): PlayingReply & { finish: () => void; waits: number } {
    let finish!: () => void;
    const playedOut = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let done = false;
    const reply = {
      waits: 0,
      interrupted: false,
      done: () => done,
      waitForPlayout: () => {
        reply.waits += 1;
        return playedOut;
      },
      finish: () => {
        done = true;
        finish();
      },
    };
    return reply;
  }

  it("waits for the current reply to play out when it ends inside the grace", async () => {
    vi.useFakeTimers();
    const reply = fakeReply();
    let outcome: string | undefined;
    const waiting = waitForCurrentReply(reply, 5000).then((result) => {
      outcome = result;
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(outcome).toBeUndefined();

    reply.finish();
    await waiting;
    expect(outcome).toBe("played");
    // The bound's timer is cleared, so a finished close leaves nothing scheduled.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never waits longer than the grace", async () => {
    vi.useFakeTimers();
    const reply = fakeReply();
    let outcome: string | undefined;
    const waiting = waitForCurrentReply(reply, 2000).then((result) => {
      outcome = result;
    });

    await vi.advanceTimersByTimeAsync(1999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(outcome).toBe("timed-out");
  });

  it("does not wait without a grace, without a reply, or after the reply is done", async () => {
    const reply = fakeReply();
    expect(await waitForCurrentReply(reply, 0)).toBe("idle");
    expect(await waitForCurrentReply(reply, -5)).toBe("idle");
    expect(await waitForCurrentReply(reply, Number.NaN)).toBe("idle");
    expect(await waitForCurrentReply(null, 5000)).toBe("idle");
    expect(reply.waits).toBe(0);

    reply.finish();
    expect(await waitForCurrentReply(reply, 5000)).toBe("idle");
    expect(reply.waits).toBe(0);
  });
});
