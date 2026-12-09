import { once } from "node:events";
import { initializeLogger, voice } from "@livekit/agents";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
const fastWaitFor = <T,>(cb: () => T | Promise<T>, opts?: Parameters<typeof vi.waitFor>[1]): Promise<T> =>
  vi.waitFor(cb, typeof opts === "number" ? { interval: 2, timeout: opts } : { interval: 2, ...opts });
import { phoneCallInfo } from "../../phone-call.js";
import {
  Agent,
  AgentAuthoringError,
  AgentSiteRuntime,
  TransferCallTool,
  useTransferCall,
  type TransferCall,
  type TransferEnded,
  type TransferEndedOption,
} from "../../index.js";
import { attachCallTrace, type CallTrace } from "../../call-trace.js";
import type { OutgoingHostMessage } from "../../messages.js";
import { CALL_TRANSFER_RESULT_MESSAGE, attachTransferAudio, transferToolResult, type TransferAudio } from "./index.js";
import { decideTransferEnded } from "./ended.js";
import { KugelTTS } from "../../server/voice/livekit-host/kugel-tts-plugin.js";
import { createTransferAudio, synthesizedFrames } from "../../server/voice/livekit-host/transfer-audio.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Transfers({ onTransfer, onEnded }: { onTransfer: (transfer: TransferCall) => void; onEnded?: TransferEndedOption }) {
  onTransfer(useTransferCall());
  return <TransferCallTool to="+493012345678" ringTimeoutSeconds={20} {...(onEnded ? { onEnded } : {})} />;
}

/** A runtime on a phone call whose host answers `call.transfer` with `reply`. */
function phoneCall(
  options: {
    reply?: (message: OutgoingHostMessage) => Record<string, unknown> | null;
    /** `"withheld"`: a phone call whose caller withheld their number. */
    phone?: boolean | "withheld";
    host?: boolean;
    audio?: TransferAudio;
    onSend?: (message: OutgoingHostMessage) => void;
    /** The `<TransferCallTool>`'s `onEnded`. */
    onEnded?: TransferEndedOption;
  } = {},
) {
  let transfer: TransferCall | undefined;
  const runtime = new AgentSiteRuntime(
    <Agent>
      <Transfers onTransfer={(value) => (transfer = value)} {...(options.onEnded ? { onEnded: options.onEnded } : {})} />
    </Agent>,
  );
  if (options.audio) attachTransferAudio(runtime.info, options.audio);
  if (options.phone === "withheld") {
    runtime.updateInfo({ "caller.identity": "caller-1", ...phoneCallInfo({ toE164: "+493012345678", fromWithheld: true }) });
  } else if (options.phone !== false) {
    runtime.updateInfo({ "caller.identity": "sip_caller-1", "caller.phoneNumber": "+491701234567" });
  }
  const sent: OutgoingHostMessage[] = [];
  if (options.host !== false) {
    runtime.messages.connectHost((message) => {
      sent.push(message);
      options.onSend?.(message);
      const payload = options.reply?.(message);
      if (payload) {
        queueMicrotask(() => void runtime.messages.deliver("host", { id: "r-1", key: "reply", payload, inReplyTo: message.id }));
      }
      return true;
    });
  }
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  return { runtime, sent, errors, transfer: () => transfer! };
}

const result = (runtime: AgentSiteRuntime, payload: Record<string, unknown>) =>
  runtime.messages.deliver("host", { id: "res-1", key: CALL_TRANSFER_RESULT_MESSAGE, payload });

/** The voice host's side of a transfer, recording into `log`; `announce` resolves once `played()` is called. */
function fakeAudio(log: string[]) {
  let played: () => void = () => {};
  const audio: TransferAudio = {
    announce: async (text) => {
      log.push(`announce ${text}`);
      await new Promise<void>((resolve) => (played = resolve));
      log.push("announce played");
    },
    ringback: () => {
      log.push("ringback");
      return () => log.push("ringback stopped");
    },
  };
  return { audio, played: () => played() };
}

const ANNOUNCE = "One moment, I am connecting you to our sales team.";

