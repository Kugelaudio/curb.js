import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentLlmClient, type AgentLlmStreamStep, type AgentTurnOptions } from "./agent-session.js";
import { Agent, AgentSiteRuntime, Tool, z } from "./index.js";
import type { AgentRunResponse, AgentTurnStreamEvent } from "./llm/types.js";
import { SKIP_TURN_TOOL_NAME } from "./types.js";

const LOOKUP: AgentRunResponse = { text: "", toolCalls: [{ name: "check_room", input: { day: "Saturday" } }] };
const SKIP: AgentRunResponse = { text: "", toolCalls: [{ name: SKIP_TURN_TOOL_NAME, input: { asked_to_wait: true } }] };
const ANSWER: AgentRunResponse = { text: "The room is free.", toolCalls: [] };

afterEach(() => {
  vi.restoreAllMocks();
});

/** A session whose lookup runs until `finish`, answering with one scripted response per step. */
function setup(responses: AgentRunResponse[]) {
  let finish!: () => void;
  const running = new Promise<void>((resolve) => (finish = resolve));
  const lookup = vi.fn(async () => {
    await running;
    return { ok: true, message: "Free." };
  });
  const runtime = new AgentSiteRuntime(
    <Agent>
      <Tool name="check_room" description="Check the room." schema={z.object({ day: z.string() })} onSubmit={lookup} />
    </Agent>,
  );
  let step = 0;
  const llm = vi.fn<AgentLlmClient>(async () => responses[step++] ?? { text: "", toolCalls: [] });
  const session = new AgentSession(runtime, llm);
  return { session, llm, lookup, finish };
}

