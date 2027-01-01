import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { ParticipantKind } from "@livekit/rtc-node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentLlmStreamStep } from "../../../agent-session.js";
import { warmTransferHostOf } from "../../../blocks/transfer-call/warm.js";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { Agent, AgentSiteRuntime, SystemPrompt, Tool, useClient, z } from "../../../index.js";
import { isConfirmationRequest } from "../../../llm/confirmation.js";
import type { AgentRunRequest, AgentRunResponse } from "../../../llm/types.js";
import { FakeRelay, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
import type { AgentProps } from "../../../types.js";
import type { VoiceSessionHandle } from "../orchestration.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";

/**
 * `<Agent waitingLine>` on LiveKit's real `AgentSession` over the media relay's wire: a slow
 * model, a slow tool, a caller who speaks meanwhile, a transfer. When exactly a line plays is
 * covered on a fake clock in `waiting-line.test.ts`; these tests hold the voice session to it.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[waiting-line-session.test] unhandled rejection: ${String(reason)}\n`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 5, timeout: 10_000 });
const TIMES = { afterMs: 600, againAfterMs: 1000 };
const LINES = /One moment|bear with me|longer than it should/;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

const says = (text: string): AgentRunResponse => ({ text, toolCalls: [] });
const calls = (name: string, input: Record<string, unknown> = {}): AgentRunResponse => ({ text: "", toolCalls: [{ name, input }] });

describe("the waiting line on the real voice session", { timeout: 30_000 }, () => {
  let spies: { mockRestore(): void }[] = [];
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });

  async function setupCall(options: {
    waitingLine?: AgentProps["waitingLine"];
    /** The model's answer to its `n`th request, from 1. */
    model: (n: number) => Promise<AgentRunResponse> | AgentRunResponse;
    tools?: React.ReactNode;
    env?: Record<string, string>;
    /** The agent, when it is not the plain one made from the options above. */
    app?: React.ReactElement;
    /** How long each line and sentence of the voice lasts. */
    lineMs?: number;
    /** Info bound before the voice session starts, as a hosted call's is. */
    info?: Record<string, string>;
  }) {
    const relay = new FakeRelay();
    const requests: AgentRunRequest[] = [];
    const runtime = new AgentSiteRuntime(
      options.app ?? (
        <Agent waitingLine={options.waitingLine}>
          <SystemPrompt>You help callers.</SystemPrompt>
          {options.tools}
        </Agent>
      ),
    );
    const answer = async (request: AgentRunRequest) => {
      if (isConfirmationRequest(request)) return says("yes");
      requests.push(request);
      return options.model(requests.length);
    };
    const streamLlm: AgentLlmStreamStep = async function* (request) {
      const response = await answer(request);
      if (response.text) yield { delta: response.text, text: response.text };
      for (const call of response.toolCalls) yield { type: "tool-input-start", toolName: call.name };
      return response;
    };
    const session = new AgentSession(runtime, answer, { streamLlm });
    if (options.info) session.updateInfo(options.info);
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = async (text: string) => (await stream).value.sendFakeTranscript(text, true);
    const voice = new SilentTTS();
    if (options.lineMs) voice.ms = options.lineMs;
    // Plain lists, not `vi.fn` history: `restoreMocks` clears that when a concurrent test ends.
    const reported: Parameters<CallReporter["event"]>[] = [];
    const event: CallReporter["event"] = (...args) => void reported.push(args);
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const handle: VoiceSessionHandle = await startVoiceAgent({
      room,
      roomName: "call-1",
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      providers: {
        stt: fake,
        tts: new tts.StreamAdapter(voice, new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100", ...options.env },
      reporter: { event, turn: () => {}, finish: async () => {}, undelivered: 0 },
    });
    // The relay says each segment has played once it would have, and confirms a cleared one.
    let playout: ReturnType<typeof setTimeout> | undefined;
    relay.socket!.on("message", (data, isBinary) => {
      if (isBinary) return;
      const { type } = JSON.parse(data.toString()) as { type: string };
      if (type === "audio_flush") playout = setTimeout(() => relay.say({ type: "playout_done", playedMs: voice.ms }), voice.ms);
      if (type !== "audio_clear") return;
      clearTimeout(playout);
      relay.say({ type: "playout_cleared", playedMs: 0 });
    });
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");

    const events = (name: string) => reported.filter(([kind]) => kind === name).map(([, payload]) => payload);
    const callerSays = async (text: string) => {
      await relay.audio(160, true);
      await heard(text);
      await relay.audio(200, false);
    };
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    return { relay, handle, runtime, session, requests, events, callerSays, cleanup };
  }

  type Call = Awaited<ReturnType<typeof setupCall>>;
  const lines = (call: Call) => call.events("voice_waiting_line");
  const transcript = (call: Call) => JSON.stringify(call.session.messages);

  it.concurrent("plays one while the model takes long, then the answer, which never shows the model the line", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      model: async (n) => {
        if (n === 1) await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(lines(call)).toHaveLength(1));
      await waitFor(() => expect(call.relay.voiceFrames).toBeGreaterThan(0));
      expect(lines(call)[0]).toMatchObject({ line: 1, kind: "waiting" });
      expect(call.events("voice_waiting_ended")).toEqual([]);

      slow.open();
      await waitFor(() => expect(call.events("voice_waiting_ended")).toHaveLength(1));
      await waitFor(() => expect(transcript(call)).toContain("It ships tomorrow."));
      expect(transcript(call)).not.toMatch(LINES);

      await call.callerSays("Thank you.");
      await waitFor(() => expect(call.requests).toHaveLength(2));
      expect(JSON.stringify(call.requests[1]!.messages)).not.toMatch(LINES);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays none before a quick reply", async () => {
    const call = await setupCall({ waitingLine: TIMES, model: () => says("It ships tomorrow.") });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(transcript(call)).toContain("It ships tomorrow."));
      await sleep(1500);
      expect(lines(call)).toEqual([]);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("is off unless the agent asks for it", async () => {
    const slow = gate();
    const call = await setupCall({
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.requests).toHaveLength(1));
      await sleep(2000);
      expect(call.relay.voiceFrames).toBe(0);
      expect(call.relay.count("audio_flush")).toBe(0);
      expect(lines(call)).toEqual([]);
      slow.open();
      await waitFor(() => expect(call.relay.voiceFrames).toBeGreaterThan(0));
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("can be switched on for one call by what the call brings with it", async () => {
    function PerCall() {
      return (
        <Agent waitingLine={useClient().waiting === "on" ? TIMES : false}>
          <SystemPrompt>You help callers.</SystemPrompt>
        </Agent>
      );
    }
    const slow = gate();
    const call = await setupCall({
      app: <PerCall />,
      info: { "client.waiting": "on" },
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(lines(call)).toHaveLength(1));
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("is stopped by a caller who speaks during a slow lookup, which still runs once", async () => {
    const slow = gate();
    let lookups = 0;
    const call = await setupCall({
      waitingLine: TIMES,
      model: (n) => (n === 1 ? calls("find_order") : says("It ships tomorrow.")),
      tools: (
        <Tool
          name="find_order"
          description="Look the caller's order up."
          onCall={async () => {
            lookups += 1;
            await slow.opened;
            return { ok: true, message: "Order found." };
          }}
        />
      ),
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(lines(call)).toHaveLength(1));
      await call.callerSays("Are you still there?");
      slow.open();
      await waitFor(() => expect(transcript(call)).toContain("It ships tomorrow."));
      expect(lookups).toBe(1);
      expect(transcript(call)).not.toMatch(LINES);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("leaves the answer owed when the caller speaks while a line still holds it back", async () => {
    let lookups = 0;
    let sentOverCaller: number | undefined;
    const slow = gate();
    const call: Call = await setupCall({
      waitingLine: TIMES,
      lineMs: 3000,
      model: async (n) => {
        if (n === 1) return calls("find_order");
        if (n === 2) await slow.opened;
        // The next turn takes the caller's question for nothing to answer, after as long as a
        // model takes: by then the host has every report of the reply they spoke over.
        if (n === 3) {
          const before = call.relay.voiceFrames;
          await sleep(600);
          sentOverCaller = call.relay.voiceFrames - before;
          return calls("skip_turn", { asked_to_wait: false });
        }
        return says("It ships tomorrow.");
      },
      tools: (
        <Tool
          name="find_order"
          description="Look the caller's order up."
          onCall={() => {
            lookups += 1;
            return { ok: true, message: "Order found." };
          }}
        />
      ),
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(lines(call)).toHaveLength(1));
      slow.open();
      // The answer is made now and waits behind the line: the caller has heard only the line.
      await sleep(300);
      await call.callerSays("Are you still there?");
      await waitFor(() => expect(call.requests).toHaveLength(4));
      const asked = JSON.stringify(call.requests[3]!.messages);
      expect(asked).toMatch(/has not heard the result of find_order/);
      // The reply behind the line counts as not heard at all.
      expect(asked).toContain('"spokenText":""');
      expect(sentOverCaller).toBe(0);
      expect(asked).not.toMatch(LINES);
      expect(lookups).toBe(1);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays none for a model that stays silent, nor for the check-in after it", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      env: { VOICE_SILENCE_FOLLOWUP_MS: "200" },
      model: async (n) => {
        if (n === 1) return calls("skip_turn");
        await slow.opened;
        return says("Take your time.");
      },
    });
    try {
      await call.callerSays("Give me a second, I am looking for it.");
      // The check-in is Curb's own turn: nobody is waiting for it.
      await waitFor(() => expect(call.requests).toHaveLength(2));
      await sleep(1500);
      expect(lines(call)).toEqual([]);
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays none for a typed message", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      call.handle.sendText("Where is my order?");
      await waitFor(() => expect(call.requests).toHaveLength(1));
      await sleep(1500);
      expect(lines(call)).toEqual([]);
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays one before a slow read-back, and the yes after it still submits once", async () => {
    const slow = gate();
    const cancelled: string[] = [];
    const call = await setupCall({
      waitingLine: TIMES,
      model: (n) => (n < 3 ? calls("cancel_order", { id: "A1" }) : says("It is cancelled.")),
      tools: (
        <Tool
          name="cancel_order"
          description="Cancel an order."
          schema={z.object({ id: z.string() })}
          confirm={async ({ id }) => {
            await slow.opened;
            return `Shall I cancel order ${id}?`;
          }}
          onSubmit={async ({ id }) => {
            cancelled.push(id);
            return { ok: true, message: "Cancelled." };
          }}
        />
      ),
    });
    try {
      await call.callerSays("Cancel order A1.");
      await waitFor(() => expect(lines(call)).toHaveLength(1));
      expect(cancelled).toEqual([]);
      slow.open();
      await waitFor(() => expect(transcript(call)).toContain("Shall I cancel order A1?"));
      // The line ends, the pause after it passes and the read-back plays.
      await sleep(1000);
      await call.callerSays("Yes.");
      await waitFor(() => expect(cancelled).toEqual(["A1"]));
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays none to whoever has the call after a warm transfer", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      model: async () => {
        await slow.opened;
        return says("Goodbye.");
      },
    });
    try {
      await call.callerSays("Please put me through.");
      await waitFor(() => expect(call.requests).toHaveLength(1));
      call.relay.say({ type: "participant_connected", participant: { identity: "sip_transfer-1", kind: ParticipantKind.SIP } });
      await warmTransferHostOf(call.runtime.info)!.leave();
      await sleep(1500);
      expect(lines(call)).toEqual([]);
      expect(call.relay.voiceFrames).toBe(0);
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("goes on through a short noise, and stops for a caller who keeps speaking", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      lineMs: 3000,
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.relay.voiceFrames).toBeGreaterThan(0));
      await call.relay.audio(100, true);
      await call.relay.audio(200, false);
      await sleep(300);
      expect(call.relay.count("audio_clear")).toBe(0);
      await call.relay.audio(600, true);
      await waitFor(() => expect(call.relay.count("audio_clear")).toBeGreaterThan(0));
      await call.relay.audio(200, false);
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("does not make a forced interrupt wait behind the line playing", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      lineMs: 4000,
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.relay.voiceFrames).toBeGreaterThan(0));
      slow.open();
      await sleep(300);
      call.handle.interrupt();
      await vi.waitFor(() => expect(call.relay.count("audio_clear")).toBeGreaterThan(0), { interval: 5, timeout: 1000 });
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("plays none for a message typed on the call's own channel", async () => {
    const slow = gate();
    const call = await setupCall({
      waitingLine: TIMES,
      model: async () => {
        await slow.opened;
        return says("It ships tomorrow.");
      },
    });
    try {
      call.relay.say({ type: "typed_text", text: "Where is my order?" });
      await waitFor(() => expect(call.requests).toHaveLength(1));
      await sleep(1500);
      expect(lines(call)).toEqual([]);
      slow.open();
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("fails a setting that cannot work before any call", () => {
    expect(() => new AgentSiteRuntime(<Agent waitingLine={{ afterMs: 10 }} />)).toThrow(/waitingLine/);
  });
});