describe("useTransferCall", () => {
  it("sends call.transfer, then resolves with the matching call.transfer.result", async () => {
    const { runtime, sent, transfer } = phoneCall({ reply: () => ({ transferId: "t-1" }) });
    const pending = transfer()({ to: "+49 30 1234 5678", ringTimeoutSeconds: 15 });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ name: "call.transfer", expectsReply: true, payload: { to: "+49 30 1234 5678", ringTimeoutSeconds: 15 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "other", outcome: "answered", dialStatus: "ANSWER" });
    await result(runtime, { transferId: "t-1", outcome: "busy", dialStatus: "BUSY" });
    await expect(pending).resolves.toEqual({ outcome: "busy", transferId: "t-1" });
  });

  it("takes a result that arrived with the acceptance", async () => {
    const { runtime, transfer } = phoneCall({
      reply: (message) => {
        queueMicrotask(() => void result(runtime, { transferId: "t-2", outcome: "answered", dialStatus: "ANSWER" }));
        void message;
        return { transferId: "t-2" };
      },
    });
    await expect(transfer()({ to: "+493012345678" })).resolves.toEqual({ outcome: "answered", transferId: "t-2" });
  });

  it("puts through a caller who withheld their number: a phone call without a known number", async () => {
    const { runtime, transfer, sent } = phoneCall({
      phone: "withheld",
      reply: () => {
        queueMicrotask(() => void result(runtime, { transferId: "t-3", outcome: "answered", dialStatus: "ANSWER" }));
        return { transferId: "t-3" };
      },
    });
    await expect(transfer()({ to: "+493012345678" })).resolves.toEqual({ outcome: "answered", transferId: "t-3" });
    expect(sent).toHaveLength(1);
  });

  it("resolves a refusal and logs one line, naming the plan feature for upgrade_required", async () => {
    const { transfer, errors } = phoneCall({
      reply: () => ({ code: "upgrade_required", message: "Upgrade to use outbound calls.", feature: "outbound-calls" }),
    });
    const outcome = await transfer()({ to: "+493012345678" });
    expect(outcome).toMatchObject({ outcome: "refused", code: "upgrade_required" });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain("Call transfer needs a paid plan (plan feature outbound-calls)");
  });

  it("refuses outside a phone call without asking the host", async () => {
    const browser = phoneCall({ phone: false });
    const outcome = await browser.transfer()({ to: "+493012345678" });
    expect(outcome).toMatchObject({ outcome: "refused", code: "transfer_unsupported_session" });
    expect(outcome.message).toContain("phone calls only");
    expect(browser.sent).toHaveLength(0);

    const preview = phoneCall({ host: false });
    await expect(preview.transfer()({ to: "+493012345678" })).resolves.toMatchObject({
      outcome: "refused",
      code: "transfer_unsupported_session",
    });
  });

  it("resolves failed transfer_no_reply when the reply or the result never comes", async () => {
    vi.useFakeTimers();
    const silent = phoneCall({ reply: () => null });
    const noReply = silent.transfer()({ to: "+493012345678" });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(noReply).resolves.toMatchObject({ outcome: "failed", code: "transfer_no_reply" });

    const accepted = phoneCall({ reply: () => ({ transferId: "t-3" }) });
    const noResult = accepted.transfer()({ to: "+493012345678", ringTimeoutSeconds: 10 });
    await vi.advanceTimersByTimeAsync(39_000);
    let settled = false;
    void noResult.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(noResult).resolves.toEqual(expect.objectContaining({ outcome: "failed", code: "transfer_no_reply", transferId: "t-3" }));
  });

  it("says the announcement before it asks for the transfer, then rings until the outcome", async () => {
    const log: string[] = [];
    const { audio, played } = fakeAudio(log);
    const { runtime, transfer } = phoneCall({
      audio,
      reply: () => ({ transferId: "t-5" }),
      onSend: (message) => log.push(`send ${message.name}`),
    });
    const pending = transfer()({ to: "+493012345678", announce: `  ${ANNOUNCE} ` });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing is dialed while the announcement still plays.
    expect(log).toEqual([`announce ${ANNOUNCE}`]);
    played();
    await fastWaitFor(() => expect(log).toContain("send call.transfer"));
    expect(log).toEqual([`announce ${ANNOUNCE}`, "announce played", "ringback", "send call.transfer"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-5", outcome: "answered", dialStatus: "ANSWER" });
    await expect(pending).resolves.toEqual({ outcome: "answered", transferId: "t-5" });
    expect(log.at(-1)).toBe("ringback stopped");
  });

  it("continues a transfer after synthesis fails without closing the LiveKit session", async () => {
    initializeLogger({ pretty: false, level: "warn" });
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const { port } = wss.address() as { port: number };
    wss.on("connection", (socket) => {
      socket.once("message", () => socket.send(JSON.stringify({ error: "Voice unavailable" })));
    });
    const engine = new KugelTTS({
      apiBase: `http://127.0.0.1:${port}`,
      apiKey: "test-key",
      voiceId: 1072,
      modelId: "kugel-3.5",
      sampleRate: 24000,
      language: "en",
    });
    const session = new voice.AgentSession({
      tts: engine,
      vad: null,
      turnHandling: { turnDetection: null },
      connOptions: { maxUnrecoverableErrors: 0 },
    });
    const audio = createTransferAudio({
      publish: async () => ({
        captureFrame: async () => { await new Promise((resolve) => setTimeout(resolve, 0)); },
        waitForPlayout: async () => true,
        clearQueue: () => {},
        close: async () => {},
      }),
      synthesize: (text) => synthesizedFrames(engine, text),
      log: () => {},
    });
    try {
      await session.start({ agent: new voice.Agent({ instructions: "Handle a call." }) });
      const { errors, runtime, sent, transfer } = phoneCall({
        audio,
        reply: () => {
          queueMicrotask(() => void result(runtime, { transferId: "t-5", outcome: "answered", dialStatus: "ANSWER" }));
          return { transferId: "t-5" };
        },
      });
      await expect(transfer()({ to: "+493012345678", announce: ANNOUNCE })).resolves.toMatchObject({ outcome: "answered" });
      expect(sent).toHaveLength(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("Voice unavailable"));
      expect(session._closingSignal.aborted).toBe(false);
    } finally {
      await audio.close();
      await session.close();
      await engine.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("says nothing without an announcement, but still rings", async () => {
    const log: string[] = [];
    const { audio } = fakeAudio(log);
    const { runtime, sent, transfer } = phoneCall({ audio, reply: () => ({ transferId: "t-6" }) });
    const pending = transfer()({ to: "+493012345678" });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload).toEqual({ to: "+493012345678" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-6", outcome: "no_answer", dialStatus: "NOANSWER" });
    await expect(pending).resolves.toMatchObject({ outcome: "no_answer" });
    expect(log).toEqual(["ringback", "ringback stopped"]);
  });

  it("stops the ringback on every outcome", async () => {
    const cases: Array<{ outcome: string; reply: Record<string, unknown>; result?: Record<string, unknown> }> = [
      { outcome: "answered", reply: { transferId: "t" }, result: { transferId: "t", outcome: "answered" } },
      { outcome: "no_answer", reply: { transferId: "t" }, result: { transferId: "t", outcome: "no_answer" } },
      { outcome: "busy", reply: { transferId: "t" }, result: { transferId: "t", outcome: "busy" } },
      { outcome: "failed", reply: { transferId: "t" }, result: { transferId: "t", outcome: "failed", dialStatus: "FAILED" } },
      { outcome: "refused", reply: { code: "transfer_in_progress", message: "Already transferring." } },
    ];
    for (const { outcome, reply, result: payload } of cases) {
      const log: string[] = [];
      const { audio } = fakeAudio(log);
      const call = phoneCall({ audio, reply: () => reply });
      const pending = call.transfer()({ to: "+493012345678" });
      await fastWaitFor(() => expect(call.sent).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (payload) await result(call.runtime, payload);
      await expect(pending).resolves.toMatchObject({ outcome });
      expect(log, outcome).toEqual(["ringback", "ringback stopped"]);
    }
  });

  it("neither announces nor rings outside a phone call", async () => {
    const log: string[] = [];
    const { audio } = fakeAudio(log);
    const browser = phoneCall({ audio, phone: false });
    await expect(browser.transfer()({ to: "+493012345678", announce: ANNOUNCE })).resolves.toMatchObject({
      outcome: "refused",
    });
    const preview = phoneCall({ audio, host: false });
    await expect(preview.transfer()({ to: "+493012345678", announce: ANNOUNCE })).resolves.toMatchObject({
      outcome: "refused",
    });
    expect(log).toEqual([]);
  });

  it("throws TypeError only for a bad argument", async () => {
    const { transfer } = phoneCall();
    await expect(transfer()({ to: "+493012345678", announce: "   " })).rejects.toBeInstanceOf(TypeError);
    await expect(transfer()({ to: "+493012345678", announce: 42 as unknown as string })).rejects.toBeInstanceOf(TypeError);
    await expect(transfer()({ to: "sales" })).rejects.toBeInstanceOf(TypeError);
    await expect(transfer()({ to: "+493012345678", ringTimeoutSeconds: 5 })).rejects.toBeInstanceOf(TypeError);
    await expect(transfer()({ to: "+493012345678", ringTimeoutSeconds: 12.5 })).rejects.toBeInstanceOf(TypeError);
    await expect(
      transfer()({ to: "+493012345678", onEnded: { action: "hang_up" } as unknown as TransferEndedOption }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("hands its onEnded function the answered transfer once the target leaves", async () => {
    const seen: TransferEnded[] = [];
    const { runtime, sent, transfer } = phoneCall({ reply: () => ({ transferId: "t-5" }) });
    const pending = transfer()({
      to: " +49 30 1234 5678 ",
      onEnded: (ended) => {
        seen.push(ended);
        return { action: "end_call" };
      },
    });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-5", outcome: "answered", dialStatus: "ANSWER" });
    await expect(pending).resolves.toMatchObject({ outcome: "answered" });
    // The host channel never sees onEnded: it stays with the agent.
    expect(sent[0]!.payload).toEqual({ to: "+49 30 1234 5678" });
    await expect(decideTransferEnded(runtime.info)).resolves.toEqual({ action: "end_call" });
    expect(seen).toEqual([{ to: "+49 30 1234 5678", transferId: "t-5" }]);
  });
});

describe("TransferCallTool", () => {
  it("transfers and tells the model the outcome in plain words", async () => {
    const { runtime, sent } = phoneCall({ reply: () => ({ transferId: "t-4" }) });
    expect(runtime.snapshot().context.tools.map((tool) => tool.name)).toContain("transfer_call");
    const call = runtime.callTool("transfer_call", { announce: ANNOUNCE });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload).toEqual({ to: "+493012345678", ringTimeoutSeconds: 20 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-4", outcome: "no_answer", dialStatus: "NOANSWER" });
    const { result: toolResult } = await call;
    expect(toolResult.message).toContain("Nobody answered");
  });

  it("applies its onEnded once an answered transfer's target leaves, and only then", async () => {
    const goodbye = { action: "end_call", goodbye: "Thank you for calling. Goodbye!" } as const;
    const { runtime, sent } = phoneCall({ onEnded: goodbye, reply: () => ({ transferId: `t-${sent.length}` }) });

    const busy = runtime.callTool("transfer_call", { announce: ANNOUNCE });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-1", outcome: "busy", dialStatus: "BUSY" });
    await busy;
    await expect(decideTransferEnded(runtime.info)).resolves.toEqual({ action: "continue" });

    const answered = runtime.callTool("transfer_call", { announce: ANNOUNCE });
    await fastWaitFor(() => expect(sent).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-2", outcome: "answered", dialStatus: "ANSWER" });
    await answered;
    await expect(decideTransferEnded(runtime.info)).resolves.toEqual(goodbye);
  });

  it("applies its onEnded when the target leaves before the answered result arrives", async () => {
    const { runtime, sent } = phoneCall({ onEnded: { action: "end_call" }, reply: () => ({ transferId: "t-6" }) });
    const call = runtime.callTool("transfer_call", { announce: ANNOUNCE });
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Accepted, the target joined and left; the result is still on its way.
    await expect(decideTransferEnded(runtime.info)).resolves.toEqual({ action: "end_call" });
    await result(runtime, { transferId: "t-6", outcome: "answered", dialStatus: "ANSWER" });
    await call;
    // The late result tracks nothing a later transfer could pick up.
    await expect(decideTransferEnded(runtime.info)).resolves.toEqual({ action: "continue" });
  });

  it("asks the model for its announcement and says it before dialing", async () => {
    const log: string[] = [];
    const { audio, played } = fakeAudio(log);
    const { runtime, sent } = phoneCall({ audio, reply: () => ({ transferId: "t-8" }) });
    const definition = runtime.snapshot().context.tools.find((tool) => tool.name === "transfer_call")!;
    expect(definition.inputSchema).toMatchObject({ required: ["announce"], properties: { announce: { type: "string" } } });
    const announceField = (definition.inputSchema.properties as Record<string, { description?: string }>).announce!;
    expect(announceField.description).toContain("before");
    // The tool says it: a model told that it says the sentence tends to speak it and never call.
    expect(announceField.description).toContain("the tool says to the caller");
    expect(announceField.description).toContain("do not say it yourself");
    expect(definition.description).toContain("The tool says your announcement to the caller");
    const call = runtime.callTool("transfer_call", { announce: ANNOUNCE });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual([`announce ${ANNOUNCE}`]);
    expect(sent).toHaveLength(0);
    played();
    await fastWaitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload).toEqual({ to: "+493012345678", ringTimeoutSeconds: 20 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await result(runtime, { transferId: "t-8", outcome: "busy", dialStatus: "BUSY" });
    expect((await call).result.message).toContain("busy");
    expect(log).toEqual([`announce ${ANNOUNCE}`, "announce played", "ringback", "ringback stopped"]);
  });

  it("refuses a call without an announcement, so the model calls again with one", async () => {
    const log: string[] = [];
    const { audio } = fakeAudio(log);
    const { runtime, sent } = phoneCall({ audio, reply: () => ({ transferId: "t-9" }) });
    for (const input of [{}, { announce: "" }, { announce: "   " }]) {
      const { result: refusal } = await runtime.callTool("transfer_call", input);
      expect(refusal.ok).toBe(false);
      expect(refusal.message).toContain("announce");
      expect(refusal.message).toContain("Nobody was called");
    }
    expect(sent).toHaveLength(0);
    expect(log).toEqual([]);
  });

  it("says each outcome so the model can tell the caller", () => {
    expect(transferToolResult({ outcome: "answered" }).message).toContain("call skip_turn");
    expect(transferToolResult({ outcome: "busy" }).message).toContain("busy");
    expect(transferToolResult({ outcome: "refused", code: "transfer_unsupported_session" }).message).toContain("phone call");
  });

  it("reports each transfer and its outcome to the call's trace", async () => {
    const outcomes: string[] = [];
    const callTrace = { transfer: vi.fn(() => ({ outcome: (outcome: string) => outcomes.push(outcome) })) } as unknown as CallTrace;

    // No host to dial: refused before anything was asked.
    const refused = phoneCall({ host: false });
    attachCallTrace(refused.runtime.info, callTrace);
    await refused.transfer()({ to: "+493012345678" });

    // The host accepts, then nobody picks up.
    const dialed = phoneCall({
      reply: () => ({ transferId: "t-1" }),
      onSend: () => queueMicrotask(() => void dialed.runtime.messages.deliver("host", {
        id: "m-1",
        key: CALL_TRANSFER_RESULT_MESSAGE,
        payload: { transferId: "t-1", outcome: "no_answer" },
      })),
    });
    attachCallTrace(dialed.runtime.info, callTrace);
    await dialed.transfer()({ to: "+493012345678" });

    expect(callTrace.transfer).toHaveBeenCalledTimes(2);
    expect(callTrace.transfer).toHaveBeenLastCalledWith("+493012345678");
    expect(outcomes).toEqual(["refused", "no_answer"]);
  });

  it("refuses a bad number or onEnded when it renders", () => {
    expect(() => new AgentSiteRuntime(<Agent><TransferCallTool to="claims" /></Agent>)).toThrow(AgentAuthoringError);
    const onEnded = { action: "end_call", goodbye: "" } as const;
    expect(() => new AgentSiteRuntime(<Agent><TransferCallTool to="+493012345678" onEnded={onEnded} /></Agent>)).toThrow(
      AgentAuthoringError,
    );
  });
});
