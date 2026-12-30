import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentSession, type AgentLlmStreamStep } from "../agent-session.js";
import { Agent, Text, Tool, type ToolConfirmProps } from "../components.js";
import { AgentSiteRuntime } from "../runtime.js";
import type { ToolPropsWithSchema } from "../types.js";
import type { AgentRunRequest, AgentToolCall, AgentTurnStreamEvent } from "./types.js";
import { spokenWords, type EarlyOutcome, type EarlySpeech } from "./early-step.js";

const schema = z.object({ day: z.string() });
const tool = (def: ToolPropsWithSchema<typeof schema> & ToolConfirmProps<z.infer<typeof schema>>) => createElement(Tool<typeof schema>, { def });

/** A clinic with a lookup, a booking and a cancellation that asks first. */
function clinic() {
  const lookup = vi.fn(async () => ({ ok: true as const, message: "Monday is free." }));
  const book = vi.fn(async () => ({ ok: true as const, message: "Booked." }));
  const cancel = vi.fn(async () => ({ ok: true as const, message: "Cancelled." }));
  const runtime = new AgentSiteRuntime(
    createElement(
      Agent,
      null,
      createElement(Text, null, "Book appointments."),
      tool({ name: "find_slot", description: "Free slots.", schema, onSubmit: lookup }),
      tool({ name: "book", description: "Book a slot.", schema, onSubmit: book }),
      tool({ name: "cancel", description: "Cancel.", schema, confirm: () => "Cancel Monday?", onSubmit: cancel }),
    ),
  );
  return { runtime, lookup, book, cancel };
}

/** A provider that answers each request with the next step, and records the requests. */
function provider(steps: Array<{ text?: string; toolCalls?: AgentToolCall[] }>) {
  const requests: AgentRunRequest[] = [];
  const streamLlm: AgentLlmStreamStep = async function* (request) {
    const { text = "", toolCalls = [] } = steps[requests.push(request) - 1] ?? {};
    if (text) yield { delta: text, text };
    for (const call of toolCalls) yield { type: "tool-input-start", toolName: call.name };
    return { text, toolCalls };
  };
  return { streamLlm, requests };
}

const call = (name: string): AgentToolCall => ({ id: `id_${name}`, name, input: { day: "Monday" } });

