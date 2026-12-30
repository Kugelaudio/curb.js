import { describe, expect, it } from "vitest";
import { azure, deepgram, kugelaudio } from "../../providers.js";
import { resolveTurnTaking, turnTakingIssue } from "./turn-taking.js";

describe("resolveTurnTaking", () => {
  it("leaves the turn's end to the speech-to-text and waits 300 ms of pause, unless told otherwise", () => {
    expect(resolveTurnTaking(undefined, {})).toEqual({ endOfTurn: "auto", pauseMs: 300, earlyRequest: false, earlySpeech: false });
    expect(resolveTurnTaking({}, {})).toEqual({ endOfTurn: "auto", pauseMs: 300, earlyRequest: false, earlySpeech: false });
    expect(resolveTurnTaking({ endOfTurn: "pause" }, {})).toEqual({ endOfTurn: "pause", pauseMs: 300, earlyRequest: false, earlySpeech: false });
  });

  it("sends the request early only when the agent asks for it", () => {
    expect(resolveTurnTaking({ earlyRequest: true }, {}).earlyRequest).toBe(true);
    expect(resolveTurnTaking({ earlyRequest: true }, {}).earlySpeech).toBe(false);
    expect(resolveTurnTaking({ earlyRequest: true, earlySpeech: true }, {}).earlySpeech).toBe(true);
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
    for (const stt of [kugelaudio.stt(), deepgram.stt(), azure.stt()]) {
      for (const endOfTurn of [undefined, "auto", "pause"] as const) expect(turnTakingIssue(stt, endOfTurn)).toBeNull();
    }
    for (const stt of [kugelaudio.stt({ turnDetectionLevel: "conservative" }), kugelaudio.stt({ turnDetection: "vad" })]) {
      for (const endOfTurn of [undefined, "auto"] as const) expect(turnTakingIssue(stt, endOfTurn)).toBeNull();
    }
    expect(turnTakingIssue(kugelaudio.stt({ language: "de" }), kugelaudio.turn({ level: "conservative" }))).toBeNull();
  });

  it("keeps the resolved turn-taking's KugelTurn as the agent wrote it", () => {
    const endOfTurn = kugelaudio.turn({ level: "conservative" });
    expect(resolveTurnTaking({ endOfTurn }, {})).toEqual({ endOfTurn, pauseMs: 300, earlyRequest: false, earlySpeech: false });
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

  it("refuses speaker labels beside a pause, and takes them with a turn the service ends", () => {
    const stt = kugelaudio.stt({ speakerLabels: true });
    expect(turnTakingIssue(stt, "pause")).toContain("drop speakerLabels, or use endOfTurn");
    for (const endOfTurn of [undefined, "auto", kugelaudio.turn()] as const) expect(turnTakingIssue(stt, endOfTurn)).toBeNull();
    expect(turnTakingIssue(kugelaudio.stt({ speakerLabels: false }), "pause")).toBeNull();
  });

  it("refuses a Kugel turn setting beside a pause, which would do nothing, naming the one to drop", () => {
    expect(turnTakingIssue(kugelaudio.stt({ turnDetection: "kugelturn" }), "pause")).toBe(
      'defineAgent({ turnTaking: { endOfTurn: "pause" } }) ends the caller\'s turn in Curb, so kugelaudio.stt({ turnDetection }) ' +
        'would do nothing; drop it, or use endOfTurn "auto" to let the service decide.',
    );
    expect(turnTakingIssue(kugelaudio.stt({ turnDetection: "vad" }), "pause")).toContain("kugelaudio.stt({ turnDetection })");
    expect(turnTakingIssue(kugelaudio.stt({ turnDetectionLevel: "responsive" }), "pause")).toContain(
      "kugelaudio.stt({ turnDetectionLevel }) would do nothing",
    );
  });
});
