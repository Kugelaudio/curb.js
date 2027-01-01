import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentLlmStreamStep } from "../../../agent-session.js";
import { Agent, AgentSiteRuntime, SystemPrompt, Tool } from "../../../index.js";
import type { AgentRunRequest, AgentRunResponse } from "../../../llm/types.js";
import { FakeRelay, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
import type { VoiceSessionHandle } from "../orchestration.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";

/**
 * An answer owed to a caller who speaks before they heard it, on LiveKit's real `AgentSession`
 * over the media relay's wire. What the session itself keeps is covered in
 * `agent-session-owed-answer.test.tsx`; these tests hold the voice session to it.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[owed-answer-session.test] unhandled rejection: ${String(reason)}\n`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 5, timeout: 10_000 });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

const says = (text: string): AgentRunResponse => ({ text, toolCalls: [] });
const calls = (name: string, input: Record<string, unknown> = {}): AgentRunResponse => ({ text: "", toolCalls: [{ name, input }] });
const SKIP = calls("skip_turn", { asked_to_wait: false });
const ANSWER = says("It ships tomorrow.");
/** A reply the model is still writing when the caller speaks: its first sentence is out. */
const UNFINISHED = says("Your order ships tomorrow morning. It is packed and ready to go. And");

/** A voice whose audio starts only once `held` opens. */
class HeldTTS extends tts.StreamAdapter {
  constructor(private readonly held: Promise<void>) {
    super(new SilentTTS(), new tokenize.basic.SentenceTokenizer());
  }
  override stream(...args: Parameters<tts.StreamAdapter["stream"]>): ReturnType<tts.StreamAdapter["stream"]> {
    const stream = super.stream(...args);
    const next = stream.next.bind(stream);
    stream.next = async () => {
      const result = await next();
      await this.held;
      return result;
    };
    return stream;
  }
}

describe("an answer owed to the caller on the real voice session", { timeout: 30_000 }, () => {
  let spies: { mockRestore(): void }[] = [];
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });

  async function setupCall(script: AgentRunResponse[], options: { lookup?: Promise<void>; voice?: tts.TTS; env?: Record<string, string> } = {}) {
    const relay = new FakeRelay();
    const requests: AgentRunRequest[] = [];
    let lookups = 0;
    const runtime = new AgentSiteRuntime(
      <Agent>
        <SystemPrompt>You help callers.</SystemPrompt>
        <Tool
          name="find_order"
          description="Look the caller's order up."
          onCall={async () => {
            lookups += 1;
            await options.lookup;
            return { ok: true, message: "Order found." };
          }}
        />
      </Agent>,
    );
    const answer = async (request: AgentRunRequest) => {
      requests.push(request);
      return script[requests.length - 1] ?? says("Anything else?");
    };
    const streamLlm: AgentLlmStreamStep = async function* (request) {
      const response = await answer(request);
      if (response.text) yield { delta: response.text, text: response.text };
      for (const call of response.toolCalls) yield { type: "tool-input-start", toolName: call.name };
      if (response === UNFINISHED) await new Promise((_, reject) => request.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      return response;
    };
    const session = new AgentSession(runtime, answer, { streamLlm });
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = async (text: string) => (await stream).value.sendFakeTranscript(text, true);
    const silent = new SilentTTS();
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const handle: VoiceSessionHandle = await startVoiceAgent({
      room,
      roomName: "call-1",
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      providers: {
        stt: fake,
        tts: options.voice ?? new tts.StreamAdapter(silent, new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100", ...options.env },
      reporter: { event: () => {}, turn: () => {}, finish: async () => {}, undelivered: 0 },
    });
    // The relay says each segment has played once it would have.
    relay.socket!.on("message", (data, isBinary) => {
      if (isBinary || (JSON.parse(data.toString()) as { type: string }).type !== "audio_flush") return;
      setTimeout(() => relay.say({ type: "playout_done", playedMs: silent.ms }), silent.ms);
    });
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");
    const callerSays = async (text: string) => {
      await relay.audio(160, true);
      await heard(text);
      await relay.audio(200, false);
    };
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    const replies = () => session.messages.flatMap((message) => (message.role === "assistant" && message.content ? [message.content] : []));
    return { relay, session, requests, callerSays, cleanup, replies, lookups: () => lookups };
  }

  const toldOwed = /has not heard the result of find_order/;

  it.concurrent("is given to a caller who agreed to wait over the lookup, which runs once", async () => {
    const slow = gate();
    const call = await setupCall([calls("find_order"), SKIP, ANSWER], { lookup: slow.opened });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.lookups()).toBe(1));
      await call.callerSays("Okay, I will wait.");
      await sleep(300);
      slow.open();
      await waitFor(() => expect(call.replies()).toContain("It ships tomorrow."));
      expect(JSON.stringify(call.requests[2]!.messages)).toMatch(toldOwed);
      expect(call.lookups()).toBe(1);
    } finally {
      await call.cleanup();
    }
  });

  // VOICE_SILENCE_FOLLOWUP_MS=0 turns check-ins off, and an owed answer comes all the same.
  it.concurrent.each(["200", "0"])("is given at the check-in after a caller asked for quiet (delay %s)", async (delay) => {
    const slow = gate();
    const call = await setupCall([calls("find_order"), SKIP, SKIP, ANSWER], {
      lookup: slow.opened,
      env: { VOICE_SILENCE_FOLLOWUP_MS: delay },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.lookups()).toBe(1));
      await call.callerSays("Hold on, someone is at the door.");
      await sleep(300);
      slow.open();
      await waitFor(() => expect(call.replies()).toContain("It ships tomorrow."));
      expect(JSON.stringify(call.requests[3]!.messages)).toContain("they have not heard the result of your last tool call");
    } finally {
      await call.cleanup();
    }
  });

  // The model says so on the refused skip_turn only: the caller still gets the longer quiet.
  it.concurrent("keeps a caller's request for time when the second skip_turn drops it", async () => {
    const slow = gate();
    const call = await setupCall([calls("find_order"), calls("skip_turn", { asked_to_wait: true }), SKIP, ANSWER], {
      lookup: slow.opened,
      env: { VOICE_SILENCE_FOLLOWUP_MS: "200" },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.lookups()).toBe(1));
      await call.callerSays("Hold on, someone is at the door.");
      await sleep(300);
      slow.open();
      await waitFor(() => expect(call.requests).toHaveLength(3));
      await sleep(1_500);
      expect(call.requests).toHaveLength(3);
      expect(call.session.answerOwed).toBe(true);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("is not owed once the caller heard part of a reply the model was still writing", async () => {
    const call = await setupCall([calls("find_order"), UNFINISHED, SKIP]);
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.requests).toHaveLength(2));
      await sleep(300);
      await call.callerSays("Okay, thanks.");
      await waitFor(() => expect(call.requests.length).toBeGreaterThanOrEqual(3));
      await sleep(300);
      expect(call.requests).toHaveLength(3);
      expect(call.session.answerOwed).toBe(false);
    } finally {
      await call.cleanup();
    }
  });

  // The model keeps silent at the check-in: the caller no longer wants the result.
  it.concurrent.each(["200", "0"])("is asked for at one check-in only (delay %s)", async (delay) => {
    const slow = gate();
    const call = await setupCall([calls("find_order"), SKIP, SKIP, SKIP, SKIP], {
      lookup: slow.opened,
      env: { VOICE_SILENCE_FOLLOWUP_MS: delay },
    });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.lookups()).toBe(1));
      await call.callerSays("Never mind, I don't need it.");
      await sleep(300);
      slow.open();
      await waitFor(() => expect(call.requests.length).toBeGreaterThanOrEqual(5));
      await sleep(3_000);
      const owedCheckIns = call.requests.filter((request) => {
        const last = request.messages.findLast((message) => message.role === "user");
        return JSON.stringify(last).includes("they have not heard the result of your last tool call");
      });
      expect(new Set(owedCheckIns.map((request) => request.messages.filter((message) => message.role === "user").length)).size).toBe(1);
      expect(call.session.answerOwed).toBe(false);
    } finally {
      await call.cleanup();
    }
  });

  it.concurrent("is given again when the caller spoke before any of the reply played", async () => {
    const audio = gate();
    const call = await setupCall([calls("find_order"), ANSWER, SKIP, ANSWER], { voice: new HeldTTS(audio.opened) });
    try {
      await call.callerSays("Where is my order?");
      await waitFor(() => expect(call.requests).toHaveLength(2));
      await sleep(100);
      await call.callerSays("Okay, I will wait.");
      await waitFor(() => expect(call.requests).toHaveLength(4));
      audio.open();
      expect(JSON.stringify(call.requests[3]!.messages)).toMatch(toldOwed);
    } finally {
      audio.open();
      await call.cleanup();
    }
  });
});
