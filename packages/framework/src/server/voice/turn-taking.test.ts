import { describe, expect, it } from "vitest";
import { azure, deepgram, kugelaudio } from "../../providers.js";
import { resolveTurnTaking, turnTakingIssue } from "./turn-taking.js";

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

describe("turnTakingIssue", () => {
  it("has nothing to say about a turn's end every speech-to-text can run", () => {
    for (const stt of [kugelaudio.stt(), deepgram.stt(), kugelaudio.stt({ turnDetectionLevel: "conservative" })]) {
      for (const endOfTurn of [undefined, "auto", "pause"] as const) expect(turnTakingIssue(stt, endOfTurn)).toBeNull();
    }
    expect(turnTakingIssue(kugelaudio.stt({ language: "de" }), kugelaudio.turn({ level: "conservative" }))).toBeNull();
  });

  it("keeps the resolved turn-taking's KugelTurn as the agent wrote it", () => {
    const endOfTurn = kugelaudio.turn({ level: "conservative" });
    expect(resolveTurnTaking({ endOfTurn }, {})).toEqual({ endOfTurn, pauseMs: 300 });
  });

  it("says KugelTurn needs Kugel's speech-to-text, and names the way to a pause with the other one", () => {
    for (const [stt, name] of [[deepgram.stt(), "deepgram"], [azure.stt(), "azure"]] as const) {
      const issue = turnTakingIssue(stt, kugelaudio.turn());
      expect(issue).toContain("needs kugelaudio.stt()");
      expect(issue).toContain(`cannot decide for ${name}.stt()`);
      expect(issue).toContain(`Use endOfTurn: "pause" to end turns on a pause with ${name}.stt()`);
    }
  });

  it("refuses KugelTurn set in two places, naming the one to drop", () => {
    expect(turnTakingIssue(kugelaudio.stt({ turnDetectionLevel: "responsive" }), kugelaudio.turn())).toContain(
      "kugelaudio.stt({ turnDetectionLevel }) would set it a second time; drop it from kugelaudio.stt()",
    );
    expect(turnTakingIssue(kugelaudio.stt({ turnDetection: "vad" }), kugelaudio.turn({ level: "conservative" }))).toContain(
      "kugelaudio.stt({ turnDetection }) would set it a second time",
    );
  });
});
