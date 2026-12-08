import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { ParticipantKind } from "@livekit/rtc-node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentLlmClient, type AgentLlmStreamStep } from "../../../agent-session.js";
import { warmTransferHostOf } from "../../../blocks/transfer-call/warm.js";
import { Agent, AgentSiteRuntime, SystemPrompt, Tool } from "../../../index.js";
import type { AgentRunRequest } from "../../../llm/types.js";
import { FakeRelay, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
import type { VoiceProviders } from "../providers.js";
import type { VoiceSessionHandle } from "../orchestration.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";

/**
 * A call the agent leaves after a warm transfer put the caller through, on LiveKit's real
 * `AgentSession` over the media relay's wire: what the caller and the person hear from the agent
 * once the person is in the call's room. Speech is scripted (`test-fixtures/relay-voice.ts`).
 *
 * On a real call a turn that had waited while the transfer ran took its step after the hand-off
 * and said goodbye into the caller's and the person's conversation. These tests hold the agent
 * to silence from the moment the person arrives.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[leave-call-session.test] unhandled rejection: ${String(reason)}\n`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = <T,>(fn: () => T | Promise<T>, timeout = 3000) => vi.waitFor(fn, { interval: 5, timeout });
const TARGET = { identity: "sip_transfer-session-1", kind: ParticipantKind.SIP };
const GOODBYE = "Danke für Ihren Anruf. Auf Wiederhören.";

describe("a call the agent leaves after a warm transfer, on the real voice session", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterAll(() => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    warnSpy?.mockRestore();
  });

  async function setupCall(getAnswer: (requests: AgentRunRequest[]) => AgentLlmClient) {
    const relay = new FakeRelay();
    const requests: AgentRunRequest[] = [];
    let personArrived!: () => void;
    const arrival = new Promise<void>((resolve) => (personArrived = resolve));
    const onClosed = vi.fn();
    const runtime = new AgentSiteRuntime(
      (
        <Agent>
          <SystemPrompt>You help callers.</SystemPrompt>
          {/* Stands in for a warm transfer: it runs until the person is in the call's room, then
              has the voice host leave the call, as `warm.ts` does before it returns. */}
          <Tool
            name="put_through"
            description="Put the caller through to a colleague."
            onCall={async () => {
              await arrival;
              await warmTransferHostOf(runtime.info)!.leave();
              return { ok: true, message: "The caller was put through." };
            }}
          />
        </Agent>
      ),
    );
    const answer = getAnswer(requests);
    const streamLlm: AgentLlmStreamStep = async function* (request) {
      requests.push(request);
      const response = await answer(request);
      if (response.text) yield { delta: response.text, text: response.text };
      for (const call of response.toolCalls) yield { type: "tool-input-start", toolName: call.name };
      return response;
    };
    const session = new AgentSession(runtime, (request) => answer(request), { streamLlm });
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = { final: async (text: string) => (await stream).value.sendFakeTranscript(text, true) };
    const voice = new SilentTTS();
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
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100" },
      onClosed,
    });
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");

    const callerSays = async (text: string) => {
      await relay.audio(160, true);
      await heard.final(text);
      await relay.audio(200, false);
    };
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    return { relay, handle, voice, heard, runtime, requests, personArrived, onClosed, callerSays, cleanup };
  }

  it.concurrent("takes no step after the hand-off for a turn that waited while the caller was put through", async () => {
    const ctx = await setupCall((requests) => async () =>
      requests.length === 1 ? { text: "", toolCalls: [{ name: "put_through", input: {} }] } : { text: GOODBYE, toolCalls: [] },
    );
    try {
      await ctx.callerSays("Bitte verbinden Sie mich.");
      await waitFor(() => expect(ctx.requests).toHaveLength(1));
      // While the transfer runs, the call's own speech recognition hears a line: a turn that waits
      // for the running one.
      await ctx.callerSays("Ich stelle den Anruf durch.");
      await sleep(80);
      const framesBefore = ctx.relay.voiceFrames;

      // The person arrives in the call's room, and the transfer has the agent leave.
      ctx.relay.say({ type: "participant_connected", participant: TARGET });
      ctx.personArrived();
      await waitFor(() => expect(ctx.runtime.leftCall).toBe(true));
      await waitFor(() => expect(ctx.relay.connected).toBe(false));
      await sleep(200);

      // No model request after the one that made the transfer, so no goodbye was ever written,
      // and no audio reached the call after the person arrived.
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.relay.voiceFrames).toBe(framesBefore);
      // The call goes on without the agent: its session is the host's to end.
      expect(ctx.onClosed).not.toHaveBeenCalled();
      await ctx.handle.close();
      expect(ctx.onClosed).toHaveBeenCalledTimes(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("cuts a reply that is still playing when the agent leaves, and sends nothing after it", async () => {
    const ctx = await setupCall(() => async () => ({
      text: "Einen Moment, ich schaue das für Sie nach und bin gleich wieder bei Ihnen.",
      toolCalls: [],
    }));
    try {
      // A long reply: its audio is with the relay, playing, when the person arrives.
      ctx.voice.ms = 4_000;

      await ctx.callerSays("Können Sie mir helfen?");
      await ctx.relay.until("audio_flush");
      const framesBefore = ctx.relay.voiceFrames;
      expect(framesBefore).toBeGreaterThan(0);

      ctx.relay.say({ type: "participant_connected", participant: TARGET });
      await warmTransferHostOf(ctx.runtime.info)!.leave();

      // The agent is out of the call, so nothing it synthesizes can reach it any more.
      await waitFor(() => expect(ctx.relay.connected).toBe(false));
      await sleep(150);
      expect(ctx.relay.voiceFrames).toBe(framesBefore);
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.onClosed).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("answers nothing the call's speech recognition hears after the agent left", async () => {
    const ctx = await setupCall(() => async () => ({ text: GOODBYE, toolCalls: [] }));
    try {
      ctx.relay.say({ type: "participant_connected", participant: TARGET });
      await warmTransferHostOf(ctx.runtime.info)!.leave();
      // A transcript that still arrives, as from a recognizer that had audio in flight.
      await ctx.heard.final("Danke fürs Zuschauen.").catch(() => undefined);
      await sleep(150);

      expect(ctx.requests).toHaveLength(0);
      expect(ctx.relay.voiceFrames).toBe(0);
      expect(ctx.onClosed).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
    }
  });
});
