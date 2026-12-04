import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { ParticipantKind } from "@livekit/rtc-node";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
const TARGET = { identity: "sip_transfer-session-1", kind: ParticipantKind.SIP };
const GOODBYE = "Danke für Ihren Anruf. Auf Wiederhören.";

describe("a call the agent leaves after a warm transfer, on the real voice session", () => {
  let relay: FakeRelay;
  let handle: VoiceSessionHandle | null = null;
  let voice: SilentTTS;
  let heard: { final(text: string): Promise<void> };
  let runtime: AgentSiteRuntime;
  let requests: AgentRunRequest[];
  /** What the model answers each request with; the test sets it. */
  let answer: AgentLlmClient;
  /** Resolves when the test lets the tool finish, as a transfer does once the person arrived. */
  let personArrived: () => void;
  const onClosed = vi.fn();

  beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onClosed.mockClear();
    relay = new FakeRelay();
    requests = [];
    const arrival = new Promise<void>((resolve) => (personArrived = resolve));
    runtime = new AgentSiteRuntime(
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
    // A voice call streams its replies: what the model writes is spoken as it arrives.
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
    heard = { final: async (text) => (await stream).value.sendFakeTranscript(text, true) };
    voice = new SilentTTS();
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    handle = await startVoiceAgent({
      room,
      roomName: "call-1",
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      // The call's own session streams its voice, sentence by sentence.
      providers: {
        stt: fake,
        tts: new tts.StreamAdapter(voice, new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "40", VOICE_ENDPOINTING_MAX_MS: "200" },
      onClosed,
    });
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");
  });
  afterEach(async () => {
    await handle?.close();
    handle = null;
    await relay.close();
    vi.restoreAllMocks();
  });

  /** The caller says `text`: speech, its transcript, then quiet. */
  const callerSays = async (text: string) => {
    await relay.audio(160, true);
    await heard.final(text);
    await relay.audio(200, false);
  };

  it("takes no step after the hand-off for a turn that waited while the caller was put through", async () => {
    // The first request calls the tool. Any later one would say goodbye: none may come.
    answer = async () =>
      requests.length === 1 ? { text: "", toolCalls: [{ name: "put_through", input: {} }] } : { text: GOODBYE, toolCalls: [] };

    await callerSays("Bitte verbinden Sie mich.");
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 3000 });
    // While the transfer runs, the call's own speech recognition hears a line: a turn that waits
    // for the running one.
    await callerSays("Ich stelle den Anruf durch.");
    await sleep(200);
    const framesBefore = relay.voiceFrames;

    // The person arrives in the call's room, and the transfer has the agent leave.
    relay.say({ type: "participant_connected", participant: TARGET });
    personArrived();
    await vi.waitFor(() => expect(runtime.leftCall).toBe(true));
    await vi.waitFor(() => expect(relay.connected).toBe(false));
    await sleep(600);

    // No model request after the one that made the transfer, so no goodbye was ever written,
    // and no audio reached the call after the person arrived.
    expect(requests).toHaveLength(1);
    expect(relay.voiceFrames).toBe(framesBefore);
    // The call goes on without the agent: its session is the host's to end.
    expect(onClosed).not.toHaveBeenCalled();
    await handle!.close();
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("cuts a reply that is still playing when the agent leaves, and sends nothing after it", async () => {
    // A long reply: its audio is with the relay, playing, when the person arrives.
    voice.ms = 4_000;
    answer = async () => ({ text: "Einen Moment, ich schaue das für Sie nach und bin gleich wieder bei Ihnen.", toolCalls: [] });

    await callerSays("Können Sie mir helfen?");
    await relay.until("audio_flush");
    const framesBefore = relay.voiceFrames;
    expect(framesBefore).toBeGreaterThan(0);

    relay.say({ type: "participant_connected", participant: TARGET });
    await warmTransferHostOf(runtime.info)!.leave();

    // The agent is out of the call, so nothing it synthesizes can reach it any more.
    await vi.waitFor(() => expect(relay.connected).toBe(false));
    await sleep(400);
    expect(relay.voiceFrames).toBe(framesBefore);
    expect(requests).toHaveLength(1);
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("answers nothing the call's speech recognition hears after the agent left", async () => {
    answer = async () => ({ text: GOODBYE, toolCalls: [] });

    relay.say({ type: "participant_connected", participant: TARGET });
    await warmTransferHostOf(runtime.info)!.leave();
    // A transcript that still arrives, as from a recognizer that had audio in flight.
    await heard.final("Danke fürs Zuschauen.").catch(() => undefined);
    await sleep(500);

    expect(requests).toHaveLength(0);
    expect(relay.voiceFrames).toBe(0);
    expect(onClosed).not.toHaveBeenCalled();
  });
});
