import { afterEach, describe, expect, it, vi } from "vitest";
import {
  alreadyDone,
  callKey,
  confirmedCall,
  checkAnswer,
  guardVerdict,
  quickVerdict,
  confirmationRequest,
  isConfirmationRequest,
  readVerdict,
  withConfirmNote,
} from "./confirmation.js";
import { serializeLlmInput } from "./serialize-input.js";
import type { AgentRunRequest, AgentRunResponse } from "./types.js";

const READ_BACK = "lisa@example.com, Tuesday 15:00: is that right?";
const never = () => new Promise<AgentRunResponse>(() => {});

afterEach(() => {
  vi.useRealTimers();
});

describe("confirmation check", () => {
  it("sends the read-back and the caller's words only: no tools, no transcript", () => {
    const request = confirmationRequest(READ_BACK, "Ja, genau.");
    expect(isConfirmationRequest(request)).toBe(true);

    const input = serializeLlmInput(request);
    expect(input.tools).toEqual({});
    expect(input.messages).toEqual([
      {
        role: "user",
        content: `<current_context skill="confirmation">\nquestion: ${READ_BACK}\nanswer: Ja, genau.\n</current_context>`,
      },
    ]);
    expect(input.system).toContain("Reply with exactly one word");
  });

  it("is told apart from the agent's own requests", () => {
    const agentRequest: AgentRunRequest = {
      systemPrompt: "You book appointments.",
      skillTitle: "confirmation",
      stateSnapshot: [],
      tools: [],
      messages: [],
    };
    expect(isConfirmationRequest(agentRequest)).toBe(false);
  });

  it.each([
    ["yes", "yes"],
    ["Yes.", "yes"],
    ["**YES**", "yes"],
    ["no", "no"],
    ["No, they changed the date.", "no"],
    ["unclear", "unclear"],
    ["", "unclear"],
    ["ja", "unclear"],
    ["nope", "unclear"],
    ["yesterday", "unclear"],
    ["The caller agrees.", "unclear"],
  ])("reads %j as %s", (reply, verdict) => {
    expect(readVerdict(reply)).toBe(verdict);
  });

  it("asks the given client, passing it a signal", async () => {
    const llm = vi.fn(async (_request: AgentRunRequest) => ({ text: "yes", toolCalls: [] }));
    const request = confirmationRequest(READ_BACK, "Yes please.");

    await expect(checkAnswer(llm, request, new AbortController().signal, 1_000)).resolves.toEqual({
      verdict: "yes",
    });
    expect(llm).toHaveBeenCalledWith({ ...request, signal: expect.any(AbortSignal) });
  });

  it("a check that fails counts as unclear and says why", async () => {
    const error = new Error("provider down");
    const result = await checkAnswer(
      async () => {
        throw error;
      },
      confirmationRequest(READ_BACK, "yes"),
      new AbortController().signal,
      1_000,
    );
    expect(result).toEqual({ verdict: "unclear", failed: { error } });
  });

  it("a check that does not answer in time counts as unclear", async () => {
    vi.useFakeTimers();
    const pending = checkAnswer(never, confirmationRequest(READ_BACK, "yes"), new AbortController().signal, 50);
    await vi.advanceTimersByTimeAsync(50);

    const result = await pending;
    expect(result.verdict).toBe("unclear");
    expect(String(result.failed?.error)).toContain("did not answer within 50 ms");
  });

  it("a cancelled turn stays cancelled instead of counting as unclear", async () => {
    const turn = new AbortController();
    const pending = checkAnswer(never, confirmationRequest(READ_BACK, "yes"), turn.signal, 10_000);
    turn.abort(new Error("the caller talked over the agent"));

    await expect(pending).rejects.toThrow("the caller talked over the agent");
  });

  it("tells the model what calling a confirm tool does", () => {
    const tool = withConfirmNote({
      id: "node-1",
      name: "book_meeting",
      description: "Book the chosen slot.",
      inputSchema: { type: "object", properties: {} },
      scope: "page",
    });
    expect(tool.description.startsWith("Book the chosen slot. Calling this tool does not run it yet")).toBe(true);
    expect(tool.description).toContain("without asking for that confirmation yourself");
  });
});

describe("confirmedCall", () => {
  const runtime = { toolDefinition: () => ({ name: "create_claim" }) } as never;
  const pending = (toolCallId: string) =>
    ({ toolName: "create_claim", input: {}, readBack: "Ok?", toolCallId, heldAt: 0 }) as never;

  // Mistral refuses any other id, and by then the tool has already run.
  it("makes an id of nine letters and digits, which every provider accepts", () => {
    for (const held of ["kDO26", "call_abc-123", "toolu_01ABCdefGHIjklMNOpqrSTUvw", "a:b/c"]) {
      expect(confirmedCall(runtime, pending(held), "ja").id).toMatch(/^[a-zA-Z0-9]{9}$/);
    }
  });

  it("derives it from the held call, so it is the same in every process and differs between calls", () => {
    expect(confirmedCall(runtime, pending("c1"), "ja").id).toBe(confirmedCall(runtime, pending("c1"), "yes").id);
    expect(confirmedCall(runtime, pending("c1"), "ja").id).not.toBe(confirmedCall(runtime, pending("c2"), "ja").id);
    expect(confirmedCall(runtime, pending("c1"), "ja").id).not.toBe("c1");
  });
});

describe("answers read without the check", () => {
  it("takes a plain yes or no in the caller's words", () => {
    for (const answer of ["Yes.", "Ja", "ja, genau", "Yes please!", "Sure, sounds good.", "Passt.", "Ja, kein Problem.", "Oui", "Sí, claro"]) {
      expect(quickVerdict(answer), answer).toBe("yes");
    }
    for (const answer of ["No.", "Nein", "nein danke", "No, thanks."]) expect(quickVerdict(answer), answer).toBe("no");
  });

  it("never takes a yes that holds back or changes something", () => {
    for (const answer of ["ja, Moment", "Yes, but make it Monday.", "Actually, make it Monday.", "Ja, aber lieber Montag", "Yes, wait.", "Hmm, ja.", "Eigentlich nicht"]) {
      expect(quickVerdict(answer), answer).not.toBe("yes");
    }
  });

  it("leaves anything else to the check, and counts silence as unclear", () => {
    expect(quickVerdict("Dienstag um drei klingt gut")).toBeNull();
    expect(quickVerdict("Make it Monday at ten instead.")).toBeNull();
    expect(quickVerdict("  ")).toBe("unclear");
  });

  it("turns the check's yes on a held-back answer into unclear", () => {
    expect(guardVerdict("Ja, Moment, ich schaue kurz.", "yes")).toBe("unclear");
    expect(guardVerdict("Yes, but on Monday.", "yes")).toBe("unclear");
    expect(guardVerdict("Dienstag um drei passt", "yes")).toBe("yes");
    expect(guardVerdict("ja, Moment", "no")).toBe("no");
  });
});

describe("a confirmed call made again", () => {
  it("is the same call whatever the order of its fields", () => {
    expect(callKey("book", { a: 1, b: { d: 2, c: 3 } })).toBe(callKey("book", { b: { c: 3, d: 2 }, a: 1 }));
    expect(callKey("book", { a: 1 })).not.toBe(callKey("book", { a: 2 }));
    expect(callKey("book", { a: 1 })).not.toBe(callKey("cancel", { a: 1 }));
  });

  it("is refused with what the first run answered", () => {
    expect(alreadyDone("book", "Booked Monday.")).toContain('already ran with exactly this input after the caller\'s yes ("Booked Monday.")');
  });
});
