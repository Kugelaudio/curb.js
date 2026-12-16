import { describe, expect, it } from "vitest";
import { AUTHORING_DIAGNOSTIC_CODES } from "./authoring.js";
import { deepgram, kugelaudio, openai } from "./providers.js";
import { diagnoseTurnTaking } from "./turn-taking-diagnostics.js";
import type { SemanticNode } from "./types.js";

const node = (type: string, props: Record<string, unknown>, children: SemanticNode[] = []) =>
  ({ type, props, children }) as unknown as SemanticNode;
const tree = (agent: Record<string, unknown>, skill: Record<string, unknown>) =>
  node("agent-site", agent, [node("agent-skill", { to: "/a", ...skill })]);
const diagnose = (agent: Record<string, unknown>, skill: Record<string, unknown>, endOfTurn: Parameters<typeof diagnoseTurnTaking>[0]["endOfTurn"]) =>
  diagnoseTurnTaking({ agentId: "a", tree: tree(agent, skill), skillPaths: ["/a"], agentSource: "src/agent/agent.tsx", endOfTurn });

describe("turnTaking diagnostics", () => {
  it("refuses a skill's stt that cannot run with the agent's endOfTurn, before a call opens the skill", () => {
    const pause = diagnose({}, { stt: kugelaudio.stt({ turnDetection: "vad" }) }, "pause");
    expect(pause).toEqual([
      expect.objectContaining({
        code: AUTHORING_DIAGNOSTIC_CODES.turnTakingConflict,
        severity: "error",
        location: expect.objectContaining({ skillPath: "/a" }),
      }),
    ]);
    expect(pause[0]?.message).toContain('While skill "/a" is active');
    expect(pause[0]?.message).toContain("kugelaudio.stt({ turnDetection }) would do nothing");

    const turn = diagnose({}, { stt: deepgram.stt() }, kugelaudio.turn());
    expect(turn).toHaveLength(1);
    expect(turn[0]?.message).toContain("cannot decide for deepgram.stt()");
  });

  it("refuses the agent's own stt once, not again for each skill that listens the same way", () => {
    const found = diagnose({ stt: kugelaudio.stt({ turnDetectionLevel: "responsive" }) }, {}, "pause");
    expect(found).toHaveLength(1);
    expect(found[0]?.location).toMatchObject({ component: "Agent" });
  });

  it("stays quiet when every stt agrees, with endOfTurn auto, and with s2s", () => {
    expect(diagnose({}, { stt: kugelaudio.stt({ turnDetection: "vad" }) }, "auto")).toEqual([]);
    expect(diagnose({}, { stt: kugelaudio.stt({ turnDetection: "vad" }) }, undefined)).toEqual([]);
    expect(diagnose({}, { stt: deepgram.stt() }, "pause")).toEqual([]);
    expect(diagnose({}, { stt: kugelaudio.stt({ language: "de" }) }, kugelaudio.turn())).toEqual([]);
    expect(diagnose({ s2s: openai.live() }, { stt: deepgram.stt() }, kugelaudio.turn())).toEqual([]);
  });
});
