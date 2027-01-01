import { afterEach, describe, expect, it, vi } from "vitest";
import { createSilenceFollowup, silenceFollowupDelayMs, skipFollowupDelayMs } from "./silence-followup.js";

function followup(
  reply: () => void,
  handedOff = false,
  onError: (error: unknown) => void = () => {},
  callerAway = false,
) {
  return createSilenceFollowup({ delayMs: 6000, handedOff: () => handedOff, callerAway: () => callerAway, reply, onError });
}

describe("createSilenceFollowup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks in once the caller stayed quiet", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    followup(reply).arm();
    vi.advanceTimersByTime(5999);
    expect(reply).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reply).toHaveBeenCalledOnce();
  });

  it("arming again starts the wait over", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    const silence = followup(reply);
    silence.arm();
    vi.advanceTimersByTime(4000);
    silence.arm();
    vi.advanceTimersByTime(4000);
    expect(reply).not.toHaveBeenCalled();
  });

  it("stays quiet while nobody is on the line", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    followup(reply, false, () => {}, true).arm();
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
  });

  it("stays quiet during a handoff", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    followup(reply, true).arm();
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
  });

  // A caller left mid-call; the SDK closed the session, this timer fired 6 s later, and its
  // throw ended the process with every other call in it (runner_failure, 2026-10-26).
  it("a session that closed while it waited gets no reply", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    const silence = followup(reply);
    silence.arm();
    silence.stop();
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
  });

  it("a turn ending after the session closed cannot arm it again", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    const silence = followup(reply);
    silence.stop();
    silence.arm();
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
  });

  it("a reply that throws stays inside the timer, where it would end every call in the process", () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const failure = new Error("AgentSession is not running");
    const silence = followup(
      () => {
        throw failure;
      },
      false,
      onError,
    );
    silence.arm();
    expect(() => vi.advanceTimersByTime(6000)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it("does not check in over a caller who is speaking when the wait ends", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    let speaking = true;
    const silence = createSilenceFollowup({
      delayMs: 6000,
      handedOff: () => false,
      callerAway: () => false,
      callerSpeaking: () => speaking,
      reply,
      onError: () => {},
    });
    silence.arm();
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
    speaking = false;
    vi.advanceTimersByTime(6000);
    expect(reply).not.toHaveBeenCalled();
    silence.arm();
    vi.advanceTimersByTime(6000);
    expect(reply).toHaveBeenCalledOnce();
  });
});

describe("an arm with its own delay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses that delay instead of the call's", () => {
    vi.useFakeTimers();
    const reply = vi.fn();
    followup(reply).arm(2500);
    vi.advanceTimersByTime(2500);
    expect(reply).toHaveBeenCalledOnce();
  });
});

describe("silenceFollowupDelayMs", () => {
  it("reads VOICE_SILENCE_FOLLOWUP_MS, 6 s when unset", () => {
    expect(silenceFollowupDelayMs({})).toBe(6000);
    expect(silenceFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "2500" })).toBe(2500);
  });
});

describe("skipFollowupDelayMs", () => {
  it("checks in after 2.5 s on a skipped turn, so a request skipped by mistake is picked up", () => {
    expect(skipFollowupDelayMs({}, false)).toBe(2500);
  });

  it("waits 15 s for a caller who asked for time", () => {
    expect(skipFollowupDelayMs({}, true)).toBe(15000);
  });

  it("keeps VOICE_SILENCE_FOLLOWUP_MS, and 0 turns both off", () => {
    expect(skipFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "4000" }, false)).toBe(4000);
    expect(skipFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "20000" }, true)).toBe(20000);
    expect(skipFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "0" }, true)).toBe(0);
  });

  it("still delivers an owed answer with VOICE_SILENCE_FOLLOWUP_MS=0", () => {
    expect(skipFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "0" }, false, true)).toBe(2500);
    expect(skipFollowupDelayMs({ VOICE_SILENCE_FOLLOWUP_MS: "0" }, true, true)).toBe(15000);
    expect(skipFollowupDelayMs({}, false, true)).toBe(2500);
  });
});
