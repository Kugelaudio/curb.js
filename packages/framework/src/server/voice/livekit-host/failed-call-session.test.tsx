import { createServer, STATUS_CODES, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { initializeLogger, tokenize, tts } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../../agent-session.js";
import { Agent, AgentSiteRuntime, SystemPrompt } from "../../../index.js";
import { FakeRelay, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";
import { KugelSTT } from "./kugel-stt-plugin.js";

/**
 * A call whose speech recognition refuses the connection from the start, with the real KugelAudio
 * STT plugin against a server that answers every upgrade with that status, on LiveKit's real
 * `AgentSession`: the caller hears the unavailable line within 10 s, and the call ends.
 */

/** How long a caller may wait for the line. */
const HEARD_WITHIN_MS = 10_000;

/** A speech server that refuses every connect with `status`, after `delayMs`. */
async function refusingServer(status: number, delayMs: number): Promise<{ url: string; close: () => void }> {
  const server: Server = createServer();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  server.on("upgrade", (_request, socket) => {
    socket.on("error", () => undefined);
    const timer = setTimeout(() => {
      timers.delete(timer);
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }, delayMs);
    timers.add(timer);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      server.close();
    },
  };
}

describe("a call whose speech recognition refuses to connect", () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  // With the refused key in the environment the agent's own voice shares it, so the line comes from the
  // recording and plays for 5 s in real time. One case covers that; the others have no such key and
  // take the short test voice.
  it.concurrent.each([
    ["402, no credit, on the recorded line", 402, 0, { KUGELAUDIO_API_KEY: "refused-key" }],
    ["429, rate limited", 429, 0, {}],
    ["503, unavailable", 503, 0, {}],
    ["429 that takes 5 s each time", 429, 5_000, {}],
  ])("tells the caller and ends the call: %s", async (_name, status, delayMs, env) => {
    const speech = await refusingServer(status, delayMs);
    const relay = new FakeRelay();
    const onClosed = vi.fn();
    const runtime = new AgentSiteRuntime(
      (
        <Agent>
          <SystemPrompt>You help callers.</SystemPrompt>
        </Agent>
      ),
    );
    const answer = async () => ({ text: "", toolCalls: [] });
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const startedAt = performance.now();
    const handle = await startVoiceAgent({
      room,
      roomName: "call-1",
      bundle: { runtime, session: new AgentSession(runtime, answer) },
      client: { bind: () => {}, detach: () => {} },
      providers: {
        stt: new KugelSTT({ apiBase: speech.url, apiKey: "refused-key" }),
        tts: new tts.StreamAdapter(new SilentTTS(), new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env,
      onClosed,
    });
    try {
      relay.say({ type: "participant_connected", participant: PHONE });
      await relay.until("transfer_open");
      relay.say({ type: "transfer_ready" });
      await vi.waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0), HEARD_WITHIN_MS);
      expect(performance.now() - startedAt).toBeLessThan(HEARD_WITHIN_MS);

      await relay.until("transfer_wait");
      expect(onClosed).not.toHaveBeenCalled();
      relay.say({ type: "transfer_played", id: relay.received.find((message) => message.type === "transfer_wait")!.id });
      await vi.waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(relay.connected).toBe(false));
    } finally {
      await handle.close();
      await relay.close();
      speech.close();
    }
  }, 30_000);
});
