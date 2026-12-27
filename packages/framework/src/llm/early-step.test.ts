import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentSession, type AgentLlmStreamStep } from "../agent-session.js";
import { Agent, Text, Tool, type ToolConfirmProps } from "../components.js";
import { AgentSiteRuntime } from "../runtime.js";
import type { ToolPropsWithSchema } from "../types.js";
import type { AgentRunRequest, AgentToolCall, AgentTurnStreamEvent } from "./types.js";
import { spokenWords, type EarlyOutcome } from "./early-step.js";

const schema = z.object({ day: z.string() });
const tool = (def: ToolPropsWithSchema<typeof schema> & ToolConfirmProps<z.infer<typeof schema>>) => createElement(Tool<typeof schema>, { def });

/** A clinic with a lookup marked `readOnly` and a booking that is not. */
function clinic() {
  const lookup = vi.fn(async () => ({ ok: true as const, message: "Monday is free." }));
  const book = vi.fn(async () => ({ ok: true as const, message: "Booked." }));
  const cancel = vi.fn(async () => ({ ok: true as const, message: "Cancelled." }));
  const runtime = new AgentSiteRuntime(
    createElement(
      Agent,
      null,
      createElement(Text, null, "Book appointments."),
      tool({ name: "find_slot", description: "Free slots.", schema, readOnly: true, onSubmit: lookup }),
      tool({ name: "book", description: "Book a slot.", schema, onSubmit: book }),
      tool({ name: "cancel", description: "Cancel.", schema, readOnly: true, confirm: () => "Cancel Monday?", onSubmit: cancel }),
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
  it("says nothing, records nothing and runs no unmarked tool before the turn", async () => {
    const t = setup([{ text: "One moment.", toolCalls: [call("book")] }]);
    const events = t.runtime.snapshot().events.length;
    await t.prefetch("book me in on Monday");

    expect(t.requests).toHaveLength(1);
    expect(t.session.messages).toEqual([]);
    expect(t.book).not.toHaveBeenCalled();
    expect(t.runtime.snapshot().events).toHaveLength(events);
  });

  it("is the turn's answer when the words are the same but for case and punctuation", async () => {
    const t = setup([{ text: "Sure, which day?" }]);
    await t.prefetch("i would like an appointment");

    expect(await say(t.session, "I would like an appointment.")).toBe("Sure, which day?");
    expect(t.requests).toHaveLength(1);
    expect(t.outcomes).toEqual(["used"]);
    expect(t.session.messages.map((m) => m.content)).toEqual(["I would like an appointment.", "Sure, which day?"]);
  });

  it("is dropped when the caller went on, and the turn runs as without it", async () => {
    const t = setup([{ text: "Booking Monday.", toolCalls: [call("book")] }, { text: "Which time?" }]);
    await t.prefetch("book me in on Monday");

    expect(await say(t.session, "Book me in on Monday, no, wait, on Friday.")).toBe("Which time?");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[0]!.signal!.aborted).toBe(true);
    expect(t.outcomes).toEqual(["dropped"]);
    expect(t.book).not.toHaveBeenCalled();
  });

  it("is dropped when other words replace it, and by dropPrefetch", async () => {
    const t = setup([]);
    await t.prefetch("book me");
    await t.prefetch("Book me.");
    await t.prefetch("book me in on Monday");
    t.session.dropPrefetch();

    expect(t.requests).toHaveLength(2);
    expect(t.requests.map((r) => r.signal!.aborted)).toEqual([true, true]);
    expect(t.outcomes).toEqual(["dropped", "dropped"]);
  });

  it("is dropped when the request is no longer the same", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup([{ text: "early" }, { text: "on time" }]);
    vi.setSystemTime(new Date("2030-01-01T10:00:00Z"));
    await t.prefetch("hello");
    vi.setSystemTime(new Date("2030-01-01T10:01:00Z"));

    expect(await say(t.session, "hello")).toBe("on time");
    expect(t.outcomes).toEqual(["dropped"]);
  });

  it("runs a readOnly lookup early, once, and records it with the turn", async () => {
    const t = setup([{ toolCalls: [call("find_slot")] }, { text: "Monday is free." }]);
    const events = t.runtime.snapshot().events.length;
    await t.prefetch("is Monday free");

    expect(t.lookup).toHaveBeenCalledTimes(1);
    expect(t.runtime.snapshot().events).toHaveLength(events);
    expect(t.session.messages).toEqual([]);

    expect(await say(t.session, "Is Monday free?")).toBe("Monday is free.");
    expect(t.lookup).toHaveBeenCalledTimes(1);
    expect(t.session.messages.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(t.runtime.snapshot().events.filter((e) => e.type === "tool_result")).toHaveLength(1);
  });

  it("runs no tool early when the step also calls an unmarked one", async () => {
    const t = setup([{ toolCalls: [call("find_slot"), call("book")] }, { text: "Done." }]);
    await t.prefetch("book Monday if it is free");

    expect(t.lookup).not.toHaveBeenCalled();
    expect(t.book).not.toHaveBeenCalled();

    await say(t.session, "Book Monday if it is free.");
    expect(t.lookup).toHaveBeenCalledTimes(1);
    expect(t.book).toHaveBeenCalledTimes(1);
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
    session.prefetch("hello");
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
    session.prefetch("hello");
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
    session.prefetch("hello");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await say(session, "Hello.")).toBe("Hi.");
    expect(requests).toBe(2);
  });

  it("never runs a confirm tool early, and is not sent while its yes is awaited", async () => {
    const t = setup([{ toolCalls: [call("cancel")] }, { text: "Cancelled." }]);
    await t.prefetch("cancel Monday");
    await say(t.session, "Cancel Monday.");
    await t.prefetch("yes");

    expect(t.cancel).not.toHaveBeenCalled();
    expect(t.requests).toHaveLength(1);
  });
});

describe("spokenWords", () => {
  it("ignores case and punctuation around words, not inside them", () => {
    expect(spokenWords("Yes, at 3.5!")).toBe("yes at 3.5");
    expect(spokenWords("yes at 35")).not.toBe(spokenWords("yes at 3.5"));
  });
});
