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
  it("sends once the caller pauses after a whole sentence", () => {
    const t = setup();
    t.hear(INTERIM, "Book me in.");
    expect(t.send).not.toHaveBeenCalled();
    t.early.paused();
    expect(t.send.mock.calls).toEqual([["Book me in."]]);
  });

  it("waits out a pause in the middle of a sentence, and sends when its end arrives", () => {
    const t = setup();
    t.hear(INTERIM, "Book me in on");
    t.early.paused();
    expect(t.send).not.toHaveBeenCalled();
    t.hear(INTERIM, "Book me in on Friday?");
    t.hear(INTERIM, "Book me in on Friday?");
    expect(t.send.mock.calls).toEqual([["Book me in on Friday?"]]);
  });

  it("drops the request when the caller goes on, and asks again with all the turn's words", () => {
    const t = setup();
    t.hear(INTERIM, "Book me in.");
    t.early.paused();
    t.hear(FINAL, "Book me in.");
    expect(t.drop).not.toHaveBeenCalled();
    t.early.speaking();
    expect(t.drop).toHaveBeenCalledTimes(1);
    t.hear(INTERIM, "On Friday.");
    expect(t.send).toHaveBeenCalledTimes(1);
    t.early.paused();
    expect(t.send).toHaveBeenLastCalledWith("Book me in. On Friday.");
  });

  it("drops the request when the words change during the pause", () => {
    const t = setup();
    t.hear(INTERIM, "Five.");
    t.early.paused();
    t.hear(INTERIM, "Five people and");
    expect(t.drop).toHaveBeenCalledTimes(1);
    t.hear(INTERIM, "Five people and a cake.");
    expect(t.send).toHaveBeenLastCalledWith("Five people and a cake.");
    t.hear(INTERIM, "Five people and two cakes.");
    expect(t.send).toHaveBeenLastCalledWith("Five people and two cakes.");
  });

  it("starts over once a turn took the words, and drops on close", () => {
    const t = setup();
    t.hear(FINAL, "Hello.");
    t.early.turnStarted();
    t.hear(INTERIM, "And Monday.");
    t.early.paused();
    expect(t.send.mock.calls).toEqual([["And Monday."]]);
    t.early.close();
    expect(t.drop).toHaveBeenCalledTimes(1);
  });
});
