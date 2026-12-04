import { describe, expect, it } from "vitest";
import type { AgentRunResponse } from "../../llm/types.js";
import { CONSULT_DECISION_TOOL, consultDecisionRequest, readConsultDecision } from "./consult-decision.js";

/** The model's call as it came. */
const raw = (input: Record<string, unknown>): AgentRunResponse => ({
  text: "",
  toolCalls: [{ id: "c-1", name: CONSULT_DECISION_TOOL, input }],
});

/** The model's call for a reply with no greeting in it, unless `input` says otherwise. */
const answer = (input: Record<string, unknown>): AgentRunResponse => raw({ greets: false, ...input });

describe("the reading of a reply in a warm transfer's consultation", () => {
  it("asks the model what kind of reply it is before what it means", () => {
    const request = consultDecisionRequest([{ speaker: "agent", text: "Can you take the call now?" }]);
    const schema = request.tools[0]!.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    // First whether the words greet, then what kind of reply it is, then what it means: the order
    // the model fills them in.
    expect(Object.keys(schema.properties).slice(0, 3)).toEqual(["greets", "reply", "decision"]);
    expect(schema.properties.greets).toMatchObject({ type: "boolean" });
    expect(schema.properties.reply!.enum).toEqual(["answer", "greeting", "question", "other"]);
    expect(schema.required).toEqual(expect.arrayContaining(["greets", "reply"]));
    // A greeting is no agreement, also when it begins with a word like yes; a plain yes stays one.
    expect(request.systemPrompt).toContain("has not agreed to anything");
    expect(request.systemPrompt).toContain("also when it begins with a word like yes");
    expect(request.systemPrompt).toContain("A plain yes to your question is a yes");
    // A yes beside a greeting is how a phone is picked up, not an agreement.
    expect(request.systemPrompt).toContain("A yes beside a greeting is not an agreement");
  });

  it("takes a yes only for a reply that answers the question", () => {
    const say = "I am putting the caller through now.";
    const ask = "Can you take the call now?";
    expect(readConsultDecision(answer({ reply: "answer", decision: "yes", say, ask }))).toEqual({
      greets: false,
      decision: "yes",
      say,
      ask,
      reply: "answer",
    });
    // The model called a greeting a yes: it is unclear, and what is said next is the question
    // again, never that the caller is put through.
    // What the model said stays on the reading, so the call's record can show both.
    expect(readConsultDecision(answer({ reply: "greeting", decision: "yes", say, ask }))).toEqual({
      greets: false,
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
      greets: false,
      decision: "unclear",
      reply: "other",
      modelDecision: "yes",
    });
  });

  it("leaves every other decision as the model gave it, whatever kind it names", () => {
    expect(readConsultDecision(answer({ reply: "greeting", decision: "no", say: "Goodbye.", ask: "" }))).toEqual({
      greets: false,
      decision: "no",
      say: "Goodbye.",
      reply: "greeting",
    });
    expect(readConsultDecision(answer({ reply: "other", decision: "voicemail", say: "", ask: "" }))).toEqual({
      greets: false,
      decision: "voicemail",
      reply: "other",
    });
    // A no needs no kind: it puts nobody through.
    expect(readConsultDecision(answer({ decision: "no", say: "Goodbye." }))).toEqual({ greets: false, decision: "no", say: "Goodbye." });
  });

  it("takes no yes from a model that does not say the reply is an answer", () => {
    const say = "I am putting the caller through now.";
    const ask = "Can you take the call now?";
    // No kind at all: nothing says the person answered the question, so the agent asks again.
    expect(readConsultDecision(answer({ decision: "yes", say, ask }))).toEqual({
      greets: false,
      decision: "unclear",
      say: ask,
      ask,
      modelDecision: "yes",
    });
    // A kind the tool does not know is no kind.
    expect(readConsultDecision(answer({ reply: "agreement", decision: "yes", say, ask }))).toEqual({
      greets: false,
      decision: "unclear",
      say: ask,
      ask,
      modelDecision: "yes",
    });
    expect(readConsultDecision(answer({ reply: 1, decision: "yes", say }))).toEqual({ greets: false, decision: "unclear", modelDecision: "yes" });
  });

  it("takes no yes from a reply that greets, whatever kind the model calls it", () => {
    const say = "Ich stelle Sie jetzt durch.";
    const ask = "Können Sie das Gespräch jetzt übernehmen?";
    // "Ja, hallo." after the whole question: the model called it an answer and a yes on a real
    // call. It greets, so the agent asks again; the record keeps what the model said.
    expect(readConsultDecision(raw({ greets: true, reply: "answer", decision: "yes", say, ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      reply: "answer",
      greets: true,
      modelDecision: "yes",
    });
    // "Ja.": a plain yes to the question, with no greeting, stays a yes.
    expect(readConsultDecision(raw({ greets: false, reply: "answer", decision: "yes", say, ask }))).toEqual({
      decision: "yes",
      say,
      ask,
      reply: "answer",
      greets: false,
    });
    // A no beside a greeting is a no: it puts nobody through.
    expect(readConsultDecision(raw({ greets: true, reply: "answer", decision: "no", say: "Auf Wiederhören." }))).toEqual({
      decision: "no",
      say: "Auf Wiederhören.",
      reply: "answer",
      greets: true,
    });
  });

  it("tells the model that a yes is no goodbye: the person stays on the line", () => {
    const request = consultDecisionRequest([{ speaker: "agent", text: "Can you take the call now?" }]);
    expect(request.systemPrompt).toContain(
      "- yes: that you are putting the caller through now. Do not say goodbye: they stay on the line and talk to the caller next.",
    );
  });

  it("carries the goodbye for a consultation that ends without an answer", () => {
    const request = consultDecisionRequest([{ speaker: "agent", text: "Can you take the call now?" }]);
    const schema = request.tools[0]!.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties.bye).toMatchObject({ type: "string" });
    expect(schema.required).toContain("bye");
    expect(request.systemPrompt).toContain("bye:");
    const ask = "Can you take the call now?";
    const bye = "Thank you, goodbye.";
    // Beside an unclear reply, and beside a yes that was not taken.
    expect(readConsultDecision(answer({ reply: "question", decision: "unclear", say: ask, ask, bye }))).toMatchObject({ decision: "unclear", bye });
    expect(readConsultDecision(raw({ greets: true, reply: "answer", decision: "yes", say: "Putting them through.", ask, bye }))).toMatchObject({
      decision: "unclear",
      say: ask,
      bye,
      modelDecision: "yes",
    });
    expect(readConsultDecision(answer({ reply: "other", decision: "unclear", say: ask, ask, bye: "  " }))).not.toHaveProperty("bye");
  });

  it("takes no yes from a model that does not say whether the reply greets", () => {
    const ask = "Can you take the call now?";
    // Nothing says the reply is free of a greeting, so nothing says it is an agreement.
    expect(readConsultDecision(raw({ reply: "answer", decision: "yes", say: "Putting them through.", ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      reply: "answer",
      modelDecision: "yes",
    });
    // Only true and false are an answer to it.
    expect(readConsultDecision(raw({ greets: "no", reply: "answer", decision: "yes", say: "", ask }))).toEqual({
      decision: "unclear",
      say: ask,
      ask,
      reply: "answer",
      modelDecision: "yes",
    });
  });
});
