import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { initializeLogger, stt } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { AgentSession } from "../../../agent-session.js";
import { openingLineOf, type AgentFirstTurn } from "../../../config.js";
import { Agent, AgentSiteRuntime, SystemPrompt } from "../../../index.js";
import { BROWSER, FakeRelay, LoudnessVAD } from "../../../test-fixtures/relay-voice.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";
import { KugelTTS } from "./kugel-tts-plugin.js";

/**
 * The agent's fixed opening line on LiveKit's real `AgentSession`, over the relay's wire, with the
 * real KugelAudio TTS plugin: its audio is asked for before anyone is in the call, no audio plays
 * until the caller is there, and the line is synthesized once.
 */

const LINE = "Hello, this is Juno. What can I do for you?";

/** A voice service that answers every text with 200 ms of audio. */
async function voiceService() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const texts: string[] = [];
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { context_id?: string; text?: string; close_context?: boolean };
      if (frame.text) {
        texts.push(frame.text);
        socket.send(JSON.stringify({ context_id: frame.context_id, audio: Buffer.alloc(24_000 * 2 * 0.2).toString("base64") }));
      }
      if (frame.close_context) socket.send(JSON.stringify({ context_id: frame.context_id, context_closed: true }));
    });
  });
  return {
    texts,
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

async function call(firstTurn: AgentFirstTurn) {
  const service = await voiceService();
  const relay = new FakeRelay();
  const runtime = new AgentSiteRuntime(
    (
      <Agent>
        <SystemPrompt>You help callers.</SystemPrompt>
      </Agent>
    ),
  );
  const session = new AgentSession(runtime, async () => ({ text: "", toolCalls: [] }), { opening: openingLineOf(firstTurn) });
  const { room } = await openRelayCall(await relay.listen(), "secret-token");
  const engine = new KugelTTS({
    apiBase: service.url, apiKey: "test-key", voiceId: 1072, modelId: "kugel-3.5", sampleRate: 24_000, language: "en",
  });
  const handle = await startVoiceAgent({
    room,
    roomName: "call-1",
    firstTurn,
    bundle: { runtime, session },
    client: { bind: () => {}, detach: () => {} },
    providers: { stt: new stt.testing.FakeSTT(), tts: engine, descriptors: runtime.settings.current() } as unknown as VoiceProviders,
    vad: new LoudnessVAD(),
    env: {},
  });
  return {
    service,
    relay,
    session,
    close: async () => {
      await handle.close();
      await engine.close();
      await relay.close();
      await service.close();
    },
  };
}

describe("the fixed opening line of a call", () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, AgentFirstTurn]>([
    ["fixed words", { say: LINE }],
    ["a function that takes no info", { say: () => LINE }],
  ])("is made before the caller joins, and played once they have: %s", async (_name, firstTurn) => {
    const { service, relay, session, close } = await call(firstTurn);
    try {
      await vi.waitFor(() => expect(service.texts).toEqual([LINE]));
      expect(relay.voiceFrames).toBe(0);
      expect(session.messages).toEqual([]);

      relay.say({ type: "participant_connected", participant: BROWSER });
      await vi.waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(5), 5_000);
      expect(service.texts).toEqual([LINE]);
      expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: LINE });
    } finally {
      await close();
    }
  }, 15_000);

  it("waits for the caller when it reads their info", async () => {
    const { service, relay, close } = await call({ say: (info) => `Hello ${String(info["caller.identity"])}.` });
    try {
      expect(service.texts).toEqual([]);
      relay.say({ type: "participant_connected", participant: BROWSER });
      await vi.waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(5), 5_000);
      expect(service.texts.join("")).toBe("Hello browser.");
    } finally {
      await close();
    }
  }, 15_000);
});
