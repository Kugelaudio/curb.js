import { initializeLogger, telemetry, voice } from "@livekit/agents";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logInfo } from "../server/log.js";
import { LoudnessVAD } from "../test-fixtures/relay-voice.js";
import type { WarmVoiceRunner } from "./direct-join.js";
import { rehearse } from "./rehearsal.js";

const warm = () => ({ vad: new LoudnessVAD(), settings: {} as WarmVoiceRunner["settings"] });

describe("rehearse", () => {
  beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));
  afterEach(() => {
    trace.disable();
    context.disable();
    vi.restoreAllMocks();
  });

  it("serves whole calls on the real voice path, with no call lines and no trace", async () => {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await rehearse(warm());

    // Whatever went wrong in a practice call, a timeout included, would be an error line.
    expect(error.mock.calls).toEqual([]);
    expect(log.mock.calls).toEqual([]);
    expect(exporter.getFinishedSpans()).toEqual([]);
    // Real calls are logged and traced again.
    logInfo("voice", "a real call");
    trace.getTracer("test").startSpan("a real call").end();
    telemetry.tracer.startSpan({ name: "LiveKit's part of it" }).end();
    expect(log).toHaveBeenCalledTimes(1);
    expect(exporter.getFinishedSpans()).toHaveLength(2);
  });

  it("lets the runner become ready when a practice call fails or hangs, and says why", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await rehearse(warm(), { call: async () => Promise.reject(new Error("no voice")) });
    await rehearse(warm(), { call: () => new Promise(() => {}), timeoutMs: 10 });
    expect(error.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining("no voice"),
      expect.stringContaining("not done after 10 ms"),
    ]);
  });

  it("hangs up a call it gives up before the runner becomes ready, and starts no other", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    let hungUp = false;
    const call = vi.fn(async (_vad: unknown, signal: AbortSignal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
      hungUp = true;
      throw new Error("late");
    });
    await rehearse(warm(), { call, timeoutMs: 10 });
    expect(hungUp).toBe(true);
    expect(call).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each([1, 60, 200])("closes the real call when it runs out of time after %i ms", async (timeoutMs) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const close = vi.spyOn(voice.AgentSession.prototype, "close");
    await rehearse(warm(), { timeoutMs });
    // Cut in the middle of its line, the call may warn about that too.
    expect(error.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining(`not done after ${timeoutMs} ms`));
    expect(close).toHaveBeenCalled();
  });

  it("does not practise for a speech-to-speech agent, whose calls take another path", async () => {
    const call = vi.fn(async () => {});
    await rehearse({ ...warm(), settings: null }, { call });
    expect(call).not.toHaveBeenCalled();
  });
});
