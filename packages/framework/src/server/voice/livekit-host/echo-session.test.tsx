import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../../agent-session.js";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { Agent, AgentSiteRuntime, SystemPrompt } from "../../../index.js";
import type { AgentRunRequest } from "../../../llm/types.js";
import { RELAY_VOICE_SAMPLE_RATE } from "../../../relay-wire.js";
import { BROWSER, FakeRelay, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
import { AGENT, CALLER, mixed, pcm16, resampled, returned, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";

/**
 * A reply that comes back through the caller's microphone, on LiveKit's real `AgentSession`: what
 * stops it and what is answered. `echo-guard.test.ts` covers when the guard holds speech back;
 * these tests hold the voice session to it.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[echo-session.test] unhandled rejection: ${String(reason)}\n`);
});

const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 5, timeout: 3000 });
const reply = speech(AGENT, 11, 5000);
/** From 0.8 s to 2.2 s of the reply, 580 ms after it played. */
const echo = returned(reply, 0.4, () => 580).map((sample, i) => (i >= 0.8 * VOICE_RATE && i < 2.2 * VOICE_RATE ? sample : 0));

describe("a reply that comes back through the caller's microphone", () => {
  let spies: { mockRestore(): void }[] = [];
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });

  /** A call from `participant` whose agent is in the middle of its first reply. */
  async function setupReply(participant: typeof BROWSER | typeof PHONE, info: Record<string, unknown> = {}) {
    const relay = new FakeRelay();
    const requests: AgentRunRequest[] = [];
    const runtime = new AgentSiteRuntime(
      (
        <Agent>
          <SystemPrompt>You help callers.</SystemPrompt>
        </Agent>
      ),
    );
    runtime.info.set(info);
    const answer = async (request: AgentRunRequest) => {
      requests.push(request);
      return { text: "Let us go through this step by step", toolCalls: [] };
    };
    const session = new AgentSession(runtime, answer, {
      streamLlm: async function* (request) {
        const response = await answer(request);
        yield { delta: response.text, text: response.text };
        return response;
      },
    });
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = async (text: string) => (await stream).value.sendFakeTranscript(text, true);
    const voice = new SilentTTS();
    voice.ms = 5000;
    voice.audio = resampled(pcm16(reply), RELAY_VOICE_SAMPLE_RATE);
    const turn = vi.fn<CallReporter["turn"]>();
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const handle = await startVoiceAgent({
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
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100" },
      // LiveKit hears no interruption in the first three seconds a call's agent speaks.
      pipeline: { session: (current) => ({ ...current, aecWarmupDuration: null }) },
      reporter: { event: vi.fn(), turn, finish: async () => {}, undelivered: 0 },
    });
    relay.say({ type: "participant_connected", participant });
    await relay.until("listen");
    // Keep the opening on the same clock as the reply. The accelerated
    // audio helper can put the microphone ahead of the session clock.
    await relay.microphone(new Int16Array(0.16 * VOICE_RATE).fill(8000));
    await heard("How does it work?");
    await relay.microphone(new Int16Array(0.2 * VOICE_RATE));
    await waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0));
    const callerTurns = () => turn.mock.calls.filter(([{ speaker }]) => speaker === "caller").map(([{ text }]) => text);
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    return { relay, requests, heard, callerTurns, cleanup };
  }

  it.concurrent("plays on, and the echo is not a turn", async () => {
    const ctx = await setupReply(BROWSER);
    try {
      await ctx.relay.microphone(pcm16(echo, 0, 2600));
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      expect(ctx.relay.count("audio_clear")).toBe(0);
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.callerTurns()).toEqual(["How does it work?"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("stops for a caller who says the same words over it, and answers them", async () => {
    const ctx = await setupReply(BROWSER);
    try {
      const caller = startingAt(1600, speech(CALLER, 11, 1000), 0.4);
      await ctx.relay.microphone(pcm16(mixed(echo.subarray(0, 2 * VOICE_RATE), caller)));
      expect(ctx.relay.count("audio_clear")).toBe(1);
      ctx.relay.say({ type: "playout_cleared", playedMs: 2200 });
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      await waitFor(() => expect(ctx.requests).toHaveLength(2));
      expect(ctx.callerTurns()).toEqual(["How does it work?", "step by step"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent.each([
    ["the phone line is in the call", PHONE, {}],
    ["the host says it is a phone call", BROWSER, { "call.channel": "phone" }],
  ] as const)("treats a phone call as it always did when %s", async (_, participant, info) => {
    const ctx = await setupReply(participant, info);
    try {
      await ctx.relay.microphone(pcm16(echo, 0, 2600));
      expect(ctx.relay.count("audio_clear")).toBe(1);
      ctx.relay.say({ type: "playout_cleared", playedMs: 2200 });
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      await waitFor(() => expect(ctx.callerTurns()).toEqual(["How does it work?", "step by step"]));
    } finally {
      await ctx.cleanup();
    }
  });
});