function setup(steps: Parameters<typeof provider>[0]) {
  const { runtime, lookup, book, cancel } = clinic();
  const { streamLlm, requests } = provider(steps);
  const session = new AgentSession(runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
  const outcomes: EarlyOutcome[] = [];
  const prefetch = async (text: string) => {
    session.prefetch(text, (outcome) => outcomes.push(outcome));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { runtime, session, requests, lookup, book, cancel, outcomes, prefetch };
}

async function say(session: AgentSession, text: string) {
  const events: AgentTurnStreamEvent[] = [];
  for await (const event of session.runTurnStream(text, { spoken: true })) events.push(event);
  return events.flatMap((event) => (event.type === "delta" ? [event.delta] : [])).join("");
}

afterEach(() => vi.useRealTimers());

describe("the early request", () => {
  it("says nothing, records nothing and runs no tool before the turn", async () => {
    const t = setup([{ text: "One moment.", toolCalls: [call("find_slot"), call("book")] }]);
    const events = t.runtime.snapshot().events.length;
    await t.prefetch("book me in on Monday");

    expect(t.requests).toHaveLength(1);
    expect(t.session.messages).toEqual([]);
    expect(t.lookup).not.toHaveBeenCalled();
    expect(t.book).not.toHaveBeenCalled();
    expect(t.runtime.snapshot().events).toHaveLength(events);
  });

  it("is the turn's answer when the words are the very same", async () => {
    const t = setup([{ text: "Sure, which day?" }]);
    await t.prefetch("I would like an appointment.");

    expect(await say(t.session, "I would like an appointment.")).toBe("Sure, which day?");
    expect(t.requests).toHaveLength(1);
    expect(t.outcomes).toEqual([{ used: true, aheadMs: expect.any(Number), words: 5 }]);
    expect(t.session.messages.map((m) => m.content)).toEqual(["I would like an appointment.", "Sure, which day?"]);
  });

  it("is dropped when only case or punctuation differ, and says so", async () => {
    const t = setup([{ text: "early" }, { text: "Sure, which day?" }]);
    await t.prefetch("i would like an appointment");

    expect(await say(t.session, "I would like an appointment.")).toBe("Sure, which day?");
    expect(t.requests).toHaveLength(2);
    expect(t.outcomes).toEqual([
      { used: false, reason: "case-or-punctuation", words: 5, requestChars: expect.any(Number) },
    ]);
  });

  it("is dropped when the caller went on, and the turn runs as without it", async () => {
    const t = setup([{ text: "Booking Monday.", toolCalls: [call("book")] }, { text: "Which time?" }]);
    await t.prefetch("book me in on Monday");

    expect(await say(t.session, "Book me in on Monday, no, wait, on Friday.")).toBe("Which time?");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[0]!.signal!.aborted).toBe(true);
    expect(t.outcomes).toMatchObject([{ reason: "words" }]);
    expect(t.book).not.toHaveBeenCalled();
  });

  it("keeps at most one request open: a later one replaces it, and dropPrefetch and reset cancel it", async () => {
    const t = setup([]);
    await t.prefetch("book me");
    await t.prefetch("book me in");
    t.session.dropPrefetch("caller-went-on");
    await t.prefetch("book me in on Monday");
    t.session.reset();

    expect(t.requests.map((r) => r.signal!.aborted)).toEqual([true, true, true]);
    expect(t.outcomes).toMatchObject([{ reason: "replaced" }, { reason: "caller-went-on" }, { reason: "not-taken" }]);
  });

  it("is dropped when an interrupted reply was cut from the history after it was sent", async () => {
    const t = setup([{ text: "We open at nine. Which day suits you?" }, { text: "early" }, { text: "Sure." }]);
    await say(t.session, "When do you open?");
    await t.prefetch("Monday.");
    t.session.reconcileInterruptedReply("We open at nine.");

    expect(await say(t.session, "Monday.")).toBe("Sure.");
    expect(t.outcomes).toMatchObject([{ reason: "context" }]);
  });

  it("is dropped when the request is no longer the same", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup([{ text: "early" }, { text: "on time" }]);
    vi.setSystemTime(new Date("2030-01-01T10:00:00Z"));
    await t.prefetch("hello");
    vi.setSystemTime(new Date("2030-01-01T10:01:00Z"));

    expect(await say(t.session, "hello")).toBe("on time");
    expect(t.outcomes).toMatchObject([{ reason: "context" }]);
  });

  it("runs the tool of a held answer once, after the turn is over", async () => {
    const t = setup([{ toolCalls: [call("find_slot")] }, { text: "Monday is free." }]);
    await t.prefetch("Is Monday free?");
    expect(t.lookup).not.toHaveBeenCalled();

    expect(await say(t.session, "Is Monday free?")).toBe("Monday is free.");
    expect(t.lookup).toHaveBeenCalledTimes(1);
    expect(t.requests).toHaveLength(2);
    expect(t.session.messages.filter((m) => m.role === "tool")).toHaveLength(1);
  });
});

