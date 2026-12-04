import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentSession } from "../../agent-session.js";
import { callTraceOf } from "../../call-trace.js";
import { createInsuranceDemoRuntime } from "../../test-fixtures/insurance-runtime.js";
import type { AgentSessionBundle } from "../connection.js";
import { traceCall } from "./call-tracing.js";
import type { VoiceSessionHandle } from "./orchestration.js";

const exporter = new InMemorySpanExporter();
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
});

afterAll(() => {
  trace.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

function bundle(): AgentSessionBundle {
  const runtime = createInsuranceDemoRuntime();
  const session = new AgentSession(runtime, async () => ({ text: "", toolCalls: [] }), {
    traceAttributes: () => ({ "gen_ai.agent.name": "insurance" }),
  });
  return { runtime, session };
}

function handle(): VoiceSessionHandle {
  return { close: vi.fn(async () => {}), clips: {} as VoiceSessionHandle["clips"], sendText: vi.fn(async () => {}), setBundle: vi.fn(), interrupt: vi.fn() };
}

describe("a traced call", () => {
  it("writes what a transfer came to, and the number it went to, in the call's record", async () => {
    const call = bundle();
    const event = vi.fn();
    const reporter = { turn: vi.fn(), event, finish: vi.fn(async () => {}), undelivered: 0 };
    await traceCall({ bundle: call, reporter }, async () => handle());

    callTraceOf(call.runtime.info)!.transfer("+493012345678").outcome("no_answer");

    expect(event).toHaveBeenCalledTimes(1);
    const [name, payload, durationMs] = event.mock.calls[0]!;
    expect([name, payload]).toEqual(["transfer", { outcome: "no_answer", to: "+493012345678" }]);
    expect(durationMs).toBeGreaterThanOrEqual(0);
  });

  it("writes each handoff and callback request in the call's record, and only why on the span", async () => {
    const call = bundle();
    const event = vi.fn();
    const reporter = { turn: vi.fn(), event, finish: vi.fn(async () => {}), undelivered: 0 };
    let closed = () => {};
    await traceCall({ bundle: call, reporter, onClosed: () => {} }, async (options) => {
      closed = options.onClosed!;
      return handle();
    });

    const handoff = { reason: "caller_requested", summary: "Anna Schmidt wants a person.", outcome: "closed" };
    const callback = { name: "Anna Schmidt", phone: "+491701234567", reason: "caller_requested", summary: "Anna Schmidt wants a person." };
    callTraceOf(call.runtime.info)!.handoff(handoff);
    callTraceOf(call.runtime.info)!.callbackRequest(callback);
    closed();

    expect(event.mock.calls).toEqual([
      ["handoff", handoff],
      ["callback_request", callback],
    ]);
    const [root] = exporter.getFinishedSpans();
    expect(root!.events.map((span) => [span.name, span.attributes])).toEqual([
      ["handoff", { "curb.handoff.reason": "caller_requested", "curb.handoff.outcome": "closed" }],
      ["callback_request", { "curb.handoff.reason": "caller_requested" }],
    ]);
    expect(JSON.stringify(root!.events)).not.toContain("Anna");
  });

  it("writes a warm transfer's decision with its timings in the record and on the span, never what was said", async () => {
    const call = bundle();
    const event = vi.fn();
    const reporter = { turn: vi.fn(), event, finish: vi.fn(async () => {}), undelivered: 0 };
    let closed = () => {};
    await traceCall({ bundle: call, reporter, onClosed: () => {} }, async (options) => {
      closed = options.onClosed!;
      return handle();
    });

    const callTrace = callTraceOf(call.runtime.info)!;
    callTrace.consult({ kind: "turn", transferId: "t-1", speaker: "target", text: "Yes, put Anna through." });
    callTrace.consult({ kind: "decision", transferId: "t-1", decision: "yes", attempt: 1, readMs: 1800, waitedMs: 400, reply: "answer", greets: false });
    closed();

    expect(event.mock.calls).toEqual([
      ["transfer_consult_turn", { transferId: "t-1", speaker: "target", text: "Yes, put Anna through." }, undefined],
      [
        "transfer_consult_decision",
        { transferId: "t-1", decision: "yes", attempt: 1, readMs: 1800, waitedMs: 400, reply: "answer", greets: false },
        undefined,
      ],
    ]);
    const [root] = exporter.getFinishedSpans();
    expect(root!.events.map((span) => [span.name, span.attributes])).toEqual([
      [
        "consult_decision",
        {
          "curb.transfer.decision": "yes",
          "curb.transfer.attempt": 1,
          "curb.transfer.read_ms": 1800,
          "curb.transfer.waited_ms": 400,
          "curb.transfer.reply": "answer",
          "curb.transfer.greets": false,
        },
      ],
    ]);
    expect(JSON.stringify(root!.events)).not.toContain("Anna");
  });

  it("spans the session from before it starts until it has closed", async () => {
    const call = bundle();
    call.runtime.updateInfo({ "call.direction": "inbound" });
    const onClosed = vi.fn();
    let closed = () => {};
    let activeAtStart: string | undefined;

    await traceCall({ bundle: call, onClosed }, async (options) => {
      activeAtStart = trace.getSpan(context.active())?.spanContext().traceId;
      closed = options.onClosed!;
      return handle();
    });
    // The caller joins once the session runs: a phone caller is known by its number only then.
    call.runtime.updateInfo({ "caller.identity": "sip_491701234567", "caller.phoneNumber": "+491701234567" });

    expect(callTraceOf(call.runtime.info)).toBeDefined();
    expect(exporter.getFinishedSpans()).toEqual([]);
    closed();

    const [root] = exporter.getFinishedSpans();
    expect(root!.name).toBe("invoke_agent insurance");
    expect(root!.spanContext().traceId).toBe(activeAtStart);
    expect(root!.attributes).toMatchObject({ "curb.call.channel": "phone", "curb.call.direction": "inbound" });
    // Whether the caller is on a phone, never the number.
    expect(JSON.stringify(root!.attributes)).not.toContain("491701234567");
    expect(callTraceOf(call.runtime.info)).toBeUndefined();
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it("moves with the call onto a rebuilt runtime", async () => {
    const first = bundle();
    const next = bundle();
    const inner = handle();
    const traced = await traceCall({ bundle: first }, async () => inner);
    const callTrace = callTraceOf(first.runtime.info);

    traced.setBundle(next);

    expect(callTraceOf(first.runtime.info)).toBeUndefined();
    expect(callTraceOf(next.runtime.info)).toBe(callTrace);
    expect(inner.setBundle).toHaveBeenCalledExactlyOnceWith(next);
  });

  it("says a caller on the page is on the web, and names no channel for a call nobody joined", async () => {
    const joined = bundle();
    let closed = () => {};
    await traceCall({ bundle: joined, onClosed: () => {} }, async (options) => ((closed = options.onClosed), handle()));
    joined.runtime.updateInfo({ "caller.identity": "web-1" });
    closed();
    await traceCall({ bundle: bundle(), onClosed: () => {} }, async (options) => ((closed = options.onClosed), handle()));
    closed();

    const [web, empty] = exporter.getFinishedSpans();
    expect(web!.attributes["curb.call.channel"]).toBe("web");
    expect(empty!.attributes["curb.call.channel"]).toBeUndefined();
  });

  it("says a caller who withheld their number is on the phone", async () => {
    const withheld = bundle();
    let closed = () => {};
    await traceCall({ bundle: withheld, onClosed: () => {} }, async (options) => ((closed = options.onClosed), handle()));
    withheld.runtime.updateInfo({ "caller.identity": "caller-1", "call.channel": "phone", "caller.phoneNumberWithheld": true });
    closed();
    expect(exporter.getFinishedSpans()[0]!.attributes["curb.call.channel"]).toBe("phone");
  });

  it("leaves the skill the rewound runtime is no longer in", async () => {
    const first = bundle();
    first.runtime.navigate("/property-damage");
    let closed = () => {};
    const traced = await traceCall({ bundle: first, onClosed: () => {} }, async (options) => ((closed = options.onClosed), handle()));

    // Rewound to before the skill was opened: the call is at the agent level again.
    traced.setBundle(bundle());
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["curb.skill /property-damage"]);
    closed();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["curb.skill /property-damage", "invoke_agent insurance"]);
  });

  it("ends the trace of a session that could not start, as a failed call", async () => {
    const call = bundle();
    await expect(traceCall({ bundle: call }, async () => Promise.reject(new Error("no room")))).rejects.toThrow("no room");
    const [root, ...others] = exporter.getFinishedSpans();
    expect(others).toEqual([]);
    expect(root!.name).toBe("invoke_agent insurance");
    expect(root!.status).toEqual({ code: 2 }); // SpanStatusCode.ERROR
    expect(root!.attributes["error.type"]).toBe("Error");
    expect(callTraceOf(call.runtime.info)).toBeUndefined();
  });
});
