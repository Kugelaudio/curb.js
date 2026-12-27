import { stt } from "@livekit/agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEarlyRequest, EARLY_REQUEST_SETTLE_MS } from "./early-request.js";

const { FINAL_TRANSCRIPT: FINAL, INTERIM_TRANSCRIPT: INTERIM } = stt.SpeechEventType;

function setup() {
  const send = vi.fn();
  const drop = vi.fn();
  const early = createEarlyRequest({ send, drop });
  const hear = (type: stt.SpeechEventType, text: string) =>
    early.heard({ type, alternatives: [{ text, language: "en", startTime: 0, endTime: 0, confidence: 1 }] } as unknown as stt.SpeechEvent);
  return { early, send, drop, hear };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createEarlyRequest", () => {
  it("sends once the heard words stand still, and not while they grow", () => {
    const t = setup();
    t.hear(INTERIM, "book me");
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS - 1);
    t.hear(INTERIM, "book me in");
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS - 1);
    expect(t.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(t.send.mock.calls).toEqual([["book me in"]]);
  });

  it("keeps the request for the same words and drops it when the caller goes on", () => {
    const t = setup();
    t.hear(INTERIM, "book me in");
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS);
    t.drop.mockClear();
    t.hear(FINAL, "Book me in.");
    expect(t.drop).not.toHaveBeenCalled();
    t.hear(INTERIM, "on Friday");
    expect(t.drop).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS);
    expect(t.send).toHaveBeenLastCalledWith("Book me in. on Friday");
  });

  it("starts over once a turn took the words, and sends nothing after close", () => {
    const t = setup();
    t.hear(FINAL, "Hello.");
    t.early.turnStarted();
    t.hear(INTERIM, "and Monday");
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS);
    expect(t.send.mock.calls).toEqual([["and Monday"]]);
    t.hear(INTERIM, "and Monday please");
    t.early.close();
    vi.advanceTimersByTime(EARLY_REQUEST_SETTLE_MS);
    expect(t.send).toHaveBeenCalledTimes(1);
  });
});
