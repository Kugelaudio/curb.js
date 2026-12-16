import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, AgentSiteRuntime, TransferCallTool } from "../../index.js";
import type { CallTrace, ConsultTraceEvent } from "../../call-trace.js";
import type { AgentRunRequest, AgentRunResponse } from "../../llm/types.js";
import type { OutgoingHostMessage } from "../../messages.js";
import { CONSULT_DECISION_TOOL, isConsultDecisionRequest } from "./consult-decision.js";
import { transferCall, transferToolResult } from "./index.js";
import { CALL_TRANSFER_DECIDE_MESSAGE, CALL_TRANSFER_RESULT_MESSAGE, CALL_TRANSFER_WARM_MESSAGE } from "./protocol.js";
import {
  CONNECT_WAIT_MS,
  attachWarmTransferHost,
  warmTransfer,
  warmTransferHostOf,
  type ConsultLeg,
  type ConsultTargetEvent,
  type WarmRequest,
  type WarmTiming,
  type WarmTransferHost,
} from "./warm.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const BRIEF = "Hello, this is the booking assistant. I have a caller about a damaged parcel. Can you take the call now?";

type Reading = { decision: string; say?: string; ask?: string; bye?: string; reply?: string; greets?: boolean } | Error;

/** The voice host's side, recording into `log`. The model answers each reading from `readings`,
 * after `askMs` (a function gets which request it is, from 1); each line plays for `sayMs`. */
