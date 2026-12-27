import { stt } from "@livekit/agents";
import { describe, expect, it, vi } from "vitest";
import { createEarlyRequest } from "./early-request.js";

const { FINAL_TRANSCRIPT: FINAL, INTERIM_TRANSCRIPT: INTERIM } = stt.SpeechEventType;

function setup() {
  const send = vi.fn();
  const drop = vi.fn();
  const early = createEarlyRequest({ send, drop });
  const hear = (type: stt.SpeechEventType, text: string) =>
    early.heard({ type, alternatives: [{ text, language: "en", startTime: 0, endTime: 0, confidence: 1 }] } as unknown as stt.SpeechEvent);
  return { early, send, drop, hear };
}

describe("createEarlyRequest", () => {
  it("sends on a turn's first final, not on the words still being heard", () => {
    const t = setup();
    t.hear(INTERIM, "book me");
    expect(t.send).not.toHaveBeenCalled();
    t.early.firstFinal("book me in");
    expect(t.send.mock.calls).toEqual([["book me in"]]);
  });

  it("drops the request when the caller goes on, and asks again with all the turn's words", () => {
    const t = setup();
    t.early.firstFinal("book me in");
    t.hear(FINAL, "Book me in.");
    expect(t.drop).not.toHaveBeenCalled();
    t.hear(INTERIM, "on");
    expect(t.drop).toHaveBeenCalledTimes(1);
    t.early.firstFinal("on Friday");
    expect(t.send).toHaveBeenLastCalledWith("Book me in. on Friday");
  });

  it("starts over once a turn took the words, and drops on close", () => {
    const t = setup();
    t.hear(FINAL, "Hello.");
    t.early.turnStarted();
    t.early.firstFinal("and Monday");
    expect(t.send.mock.calls).toEqual([["and Monday"]]);
    t.early.close();
    expect(t.drop).toHaveBeenCalledTimes(1);
  });
});
