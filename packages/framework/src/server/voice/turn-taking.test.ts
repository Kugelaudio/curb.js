import { describe, expect, it } from "vitest";
import { resolveTurnTaking } from "./turn-taking.js";

describe("resolveTurnTaking", () => {
  it("leaves the turn's end to the speech-to-text and waits 300 ms of pause, unless told otherwise", () => {
    expect(resolveTurnTaking(undefined, {})).toEqual({ endOfTurn: "auto", pauseMs: 300 });
    expect(resolveTurnTaking({}, {})).toEqual({ endOfTurn: "auto", pauseMs: 300 });
    expect(resolveTurnTaking({ endOfTurn: "pause" }, {})).toEqual({ endOfTurn: "pause", pauseMs: 300 });
  });

  it("takes the pause from the agent first, then from VOICE_ENDPOINTING_MIN_MS", () => {
    const env = { VOICE_ENDPOINTING_MIN_MS: "800" };
    expect(resolveTurnTaking(undefined, env).pauseMs).toBe(800);
    expect(resolveTurnTaking({ endOfTurn: "pause" }, env).pauseMs).toBe(800);
    expect(resolveTurnTaking({ pauseMs: 450 }, env).pauseMs).toBe(450);
    expect(resolveTurnTaking({ pauseMs: 0 }, env).pauseMs).toBe(0);
  });
});