function fakeHost(
  readings: Reading[] = [],
  options: {
    join?: "fail";
    joinMs?: number;
    askMs?: number | ((request: number) => number);
    sayMs?: number;
  } = {},
) {
  const log: string[] = [];
  const requests: AgentRunRequest[] = [];
  const callerLeft = new Set<() => void>();
  const handedOff = new Set<() => void>();
  const targetListeners = new Set<(event: ConsultTargetEvent) => void>();
  const leg: ConsultLeg = {
    onTarget: (listener) => {
      targetListeners.add(listener);
      return () => targetListeners.delete(listener);
    },
    say: async (text) => {
      log.push(`say ${text}`);
      if (options.sayMs) await new Promise((resolve) => setTimeout(resolve, options.sayMs));
    },
    close: async () => {
      log.push("leave consultation");
    },
  };
  const host: WarmTransferHost = {
    hold: () => {
      log.push("hold");
      return () => log.push("hold stopped");
    },
    pause: () => {
      log.push("pause");
      return () => log.push("resume");
    },
    onCallerLeft: (listener) => {
      callerLeft.add(listener);
      return () => callerLeft.delete(listener);
    },
    onHandedOff: (listener) => {
      handedOff.add(listener);
      return () => handedOff.delete(listener);
    },
    leave: async () => {
      log.push("leave call");
    },
    openConsult: async (ticket, transferId) => {
      log.push(`join ${ticket.url} ${transferId}`);
      if (options.join === "fail") throw new Error("the room refused the token");
      if (options.joinMs) await new Promise((resolve) => setTimeout(resolve, options.joinMs));
      return leg;
    },
    ask: async (request, signal): Promise<AgentRunResponse> => {
      requests.push(request);
      const askMs = typeof options.askMs === "function" ? options.askMs(requests.length) : options.askMs;
      if (askMs) {
        await new Promise<void>((resolve, reject) => {
          // Aborted while the model still reads: a request that already answered is not.
          const onAbort = () => {
            clearTimeout(timer);
            log.push("reading aborted");
            reject(new Error("aborted"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, askMs);
          signal?.addEventListener("abort", onAbort);
        });
      }
      const next = readings.shift() ?? { decision: "unclear" };
      if (next instanceof Error) throw next;
      return { text: "", toolCalls: [{ id: `c-${requests.length}`, name: CONSULT_DECISION_TOOL, input: { greets: false, reply: "answer", say: "", ...next } }] };
    },
  };
  const target = (event: ConsultTargetEvent) => {
    for (const listener of targetListeners) listener(event);
  };
  /** When the person began the speech whose turn is not complete yet, once `speaks` said so. */
  let began: number | null = null;
  return {
    host,
    log,
    requests,
    target,
    joined: () => target({ type: "joined" }),
    /** The person's turn is complete; it names when they began to speak if `speaks` said so. */
    says: (text: string) => {
      target({ type: "turn", text, ...(began === null ? {} : { beganAt: began }) });
      began = null;
    },
    /** The person begins to speak; their words follow with `says` once the turn is complete. */
    speaks: () => void (began = Date.now()),
    callerLeaves: () => callerLeft.forEach((listener) => listener()),
    handOff: () => handedOff.forEach((listener) => listener()),
  };
}

/** A runtime on a phone call whose host accepts `call.transfer.warm` with `reply`. */
function phoneCall(reply: (message: OutgoingHostMessage) => Record<string, unknown> | null = acceptance) {
  const runtime = new AgentSiteRuntime(
    <Agent>
      <TransferCallTool to="+493012345678" warm={{ consultTimeoutSeconds: 30 }} />
    </Agent>,
  );
  runtime.updateInfo({ "caller.identity": "sip_caller-1", "caller.phoneNumber": "+491701234567" });
  const sent: OutgoingHostMessage[] = [];
  runtime.messages.connectHost((message) => {
    sent.push(message);
    const payload = message.expectsReply ? reply(message) : null;
    if (payload) {
      queueMicrotask(() => void runtime.messages.deliver("host", { id: "r-1", key: "reply", payload, inReplyTo: message.id }));
    }
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const decisions = () => sent.filter((message) => message.name === CALL_TRANSFER_DECIDE_MESSAGE).map((message) => message.payload);
  const result = (payload: Record<string, unknown>) =>
    runtime.messages.deliver("host", { id: "res-1", key: CALL_TRANSFER_RESULT_MESSAGE, payload });
  return { runtime, sent, decisions, result };
}

function acceptance(): Record<string, unknown> {
  return { transferId: "t-1", consult: { url: "wss://media.example/consult", token: "secret" } };
}

function fakeTrace() {
  const events: ConsultTraceEvent[] = [];
  const transfers: unknown[][] = [];
  const trace = {
    consult: (event: ConsultTraceEvent) => events.push(event),
    transfer: (...args: unknown[]) => {
      transfers.push(args);
      return { outcome: () => {} };
    },
  } as unknown as CallTrace;
  return { trace, events, transfers };
}

const REQUEST: WarmRequest = { to: "+493012345678", brief: BRIEF, consultTimeoutSeconds: 30, announce: "One moment please." };
// `overlapMs: 0`: the person of these tests answers the instant a line has played; the tests of
// replies begun over a line set the margin themselves.
const TIMING = { greetingMs: 5, connectMs: 200, lingerMs: 0, resultWaitMs: 20, overlapMs: 0 };

function start(
  call: ReturnType<typeof phoneCall>,
  fake: ReturnType<typeof fakeHost>,
  request: WarmRequest = REQUEST,
  timing: Partial<WarmTiming> = {},
) {
  const { trace, events } = fakeTrace();
  const lines: string[] = [];
  const outcome = warmTransfer(
    {
      messages: call.runtime.messages,
      host: fake.host,
      audio: {
        announce: async (text) => void fake.log.push(`announce ${text}`),
        ringback: () => () => {},
      },
      trace,
      log: (line) => lines.push(line),
      timing: { ...TIMING, ...timing },
    },
    request,
  );
  return { outcome, events, lines };
}

/** Fast polling waitFor: Vitest's default 50 ms interval adds ~3 s across this file. */
const waitFor = <T,>(callback: () => T | Promise<T>, options?: Parameters<typeof vi.waitFor>[1]): Promise<T> =>
  vi.waitFor(callback, typeof options === "number" ? { interval: 2, timeout: options } : { interval: 2, ...options });

/** Wait until the consultation room is joined. */
async function untilJoined(fake: ReturnType<typeof fakeHost>) {
  await waitFor(() => expect(fake.log.some((line) => line.startsWith("join "))).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("warm transfer", () => {
  it("asks the person first and puts the caller through on their yes", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes", say: "Thank you, I am putting the caller through now." }]);
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    // The host never gets the brief.
    expect(call.sent[0]).toMatchObject({
      name: CALL_TRANSFER_WARM_MESSAGE,
      payload: { to: "+493012345678", consultTimeoutSeconds: 30 },
    });
    expect(JSON.stringify(call.sent[0]!.payload)).not.toContain("parcel");
    fake.joined();
    fake.says("Sales, hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Sure, go ahead.");
    await waitFor(() => expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]));
    // The model read the whole consultation, with the one decision tool.
    expect(isConsultDecisionRequest(fake.requests[0]!)).toBe(true);
    expect(fake.requests[0]!.stateSnapshot).toEqual(["person: Sales, hello?", `you: ${BRIEF}`, "person: Sure, go ahead."]);
    fake.handOff();
    await expect(outcome).resolves.toEqual({
      outcome: "answered",
      transferId: "t-1",
      targetReply: "Sales, hello? Sure, go ahead.",
    });
    expect(fake.log).toEqual([
      "pause",
      "announce One moment please.",
      "hold",
      "join wss://media.example/consult t-1",
      `say ${BRIEF}`,
      "say Thank you, I am putting the caller through now.",
      "leave consultation",
      // The person is with the caller: the agent leaves the call for good, before the tool
      // returns, so the model gets no turn in which it could speak to them.
      "leave call",
      "hold stopped",
    ]);
    expect(events.map((event) => event.kind)).toEqual([
      "started",
      "answered",
      "turn",
      "turn",
      "turn",
      "decision",
      "turn",
      "ended",
    ]);
    expect(events.find((event) => event.kind === "decision")).toMatchObject({ decision: "yes", attempt: 1 });
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "connect", reason: "confirmed" });
  });

  it("says the brief after a short wait when the person says nothing first", async () => {
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.callerLeaves();
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("hung up") });
  });

  it("asks once more after an unclear reply and declines after the second", async () => {
    const call = phoneCall();
    const fake = fakeHost([
      { reply: "question", decision: "unclear", say: "It is about a damaged parcel. Can you take the call now?" },
      // The model does not know this reply ends the consultation: its line for an unclear reply
      // asks again. What the person hears last is its goodbye.
      { decision: "unclear", say: "Can you take the call now?", bye: "No problem, thank you. Goodbye." },
    ]);
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("What is it about?");
    await waitFor(() => expect(fake.log).toContain("say It is about a damaged parcel. Can you take the call now?"));
    fake.says("Hmm, well, maybe later.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined", targetReply: "Hello? What is it about? Hmm, well, maybe later." });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "decline" }]);
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([{ attempt: 1 }, { attempt: 2 }]);
    expect(events.at(-1)).toMatchObject({ decision: "decline", reason: "unclear_twice" });
    expect(fake.log.slice(-4)).toEqual(["say No problem, thank you. Goodbye.", "leave consultation", "hold stopped", "resume"]);
    expect(fake.log.filter((line) => line === "say Can you take the call now?")).toEqual([]);
  });

  it("never tells the person the caller is put through when a second unclear reply ends the consultation", async () => {
    const call = phoneCall();
    // "Ja, hallo." twice, as on a real call: the model calls each a yes to a reply that greets,
    // so each reads as unclear, and its own line says the caller is put through.
    const greeting = { greets: true, reply: "answer", decision: "yes", say: "Danke! Ich stelle den Anrufer jetzt durch." };
    const fake = fakeHost([
      { ...greeting, ask: "Können Sie das Gespräch jetzt übernehmen?", bye: "Vielen Dank, auf Wiederhören." },
      { ...greeting, ask: "Kann ich den Anrufer jetzt durchstellen?", bye: "Vielen Dank, auf Wiederhören." },
    ]);
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hallo?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Ja, hallo.");
    await waitFor(() => expect(fake.log).toContain("say Können Sie das Gespräch jetzt übernehmen?"));
    fake.says("Ja, hallo.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(events.at(-1)).toMatchObject({ decision: "decline", reason: "unclear_twice" });
    expect(fake.log.slice(-4)).toEqual(["say Vielen Dank, auf Wiederhören.", "leave consultation", "hold stopped", "resume"]);
    // Neither the line that puts the caller through nor a question nobody waits for an answer to.
    expect(fake.log.filter((line) => line.includes("stelle den Anrufer jetzt durch"))).toEqual([]);
    expect(fake.log.filter((line) => line === "say Kann ich den Anrufer jetzt durchstellen?")).toEqual([]);
  });

  it("asks again after an unclear reply that is no question, whatever line the model wrote for it", async () => {
    const call = phoneCall();
    // "Ja, hallo." on a real call: the model called it a greeting and unclear, and still wrote a
    // line that puts the caller through.
    const fake = fakeHost([
      {
        greets: true,
        reply: "greeting",
        decision: "unclear",
        say: "Gut, dann verbinde ich Sie jetzt mit dem Anrufer.",
        ask: "Können Sie das Gespräch jetzt übernehmen?",
      },
      { decision: "yes", say: "Danke, ich stelle jetzt durch." },
    ]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hallo?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Ja, hallo.");
    await waitFor(() => expect(fake.log).toContain("say Können Sie das Gespräch jetzt übernehmen?"));
    expect(fake.log.filter((line) => line.includes("verbinde ich Sie jetzt"))).toEqual([]);
    fake.says("Ja, gerne.");
    await waitFor(() => expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]));
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered" });
  });

  it("says the brief again after an unclear reply that is no question when the model wrote no question for it", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ reply: "other", decision: "unclear", say: "I am putting the caller through now." }, { decision: "no", say: "Goodbye." }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Hm.");
    await waitFor(() => expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(2));
    expect(fake.log.filter((line) => line.includes("putting the caller through"))).toEqual([]);
    fake.says("No.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
  });

  it("says goodbye to a person who said no, also when the model wrote the goodbye only as its goodbye", async () => {
    const call = phoneCall();
    // On a real call the model left its line for the no empty and wrote the goodbye as `bye`:
    // the person heard nothing before their call ended.
    const fake = fakeHost([{ decision: "no", say: "", bye: "Verstanden, danke und auf Wiederhören." }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hallo?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Nein, gerade nicht.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(fake.log.slice(-4)).toEqual(["say Verstanden, danke und auf Wiederhören.", "leave consultation", "hold stopped", "resume"]);
  });

  it("stays on the call with the caller when the person was not put through", async () => {
    for (const reading of [{ decision: "no", say: "Goodbye." }, { decision: "voicemail" }]) {
      const call = phoneCall();
      const fake = fakeHost([reading]);
      const { outcome } = start(call, fake);
      await untilJoined(fake);
      fake.joined();
      fake.says("Hello?");
      await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
      fake.says("No.");
      await outcome;
      expect(fake.log).not.toContain("leave call");
      expect(fake.log.at(-1)).toBe("resume");
    }
  });

  it("stays on the call when the person agreed but was never put through", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes", say: "Putting them through." }]);
    const { outcome } = start(call, fake);
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    fake.says("Hello?");
    await vi.advanceTimersByTimeAsync(3_000);
    fake.says("Sure.");
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toMatchObject({ outcome: "failed" });
    expect(fake.log).not.toContain("leave call");
    expect(fake.log.at(-1)).toBe("resume");
  });

  it("ends without a line when the model wrote no goodbye for a second unclear reply", async () => {
    const call = phoneCall();
    const fake = fakeHost([
      { decision: "unclear", ask: "Can you take the call now?" },
      { decision: "unclear", say: "I am putting the caller through now." },
    ]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Hm?");
    await waitFor(() => expect(fake.log).toContain("say Can you take the call now?"));
    fake.says("Hm.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(fake.log.filter((line) => line.includes("putting the caller through"))).toEqual([]);
    expect(fake.log.slice(-3)).toEqual(["leave consultation", "hold stopped", "resume"]);
  });

  it("reads a reply the model could not decide on as unclear", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "maybe" }, { decision: "no", say: "Thank you, goodbye." }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Who?");
    // No line from the model: the brief is the question asked again.
    await waitFor(() => expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(2));
    fake.says("Not now, sorry.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "decline" }]);
  });

  it("ends the person's call when they do not answer within the consultation time", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 10 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer", transferId: "t-1" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "no_answer", reason: "consult_timeout", durationMs: 10_000 });
  });

  it("does not count the model's reading against the person's time", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }], { askMs: 3_000 });
    const { outcome, events } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 10 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(8_000);
    fake.says("Yes, of course, put them through.");
    // Read until 11 s, past the 10 s the person had: their answer came in time, and counts.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([{ decision: "yes", attempt: 1 }]);
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered", targetReply: "Yes, of course, put them through." });
  });

  it("reads a reply said over the agent's line once that line has played", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "unclear", ask: "Can you take the call now?" }, { decision: "no" }], {
      askMs: 2_000,
      sayMs: 9_000,
    });
    const { outcome } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 10 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The brief plays until 9 s.
    await vi.advanceTimersByTimeAsync(9_500);
    fake.says("What?");
    // Read as unclear at 11.5 s; the question asked again plays until 20.5 s. Said over it, a
    // reply could not be a yes, but it can be a no.
    await vi.advanceTimersByTimeAsync(8_500);
    fake.says("No, not now.");
    await vi.advanceTimersByTimeAsync(4_500);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "decline" }]);
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
  });

  it("counts the consultation time from the end of the brief", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([], { sayMs: 9_000 });
    const { outcome, events } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 10 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The brief alone takes 9 s of a 10 s consultation time: the person still gets all 10.
    await vi.advanceTimersByTimeAsync(18_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer" });
    expect(events.at(-1)).toMatchObject({ kind: "ended", reason: "consult_timeout", durationMs: 19_000 });
  });

  it("stops the person's time while the model reads and the agent speaks, and goes on with what is left", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "unclear", ask: "Can you take the call now?" }], { askMs: 3_000, sayMs: 2_000 });
    const { outcome, events, lines } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 10 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The brief plays until 2 s. The person replies at 10 s: 8 s of their 10 are used.
    await vi.advanceTimersByTimeAsync(10_000);
    fake.says("Hmm?");
    // Read until 13 s, asked again until 15 s: none of that is the person's time. They have the
    // 2 s that were left, until 17 s.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.log).toContain("say Can you take the call now?");
    await vi.advanceTimersByTimeAsync(1_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer", targetReply: "Hmm?" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "no_answer", reason: "consult_timeout", durationMs: 17_000 });
    expect(lines.some((line) => line.includes("the person did not answer within their 10000 ms"))).toBe(true);
  });

  it("ends a consultation that takes too long as a whole, even when the brief never finishes", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([], { sayMs: 600_000 });
    const { outcome, events, lines } = start(
      call,
      fake,
      { ...REQUEST, consultTimeoutSeconds: 10 },
      { greetingMs: 0, capMs: 40_000 },
    );
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The person's time never started; the whole may take their 10 s and 40 s more.
    await vi.advanceTimersByTimeAsync(49_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer" });
    expect(events.at(-1)).toMatchObject({ kind: "ended", reason: "consult_timeout", durationMs: 50_000 });
    expect(lines.some((line) => line.includes("took longer than 50000 ms from the pickup (the agent was speaking)"))).toBe(true);
  });

  it("asks the model a second time when a reading takes long, and takes the answer that comes first", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    // The provider holds the first request; it answers the second in half a second.
    const fake = fakeHost([{ decision: "no", say: "Thank you, goodbye." }], {
      askMs: (request) => (request === 1 ? 600_000 : 500),
    });
    const { outcome, events, lines } = start(call, fake, REQUEST, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("No, not now.");
    await vi.advanceTimersByTimeAsync(3_990);
    expect(fake.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]).toEqual(fake.requests[0]);
    await vi.advanceTimersByTimeAsync(500);
    // Read 4.5 s after the reply, long before the 10 s a reading may take: the person is not
    // asked again, their no is a no, and the request nobody waits for is cancelled.
    expect(events.find((event) => event.kind === "decision")).toMatchObject({ decision: "no", attempt: 1, readMs: 4_500 });
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(1);
    expect(fake.log.filter((line) => line === "reading aborted")).toHaveLength(1);
    expect(lines.some((line) => line.includes("asking the model a second time"))).toBe(true);
    expect(lines.some((line) => line.includes("in 4500 ms (the second request answered)"))).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
  });

  it("asks again when the model takes too long over a reply, and does not count it as unclear", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    // Neither request of the first reading comes back; the next reading is immediate.
    const fake = fakeHost([{ decision: "yes" }], { askMs: (request) => (request <= 2 ? 600_000 : 0) });
    const { outcome, events, lines } = start(call, fake, REQUEST, { greetingMs: 0, readingMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Yes, sure.");
    await vi.advanceTimersByTimeAsync(9_990);
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.log).toContain("reading aborted");
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(2);
    expect(lines.some((line) => line.includes("took longer than 10000 ms"))).toBe(true);
    fake.says("Yes, put them through.");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    // The model's delay is no reply of the person: no decision is recorded for it, and the next
    // reading is still the first attempt.
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([{ decision: "yes", attempt: 1 }]);
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered" });
  });

  it("fails, and never declines for the person, when the model is too slow twice", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([], { askMs: 600_000 });
    const { outcome, events } = start(call, fake, REQUEST, { greetingMs: 0, readingMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Yes, sure.");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(2);
    fake.says("Yes, I said yes.");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: "The consultation failed." });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(events.some((event) => event.kind === "decision")).toBe(false);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "error" });
  });

  it("says how long a reply waited for the agent's line and how long its reading took", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "no" }], { askMs: 2_000, sayMs: 3_000 });
    const { outcome, events } = start(call, fake, REQUEST, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(1_000);
    // Said over the brief, which plays until 3 s; read from then until 5 s.
    fake.says("No, not now.");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.find((event) => event.kind === "decision")).toMatchObject({ decision: "no", waitedMs: 2_000, readMs: 2_000 });
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
  });

  it("ends a reading that outlasts the whole consultation, and never decides for the person", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }], { askMs: 600_000 });
    const { outcome, events, lines } = start(
      call,
      fake,
      { ...REQUEST, consultTimeoutSeconds: 10 },
      { greetingMs: 0, readingMs: 600_000 },
    );
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(8_000);
    fake.says("Yes, sure.");
    // The reading stops the person's time, never the whole: 10 s and 40 s more from the pickup.
    await vi.advanceTimersByTimeAsync(41_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer", targetReply: "Yes, sure." });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
    expect(fake.log).toContain("reading aborted");
    expect(events.some((event) => event.kind === "decision")).toBe(false);
    expect(events.at(-1)).toMatchObject({ kind: "ended", reason: "consult_timeout", durationMs: 50_000 });
    expect(lines.some((line) => line.includes("(the model was reading a reply)"))).toBe(true);
  });

  it("never takes words the person began before its question had played for a yes", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    // Read after the whole brief, a bare "Ja." looks like a yes.
    const fake = fakeHost([{ decision: "yes", say: "Ich stelle Sie jetzt durch." }, { decision: "yes" }], { sayMs: 10_000 });
    const { outcome, events, lines } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 60 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The brief plays for 10 s. The person starts their "Ja, hallo?" 1.3 s before its end,
    // without having heard the question, and their turn is complete 2 s after it.
    await vi.advanceTimersByTimeAsync(8_700);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(3_300);
    fake.says("Ja.");
    await vi.advanceTimersByTimeAsync(100);
    // Nobody is put through, the model's "putting you through" is not said, the question is asked again.
    expect(call.decisions()).toEqual([]);
    expect(fake.log).not.toContain("say Ich stelle Sie jetzt durch.");
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(2);
    expect(fake.requests[0]!.stateSnapshot).toEqual([`you: ${BRIEF}`, "person (began while you were still speaking): Ja."]);
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([{ decision: "unclear", attempt: 1 }]);
    expect(events.filter((event) => event.kind === "turn" && event.speaker === "target")).toMatchObject([{ text: "Ja.", overlapped: true }]);
    expect(lines.some((line) => line.includes("began before the agent's line had played"))).toBe(true);
    // The question plays again until about 22 s; a yes begun after it counts.
    await vi.advanceTimersByTimeAsync(11_000);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Ja, stellen Sie durch.");
    await vi.advanceTimersByTimeAsync(100);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    expect(fake.requests[1]!.stateSnapshot).toEqual([
      `you: ${BRIEF}`,
      "person (began while you were still speaking): Ja.",
      `you: ${BRIEF}`,
      "person: Ja, stellen Sie durch.",
    ]);
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered" });
  });

  it("takes a yes begun once its question had played, and none begun in the moment after", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }], { sayMs: 1_000 });
    const { outcome } = start(call, fake, REQUEST, { greetingMs: 0, overlapMs: 300 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // The brief plays until 1 s; they begin half a second after it.
    await vi.advanceTimersByTimeAsync(1_500);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Ja, gerne.");
    await vi.advanceTimersByTimeAsync(100);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered" });

    // Begun 100 ms after the line ended: the line's end had not crossed the phone line yet.
    const second = phoneCall();
    const quick = fakeHost([{ decision: "yes" }], { sayMs: 1_000 });
    start(second, quick, REQUEST, { greetingMs: 0, overlapMs: 300 });
    await vi.advanceTimersByTimeAsync(0);
    quick.joined();
    await vi.advanceTimersByTimeAsync(1_100);
    quick.speaks();
    await vi.advanceTimersByTimeAsync(1_000);
    quick.says("Ja.");
    await vi.advanceTimersByTimeAsync(100);
    expect(second.decisions()).toEqual([]);
    quick.callerLeaves();
    await vi.advanceTimersByTimeAsync(100);
  });

  it("asks a short question again after a yes begun over its line, and never calls a second one a no", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost(
      [
        { decision: "yes", say: "Ich stelle Sie jetzt durch.", ask: "Können Sie das Gespräch jetzt übernehmen?" },
        { decision: "yes", say: "Ich stelle Sie jetzt durch.", ask: "Können Sie das Gespräch jetzt übernehmen?" },
      ],
      { sayMs: 10_000 },
    );
    const { outcome, events } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 60 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    // An eager yes over the brief (it plays until 10 s).
    await vi.advanceTimersByTimeAsync(5_000);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(7_000);
    fake.says("Ja, klar.");
    await vi.advanceTimersByTimeAsync(100);
    // Asked again with the short question the model wrote, not with the whole brief.
    expect(fake.log.filter((line) => line === `say ${BRIEF}`)).toHaveLength(1);
    expect(fake.log).toContain("say Können Sie das Gespräch jetzt übernehmen?");
    expect(call.decisions()).toEqual([]);
    // And an eager yes over that question too (it plays until about 22 s).
    await vi.advanceTimersByTimeAsync(3_000);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(8_000);
    fake.says("Ja, ja.");
    await vi.advanceTimersByTimeAsync(100);
    // Nobody is put through, and the person did not decline: the agent could not take an answer.
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("spoke over") });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "spoken_over" });
    expect(fake.log).not.toContain("say Ich stelle Sie jetzt durch.");
  });

  it("still asks again after an unclear reply once a yes was begun over its line", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost(
      [{ decision: "yes", ask: "Can you take the call now?" }, { decision: "unclear", say: "It is about an order. Can you take it?" }, { decision: "yes" }],
      { sayMs: 1_000 },
    );
    const { outcome, events } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 60 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(500);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Ja?");
    // The short question plays from 1.5 s to 2.5 s; then a real question of theirs, then a yes.
    await vi.advanceTimersByTimeAsync(2_000);
    fake.speaks();
    fake.says("What is it about?");
    await vi.advanceTimersByTimeAsync(2_000);
    fake.speaks();
    fake.says("Yes, fine.");
    await vi.advanceTimersByTimeAsync(100);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    // The overlapped yes did not use up the one unclear reply.
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([
      { decision: "unclear", attempt: 1 },
      { decision: "unclear", attempt: 1 },
      { decision: "yes", attempt: 2 },
    ]);
    fake.handOff();
    await expect(outcome).resolves.toMatchObject({ outcome: "answered" });
  });

  it("puts nobody through on a greeting the model called a yes, long after its question", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    // The person heard the whole question, said nothing for ten seconds, then "Ja, hallo.". The
    // model calls that an answer and a yes, as it did on a real call, and says that it greets.
    const fake = fakeHost(
      [{ greets: true, reply: "answer", decision: "yes", say: "Ich stelle Sie jetzt durch.", ask: "Können Sie das Gespräch jetzt übernehmen?" }],
      { sayMs: 1_000 },
    );
    const { outcome, events, lines } = start(call, fake, { ...REQUEST, consultTimeoutSeconds: 30 }, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(11_000);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.says("Ja, hallo.");
    await vi.advanceTimersByTimeAsync(100);
    // Not spoken over the question, so timing has nothing to say: the reading itself is no yes.
    expect(events.filter((event) => event.kind === "turn" && event.speaker === "target")).toEqual([
      { kind: "turn", transferId: "t-1", speaker: "target", text: "Ja, hallo." },
    ]);
    // The record shows what the model called the reply, and that its yes was not taken.
    expect(events.filter((event) => event.kind === "decision")).toMatchObject([
      { kind: "decision", transferId: "t-1", decision: "unclear", attempt: 1, reply: "answer", greets: true, modelDecision: "yes" },
    ]);
    expect(lines.some((line) => line.includes("read the reply as unclear (reply answer, greets, the model said yes)"))).toBe(true);
    expect(call.decisions()).toEqual([]);
    expect(fake.log).not.toContain("say Ich stelle Sie jetzt durch.");
    expect(fake.log).toContain("say Können Sie das Gespräch jetzt übernehmen?");
    // They say nothing more: the consultation runs out, and the caller is offered a callback.
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
  });

  it("logs what the model called a reply on a call that has no trace too", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ reply: "answer", decision: "no", say: "Thank you, goodbye." }]);
    const lines: string[] = [];
    const outcome = warmTransfer(
      { messages: call.runtime.messages, host: fake.host, log: (line) => lines.push(line), timing: TIMING },
      REQUEST,
    );
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("No, not now.");
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(lines.some((line) => line.includes("read the reply as no (reply answer, no greeting) in "))).toBe(true);
  });

  it("takes a no the person began over its question", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "no" }], { sayMs: 5_000 });
    const { outcome } = start(call, fake, REQUEST, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(3_000);
    fake.speaks();
    await vi.advanceTimersByTimeAsync(3_000);
    fake.says("Nein, keine Zeit.");
    await vi.advanceTimersByTimeAsync(100);
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "decline" }]);
  });

  it("takes the host's own dial result while it rings, without a decision", async () => {
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    await call.result({ transferId: "t-1", outcome: "no_answer", dialStatus: "NOANSWER" });
    await expect(outcome).resolves.toEqual({ outcome: "no_answer", transferId: "t-1" });
    expect(call.decisions()).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: "ended", transferId: "t-1", decision: "no_answer", reason: "dial_no_answer" });
    expect(fake.log.slice(-3)).toEqual(["leave consultation", "hold stopped", "resume"]);
  });

  it("takes the host's result when the room ends first while the phone still rings", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events, lines } = start(call, fake, REQUEST, { resultWaitMs: 15_000 });
    await vi.advanceTimersByTimeAsync(0);
    // The host ends the room right after the dial, and sends its result a few seconds later.
    fake.target({ type: "lost", message: "the agent lost the consultation room (room deleted)" });
    await vi.advanceTimersByTimeAsync(4_600);
    expect(call.decisions()).toEqual([]);
    await call.result({ transferId: "t-1", outcome: "no_answer", dialStatus: "NOANSWER" });
    await expect(outcome).resolves.toEqual({ outcome: "no_answer", transferId: "t-1" });
    expect(call.decisions()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "no_answer", reason: "dial_no_answer" });
    expect(lines.some((line) => line.includes("waiting up to 15000 ms for the host's result"))).toBe(true);
  });

  it("takes the host's result when the room is gone before the agent could join it", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([], { join: "fail" });
    const { outcome } = start(call, fake, REQUEST, { resultWaitMs: 15_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.decisions()).toEqual([]);
    await call.result({ transferId: "t-1", outcome: "busy", dialStatus: "BUSY" });
    await expect(outcome).resolves.toEqual({ outcome: "busy", transferId: "t-1" });
    expect(call.decisions()).toEqual([]);
  });

  it("fails when the room ended while ringing and no result came in time", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake, REQUEST, { resultWaitMs: 15_000 });
    await vi.advanceTimersByTimeAsync(0);
    fake.target({ type: "lost", message: "the agent lost the consultation room (room deleted)" });
    await vi.advanceTimersByTimeAsync(14_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", transferId: "t-1" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "error" });
  });

  it("leaves a consultation room it finished joining after the transfer had ended", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([], { joinMs: 5_000 });
    const { outcome } = start(call, fake);
    await vi.advanceTimersByTimeAsync(1_000);
    // The line is busy while the agent is still joining the room.
    await call.result({ transferId: "t-1", outcome: "busy", dialStatus: "BUSY" });
    await expect(outcome).resolves.toMatchObject({ outcome: "busy" });
    expect(fake.log).not.toContain("leave consultation");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fake.log.filter((line) => line === "leave consultation")).toHaveLength(1);
  });

  it("does not take the host's report that the person picked up for the hand-off", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "no", say: "Thank you, goodbye." }]);
    const { outcome, lines } = start(call, fake);
    await untilJoined(fake);
    await call.result({ transferId: "t-1", outcome: "answered" });
    fake.joined();
    await call.result({ transferId: "t-1", outcome: "answered" });
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("No, not now.");
    // The consultation went on, and the caller is back with the agent.
    await expect(outcome).resolves.toMatchObject({ outcome: "declined" });
    expect(fake.log.at(-1)).toBe("resume");
    expect(lines.filter((line) => line.includes('reported "answered" before the agent asked it to connect'))).toHaveLength(2);
  });

  it("ends the person's call when the caller hangs up during the consultation", async () => {
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.callerLeaves();
    await expect(outcome).resolves.toMatchObject({ outcome: "failed" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
  });

  it("ends the person's call when the caller hangs up while it rings", async () => {
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    fake.callerLeaves();
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("hung up") });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "caller_left" });
  });

  it("puts nobody through when the caller hangs up while the closing line plays", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes", say: "Putting them through." }], { sayMs: 1_000 });
    const { outcome, events } = start(call, fake, REQUEST, { greetingMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    fake.joined();
    await vi.advanceTimersByTimeAsync(1_500);
    fake.says("Yes, sure.");
    // The closing line plays from 1.5 s to 2.5 s; the caller leaves in the middle of it.
    await vi.advanceTimersByTimeAsync(500);
    expect(call.decisions()).toEqual([]);
    fake.callerLeaves();
    await vi.advanceTimersByTimeAsync(500);
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("hung up") });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "caller_left" });
  });

  it("takes the host's word that the person is with the caller, once it asked for that", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Yes.");
    await waitFor(() => expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]));
    await call.result({ transferId: "t-1", outcome: "answered" });
    await expect(outcome).resolves.toMatchObject({ outcome: "answered", transferId: "t-1" });
    // Handed off: the agent has left the consultation, and then the call.
    expect(fake.log.slice(-3)).toEqual(["leave consultation", "leave call", "hold stopped"]);
  });

  it("reads a failed or declined dial as the host reports it", async () => {
    const failed = phoneCall();
    const first = fakeHost();
    const failing = start(failed, first);
    await untilJoined(first);
    await failed.result({ transferId: "t-1", outcome: "failed", dialStatus: "CONGESTION" });
    await expect(failing.outcome).resolves.toEqual({ outcome: "failed", transferId: "t-1", message: "The transfer call failed." });
    expect(failing.lines.some((line) => line.includes("dial status CONGESTION"))).toBe(true);
    expect(failing.events.at(-1)).toMatchObject({ kind: "ended", decision: "failed", reason: "dial_failed" });

    const declined = phoneCall();
    const second = fakeHost();
    const declining = start(declined, second);
    await untilJoined(second);
    await declined.result({ transferId: "t-1", outcome: "declined" });
    await expect(declining.outcome).resolves.toEqual({ outcome: "declined", transferId: "t-1" });
    expect(failed.decisions()).toEqual([]);
    expect(declined.decisions()).toEqual([]);
  });

  it("gives up on a person who never arrives, with no result from the host either", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake, { ...REQUEST, ringTimeoutSeconds: 10 });
    // The ring time and the margin a result may take after it.
    await vi.advanceTimersByTimeAsync(39_990);
    expect(call.decisions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(outcome).resolves.toEqual({ outcome: "no_answer", transferId: "t-1" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
    expect(events.at(-1)).toEqual({ kind: "ended", transferId: "t-1", decision: "no_answer", reason: "dial_no_answer" });
  });

  it("returns to the caller when the host reports the person gone after their yes", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Yes.");
    await waitFor(() => expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]));
    await call.result({ transferId: "t-1", outcome: "no_answer" });
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("did not put them through") });
    expect(fake.log.at(-1)).toBe("resume");
  });

  it("hangs up on a mailbox without a word", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "voicemail", say: "Never said." }]);
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("You have reached the mailbox of the sales team. Leave a message after the tone.");
    await expect(outcome).resolves.toMatchObject({ outcome: "no_answer" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "no_answer" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "no_answer", reason: "voicemail" });
    expect(fake.log).not.toContain("say Never said.");
  });

  it("reads a person who hangs up during the consultation as declined", async () => {
    const call = phoneCall();
    const fake = fakeHost();
    const { outcome, events } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.target({ type: "left" });
    await expect(outcome).resolves.toEqual({ outcome: "declined", transferId: "t-1" });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "decline" }]);
    expect(events.at(-1)).toMatchObject({ kind: "ended", decision: "decline", reason: "target_left" });
  });

  it("fails when the agent cannot join the consultation room, and when the model fails", async () => {
    const call = phoneCall();
    const failing = start(call, fakeHost([], { join: "fail" }));
    await expect(failing.outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("join") });
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
    expect(failing.lines.join("\n")).not.toContain("secret");

    const second = phoneCall();
    const fake = fakeHost([new Error("model down")]);
    const { outcome } = start(second, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Yes?");
    await expect(outcome).resolves.toMatchObject({ outcome: "failed" });
    expect(second.decisions()).toEqual([{ transferId: "t-1", decision: "failed" }]);
  });

  it("returns to the caller when the person agreed but never arrives", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes", say: "Putting them through." }]);
    const { outcome } = start(call, fake);
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`));
    fake.says("Yes, put them through.");
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("did not put them through") });
    expect(fake.log.at(-1)).toBe("resume");
  });

  it("waits 45 s for the host to put the person through before it takes the caller back", async () => {
    vi.useFakeTimers();
    const call = phoneCall();
    const fake = fakeHost([{ decision: "yes" }]);
    const { outcome } = start(call, fake, REQUEST, { connectMs: CONNECT_WAIT_MS });
    await vi.advanceTimersByTimeAsync(10);
    fake.joined();
    fake.says("Hello?");
    await vi.advanceTimersByTimeAsync(10);
    fake.says("Yes.");
    await vi.advanceTimersByTimeAsync(10);
    expect(call.decisions()).toEqual([{ transferId: "t-1", decision: "connect" }]);
    let over = false;
    void outcome.then(() => (over = true));
    // A host may still be moving the person well past 30 s.
    await vi.advanceTimersByTimeAsync(44_900);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", message: expect.stringContaining("did not put them through") });
  });

  it("passes a refusal through and dials nobody", async () => {
    const call = phoneCall(() => ({ code: "consult_unavailable", message: "no consultation rooms on this host" }));
    const fake = fakeHost();
    const { outcome } = start(call, fake);
    await expect(outcome).resolves.toEqual({
      outcome: "refused",
      code: "consult_unavailable",
      message: "no consultation rooms on this host",
    });
    expect(fake.log).toEqual(["pause", "announce One moment please.", "hold", "hold stopped", "resume"]);
  });

  it("ends what the host dialed when its acceptance carries no consultation ticket", async () => {
    const call = phoneCall(() => ({ transferId: "t-3" }));
    const { outcome } = start(call, fakeHost());
    await expect(outcome).resolves.toMatchObject({ outcome: "failed", code: "transfer_invalid_reply", transferId: "t-3" });
    expect(call.decisions()).toEqual([{ transferId: "t-3", decision: "failed" }]);
  });
});

describe("<TransferCallTool warm>", () => {
  it("asks the model for a brief and refuses a call without one", async () => {
    const call = phoneCall();
    const definition = call.runtime.snapshot().context.tools.find((tool) => tool.name === "transfer_call")!;
    expect(definition.inputSchema).toMatchObject({ required: ["announce", "brief"], properties: { brief: { type: "string" } } });
    expect(definition.description).toContain("asking them first");
    // The tool speaks to both: a model told that it says these lines tends to speak them itself.
    expect(definition.description).toContain("The tool says your announcement to the caller");
    const fields = definition.inputSchema.properties as Record<string, { description?: string }>;
    expect(fields.announce!.description).toContain("do not say it yourself");
    expect(fields.brief!.description).toContain("the tool says to the person");
    expect(fields.brief!.description).toContain("do not say it yourself");
    const { result } = await call.runtime.callTool("transfer_call", { announce: "One moment please." });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("brief");
    expect(call.sent).toHaveLength(0);
  });

  it("refuses before dialing on a call whose voice host cannot consult", async () => {
    const call = phoneCall();
    const { result } = await call.runtime.callTool("transfer_call", { announce: "One moment please.", brief: BRIEF });
    expect(result.message).toContain("not available on this call");
    expect(call.sent).toHaveLength(0);
  });

  it("runs the consultation through the attached voice host", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "no", say: "Thank you, goodbye." }]);
    attachWarmTransferHost(call.runtime.info, fake.host);
    const pending = call.runtime.callTool("transfer_call", { announce: "One moment please.", brief: BRIEF });
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`), { timeout: 4_000 });
    fake.says("I am in a meeting, sorry.");
    const { result } = await pending;
    expect(result.message).toContain("cannot take the call now");
    expect(result.message).toContain('"Hello? I am in a meeting, sorry."');
    expect(result.message).toContain("callback");
  });

  it("tells the model not to ask a person again who just declined, unless the caller asks for it", () => {
    // On a real call the agent offered a callback, the caller said only "Ja, hallo.", and the
    // agent announced a second transfer to the person who had just said no.
    const declined = transferToolResult({ outcome: "declined", targetReply: "Nein, gerade nicht." }).message;
    expect(declined).toContain("Do not transfer to them again in this call unless the caller asks you to try once more");
    expect(declined).toContain("callback");
    // Nobody answering is no refusal: trying again is the agent's to judge.
    expect(transferToolResult({ outcome: "no_answer" }).message).not.toContain("Do not transfer to them again");
    expect(transferToolResult({ outcome: "busy" }).message).not.toContain("Do not transfer to them again");
  });

  it("says in the log that onEnded is not used by a warm transfer, and still makes the transfer", async () => {
    const call = phoneCall();
    const fake = fakeHost([{ decision: "no", say: "Goodbye." }]);
    attachWarmTransferHost(call.runtime.info, fake.host);
    const lines: string[] = [];
    const pending = transferCall(
      {
        messages: call.runtime.messages,
        info: () => call.runtime.info.snapshot(),
        warm: () => warmTransferHostOf(call.runtime.info),
        error: (line) => lines.push(line),
      },
      { to: "+493012345678", announce: "One moment please.", warm: { brief: BRIEF }, onEnded: { action: "end_call", goodbye: "Bye." } },
    );
    await untilJoined(fake);
    fake.joined();
    fake.says("Hello?");
    await waitFor(() => expect(fake.log).toContain(`say ${BRIEF}`), { timeout: 4_000 });
    fake.says("No.");
    await expect(pending).resolves.toMatchObject({ outcome: "declined" });
    expect(lines.filter((line) => line.includes("onEnded is not used by a warm transfer"))).toHaveLength(1);
  });

  it("records that the agent left the call once a warm transfer put the caller through", () => {
    const warm = transferToolResult({ outcome: "answered", transferId: "t-1" }, true).message;
    expect(warm).toContain("You have left the call");
    // Nothing asks the model for a turn it does not get.
    expect(warm).not.toContain("skip_turn");
    // A transfer that did not ask first keeps the agent on the call, quiet.
    expect(transferToolResult({ outcome: "answered", transferId: "t-1" }).message).toContain("call skip_turn");
  });

  it("tells the model what each warm outcome means", () => {
    expect(transferToolResult({ outcome: "declined" }).message).toContain("cannot take the call now");
    expect(transferToolResult({ outcome: "no_answer", targetReply: "Mailbox of the sales team." }).message).toContain(
      "Mailbox of the sales team.",
    );
  });
});