describe("the early request, at the edges", () => {
  it("hands the turn an answer that is still arriving", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const streamLlm: AgentLlmStreamStep = async function* () {
      yield { delta: "One ", text: "One " };
      await held;
      yield { delta: "moment.", text: "One moment." };
      return { text: "One moment.", toolCalls: [] };
    };
    const session = new AgentSession(clinic().runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
    session.prefetch("Hello.");
    const reply = say(session, "Hello.");
    release();
    expect(await reply).toBe("One moment.");
  });

  it("cancels the request with the turn that took it", async () => {
    let requested: AbortSignal | undefined;
    const streamLlm: AgentLlmStreamStep = async function* (request) {
      requested = request.signal;
      await new Promise(() => {});
      return { text: "", toolCalls: [] };
    };
    const session = new AgentSession(clinic().runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
    session.prefetch("Hello.");
    const turn = session.runTurnStream("Hello.", { spoken: true });
    const next = turn.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await turn.return(undefined);
    await next;
    expect(requested!.aborted).toBe(true);
  });

  it("is not used when it failed: the turn sends its own", async () => {
    let requests = 0;
    const streamLlm: AgentLlmStreamStep = async function* () {
      if (++requests === 1) throw new Error("provider down");
      yield { delta: "Hi.", text: "Hi." };
      return { text: "Hi.", toolCalls: [] };
    };
    const session = new AgentSession(clinic().runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
    session.prefetch("Hello.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await say(session, "Hello.")).toBe("Hi.");
    expect(requests).toBe(2);
  });

  it("gives way to the turn's own request when it fails after the turn took it", async () => {
    let requests = 0;
    let fail = () => {};
    const held = new Promise<void>((_resolve, reject) => (fail = () => reject(new Error("rate limited"))));
    const streamLlm: AgentLlmStreamStep = async function* () {
      if (++requests === 1) await held;
      yield { delta: "Hi.", text: "Hi." };
      return { text: "Hi.", toolCalls: [] };
    };
    const session = new AgentSession(clinic().runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
    session.prefetch("Hello.");
    const reply = say(session, "Hello.");
    await new Promise((resolve) => setTimeout(resolve, 0));
    fail();
    expect(await reply).toBe("Hi.");
    expect(requests).toBe(2);
  });

  it("is not sent while a confirm tool waits for its yes", async () => {
    const t = setup([{ toolCalls: [call("cancel")] }, { text: "Cancelled." }]);
    await t.prefetch("Cancel Monday.");
    await say(t.session, "Cancel Monday.");
    await t.prefetch("yes");

    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.requests).toHaveLength(1);
  });
});

describe("the speech made ahead of the early answer", () => {
  /** Speech that records what it is told, in order. */
  function recorder() {
    const told: string[] = [];
    const speech: EarlySpeech = {
      say: (delta) => void told.push(`say ${delta}`),
      end: () => void told.push("end"),
      claim: () => void told.push("claim"),
      discard: () => void told.push("discard"),
    };
    return { speech, told };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  function held(streamLlm: AgentLlmStreamStep) {
    const session = new AgentSession(clinic().runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm });
    const { speech, told } = recorder();
    session.prefetch("Hello.", undefined, speech);
    return { session, told };
  }

  it("gets the words of the held answer before the turn, and is claimed by the turn that takes it", async () => {
    const t = held(provider([{ text: "Sure, which day?" }]).streamLlm);
    await tick();
    expect(t.told).toEqual(["say Sure, which day?", "end"]);
    expect(t.session.messages).toEqual([]);

    expect(await say(t.session, "Hello.")).toBe("Sure, which day?");
    expect(t.told).toEqual(["say Sure, which day?", "end", "claim"]);
  });

  it("is discarded with a request that changed, was dropped or was replaced", async () => {
    const changed = held(provider([{ text: "early" }, { text: "on time" }]).streamLlm);
    await tick();
    await say(changed.session, "Hello, one more thing.");
    expect(changed.told).toEqual(["say early", "end", "discard"]);

    const dropped = held(provider([{ text: "early" }]).streamLlm);
    await tick();
    dropped.session.dropPrefetch("caller-went-on");
    expect(dropped.told).toEqual(["say early", "end", "discard"]);

    const replaced = held(provider([{ text: "early" }, { text: "later" }]).streamLlm);
    await tick();
    replaced.session.prefetch("Hello there.");
    expect(replaced.told).toEqual(["say early", "end", "discard"]);
  });

  it("is discarded when the answer calls a tool, and gets no more words", async () => {
    const announced = held(async function* () {
      yield { delta: "Sure. Let me ", text: "Sure. Let me " };
      yield { type: "tool-input-start", toolName: "find_slot" };
      yield { delta: "look. More.", text: "Sure. Let me look. More." };
      return { text: "Sure. Let me look. More.", toolCalls: [call("find_slot")] };
    });
    await tick();
    expect(announced.told).toEqual(["say Sure. ", "discard"]);

    // The newest sentence is held until the answer shows that it calls no tool.
    const unannounced = held(async function* () {
      yield { delta: "Let me look.", text: "Let me look." };
      return { text: "Let me look.", toolCalls: [call("find_slot")] };
    });
    await tick();
    expect(unannounced.told).toEqual(["discard"]);
  });

  it("is discarded when the request fails", async () => {
    const t = held(async function* () {
      yield { delta: "One. Two", text: "One. Two" };
      throw new Error("provider down");
    });
    await tick();
    expect(t.told).toEqual(["say One. ", "discard"]);
  });

  it("is discarded when the turn that claimed it is stopped", async () => {
    const t = held(async function* () {
      yield { delta: "One. Two", text: "One. Two" };
      await new Promise(() => {});
      return { text: "", toolCalls: [] };
    });
    await tick();
    const turn = t.session.runTurnStream("Hello.", { spoken: true });
    await turn.next();
    await turn.return(undefined);
    expect(t.told).toEqual(["say One. ", "claim", "discard"]);
  });
});

describe("spokenWords", () => {
  it("ignores case and punctuation around words, not inside them", () => {
    expect(spokenWords("Yes, at 3.5!")).toBe("yes at 3.5");
    expect(spokenWords("yes at 35")).not.toBe(spokenWords("yes at 3.5"));
  });
});