async function drain(stream: AsyncGenerator<AgentTurnStreamEvent>) {
  const events: AgentTurnStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const say = (session: AgentSession, text: string, options: AgentTurnOptions = {}) =>
  drain(session.runTurnStream(text, { spoken: true, ...options }));

/** The caller speaks over a running lookup: the turn is cut, the lookup finishes anyway. */
async function cutDuringLookup({ session, lookup, finish }: ReturnType<typeof setup>) {
  const cancel = new AbortController();
  const cut = say(session, "Is the room free on Saturday?", { signal: cancel.signal });
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
  cancel.abort();
  finish();
  await cut;
}

/** What the model was told about each tool call. */
const results = (session: AgentSession) =>
  session.messages.flatMap((message) => (message.role === "tool" ? [message.result.message] : []));

/** The lookup is done and the caller speaks over the answer while the model still writes it. */
async function cutDuringAnswer(before = "") {
  let step = 0;
  const runtime = new AgentSiteRuntime(
    <Agent>
      <Tool name="check_room" description="Check the room." schema={z.object({ day: z.string() })} onSubmit={() => ({ ok: true })} />
    </Agent>,
  );
  const script = [LOOKUP, ANSWER, SKIP, SKIP];
  const llm = vi.fn<AgentLlmClient>(async () => script[step++] ?? { text: "", toolCalls: [] });
  const streamLlm: AgentLlmStreamStep = async function* (request) {
    const response = await llm(request);
    const text = step === 1 && before ? `${before} And` : step === 2 ? "The room is free. And" : response.text;
    if (text) yield { delta: text, text };
    for (const call of response.toolCalls) yield { type: "tool-input-start", toolName: call.name };
    if (step === 2) await new Promise((_, reject) => request.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    return response;
  };
  const session = new AgentSession(runtime, llm, { streamLlm });
  const cancel = new AbortController();
  for await (const event of session.runTurnStream("Is the room free on Saturday?", { spoken: true, signal: cancel.signal })) {
    if (event.type === "delta" && event.delta.includes("free")) cancel.abort();
  }
  return { session, llm };
}

describe("an answer cut while the model was still writing it", () => {
  it("is owed until the host reports that some of it was heard", async () => {
    const { session } = await cutDuringAnswer();
    expect(session.answerOwed).toBe(true);

    session.replyUnheard();
    session.reconcileInterruptedReply("");
    expect(session.answerOwed).toBe(true);
  });

  it.each([
    ["part of it was heard", (session: AgentSession) => session.reconcileInterruptedReply("The room")],
    ["its audio went out", (session: AgentSession) => session.replyHeard()],
    ["it played to its end", (session: AgentSession) => session.replyPlayed()],
  ])("is not owed once %s", async (_name, report) => {
    const { session } = await cutDuringAnswer();

    report(session);

    expect(session.answerOwed).toBe(false);
  });

  it("takes a report that arrives while the next turn runs", async () => {
    const { session, llm } = await cutDuringAnswer();

    const next = session.runTurnStream("Okay, thanks.", { spoken: true });
    const first = next.next();
    session.reconcileInterruptedReply("The room");
    await first;
    await drain(next);

    expect(session.answerOwed).toBe(false);
    expect(llm).toHaveBeenCalledTimes(3);
  });

  it("stays owed when only what was said before the lookup was heard", async () => {
    const { session } = await cutDuringAnswer("Let me look.");

    session.replyHeard();
    session.reconcileInterruptedReply("Let me look.");
    expect(session.answerOwed).toBe(true);

    session.reconcileInterruptedReply("Let me look. The room");
    expect(session.answerOwed).toBe(false);
  });
});

describe("an answer still owed to the caller", () => {
  it("is given although the model skips the turn of a caller who only agreed to wait", async () => {
    const test = setup([LOOKUP, SKIP, ANSWER]);
    await cutDuringLookup(test);
    expect(test.session.answerOwed).toBe(true);

    const events = await say(test.session, "Okay, I will wait.");

    expect(events.filter((event) => event.type === "tool")).toMatchObject([{ ok: false }]);
    expect(test.session.messages.at(-1)).toMatchObject({ role: "assistant", content: "The room is free." });
    expect(results(test.session).at(-1)).toContain("has not heard the result of check_room");
    expect(test.session.answerOwed).toBe(false);
    expect(test.lookup).toHaveBeenCalledTimes(1);
  });

  it("is not looked up twice", async () => {
    const test = setup([LOOKUP, SKIP, LOOKUP, ANSWER]);
    await cutDuringLookup(test);

    await say(test.session, "Okay, I will wait.");

    expect(test.lookup).toHaveBeenCalledTimes(1);
    expect(results(test.session).at(-1)).toContain("already ran");
  });

  it("waits for a caller who asked for quiet, and stays owed", async () => {
    const test = setup([LOOKUP, SKIP, SKIP, SKIP, ANSWER]);
    await cutDuringLookup(test);

    await say(test.session, "Hold on, someone is at the door.");

    expect(test.llm).toHaveBeenCalledTimes(3);
    expect(test.session.answerOwed).toBe(true);
    // The check-in that follows is refused once too, and then answers.
    await say(test.session, "(The user has said nothing.)", { kind: "synthetic" });
    expect(test.session.messages.at(-1)).toMatchObject({ content: "The room is free." });
    expect(test.session.answerOwed).toBe(false);
  });

  it.each([true, false])("is dropped when the check-in stays silent too (asked_to_wait %s)", async (askedToWait) => {
    const skip = { text: "", toolCalls: [{ name: SKIP_TURN_TOOL_NAME, input: { asked_to_wait: askedToWait } }] };
    const test = setup([LOOKUP, skip, skip, skip, skip]);
    await cutDuringLookup(test);
    await say(test.session, "Never mind, I don't need it.");
    expect(test.session.answerOwed).toBe(true);

    await say(test.session, "(The user has said nothing.)", { kind: "synthetic" });

    expect(test.session.answerOwed).toBe(false);
    expect(test.llm).toHaveBeenCalledTimes(5);
  });

  it("is owed again when the reply was cut before any of it played", async () => {
    const test = setup([LOOKUP, ANSWER]);
    test.finish();
    await say(test.session, "Is the room free on Saturday?");
    expect(test.session.answerOwed).toBe(false);

    test.session.replyUnheard();

    expect(test.session.answerOwed).toBe(true);
  });

  it("is owed again when an interrupted reply reports that nothing was heard", async () => {
    const test = setup([LOOKUP, ANSWER]);
    test.finish();
    await say(test.session, "Is the room free on Saturday?");

    test.session.reconcileInterruptedReply("");

    expect(test.session.answerOwed).toBe(true);
  });

  it.each([
    ["played to its end", (session: AgentSession) => session.replyPlayed()],
    ["was heard in part", (session: AgentSession) => session.reconcileInterruptedReply("The room")],
  ])("is not owed once the reply %s", async (_name, report) => {
    const test = setup([LOOKUP, ANSWER]);
    test.finish();
    await say(test.session, "Is the room free on Saturday?");

    report(test.session);
    test.session.replyUnheard();

    expect(test.session.answerOwed).toBe(false);
  });

  it("is not owed after a turn that was not cut: skip_turn ends it at once", async () => {
    const test = setup([LOOKUP, SKIP, ANSWER]);
    test.finish();

    await say(test.session, "Is the room free on Saturday?");

    expect(test.llm).toHaveBeenCalledTimes(2);
    expect(test.session.answerOwed).toBe(false);
  });

  it("is not owed after a turn that failed and said so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const test = setup([LOOKUP]);
    test.finish();
    test.llm.mockImplementationOnce(async () => LOOKUP).mockImplementationOnce(async () => {
      throw new Error("the model is down");
    });

    await say(test.session, "Is the room free on Saturday?");

    expect(test.session.answerOwed).toBe(false);
  });
});
