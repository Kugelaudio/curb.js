import { describe, expect, it } from "vitest";
import type { AgentRunResponse } from "../../llm/types.js";
import { CONSULT_DECISION_TOOL, consultDecisionRequest, readConsultDecision } from "./consult-decision.js";

const answer = (input: Record<string, unknown>): AgentRunResponse => ({
  text: "",
  toolCalls: [{ id: "c-1", name: CONSULT_DECISION_TOOL, input }],
});

describe("the reading of a reply in a warm transfer's consultation", () => {
  it("asks the model what kind of reply it is before what it means", () => {
    const request = consultDecisionRequest([{ speaker: "agent", text: "Can you take the call now?" }]);
    const schema = request.tools[0]!.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    // First what the reply is, then what it means: the order the model fills them in.
    expect(Object.keys(schema.properties).slice(0, 2)).toEqual(["reply", "decision"]);
    expect(schema.properties.reply!.enum).toEqual(["answer", "greeting", "question", "other"]);
    expect(schema.required).toContain("reply");
    // A greeting is no agreement, also when it begins with a word like yes; a plain yes stays one.
    expect(request.systemPrompt).toContain("has not agreed to anything");
    expect(request.systemPrompt).toContain("also when it begins with a word like yes");
    expect(request.systemPrompt).toContain("A plain yes to your question is a yes");
  });

  it("takes a yes only for a reply that answers the question", () => {
    const say = "I am putting the caller through now.";
    const ask = "Can you take the call now?";
    expect(readConsultDecision(answer({ reply: "answer", decision: "yes", say, ask }))).toEqual({
      decision: "yes",
      say,
      ask,
      reply: "answer",
    });
    // The model called a greeting a yes: it is unclear, and what is said next is the question
    // again, never that the caller is put through.
    // What the model said stays on the reading, so the call's record can show both.
    expect(readConsultDecision(answer({ reply: "greeting", decision: "yes", say, ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      reply: "greeting",
      modelDecision: "yes",
    });
    expect(readConsultDecision(answer({ reply: "question", decision: "yes", say, ask }))).toMatchObject({
      decision: "unclear",
      reply: "question",
      modelDecision: "yes",
    });
    expect(readConsultDecision(answer({ reply: "other", decision: "yes", say: say, ask: "" }))).toEqual({
      decision: "unclear",
      reply: "other",
      modelDecision: "yes",
    });
  });

  it("leaves every other decision as the model gave it, whatever kind it names", () => {
    expect(readConsultDecision(answer({ reply: "greeting", decision: "no", say: "Goodbye.", ask: "" }))).toEqual({
      decision: "no",
      say: "Goodbye.",
      reply: "greeting",
    });
    expect(readConsultDecision(answer({ reply: "other", decision: "voicemail", say: "", ask: "" }))).toEqual({
      decision: "voicemail",
      reply: "other",
    });
    // A no needs no kind: it puts nobody through.
    expect(readConsultDecision(answer({ decision: "no", say: "Goodbye." }))).toEqual({ decision: "no", say: "Goodbye." });
  });

  it("takes no yes from a model that does not say the reply is an answer", () => {
    const say = "I am putting the caller through now.";
    const ask = "Can you take the call now?";
    // No kind at all: nothing says the person answered the question, so the agent asks again.
    expect(readConsultDecision(answer({ decision: "yes", say, ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      modelDecision: "yes",
    });
    // A kind the tool does not know is no kind.
    expect(readConsultDecision(answer({ reply: "agreement", decision: "yes", say, ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      modelDecision: "yes",
    });
    expect(readConsultDecision(answer({ reply: 1, decision: "yes", say }))).toEqual({ decision: "unclear", modelDecision: "yes" });
  });
});
